import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  closeCode,
  closeReason,
  decodePipeData,
  encodePipeData,
  isRoomGoneClose,
  keepAlive,
  kickControl,
  maxPipeFrameBytes,
  maxSealedPayloadBytes,
  pipeOp,
  relayHostUrl,
  roomCodeFromPath,
  type HostControl,
  type WatchFrame,
  type KickKind,
  type ParticipantControl,
  type RelayControl,
} from "@multicode/protocol";
import { TokenBucket, relayDefaults, relayLimits } from "@multicode/protocol/limits";
import WebSocket, { WebSocketServer } from "ws";
import type { RoomTransport, RoomTransportEvents } from "./room-host.js";

function toBytes(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

const maxBufferedBytes = 8 * 1024 * 1024;
const mib = 1024 * 1024;

/**
 * A shadow of the relay's byte bucket for its host (`relayLimits.hostBytes`,
 * 96 MiB and 16 MiB/s), kept smaller so the host stays under it. Every frame
 * the host writes is charged and none is ever held back; bulk sends
 * (checkpoint chunks) ask `delayMs` first and go only while `reserve` is left
 * for everything else.
 */
export class HostBudget {
  private tokens: number;
  private updatedAt: number;

  constructor(private readonly options: { capacity: number; refillPerSecond: number; reserve: number; now?: () => number } = { capacity: 64 * mib, refillPerSecond: 12 * mib, reserve: 8 * mib }) {
    this.tokens = options.capacity;
    this.updatedAt = this.now();
  }

  /** Count `bytes` as sent. The balance may go below zero; bulk sends then wait until it recovers. */
  charge(bytes: number): void { this.refill(); this.tokens -= bytes; }

  /** 0 when `bytes` can go now and leave the reserve, otherwise how long until they can. */
  delayMs(bytes: number): number {
    this.refill();
    const short = bytes + this.options.reserve - this.tokens;
    return short <= 0 ? 0 : Math.max(1, Math.ceil((short / this.options.refillPerSecond) * 1_000));
  }

  private now(): number { return (this.options.now ?? Date.now)(); }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.options.capacity, this.tokens + (Math.max(0, now - this.updatedAt) / 1_000) * this.options.refillPerSecond);
    this.updatedAt = now;
  }
}

const frameBytes = (data: Uint8Array | string) => (typeof data === "string" ? Buffer.byteLength(data) : data.byteLength);

/**
 * The relay refused a create or resume. `code` is the error control's close
 * code, or the close code when the relay closed without a control. Relays that
 * predate the close-code table send none; their reasons are frozen, and
 * `isRoomGoneClose` still recognises them.
 */
export class RelayRefusal extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = "RelayRefusal";
  }
}

/** Another host resumed the room, so the relay closed this one with 4000; resuming back would bounce both hosts and every participant forever. */
export class RoomSuperseded extends Error {
  constructor() { super("Another host took over the room"); this.name = "RoomSuperseded"; }
}

/** What the host is told while a busy relay refuses its resume. */
const busyStatus = (refusal: string) => `${refusal}; still trying to resume the room…`;

/** Close `socket`, waiting at most a second for the close. */
const closeAndWait = (socket: WebSocket, code: number, reason: string) => new Promise<void>((resolve) => { socket.once("close", () => resolve()); socket.close(code, reason); setTimeout(resolve, 1_000).unref(); });

/** Refuse a participant as relays do: a fatal control with the code, then the close with it. */
function refuse(socket: WebSocket, message: string, code: number): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "error", message, fatal: true, code } satisfies ParticipantControl));
  socket.close(code, closeReason(message));
}

type RelayConnectionState = "connected" | "reconnecting" | "lost";

interface Backlog {
  messages: Array<[WebSocket.RawData, boolean]>;
  release(): void;
}

/**
 * Hosts a room through a relay. Survives relay hiccups: when the connection
 * drops it resumes the room with the relay's resume token, replaying frames
 * sent in the meantime, and reconciles which participants are still there.
 */
export class RelayTransport implements RoomTransport {
  private socket: WebSocket | undefined;
  private events: RoomTransportEvents | undefined;
  private readonly connections = new Set<number>();
  private readonly pending: Array<Uint8Array | string> = [];
  private pendingBytes = 0;
  readonly kind = "relay" as const;
  /** What this host has sent the relay lately, as the relay counts it; see `HostBudget`. */
  readonly hostBudget = new HostBudget();
  private readonly outageHandlers: Array<(affects: (conn: number) => boolean) => void> = [];
  private code = "";
  private resumeToken = "";
  private stopping = false;
  /** How the host stopped (see `disconnect`), so a reopen that succeeds afterwards closes the same way. */
  private stoppedWith: [code: number, reason: string] = [1000, "Host stopped room"];
  /** Cuts short a busy reopen's wait between tries when the host stops. */
  private wakeRetry: (() => void) | undefined;
  /** Another host took the room over (see `RoomSuperseded`): frames are dropped, not held for a resume. */
  superseded = false;
  private readonly lostHandlers: Array<(error: Error) => void> = [];
  private readonly resumedHandlers: Array<() => void> = [];
  private readonly connectionHandlers: Array<(state: RelayConnectionState) => void> = [];

  /**
   * `resumeWindowMs`: how long to keep trying to resume after the connection
   * drops (a closed lid, a network change). Matches the relay's own window,
   * which ends the room sooner if it is shorter.
   */
  constructor(
    private readonly relayUrl: string,
    private readonly onStatus: (message: string) => void = () => undefined,
    private readonly resumeWindowMs = relayDefaults.hostResumeWindowMs,
  ) {}

  private watchSupported = false;
  get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }
  get canWatch(): boolean { return this.watchSupported && this.connected; }

  // Never queue viewer frames through an outage. Send a fresh snapshot on resume.
  publishViewer(frame: WatchFrame): void {
    if (!this.canWatch || (frame.data && this.bufferedAmount() > maxBufferedBytes / 2)) return;
    this.write(JSON.stringify(frame));
  }

  /** Create the room. Waits for the relay to come back if it is briefly unavailable, calling `waiting` when it starts to. */
  async open(waiting?: () => void): Promise<{ code: string }> {
    const socket = await this.connectWithRetry(waiting);
    const { reply: created, backlog } = await this.request(socket, { t: "create" }, "created");
    this.watchSupported = created.watch === 1;
    this.code = created.code;
    this.resumeToken = created.resumeToken;
    this.adopt(socket, backlog);
    return { code: created.code };
  }

  /**
   * Take over a room an earlier run of the host created, with the resume token
   * it saved. The people already in the room had sessions with the earlier
   * run, which this one can't continue, so they are asked to reconnect (the
   * reason starts like the one clients already treat as routine). Returns how many.
   */
  async reopen(code: string, resumeToken: string): Promise<{ code: string; reconnecting: number }> {
    const { socket, reply: resumed, backlog } = await this.untilNotBusy(async () => {
      const socket = await this.connectOnce(code);
      return { socket, ...await this.request(socket, { t: "resume", code, resumeToken }, "resumed") };
    });
    // Stopped while the relay answered: close the room as the stop asked (ending or pausing it), rather than keep it.
    if (this.stopping) {
      backlog.release();
      await closeAndWait(socket, ...this.stoppedWith);
      throw new Error("The host stopped before the room was resumed");
    }
    this.watchSupported = resumed.watch === 1;
    this.code = resumed.code;
    this.resumeToken = resumeToken;
    for (const conn of resumed.conns) socket.send(JSON.stringify(kickControl(conn, "The host reconnected after a restart; catching you up", "catch-up")));
    this.adopt(socket, backlog);
    return { code: resumed.code, reconnecting: resumed.conns.length };
  }

  /** What a restarted host needs to take the room over again. */
  get credentials(): { code: string; resumeToken: string } { return { code: this.code, resumeToken: this.resumeToken }; }

  attach(events: RoomTransportEvents): void { this.events = events; }

  /** Called when the room cannot be resumed, for example after the relay restarted. */
  onLost(handler: (error: Error) => void): void { this.lostHandlers.push(handler); }

  /** Called after a resume, before frames held during the outage are sent; see `RoomHost.resync`. */
  onResumed(handler: () => void): void { this.resumedHandlers.push(handler); }

  /** Called when the relay connection drops ('reconnecting'), is resumed ('connected') or cannot be resumed ('lost'). */
  onConnectionChange(handler: (state: RelayConnectionState) => void): void { this.connectionHandlers.push(handler); }

  /** Called when the relay connection drops: frames in flight to every connection may be lost. */
  onOutage(handler: (affects: (conn: number) => boolean) => void): void { this.outageHandlers.push(handler); }

  /** What the socket hasn't sent yet, plus the frames held for a resume. */
  bufferedAmount(): number { return (this.socket?.bufferedAmount ?? 0) + this.pendingBytes; }

  bulkDelayMs(bytes: number): number { return this.hostBudget.delayMs(bytes); }

  private connectionChanged(state: RelayConnectionState): void { for (const handler of this.connectionHandlers) handler(state); }

  send(conn: number, frame: Uint8Array): void { this.write(encodePipeData(pipeOp.direct, conn, frame)); }
  broadcast(frame: Uint8Array): void { this.write(encodePipeData(pipeOp.broadcast, 0, frame)); }
  kick(conn: number, reason: string, kind: KickKind = "removed"): void { this.write(JSON.stringify(kickControl(conn, reason, kind))); }

  /** End the room for everyone. */
  async close(): Promise<void> { await this.disconnect(1000, "Host stopped room"); }

  /**
   * Leave without ending the room: the relay keeps it open for its away
   * window, telling participants the host is away, so a restarted host can
   * take it over with `reopen`.
   */
  async pause(): Promise<void> { await this.disconnect(closeCode.hostPaused, "The host is restarting"); }

  /**
   * End a room an earlier run of the host left open, so its participants hear
   * at once that it is over. Resolves once the room is over, including when
   * the relay says it already was. The relay ends it without giving it a slot
   * on this network; a relay that predates that resumes it first.
   */
  async endPausedRoom(code: string, resumeToken: string): Promise<void> {
    const socket = await this.connectOnce(code);
    try {
      const { backlog } = await this.request(socket, { t: "resume", code, resumeToken, end: true }, "resumed");
      backlog.release();
    } catch (error) {
      socket.terminate();
      if (error instanceof RelayRefusal && isRoomGoneClose(error.code, error.message)) return;
      throw error;
    }
    await closeAndWait(socket, 1000, "Host stopped room");
  }

  private async disconnect(code: number, reason: string): Promise<void> {
    this.stopping = true;
    this.stoppedWith = [code, reason];
    this.wakeRetry?.();
    if (this.socket?.readyState === WebSocket.OPEN) await closeAndWait(this.socket, code, reason);
  }

  private write(data: Uint8Array | string): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) { this.transmit(socket, data); return; }
    if (this.superseded) return;
    // Hold frames while resuming; drop the oldest if the outage outlasts the buffer.
    this.pending.push(data);
    this.pendingBytes += frameBytes(data);
    if (this.pending.length > 4_000) this.pendingBytes -= frameBytes(this.pending.shift() as Uint8Array | string);
  }

  private transmit(socket: WebSocket, data: Uint8Array | string): void {
    this.hostBudget.charge(frameBytes(data));
    socket.send(data);
  }

  private adopt(socket: WebSocket, backlog: Backlog): void {
    this.socket = socket;
    keepAlive(socket);
    const receive = (data: WebSocket.RawData, isBinary: boolean) => {
      if (this.socket !== socket) return;
      if (isBinary) {
        let decoded: ReturnType<typeof decodePipeData>;
        try { decoded = decodePipeData(toBytes(data)); } catch { return; }
        this.events?.data(decoded.conn, decoded.payload);
        return;
      }
      let message: RelayControl;
      try { message = JSON.parse(data.toString()) as RelayControl; } catch { return; }
      if (message.t === "open") { this.connections.add(message.conn); this.events?.open(message.conn); }
      else if (message.t === "close") { this.connections.delete(message.conn); this.events?.close(message.conn); }
      else if (message.t === "error") this.onStatus(message.message);
    };
    backlog.release();
    for (const [data, isBinary] of backlog.messages) receive(data, isBinary);
    socket.on("message", receive);
    socket.once("close", (code: number) => {
      if (this.socket !== socket || this.stopping) return;
      for (const handler of this.outageHandlers) handler(() => true);
      const lost = (error: unknown) => {
        this.connectionChanged("lost");
        for (const handler of this.lostHandlers) handler(error instanceof Error ? error : new Error(String(error)));
      };
      // A host never resumes while its own socket is open, so 4000 on it always means another resumer.
      if (code === closeCode.hostReplaced) { this.superseded = true; lost(new RoomSuperseded()); return; }
      this.onStatus("Relay connection interrupted; resuming the room…");
      this.connectionChanged("reconnecting");
      // A resume the host's own stop cut short is not a lost room: the host is leaving, and says so itself.
      void this.resume().catch((error: unknown) => { if (!this.stopping) lost(error); });
    });
  }

  private async resume(): Promise<void> {
    const deadline = Date.now() + this.resumeWindowMs;
    let lastError: unknown;
    let reported: string | undefined;
    for (let attempt = 0; Date.now() < deadline && !this.stopping; attempt += 1) {
      try {
        const socket = await this.connectOnce(this.code);
        const { reply: resumed, backlog } = await this.request(socket, { t: "resume", code: this.code, resumeToken: this.resumeToken }, "resumed");
        // Stopped while the relay answered: close the room as the stop asked (ending or pausing it), rather than keep it.
        if (this.stopping) {
          backlog.release();
          await closeAndWait(socket, ...this.stoppedWith);
          return;
        }
        // Reconcile before replaying frames that arrived with the reply, so their connections are known.
        this.watchSupported = resumed.watch === 1;
        this.reconcile(resumed.conns);
        this.adopt(socket, backlog);
        // Frames written while the connection was dying never arrived, and the backlog may have
        // overflowed. Participants that can catch up from history are asked to reconnect first
        // (the relay applies the kicks before the backlog); the rest get the backlog as before.
        for (const handler of this.resumedHandlers) handler();
        while (socket.readyState === WebSocket.OPEN && this.pending.length) {
          const data = this.pending.shift() as Uint8Array | string;
          this.pendingBytes -= frameBytes(data);
          this.transmit(socket, data);
        }
        this.onStatus("Room resumed.");
        this.connectionChanged("connected");
        return;
      } catch (error) {
        lastError = error;
        // Only the relay's own refusal is final; a connection that drops mid-handshake is worth retrying.
        const code = error instanceof RelayRefusal ? error.code : undefined;
        if (error instanceof Error && (isRoomGoneClose(code, error.message) || code === closeCode.outdated)) break;
        // A busy relay (such as a network already at its room limit) may free up, so keep trying, but say why.
        if (code === closeCode.busy && error instanceof Error && error.message !== reported) {
          reported = error.message;
          this.onStatus(busyStatus(error.message));
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(15_000, 1_000 * 2 ** attempt));
          this.wakeRetry = () => { clearTimeout(timer); resolve(); };
        });
        this.wakeRetry = undefined;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Could not resume the room");
  }

  /**
   * Run `attempt` until the relay stops refusing it as busy (a network
   * already at its room limit may free a slot), for at most the resume window
   * and saying why once, as `resume` does. Any other failure is thrown at once,
   * and so is the last refusal once the host stops.
   */
  private async untilNotBusy<T>(attempt: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.resumeWindowMs;
    let reported: string | undefined;
    for (let tries = 0; ; tries += 1) {
      try { return await attempt(); } catch (error) {
        if (!(error instanceof RelayRefusal && error.code === closeCode.busy) || this.stopping) throw error;
        const delay = Math.min(15_000, 1_000 * 2 ** tries);
        if (Date.now() + delay >= deadline) throw error;
        if (error.message !== reported) { reported = error.message; this.onStatus(busyStatus(error.message)); }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          this.wakeRetry = () => { clearTimeout(timer); resolve(); };
        });
        this.wakeRetry = undefined;
        if (this.stopping) throw error;
      }
    }
  }

  private async connectWithRetry(waiting?: () => void): Promise<WebSocket> {
    let announced = false;
    for (;;) {
      try { return await this.connectOnce(); } catch {
        if (!announced) { this.onStatus("Relay unavailable; waiting for it to come back…"); waiting?.(); announced = true; }
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    }
  }

  /** Resuming names the room, so relays that run each room separately can route the connection. */
  private async connectOnce(resumeCode?: string): Promise<WebSocket> {
    const socket = new WebSocket(relayHostUrl(this.relayUrl, resumeCode), { maxPayload: maxPipeFrameBytes });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return socket;
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  private reconcile(open: number[]): void {
    const still = new Set(open);
    for (const conn of [...this.connections]) if (!still.has(conn)) { this.connections.delete(conn); this.events?.close(conn); }
    for (const conn of open) if (!this.connections.has(conn)) { this.connections.add(conn); this.events?.open(conn); }
  }

  /**
   * Send a control request and wait for its reply. Frames that arrive right
   * after the reply (possibly in the same network read) are kept in `backlog`
   * until `adopt` takes over the socket.
   */
  private request<T extends "created" | "resumed">(socket: WebSocket, message: HostControl, expected: T): Promise<{ reply: Extract<RelayControl, { t: T }>; backlog: Backlog }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); socket.terminate(); reject(new Error("The relay did not answer")); }, 10_000);
      const cleanup = () => { clearTimeout(timer); socket.off("message", receive); socket.off("close", closed); };
      const closed = (code: number, reason: Buffer) => { cleanup(); reject(new RelayRefusal(reason.toString() || "The relay closed the connection", code)); };
      const receive = (data: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) return;
        let reply: { t?: string; type?: string; message?: string; code?: unknown };
        try { reply = JSON.parse(data.toString()) as typeof reply; } catch { return; }
        if (reply.t === expected) {
          cleanup();
          const messages: Backlog["messages"] = [];
          const hold = (held: WebSocket.RawData, heldBinary: boolean) => { messages.push([held, heldBinary]); };
          socket.on("message", hold);
          resolve({ reply: reply as Extract<RelayControl, { t: T }>, backlog: { messages, release: () => socket.off("message", hold) } });
        }
        else if (reply.t === "error" || reply.type === "room.error") {
          cleanup();
          reject(new RelayRefusal(reply.message ?? "The relay refused the room", Number.isInteger(reply.code) ? reply.code as number : undefined));
        }
      };
      socket.on("message", receive);
      socket.once("close", closed);
      socket.send(JSON.stringify(message));
    });
  }
}

interface DirectTransportOptions {
  /**
   * Only accept `/host-ui/<pathSecret>/v3/rooms/<code>`, with no Origin header
   * and a Host header of exactly `127.0.0.1:<port>`. It keeps out unsolicited
   * local connections (a browser page, say); it grants nothing, as every
   * connection still proves the room secret in the handshake.
   */
  pathSecret?: string;
  /** Listen on 127.0.0.1 on a free port, whatever `listen` is given. */
  loopbackOnly?: boolean;
  /** Defaults to 4 for a loopback listener and to a relay's room size otherwise. */
  maxConnections?: number;
}

/**
 * Hosts a room directly: participants on the local network (or through a
 * tunnel the host runs) connect to this machine. Frames are the same sealed
 * session frames a relay would carry. With `loopbackOnly` and `pathSecret` it
 * is the listener the host's own UI joins through (see `CompositeTransport`).
 */
export class DirectTransport implements RoomTransport {
  private server: WebSocketServer | undefined;
  private events: RoomTransportEvents | undefined;
  private readonly sockets = new Map<number, WebSocket>();
  private nextConnection = 1;
  private boundPort = 0;
  private readonly maxConnections: number;
  readonly kind = "direct" as const;

  constructor(private readonly code: string, private readonly options: DirectTransportOptions = {}) {
    this.maxConnections = options.maxConnections ?? (options.loopbackOnly ? 4 : relayDefaults.maxParticipantsPerRoom);
  }

  async listen(options: { host: string; port: number } = { host: "127.0.0.1", port: 0 }): Promise<{ port: number }> {
    const { host, port } = this.options.loopbackOnly ? { host: "127.0.0.1", port: 0 } : options;
    const server = new WebSocketServer({
      host,
      port,
      maxPayload: maxPipeFrameBytes,
      perMessageDeflate: false,
      verifyClient: (info: { req: IncomingMessage }) => this.admits(info.req),
    });
    this.server = server;
    server.on("connection", (socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); }).catch((error: unknown) => {
      // Never listened, so there is nothing for close() or pause() to shut down.
      if (this.server === server) this.server = undefined;
      throw error;
    });
    const address = server.address();
    this.boundPort = typeof address === "object" && address ? address.port : port;
    return { port: this.boundPort };
  }

  /** ws calls this inside its HTTP server's upgrade listener, so it must never throw: anything it cannot read is refused. */
  private admits(request: IncomingMessage): boolean {
    let pathname: string;
    try { pathname = new URL(request.url ?? "/", "http://host.invalid").pathname; } catch { return false; }
    const { pathSecret } = this.options;
    if (pathSecret === undefined) return roomCodeFromPath(pathname) === this.code;
    const match = /^\/host-ui\/([^/]+)(\/v3\/rooms\/[^/]+)$/.exec(pathname);
    if (!match || roomCodeFromPath(match[2] as string) !== this.code) return false;
    const given = Buffer.from(match[1] as string);
    const expected = Buffer.from(pathSecret);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    return request.headers.origin === undefined && request.headers.host === `127.0.0.1:${this.boundPort}`;
  }

  attach(events: RoomTransportEvents): void { this.events = events; }

  get connected(): boolean { return this.server !== undefined; }

  /** One socket's backlog; there is no shared uplink, so 0 without `conn`. */
  bufferedAmount(conn?: number): number { return conn === undefined ? 0 : this.sockets.get(conn)?.bufferedAmount ?? 0; }

  send(conn: number, frame: Uint8Array): void {
    const socket = this.sockets.get(conn);
    if (socket) this.deliver(socket, frame);
  }

  broadcast(frame: Uint8Array): void {
    for (const socket of this.sockets.values()) this.deliver(socket, frame);
  }

  /** The codes a relay would use: a fatal coded control and close for removals, a bare 4021/4022 close for reconnects. */
  kick(conn: number, reason: string, kind: KickKind = "removed"): void {
    const socket = this.sockets.get(conn);
    const control = kickControl(conn, reason, kind);
    if (!socket || control.t !== "kick") return;
    if (control.fatal === false) socket.close(control.code ?? closeCode.catchUp, closeReason(reason));
    else refuse(socket, reason, control.code ?? closeCode.kicked);
  }

  async close(): Promise<void> { await this.shutDown((socket) => refuse(socket, "The host ended the room", closeCode.ended)); }

  /** Stop listening without ending the room: participants keep retrying until a restarted host listens again. */
  async pause(): Promise<void> { await this.shutDown((socket) => socket.close(1012, "The host is restarting")); }

  private async shutDown(end: (socket: WebSocket) => void): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    for (const socket of this.sockets.values()) {
      end(socket);
      setTimeout(() => socket.terminate(), 250).unref();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private accept(socket: WebSocket): void {
    if (this.sockets.size >= this.maxConnections) {
      refuse(socket, `Room participant limit of ${this.maxConnections} reached`, closeCode.full);
      return;
    }
    const conn = this.nextConnection++;
    // The same per-participant limits a relay applies, with the same codes and reasons: here the host is the relay.
    const frames = new TokenBucket(relayLimits.participantFrames);
    const bytes = new TokenBucket(relayLimits.participantBytes);
    this.sockets.set(conn, socket);
    socket.on("message", (data, isBinary) => {
      if (!isBinary) { refuse(socket, "Room messages must be binary", closeCode.binaryOnly); return; }
      const payload = toBytes(data);
      if (payload.byteLength > maxSealedPayloadBytes) { socket.close(closeCode.tooLarge, "Message is too large"); return; }
      if (!frames.take().allowed || !bytes.take(Math.max(1, payload.byteLength)).allowed) { socket.close(closeCode.rateLimited, "Rate limit exceeded"); return; }
      this.events?.data(conn, payload);
    });
    const gone = () => {
      if (this.sockets.get(conn) !== socket) return;
      this.sockets.delete(conn);
      this.events?.close(conn);
    };
    socket.once("close", gone);
    socket.once("error", gone);
    this.events?.open(conn);
  }

  private deliver(socket: WebSocket, frame: Uint8Array): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > maxBufferedBytes) { socket.close(closeCode.tooSlow, "Connection is too slow to keep up with the room"); return; }
    socket.send(frame);
  }
}

type TransportOrigin = "relay" | "direct" | "loopback";

/**
 * One room served through several transports at once (the relay, plus the
 * loopback listener the host's own UI joins through). Each part numbers its
 * connections itself; this gives every one a room-wide number. Frames are
 * sealed per connection, so the parts carry the same bytes.
 */
export class CompositeTransport implements RoomTransport {
  private events: RoomTransportEvents | undefined;
  private nextConnection = 1;
  private readonly toGlobal = new Map<string, number>();
  private readonly toLocal = new Map<number, { part: number; local: number }>();

  constructor(private readonly parts: ReadonlyArray<{ origin: TransportOrigin; transport: RoomTransport }>) {
    parts.forEach(({ transport }, part) => transport.attach({
      open: (local) => {
        const key = `${part}:${local}`;
        if (this.toGlobal.has(key)) return;
        const conn = this.nextConnection++;
        this.toGlobal.set(key, conn);
        this.toLocal.set(conn, { part, local });
        this.events?.open(conn);
      },
      // Data for a connection this never opened (or already closed) is dropped.
      data: (local, frame) => { const conn = this.toGlobal.get(`${part}:${local}`); if (conn !== undefined) this.events?.data(conn, frame); },
      close: (local) => {
        const key = `${part}:${local}`;
        const conn = this.toGlobal.get(key);
        if (conn === undefined) return;
        this.toGlobal.delete(key);
        this.toLocal.delete(conn);
        this.events?.close(conn);
      },
    }));
  }

  attach(events: RoomTransportEvents): void { this.events = events; }

  /** Which part a connection came through; undefined once it closed. */
  origin(conn: number): TransportOrigin | undefined {
    const local = this.toLocal.get(conn);
    return local ? this.parts[local.part]?.origin : undefined;
  }

  send(conn: number, frame: Uint8Array): void {
    const local = this.toLocal.get(conn);
    if (local) this.parts[local.part]?.transport.send(local.local, frame);
  }

  partFor(conn: number): { transport: RoomTransport; conn: number } | undefined {
    const local = this.toLocal.get(conn);
    const part = local && this.parts[local.part];
    return local && part ? { transport: part.transport, conn: local.local } : undefined;
  }

  /** A part's outage affects only the connections through it. */
  onOutage(handler: (affects: (conn: number) => boolean) => void): void {
    this.parts.forEach(({ transport }, part) => transport.onOutage?.((affects) => handler((conn) => {
      const local = this.toLocal.get(conn);
      return local?.part === part && affects(local.local);
    })));
  }

  /** Every part gets it; the relay part holds it while it is resuming. */
  broadcast(frame: Uint8Array): void { for (const { transport } of this.parts) transport.broadcast(frame); }

  kick(conn: number, reason: string, kind: KickKind): void {
    const local = this.toLocal.get(conn);
    if (local) this.parts[local.part]?.transport.kick(local.local, reason, kind);
  }
}
