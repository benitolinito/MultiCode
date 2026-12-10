import type { IncomingMessage } from "node:http";
import {
  decodePipeData,
  encodePipeData,
  keepAlive,
  maxPipeFrameBytes,
  pipeOp,
  relayHostUrl,
  roomCodeFromPath,
  type HostControl,
  type ParticipantControl,
  type RelayControl,
} from "@multicode/protocol";
import { TokenBucket } from "@multicode/relay";
import WebSocket, { WebSocketServer } from "ws";
import type { RoomTransport, RoomTransportEvents } from "./room-host.js";

function toBytes(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

const maxBufferedBytes = 8 * 1024 * 1024;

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
  private code = "";
  private resumeToken = "";
  private stopping = false;
  private readonly lostHandlers: Array<(error: Error) => void> = [];
  private readonly resumedHandlers: Array<() => void> = [];

  /**
   * `resumeWindowMs`: how long to keep trying to resume after the connection
   * drops (a closed lid, a network change). Matches the relay's own window,
   * which ends the room sooner if it is shorter.
   */
  constructor(
    private readonly relayUrl: string,
    private readonly onStatus: (message: string) => void = () => undefined,
    private readonly resumeWindowMs = 10 * 60_000,
  ) {}

  get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }

  /** Create the room. Waits for the relay to come back if it is briefly unavailable. */
  async open(): Promise<{ code: string }> {
    const socket = await this.connectWithRetry();
    const { reply: created, backlog } = await this.request(socket, { t: "create" }, "created");
    this.code = created.code;
    this.resumeToken = created.resumeToken;
    this.adopt(socket, backlog);
    return { code: created.code };
  }

  attach(events: RoomTransportEvents): void { this.events = events; }

  /** Called when the room cannot be resumed, for example after the relay restarted. */
  onLost(handler: (error: Error) => void): void { this.lostHandlers.push(handler); }

  /** Called after a resume, before frames held during the outage are sent; see `RoomHost.resync`. */
  onResumed(handler: () => void): void { this.resumedHandlers.push(handler); }

  send(conn: number, frame: Uint8Array): void { this.write(encodePipeData(pipeOp.direct, conn, frame)); }
  broadcast(frame: Uint8Array): void { this.write(encodePipeData(pipeOp.broadcast, 0, frame)); }
  kick(conn: number, reason: string): void { this.write(JSON.stringify({ t: "kick", conn, reason } satisfies HostControl)); }

  async close(): Promise<void> {
    this.stopping = true;
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.close(1000, "Host stopped room");
      setTimeout(resolve, 1_000).unref();
    });
  }

  private write(data: Uint8Array | string): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) { socket.send(data); return; }
    // Hold frames while resuming; drop the oldest if the outage outlasts the buffer.
    this.pending.push(data);
    if (this.pending.length > 4_000) this.pending.shift();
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
    socket.once("close", () => {
      if (this.socket !== socket || this.stopping) return;
      this.onStatus("Relay connection interrupted; resuming the room…");
      void this.resume().catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const handler of this.lostHandlers) handler(failure);
      });
    });
  }

  private async resume(): Promise<void> {
    const deadline = Date.now() + this.resumeWindowMs;
    let lastError: unknown;
    for (let attempt = 0; Date.now() < deadline && !this.stopping; attempt += 1) {
      try {
        const socket = await this.connectOnce(this.code);
        const { reply: resumed, backlog } = await this.request(socket, { t: "resume", code: this.code, resumeToken: this.resumeToken }, "resumed");
        // Reconcile before replaying frames that arrived with the reply, so their connections are known.
        this.reconcile(resumed.conns);
        this.adopt(socket, backlog);
        // Frames written while the connection was dying never arrived, and the backlog may have
        // overflowed. Participants that can catch up from history are asked to reconnect first
        // (the relay applies the kicks before the backlog); the rest get the backlog as before.
        for (const handler of this.resumedHandlers) handler();
        while (socket.readyState === WebSocket.OPEN && this.pending.length) socket.send(this.pending.shift() as Uint8Array | string);
        this.onStatus("Room resumed.");
        return;
      } catch (error) {
        lastError = error;
        // Only the relay's own refusal is final; a connection that drops mid-handshake is worth retrying.
        if (error instanceof Error && /room has closed|credentials are invalid|room not found/i.test(error.message)) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, 1_000 * 2 ** attempt)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Could not resume the room");
  }

  private async connectWithRetry(): Promise<WebSocket> {
    let announced = false;
    for (;;) {
      try { return await this.connectOnce(); } catch {
        if (!announced) { this.onStatus("Relay unavailable; waiting for it to come back…"); announced = true; }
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
      const closed = (_code: number, reason: Buffer) => { cleanup(); reject(new Error(reason.toString() || "The relay closed the connection")); };
      const receive = (data: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) return;
        let reply: { t?: string; type?: string; message?: string };
        try { reply = JSON.parse(data.toString()) as typeof reply; } catch { return; }
        if (reply.t === expected) {
          cleanup();
          const messages: Backlog["messages"] = [];
          const hold = (held: WebSocket.RawData, heldBinary: boolean) => { messages.push([held, heldBinary]); };
          socket.on("message", hold);
          resolve({ reply: reply as Extract<RelayControl, { t: T }>, backlog: { messages, release: () => socket.off("message", hold) } });
        }
        else if (reply.t === "error" || reply.type === "room.error") { cleanup(); reject(new Error(reply.message ?? "The relay refused the room")); }
      };
      socket.on("message", receive);
      socket.once("close", closed);
      socket.send(JSON.stringify(message));
    });
  }
}

/**
 * Hosts a room directly: participants on the local network (or through a
 * tunnel the host runs) connect to this machine. Frames are the same sealed
 * session frames a relay would carry.
 */
export class DirectTransport implements RoomTransport {
  private server: WebSocketServer | undefined;
  private events: RoomTransportEvents | undefined;
  private readonly sockets = new Map<number, WebSocket>();
  private nextConnection = 1;

  constructor(private readonly code: string, private readonly maxConnections = 32) {}

  async listen(options: { host: string; port: number }): Promise<{ port: number }> {
    const server = new WebSocketServer({
      host: options.host,
      port: options.port,
      maxPayload: maxPipeFrameBytes,
      perMessageDeflate: false,
      verifyClient: (info: { req: IncomingMessage }) => roomCodeFromPath(new URL(info.req.url ?? "/", "http://host.invalid").pathname) === this.code,
    });
    this.server = server;
    server.on("connection", (socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    const address = server.address();
    return { port: typeof address === "object" && address ? address.port : options.port };
  }

  attach(events: RoomTransportEvents): void { this.events = events; }

  send(conn: number, frame: Uint8Array): void {
    const socket = this.sockets.get(conn);
    if (socket) this.deliver(socket, frame);
  }

  broadcast(frame: Uint8Array): void {
    for (const socket of this.sockets.values()) this.deliver(socket, frame);
  }

  kick(conn: number, reason: string): void {
    const socket = this.sockets.get(conn);
    if (!socket) return;
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "error", message: reason, fatal: true } satisfies ParticipantControl));
    socket.close(4003, reason.slice(0, 120));
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    for (const socket of this.sockets.values()) {
      socket.close(1001, "The host ended the room");
      setTimeout(() => socket.terminate(), 250).unref();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private accept(socket: WebSocket): void {
    if (this.sockets.size >= this.maxConnections) {
      socket.send(JSON.stringify({ t: "error", message: `Room participant limit of ${this.maxConnections} reached`, fatal: true } satisfies ParticipantControl));
      socket.close(4004, "Room participant limit reached");
      return;
    }
    const conn = this.nextConnection++;
    const frames = new TokenBucket({ capacity: 200, refillPerSecond: 50 });
    this.sockets.set(conn, socket);
    socket.on("message", (data, isBinary) => {
      if (!isBinary) { socket.close(1003, "Room messages must be binary"); return; }
      if (!frames.take().allowed) { socket.close(1008, "Rate limit exceeded"); return; }
      this.events?.data(conn, toBytes(data));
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
    if (socket.bufferedAmount > maxBufferedBytes) { socket.close(1013, "Connection is too slow to keep up with the room"); return; }
    socket.send(frame);
  }
}
