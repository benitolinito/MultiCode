import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  canonicalRoomCode,
  closeCode,
  closeReason,
  decodePipeData,
  encodePipeData,
  generateRoomCode,
  kickDisposition,
  maxPipeFrameBytes,
  maxSealedPayloadBytes,
  pipeOp,
  relayOutdatedMessage,
  roomCodeFromPath,
  type HostControl,
  type ParticipantControl,
  type RelayControl,
} from "@multicode/protocol";
import WebSocket, { WebSocketServer } from "ws";
import { ViewerFeed, watchHeaders, watchRoute } from "@multicode/protocol/viewer";
import { TokenBucket, networkKey, relayDefaults, relayLimits } from "@multicode/protocol/limits";
import { describeTrustProxy, resolveClientIp, type ClientIp, type TrustProxy } from "./client-ip.js";
import { viewerAsset, type ViewerAssets } from "./viewer-assets.js";

/**
 * The MultiCode relay: a pipe between a host and the people in its room.
 *
 * It creates rooms, connects participants to the host, and forwards frames
 * that are end-to-end encrypted with a key it never sees. It does not know
 * who anyone is, what they may do, or what they say; the host decides all of
 * that. What the relay does enforce is abuse protection: room and connection
 * limits, frame size, per-connection rate limits, and backpressure.
 */

export interface RelayServerOptions {
  viewerAssets?: ViewerAssets;
  maxRooms?: number;
  maxRoomsPerIp?: number;
  /** Connections per room, not counting the host. */
  maxParticipantsPerRoom?: number;
  authenticationTimeoutMs?: number;
  /** How long a room survives its host dropping before it closes; the default is long enough to close a laptop lid or change networks. */
  hostResumeWindowMs?: number;
  /** How to find a client's address for `maxRoomsPerIp`; the default, `legacy`, trusts client-sent headers. */
  trustProxy?: TrustProxy;
  logger?: RelayLogger;
}

export type RelayLogLevel = "info" | "warn" | "error";
export type RelayLogger = (level: RelayLogLevel, event: string, details: Record<string, unknown>) => void;

const defaultLogger: RelayLogger = (level, event, details) => {
  const entry = JSON.stringify({ timestamp: new Date().toISOString(), level, component: "relay", event, ...details });
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
};

const maxSocketBufferedBytes = 4 * 1024 * 1024;
function secretMatches(expected: string, received: string): boolean {
  return timingSafeEqual(createHash("sha256").update(expected).digest(), createHash("sha256").update(received).digest());
}

function toBytes(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Send, closing the socket instead of buffering without bound for a reader that has stopped. */
function deliver(socket: WebSocket, data: Uint8Array | string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > maxSocketBufferedBytes) {
    socket.close(closeCode.tooSlow, "Connection is too slow to keep up with the room");
    return;
  }
  socket.send(data);
}

function control(socket: WebSocket, message: RelayControl | ParticipantControl): void {
  deliver(socket, JSON.stringify(message));
}

/** A fatal error control carrying the code of the close that follows it. */
function refuse(socket: WebSocket, message: string, code: number): void {
  control(socket, { t: "error", message, fatal: true, code });
  socket.close(code, closeReason(message));
}

/** One participant socket on a room, with its rate limits. */
interface Connection {
  socket: WebSocket;
  frames: TokenBucket;
  bytes: TokenBucket;
}

class PipeRoom {
  readonly viewers: ViewerFeed | undefined;
  private readonly connections = new Map<number, Connection>();
  private nextConnection = 1;
  private hostSocket: WebSocket | undefined;
  private hostAwayTimer: ReturnType<typeof setTimeout> | undefined;
  private hostAwayUntil = 0;
  private hostBytes = new TokenBucket(relayLimits.hostBytes);
  private closed = false;

  constructor(
    readonly code: string,
    readonly resumeToken: string,
    /** The network key of the host's latest connection; its rooms count against that network. */
    public ownerIp: string,
    hostSocket: WebSocket,
    enableViewers: boolean,
    private readonly maxConnections: number,
    private readonly hostResumeWindowMs: number,
    private readonly onClosed: (reason: string) => void,
    private readonly log: RelayLogger,
  ) {
    if (enableViewers) this.viewers = new ViewerFeed();
    this.attachHost(hostSocket);
  }

  get connectionCount(): number { return this.connections.size; }

  resume(socket: WebSocket): void {
    if (this.hostSocket && this.hostSocket.readyState === WebSocket.OPEN) this.hostSocket.close(closeCode.hostReplaced, "Host connection replaced"); // FROZEN: matched by deployed clients
    this.attachHost(socket);
    control(socket, { t: "resumed", ...(this.viewers ? { watch: 1 } : {}), code: this.code, conns: [...this.connections.keys()] });
    for (const connection of this.connections.values()) control(connection.socket, { t: "host", status: "back" });
    this.log("info", "room.host_resumed", { room: this.code, connections: this.connections.size });
  }

  addParticipant(socket: WebSocket): void {
    if (this.closed) { refuse(socket, "Room is closed", closeCode.notFound); return; }
    if (this.connections.size >= this.maxConnections) { refuse(socket, `Room participant limit of ${this.maxConnections} reached`, closeCode.full); return; } // FROZEN: matched by deployed clients
    const conn = this.nextConnection++;
    const connection: Connection = {
      socket,
      frames: new TokenBucket(relayLimits.participantFrames),
      bytes: new TokenBucket(relayLimits.participantBytes),
    };
    this.connections.set(conn, connection);
    socket.on("message", (data, isBinary) => this.guarded(() => {
      if (!isBinary) { refuse(socket, "Room messages must be binary", closeCode.binaryOnly); return; }
      const payload = toBytes(data);
      // The host gets this with a pipe header in front, so anything larger would not fit in its frame limit.
      if (payload.byteLength > maxSealedPayloadBytes) { socket.close(closeCode.tooLarge, "Message is too large"); return; }
      if (!connection.frames.take().allowed || !connection.bytes.take(Math.max(1, payload.byteLength)).allowed) {
        this.log("warn", "connection.rate_limited", { room: this.code });
        socket.close(closeCode.rateLimited, "Rate limit exceeded");
        return;
      }
      if (!this.hostSocket || this.hostSocket.readyState !== WebSocket.OPEN) {
        control(socket, { t: "error", message: "The host is reconnecting; that message was not delivered." });
        return;
      }
      deliver(this.hostSocket, encodePipeData(pipeOp.direct, conn, payload));
    }));
    const gone = () => {
      if (this.connections.get(conn) !== connection) return;
      this.connections.delete(conn);
      if (this.hostSocket) control(this.hostSocket, { t: "close", conn });
    };
    socket.once("close", gone);
    socket.once("error", gone);
    if (!this.hostSocket) control(socket, { t: "host", status: "away", waitMs: Math.max(0, this.hostAwayUntil - Date.now()) });
    else control(this.hostSocket, { t: "open", conn });
  }

  /**
   * End the room. Participants always get `ended`; the host socket gets `code`, so on a relay
   * shutdown (1001) it tries to resume, finds no room (4004) and reports it lost.
   */
  close(reason: string, code = 1001): void {
    if (this.closed) return;
    this.closed = true;
    if (this.hostAwayTimer) clearTimeout(this.hostAwayTimer);
    for (const connection of this.connections.values()) refuse(connection.socket, reason, closeCode.ended);
    this.connections.clear();
    if (this.hostSocket?.readyState === WebSocket.OPEN) this.hostSocket.close(code, closeReason(reason));
    this.onClosed(reason);
  }

  private attachHost(socket: WebSocket): void {
    if (this.hostAwayTimer) clearTimeout(this.hostAwayTimer);
    this.hostAwayTimer = undefined;
    this.viewers?.clear();
    this.hostSocket = socket;
    socket.on("message", (data, isBinary) => this.guarded(() => {
      if (this.hostSocket !== socket) return;
      if (isBinary) this.forwardFromHost(toBytes(data));
      else this.receiveHostControl(data.toString());
    }));
    const disconnected = (code?: number) => {
      if (this.hostSocket !== socket || this.closed) return;
      this.viewers?.clear();
      this.hostSocket = undefined;
      if (code === 1000) { this.close("The host ended the room", 1000); return; } // FROZEN: matched by deployed clients
      this.log("warn", "room.host_disconnected", { room: this.code, code, resumeWindowMs: this.hostResumeWindowMs });
      this.hostAwayUntil = Date.now() + this.hostResumeWindowMs;
      for (const connection of this.connections.values()) control(connection.socket, { t: "host", status: "away", waitMs: this.hostResumeWindowMs });
      this.hostAwayTimer = setTimeout(() => this.close("The host did not reconnect"), this.hostResumeWindowMs); // FROZEN: matched by deployed clients
      this.hostAwayTimer.unref();
    };
    socket.once("close", disconnected);
    socket.once("error", () => disconnected());
  }

  /** Run a socket listener's work so nothing a host or participant sends can throw out of it and take the relay down. */
  private guarded(work: () => void): void {
    try { work(); } catch (error) {
      this.log("error", "relay.handler_error", { room: this.code, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private forwardFromHost(frame: Uint8Array): void {
    if (!this.hostBytes.take(Math.max(1, frame.byteLength)).allowed) {
      this.log("warn", "host.rate_limited", { room: this.code });
      this.hostSocket?.close(closeCode.rateLimited, "Rate limit exceeded");
      return;
    }
    let decoded: ReturnType<typeof decodePipeData>;
    try { decoded = decodePipeData(frame); } catch { control(this.hostSocket as WebSocket, { t: "error", message: "Invalid data frame" }); return; }
    if (decoded.op === pipeOp.broadcast) {
      for (const connection of this.connections.values()) deliver(connection.socket, decoded.payload);
      return;
    }
    const target = this.connections.get(decoded.conn);
    if (target) deliver(target.socket, decoded.payload);
  }

  private receiveHostControl(raw: string): void {
    let message: HostControl;
    try { message = JSON.parse(raw) as HostControl; } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.t === "watch") return this.viewers?.publish(message);
    if (message.t === "kick" && Number.isInteger(message.conn) && typeof message.reason === "string") {
      const target = this.connections.get(message.conn);
      const reason = message.reason.slice(0, 200) || "Removed by the host";
      if (!target) return;
      const { code, fatal } = kickDisposition(message);
      if (fatal) refuse(target.socket, reason, code);
      else target.socket.close(code, closeReason(reason));
    }
  }
}

export class RelayServer {
  private httpServer: Server | undefined;
  private webSocketServer: WebSocketServer | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private readonly rooms = new Map<string, PipeRoom>();
  private readonly alive = new WeakSet<WebSocket>();
  private readonly startedAt = Date.now();
  private readonly maxRooms: number;
  private readonly maxRoomsPerIp: number;
  private readonly maxParticipantsPerRoom: number;
  private readonly authenticationTimeoutMs: number;
  private readonly hostResumeWindowMs: number;
  private readonly trustProxy: TrustProxy;
  private readonly loggedClientIpNotes = new Set<NonNullable<ClientIp["note"]>>();
  private readonly log: RelayLogger;

  constructor(private readonly options: RelayServerOptions = {}) {
    this.maxRooms = options.maxRooms ?? relayDefaults.maxRooms;
    this.maxRoomsPerIp = options.maxRoomsPerIp ?? relayDefaults.maxRoomsPerIp;
    this.maxParticipantsPerRoom = Math.max(1, options.maxParticipantsPerRoom ?? relayDefaults.maxParticipantsPerRoom);
    this.authenticationTimeoutMs = options.authenticationTimeoutMs ?? 5_000;
    this.hostResumeWindowMs = options.hostResumeWindowMs ?? relayDefaults.hostResumeWindowMs;
    this.trustProxy = options.trustProxy ?? { kind: "legacy" };
    this.log = options.logger ?? defaultLogger;
  }

  async listen(options: { host: string; port: number }): Promise<{ host: string; port: number }> {
    if (this.httpServer) throw new Error("Relay server is already listening");
    const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: maxPipeFrameBytes, perMessageDeflate: false });
    const httpServer = createServer((request, response) => {
      const assets = this.options.viewerAssets;
      const asset = assets && request.method === "GET" && viewerAsset(assets, request.url);
      if (asset) {
        response.writeHead(200, {
          "Content-Type": asset.type + "; charset=utf-8",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        response.end(asset.body);
        return;
      }
      if (request.method === "GET" && request.url?.startsWith("/v3/watch/")) {
        const url = new URL(request.url, "http://relay.invalid");
        const route = watchRoute(url.pathname);
        const feed = route && this.rooms.get(route.code)?.viewers?.read(route.id, url.searchParams.get("after"));
        response.writeHead(feed?.status ?? 404, watchHeaders);
        response.end(feed?.body);
        return;
      }
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          ok: true,
          rooms: this.rooms.size,
          connections: [...this.rooms.values()].reduce((sum, room) => sum + room.connectionCount, 0),
          uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1_000),
        }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Not found" }));
    });
    this.webSocketServer = webSocketServer;
    this.httpServer = httpServer;

    // Nothing a request carries may throw out of this listener and take the relay down; a failure ends only its socket.
    httpServer.on("upgrade", (request, socket, head) => {
      try { this.upgrade(webSocketServer, request, socket, head); } catch (error) {
        this.log("error", "relay.handler_error", { error: error instanceof Error ? error.message : String(error) });
        socket.destroy();
      }
    });

    try {
      await new Promise<void>((resolve, rejectListen) => {
        httpServer.once("error", rejectListen);
        httpServer.listen(options.port, options.host, resolve);
      });
    } catch (error) {
      this.httpServer = undefined;
      this.webSocketServer = undefined;
      httpServer.close();
      webSocketServer.close();
      throw error;
    }
    const address = httpServer.address() as AddressInfo;
    this.log("info", "relay.listening", { host: options.host, port: address.port, maxRooms: this.maxRooms, maxRoomsPerIp: this.maxRoomsPerIp, maxParticipantsPerRoom: this.maxParticipantsPerRoom, trustProxy: describeTrustProxy(this.trustProxy) });
    // Ping every 25 seconds; a socket that missed the previous ping is dead, so drop it and let the host resume.
    this.heartbeatTimer = setInterval(() => {
      for (const socket of webSocketServer.clients) {
        if (!this.alive.has(socket)) { socket.terminate(); continue; }
        this.alive.delete(socket);
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }
    }, 25_000);
    this.heartbeatTimer.unref();
    return { host: options.host, port: address.port };
  }

  async close(): Promise<void> {
    this.log("info", "relay.stopping", { rooms: this.rooms.size, connections: this.webSocketServer?.clients.size ?? 0 });
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    for (const room of [...this.rooms.values()]) room.close("The relay is restarting"); // FROZEN: matched by deployed clients
    this.rooms.clear();
    const webSocketServer = this.webSocketServer;
    const httpServer = this.httpServer;
    this.webSocketServer = undefined;
    this.httpServer = undefined;
    if (webSocketServer) {
      for (const socket of webSocketServer.clients) {
        socket.close(1001, "Relay shutting down");
        setTimeout(() => socket.terminate(), 250).unref();
      }
      webSocketServer.close();
    }
    if (httpServer) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    this.log("info", "relay.stopped", {});
  }

  private upgrade(webSocketServer: WebSocketServer, request: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    // A request-target URL cannot parse (`//[`, say) names no route.
    try { url = new URL(request.url ?? "/", "http://relay.invalid"); } catch { this.rejectUpgrade(socket); return; }
    const pathname = url.pathname;
    const roomCode = roomCodeFromPath(pathname);
    const legacy = pathname === "/host" || /^\/rooms\/[^/]+$/.test(pathname);
    if (pathname !== "/v3/host" && !roomCode && !legacy) { this.rejectUpgrade(socket); return; }
    // Browsers send Origin on every WebSocket upgrade; MultiCode's clients (Node `ws`) never do. Refusing it keeps
    // a web page from creating rooms that count against its visitor's network.
    if (request.headers.origin !== undefined) { this.rejectUpgrade(socket, "403 Forbidden"); return; }
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      this.alive.add(webSocket);
      webSocket.on("pong", () => this.alive.add(webSocket));
      if (legacy) this.refuseOutdatedClient(webSocket);
      else if (roomCode) this.acceptParticipant(webSocket, roomCode);
      else this.acceptHost(webSocket, networkKey(this.clientIp(request).ip), url.searchParams.has("room"));
    });
  }

  /** The address a host's rooms count against; each kind of doubtful address is logged once per relay, never the address itself. */
  private clientIp(request: IncomingMessage): ClientIp {
    const resolved = resolveClientIp(request.headers, request.socket.remoteAddress, this.trustProxy);
    if (resolved.note && !this.loggedClientIpNotes.has(resolved.note)) {
      this.loggedClientIpNotes.add(resolved.note);
      if (resolved.note === "untrusted-header") this.log("warn", "relay.client_ip_from_client_header", { hint: "set MULTICODE_TRUST_PROXY; see README" });
      else if (resolved.note === "missing-hop") this.log("warn", "relay.forwarded_for_shorter_than_trusted_hops", { trustProxy: describeTrustProxy(this.trustProxy) });
      else this.log("warn", "relay.forwarding_header_invalid", { trustProxy: describeTrustProxy(this.trustProxy) });
    }
    return resolved;
  }

  /** `resumeOnly`: the connection named a room to resume, so it may not create one. */
  private acceptHost(socket: WebSocket, ownerIp: string, resumeOnly: boolean): void {
    const timer = setTimeout(() => refuse(socket, "Room setup timed out", closeCode.setupTimeout), this.authenticationTimeoutMs);
    socket.once("close", () => clearTimeout(timer));
    socket.once("message", (data, isBinary) => {
      clearTimeout(timer);
      // ws still delivers messages while the socket closes: a hello after the timeout must not create a room.
      if (socket.readyState !== WebSocket.OPEN) return;
      try { this.hostHello(socket, ownerIp, resumeOnly, data, isBinary); } catch (error) {
        this.log("error", "relay.handler_error", { error: error instanceof Error ? error.message : String(error) });
        try { socket.terminate(); } catch { /* already gone */ }
      }
    });
  }

  private hostHello(socket: WebSocket, ownerIp: string, resumeOnly: boolean, data: WebSocket.RawData, isBinary: boolean): void {
    let message: HostControl;
    try { message = JSON.parse(isBinary ? "" : data.toString()) as HostControl; } catch { refuse(socket, "Expected a room create or resume request", closeCode.badSetup); return; }
    if (!message || typeof message !== "object") { refuse(socket, "Expected a room create or resume request", closeCode.badSetup); return; }
    if (message.t === "resume") {
      const code = canonicalRoomCode(String(message.code ?? ""));
      const room = code ? this.rooms.get(code) : undefined;
      if (!room || typeof message.resumeToken !== "string" || !secretMatches(room.resumeToken, message.resumeToken)) {
        this.log("warn", "room.resume_rejected", { room: code });
        refuse(socket, "This room has closed or the resume credentials are invalid", closeCode.notFound);
        return;
      }
      // Ending frees a slot rather than taking one, so it needs none on the network asking.
      if (message.end === true) {
        room.close("The host ended the room", closeCode.ended);
        refuse(socket, "The host ended the room", closeCode.ended);
        return;
      }
      // The room moves to the network now hosting it, so it cannot be held from one network while it counts against another.
      if (room.ownerIp !== ownerIp) {
        if (this.roomsOwnedBy(ownerIp) >= this.maxRoomsPerIp) {
          refuse(socket, `This network already has ${this.maxRoomsPerIp} open rooms`, closeCode.busy);
          return;
        }
        room.ownerIp = ownerIp;
      }
      room.resume(socket);
      return;
    }
    if (message.t !== "create") { refuse(socket, "Expected a room create or resume request", closeCode.badSetup); return; }
    if (resumeOnly) { refuse(socket, "Could not create the room; try again", closeCode.busy); return; }
    if (this.rooms.size >= this.maxRooms) { refuse(socket, "The relay has reached its room limit; try again later", closeCode.busy); return; }
    if (this.roomsOwnedBy(ownerIp) >= this.maxRoomsPerIp) {
      refuse(socket, `This network already has ${this.maxRoomsPerIp} open rooms`, closeCode.busy);
      return;
    }
    let code = generateRoomCode();
    while (this.rooms.has(code)) code = generateRoomCode();
    const room = new PipeRoom(code, randomBytes(32).toString("base64url"), ownerIp, socket, !!this.options.viewerAssets, this.maxParticipantsPerRoom, this.hostResumeWindowMs, (reason) => {
      this.rooms.delete(code);
      this.log("info", "room.closed", { room: code, reason, rooms: this.rooms.size });
    }, this.log);
    this.rooms.set(code, room);
    control(socket, { t: "created", ...(room.viewers ? { watch: 1 } : {}), code, resumeToken: room.resumeToken });
    this.log("info", "room.created", { room: code, rooms: this.rooms.size });
  }

  private roomsOwnedBy(ownerIp: string): number {
    return [...this.rooms.values()].filter((room) => room.ownerIp === ownerIp).length;
  }

  private acceptParticipant(socket: WebSocket, code: string): void {
    const room = this.rooms.get(code);
    if (!room) {
      this.log("warn", "participant.room_not_found", { room: code });
      refuse(socket, "Room not found. It may have ended; ask the host for a new invite.", closeCode.notFound); // FROZEN: matched by deployed clients
      return;
    }
    room.addParticipant(socket);
  }

  /** Clients from before the pipe protocol expect a JSON `room.error`; give them one they can show. */
  private refuseOutdatedClient(socket: WebSocket): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "room.error", message: relayOutdatedMessage, fatal: true }));
    socket.close(closeCode.outdated, "Update MultiCode"); // FROZEN: matched by deployed clients
  }

  private rejectUpgrade(socket: Duplex, status = "404 Not Found"): void {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}
