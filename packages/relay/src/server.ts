import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { totalmem } from "node:os";
import type { Duplex } from "node:stream";
import {
  admitParticipantFrame,
  canonicalRoomCode,
  closeCode,
  closeReason,
  decodePipeData,
  encodePipeData,
  findPlace,
  generateRoomCode,
  idleLimitReached,
  issueToken,
  keepToken,
  maxPipeFrameBytes,
  messageBytes,
  nextStage,
  outdatedClientRefusal,
  parseHostHello,
  parseHostRequest,
  pipeOp,
  relayRoute,
  relayText,
  resumeProofHeader,
  resumeProofText,
  resumeTokens,
  type ParticipantBuckets,
  type ParticipantControl,
  type Place,
  type RelayControl,
  type ResumeTokens,
} from "@multicode/protocol";
import WebSocket, { type ServerOptions, WebSocketServer } from "ws";
import { ViewerFeed, watchHeaders, watchRoute } from "@multicode/protocol/viewer";
import { KeyedBuckets, TokenBucket, networkGroup, networkGroupShare, networkKey, relayDefaults, relayLimits, roomJoinLimit } from "@multicode/protocol/limits";
import { describeTrustProxy, resolveClientIp, type ClientIp, type TrustProxy } from "./client-ip.js";
import { BacklogBound, deliver, control as sendControl, refuse, turnAway } from "./sockets.js";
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
  /** Rooms per IPv4 address or IPv6 /64; an IPv6 /48 may have `networkGroupShare` times as many. */
  maxRoomsPerIp?: number;
  /** Connections per room, not counting the host. */
  maxParticipantsPerRoom?: number;
  authenticationTimeoutMs?: number;
  /** How long a room survives its host dropping before it closes; the default is long enough to close a laptop lid or change networks. */
  hostResumeWindowMs?: number;
  /** How to find a client's address for the per-network limits; the default, `none`, uses the connection's own. */
  trustProxy?: TrustProxy;
  /** The most held in memory for all connections together (see `BacklogBound`); by default a quarter of the machine's or container's memory, from 64 MiB to 1 GiB. */
  maxBufferedBytes?: number;
  heartbeatIntervalMs?: number;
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

function secretMatches(expected: string, received: string): boolean {
  return timingSafeEqual(createHash("sha256").update(expected).digest(), createHash("sha256").update(received).digest());
}

const mib = 1024 * 1024;

function defaultMaxBufferedBytes(): number {
  // 0, or more than the machine has, when nothing constrains the process.
  const memory = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  return Math.max(64 * mib, Math.min(1024 * mib, Math.floor(memory / 4)));
}

/** How long a room's host must have been away, with nobody connected, before a full relay gives its slot to a new room. */
const abandonedAfterMs = 60_000;

/** How many of a room's connections may be let in, past the limit on ones without a place, for showing that they hold the room. Its host needs one at a time. */
const maxProvenIdle = 8;

/** One participant socket on a room, with its place and its rate limits. */
interface Connection extends Place, ParticipantBuckets {
  conn: number;
  socket: WebSocket;
}

class PipeRoom {
  readonly viewers: ViewerFeed | undefined;
  private readonly connections = new Map<number, Connection>();
  private readonly joins = new KeyedBuckets(roomJoinLimit);
  private readonly tokens: ResumeTokens;
  private nextConnection = 1;
  private hostSocket: WebSocket | undefined;
  /** Earlier host sockets still closing. */
  private readonly formerHosts = new Set<WebSocket>();
  private hostAwayTimer: ReturnType<typeof setTimeout> | undefined;
  private hostAwayUntil = 0;
  private readonly hostFrames = new TokenBucket(relayLimits.hostFrames);
  private readonly hostBytes = new TokenBucket(relayLimits.hostBytes);
  private readonly hostTextBytes = new TokenBucket(relayLimits.hostTextBytes);
  private closed = false;

  constructor(
    readonly code: string,
    resumeToken: string,
    /** The network key of the host's latest connection; its rooms count against that network. */
    public ownerIp: string,
    hostSocket: WebSocket,
    enableViewers: boolean,
    private readonly maxConnections: number,
    private readonly hostResumeWindowMs: number,
    private readonly onClosed: (reason: string) => void,
    private readonly log: RelayLogger,
    private readonly backlogs: BacklogBound,
    /** Told when a connection gets the room's host or participant place, and when it loses it but may still be closing. */
    private readonly holdsPlace: (socket: WebSocket, holds: boolean) => void,
  ) {
    this.tokens = { resumeToken };
    if (enableViewers) this.viewers = new ViewerFeed();
    this.attachHost(hostSocket);
  }

  get connectionCount(): number { return this.connections.size; }

  /** Since when the room has had no host and nobody else connected. */
  get abandonedAt(): number | undefined {
    return this.hostSocket || this.connections.size ? undefined : this.hostAwayUntil - this.hostResumeWindowMs;
  }

  /** Whether `token` resumes this room; one it was issued is then the only one that does. */
  accepts(token: string): boolean {
    const known = resumeTokens(this.tokens).find((candidate) => secretMatches(candidate, token));
    if (known === undefined) return false;
    keepToken(this.tokens, known);
    return true;
  }

  /** Whether `proof`, from `resumeProofHeader`, shows that its sender holds a token of this room. */
  proves(proof: string): boolean {
    return resumeTokens(this.tokens).some((token) => secretMatches(createHash("sha256").update(resumeProofText(token)).digest("hex"), proof));
  }

  /** `rotate`: give the host a new resume token; see `issueToken`. */
  resume(socket: WebSocket, rotate: boolean): void {
    if (this.hostSocket && this.hostSocket.readyState === WebSocket.OPEN) this.hostSocket.close(closeCode.hostReplaced, relayText.hostReplaced);
    const resumeToken = rotate ? randomBytes(32).toString("base64url") : undefined;
    if (resumeToken) issueToken(this.tokens, resumeToken);
    this.attachHost(socket);
    this.control(socket, { t: "resumed", ...(this.viewers ? { watch: 1 } : {}), code: this.code, conns: [...this.connections.keys()], ...(resumeToken ? { resumeToken } : {}) });
    for (const connection of this.connections.values()) this.control(connection.socket, { t: "host", status: "back" });
    this.log("info", "room.host_resumed", { room: this.code, connections: this.connections.size });
  }

  /** `network`: the client's network key. */
  addParticipant(socket: WebSocket, network: string): void {
    if (this.closed) { refuse(socket, "Room is closed", closeCode.notFound); return; }
    const now = Date.now();
    if (!this.joins.take(networkGroup(network)).allowed) { turnAway(socket, { code: closeCode.busy, reason: relayText.placesBusy, fatal: false }); return; }
    const place = findPlace([...this.connections.values()], { network, limit: this.maxConnections, hostPresent: this.hostSocket?.readyState === WebSocket.OPEN, now });
    if (!place.ok) { turnAway(socket, place); return; }
    if (place.displaces) this.release(place.displaces, { code: closeCode.busy, reason: relayText.placesBusy, fatal: false });
    const conn = this.nextConnection++;
    const connection: Connection = {
      conn,
      socket,
      network,
      joinedAt: now,
      stage: "new",
      frames: new TokenBucket(relayLimits.participantFrames),
      bytes: new TokenBucket(relayLimits.participantBytes),
    };
    this.connections.set(conn, connection);
    this.holdsPlace(socket, true);
    socket.on("message", (data, isBinary) => this.guarded(() => {
      // ws still delivers what a participant sends while the relay closes on it.
      if (socket.readyState !== WebSocket.OPEN) return;
      const payload = messageBytes(data);
      const verdict = admitParticipantFrame(isBinary, payload.byteLength, connection, connection.stage);
      if (!verdict.ok) {
        if (verdict.code === closeCode.rateLimited) this.log("warn", "connection.rate_limited", { room: this.code });
        this.dropConnection(connection, verdict);
        return;
      }
      if (!this.hostSocket || this.hostSocket.readyState !== WebSocket.OPEN) {
        this.control(socket, { t: "error", message: relayText.hostReconnecting });
        return;
      }
      connection.stage = nextStage(connection.stage, "participant");
      this.deliver(this.hostSocket, encodePipeData(pipeOp.direct, conn, payload));
    }));
    socket.once("close", () => this.forget(connection));
    if (!this.hostSocket) this.control(socket, { t: "host", status: "away", waitMs: Math.max(0, this.hostAwayUntil - Date.now()) });
    else this.control(this.hostSocket, { t: "open", conn });
  }

  /** Close a participant's connection. One the host admitted, if it has a backlog, keeps its place until that is gone with it, within seconds; the place of any other is free at once. */
  private dropConnection(connection: Connection, verdict: { code: number; reason: string; fatal: boolean }): void {
    if (connection.stage === "admitted" && connection.socket.bufferedAmount > 0) turnAway(connection.socket, verdict);
    else this.release(connection, verdict);
  }

  private release(connection: Connection, verdict: { code: number; reason: string; fatal: boolean }): void {
    turnAway(connection.socket, verdict);
    this.forget(connection);
    this.holdsPlace(connection.socket, false);
  }

  private forget(connection: Connection): void {
    if (this.connections.get(connection.conn) !== connection) return;
    this.connections.delete(connection.conn);
    if (this.hostSocket) this.control(this.hostSocket, { t: "close", conn: connection.conn });
  }

  private deliver(socket: WebSocket, data: Uint8Array | string): void {
    deliver(socket, data);
    this.backlogs.sent(socket, networkGroup(this.ownerIp), data.length);
  }

  private control(socket: WebSocket, message: RelayControl | ParticipantControl): void {
    this.deliver(socket, JSON.stringify(message));
  }

  /**
   * End the room. Participants always get `ended`; the host socket gets `code`, so on a relay
   * shutdown (1001) it tries to resume, finds no room (4004) and reports it lost.
   */
  close(reason: string, code = 1001): void {
    if (this.closed) return;
    this.closed = true;
    if (this.hostAwayTimer) clearTimeout(this.hostAwayTimer);
    for (const connection of this.connections.values()) {
      refuse(connection.socket, reason, closeCode.ended);
      this.holdsPlace(connection.socket, false);
    }
    this.connections.clear();
    if (this.hostSocket?.readyState === WebSocket.OPEN) this.hostSocket.close(code, closeReason(reason));
    if (this.hostSocket) this.retireHost(this.hostSocket);
    this.onClosed(reason);
  }

  private attachHost(socket: WebSocket): void {
    if (this.hostAwayTimer) clearTimeout(this.hostAwayTimer);
    this.hostAwayTimer = undefined;
    this.viewers?.clear();
    if (this.hostSocket) this.retireHost(this.hostSocket);
    this.hostSocket = socket;
    this.holdsPlace(socket, true);
    socket.on("message", (data, isBinary) => this.guarded(() => {
      // ws still delivers what a host sends while the relay closes on it.
      if (this.hostSocket !== socket || socket.readyState !== WebSocket.OPEN) return;
      const payload = messageBytes(data);
      if (!this.hostFrames.take().allowed || !(isBinary ? this.hostBytes : this.hostTextBytes).take(Math.max(1, payload.byteLength)).allowed) {
        this.log("warn", "host.rate_limited", { room: this.code });
        socket.close(closeCode.rateLimited, relayText.rateLimited);
        return;
      }
      if (isBinary) this.forwardFromHost(payload);
      else this.receiveHostControl(data.toString());
    }));
    const disconnected = (code?: number) => {
      if (this.hostSocket !== socket || this.closed) return;
      this.viewers?.clear();
      this.hostSocket = undefined;
      if (code === 1000) { this.close(relayText.hostEnded, 1000); return; }
      this.log("warn", "room.host_disconnected", { room: this.code, code, resumeWindowMs: this.hostResumeWindowMs });
      this.hostAwayUntil = Date.now() + this.hostResumeWindowMs;
      for (const connection of this.connections.values()) this.control(connection.socket, { t: "host", status: "away", waitMs: this.hostResumeWindowMs });
      this.hostAwayTimer = setTimeout(() => this.close(relayText.hostGone), this.hostResumeWindowMs);
      this.hostAwayTimer.unref();
    };
    socket.once("close", disconnected);
  }

  /**
   * `socket` no longer hosts the room, but may still be closing, with a backlog. The one it follows, if that too still
   * holds a backlog, has had its chance to read why: drop it, so a host that keeps resuming and stalling leaves one.
   */
  private retireHost(socket: WebSocket): void {
    for (const former of this.formerHosts) if (former.bufferedAmount > 0) former.terminate();
    if (socket.readyState === WebSocket.CLOSED) return;
    this.holdsPlace(socket, false);
    this.formerHosts.add(socket);
    socket.once("close", () => this.formerHosts.delete(socket));
  }

  /** Run a socket listener's work so nothing a host or participant sends can throw out of it and take the relay down. */
  private guarded(work: () => void): void {
    try { work(); } catch (error) {
      this.log("error", "relay.handler_error", { room: this.code, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private forwardFromHost(frame: Uint8Array): void {
    let decoded: ReturnType<typeof decodePipeData>;
    try { decoded = decodePipeData(frame); } catch { this.control(this.hostSocket as WebSocket, { t: "error", message: relayText.invalidFrame }); return; }
    if (decoded.op === pipeOp.broadcast) {
      // Participants skip what was broadcast before the host admitted them, so nobody else is sent it.
      for (const connection of this.connections.values()) if (connection.stage === "admitted") this.deliver(connection.socket, decoded.payload);
      return;
    }
    const target = this.connections.get(decoded.conn);
    if (!target) return;
    target.stage = nextStage(target.stage, "host");
    this.deliver(target.socket, decoded.payload);
  }

  private receiveHostControl(raw: string): void {
    const request = parseHostRequest(raw);
    if (request?.t === "watch") return this.viewers?.publish(request);
    if (request?.t === "token-saved") { keepToken(this.tokens, request.resumeToken); return; }
    const target = request && this.connections.get(request.conn);
    if (target) this.dropConnection(target, request);
  }
}

export class RelayServer {
  private httpServer: Server | undefined;
  private webSocketServer: WebSocketServer | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private readonly rooms = new Map<string, PipeRoom>();
  /** What each socket's last ping carried, until it is answered. Random, so an answer shows the ping was read. */
  private readonly unanswered = new WeakMap<WebSocket, string>();
  /** Each connection's wider network, and the room it showed on arrival that it holds. */
  private readonly origins = new WeakMap<WebSocket, { group: string; proven?: PipeRoom }>();
  /** Connections that hold no place in a room: a host's before its hello, and refused, dropped or replaced ones still closing. */
  private readonly idle = new Set<WebSocket>();
  private readonly startedAt = Date.now();
  private readonly maxRooms: number;
  private readonly maxRoomsPerIp: number;
  private readonly maxParticipantsPerRoom: number;
  private readonly authenticationTimeoutMs: number;
  private readonly hostResumeWindowMs: number;
  private readonly trustProxy: TrustProxy;
  private readonly backlogs: BacklogBound;
  private readonly loggedClientIpNotes = new Set<NonNullable<ClientIp["note"]>>();
  private readonly log: RelayLogger;

  constructor(private readonly options: RelayServerOptions = {}) {
    this.maxRooms = options.maxRooms ?? relayDefaults.maxRooms;
    this.maxRoomsPerIp = options.maxRoomsPerIp ?? relayDefaults.maxRoomsPerIp;
    this.maxParticipantsPerRoom = Math.max(1, options.maxParticipantsPerRoom ?? relayDefaults.maxParticipantsPerRoom);
    this.authenticationTimeoutMs = options.authenticationTimeoutMs ?? 5_000;
    this.hostResumeWindowMs = options.hostResumeWindowMs ?? relayDefaults.hostResumeWindowMs;
    this.trustProxy = options.trustProxy ?? { kind: "none" };
    this.log = options.logger ?? defaultLogger;
    this.backlogs = new BacklogBound(options.maxBufferedBytes ?? defaultMaxBufferedBytes(), (heldBytes) => this.log("warn", "relay.backlog_limit", { heldBytes }));
  }

  async listen(options: { host: string; port: number }): Promise<{ host: string; port: number }> {
    if (this.httpServer) throw new Error("Relay server is already listening");
    // ws drops a client with this many pongs waiting (its default), so pinging without reading can't fill the relay's memory.
    const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: maxPipeFrameBytes, perMessageDeflate: false, maxPendingAutoPongs: 60 } as ServerOptions);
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
        const feed = route && this.rooms.get(route.code)?.viewers?.read(route.id, url.searchParams.get("after"), networkGroup(this.networkOf(request)));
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
        if (this.unanswered.has(socket)) { socket.terminate(); continue; }
        const nonce = randomBytes(8).toString("hex");
        this.unanswered.set(socket, nonce);
        if (socket.readyState === WebSocket.OPEN) socket.ping(nonce);
      }
    }, this.options.heartbeatIntervalMs ?? 25_000);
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
    const route = relayRoute(url.pathname);
    if (!route) { this.rejectUpgrade(socket); return; }
    // Browsers send Origin on every WebSocket upgrade; MultiCode's clients (Node `ws`) never do. Refusing it keeps
    // a web page from creating rooms that count against its visitor's network.
    if (request.headers.origin !== undefined) { this.rejectUpgrade(socket, "403 Forbidden"); return; }
    const network = this.networkOf(request);
    const group = networkGroup(network);
    const proven = route.kind === "host" ? this.provenRoom(url, request) : undefined;
    const idle = [...this.idle].map((other) => this.origins.get(other));
    // A room's own host is let in past the others, so nobody on its network can keep it out.
    const refused = proven && idle.filter((other) => other?.proven === proven).length < maxProvenIdle ? false
      : idleLimitReached(idle.length, idle.filter((other) => other?.group === group).length);
    if (refused) { this.rejectUpgrade(socket, "503 Service Unavailable"); return; }
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      this.origins.set(webSocket, { group, ...(proven ? { proven } : {}) });
      this.idle.add(webSocket);
      webSocket.once("close", () => this.idle.delete(webSocket));
      // ws reports a malformed frame as an error, which unheard ends the process, and every room with it. It then closes
      // the socket itself, but keeps it, and what is queued for it, until the client answers or half a minute has passed.
      webSocket.on("error", () => webSocket.terminate());
      webSocket.on("pong", (data) => { if (data.toString() === this.unanswered.get(webSocket)) this.unanswered.delete(webSocket); });
      if (route.kind === "outdated") this.refuseOutdatedClient(webSocket);
      else if (route.kind === "participant") this.acceptParticipant(webSocket, route.code, network);
      else this.acceptHost(webSocket, network, url.searchParams.has("room"));
    });
  }

  /** The room a host's connection asks to resume, if its request shows that it holds it. */
  private provenRoom(url: URL, request: IncomingMessage): PipeRoom | undefined {
    const proof = request.headers[resumeProofHeader];
    const code = canonicalRoomCode(url.searchParams.get("room") ?? "");
    const room = code ? this.rooms.get(code) : undefined;
    return room && typeof proof === "string" && room.proves(proof) ? room : undefined;
  }

  /** The network a client counts against; each kind of doubtful address is logged once per relay, never the address itself. */
  private networkOf(request: IncomingMessage): string {
    const resolved = resolveClientIp(request.headers, request.socket.remoteAddress, this.trustProxy);
    if (resolved.note && !this.loggedClientIpNotes.has(resolved.note)) {
      this.loggedClientIpNotes.add(resolved.note);
      if (resolved.note === "untrusted-header") this.log("warn", "relay.client_ip_from_client_header", { hint: "set MULTICODE_TRUST_PROXY; see docs/self-hosting.md" });
      else if (resolved.note === "ignored-header") this.log("warn", "relay.forwarding_header_ignored", { hint: "is this relay behind a proxy? Set MULTICODE_TRUST_PROXY (1 for nginx, Caddy or Traefik; cloudflare for a Cloudflare Tunnel), or everyone who comes through it counts as one network and shares its room limit; see docs/self-hosting.md" });
      else if (resolved.note === "missing-hop") this.log("warn", "relay.forwarded_for_shorter_than_trusted_hops", { trustProxy: describeTrustProxy(this.trustProxy) });
      else this.log("warn", "relay.forwarding_header_invalid", { trustProxy: describeTrustProxy(this.trustProxy) });
    }
    return networkKey(resolved.ip);
  }

  /** `resumeOnly`: the connection named a room to resume, so it may not create one. */
  private acceptHost(socket: WebSocket, ownerIp: string, resumeOnly: boolean): void {
    const timer = setTimeout(() => this.refuse(socket, relayText.setupTimedOut, closeCode.setupTimeout), this.authenticationTimeoutMs);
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
    const message = parseHostHello(isBinary ? undefined : data.toString());
    if (!message) { this.refuse(socket, relayText.badSetup, closeCode.badSetup); return; }
    if (message.t === "resume") {
      const code = canonicalRoomCode(String(message.code ?? ""));
      const room = code ? this.rooms.get(code) : undefined;
      if (!room || typeof message.resumeToken !== "string" || !room.accepts(message.resumeToken)) {
        this.log("warn", "room.resume_rejected", { room: code });
        this.refuse(socket, relayText.resumeRefused, closeCode.notFound);
        return;
      }
      // Ending frees a slot rather than taking one, so it needs none on the network asking.
      if (message.end === true) {
        room.close(relayText.hostEnded, closeCode.ended);
        this.refuse(socket, relayText.hostEnded, closeCode.ended);
        return;
      }
      // The room moves to the network now hosting it, so it cannot be held from one network while it counts against another.
      if (room.ownerIp !== ownerIp) {
        const full = this.networkLimitReached(ownerIp, room);
        if (full) { this.refuse(socket, relayText.networkFull(full), closeCode.busy); return; }
        room.ownerIp = ownerIp;
      }
      room.resume(socket, message.rotate === true);
      return;
    }
    if (resumeOnly) { this.refuse(socket, relayText.createRefused, closeCode.busy); return; }
    const full = this.networkLimitReached(ownerIp);
    if (full) { this.refuse(socket, relayText.networkFull(full), closeCode.busy); return; }
    // Asked first: a room is closed only for one that then opens.
    const reserved = this.lastRoomsReserved(ownerIp);
    if (!reserved && this.rooms.size >= this.maxRooms) this.abandonedRoom()?.close(relayText.hostGone);
    if (reserved || this.rooms.size >= this.maxRooms) { this.refuse(socket, "The relay has reached its room limit; try again later", closeCode.busy); return; }
    let code = generateRoomCode();
    while (this.rooms.has(code)) code = generateRoomCode();
    const resumeToken = randomBytes(32).toString("base64url");
    const room = new PipeRoom(code, resumeToken, ownerIp, socket, !!this.options.viewerAssets, this.maxParticipantsPerRoom, this.hostResumeWindowMs, (reason) => {
      this.rooms.delete(code);
      this.log("info", "room.closed", { room: code, reason, rooms: this.rooms.size });
    }, this.log, this.backlogs, (placed, holds) => {
      if (holds) this.idle.delete(placed);
      else if (placed.readyState !== WebSocket.CLOSED) this.idle.add(placed);
    });
    this.rooms.set(code, room);
    sendControl(socket, { t: "created", ...(room.viewers ? { watch: 1 } : {}), code, resumeToken });
    this.log("info", "room.created", { room: code, rooms: this.rooms.size });
  }

  /** The limit that keeps `network` from hosting another room, its own or its wider network's, if one does. `moving`: a room it is taking over. */
  private networkLimitReached(network: string, moving?: PipeRoom): number | undefined {
    const owners = [...this.rooms.values()].filter((room) => room !== moving).map((room) => room.ownerIp);
    if (owners.filter((owner) => owner === network).length >= this.maxRoomsPerIp) return this.maxRoomsPerIp;
    const group = networkGroup(network);
    const groupLimit = this.maxRoomsPerIp * networkGroupShare;
    return group !== network && owners.filter((owner) => networkGroup(owner) === group).length >= groupLimit ? groupLimit : undefined;
  }

  /**
   * Whether the few rooms left are kept from `network`, which has one: a relay's last quarter goes to networks without, so
   * a handful of them can't take it all. Not on a relay set to let one network have them all.
   */
  private lastRoomsReserved(network: string): boolean {
    if (this.maxRoomsPerIp >= this.maxRooms || this.rooms.size < this.maxRooms - Math.floor(this.maxRooms / 4)) return false;
    return [...this.rooms.values()].some((room) => networkGroup(room.ownerIp) === networkGroup(network));
  }

  /** The room a full relay can best do without: hostless and empty for a while, the longest of the network that left the most of them. */
  private abandonedRoom(): PipeRoom | undefined {
    const byNetwork = new Map<string, Array<{ room: PipeRoom; at: number }>>();
    for (const room of this.rooms.values()) {
      const at = room.abandonedAt;
      if (at === undefined || Date.now() - at < abandonedAfterMs) continue;
      const group = networkGroup(room.ownerIp);
      byNetwork.set(group, [...(byNetwork.get(group) ?? []), { room, at }]);
    }
    const most = [...byNetwork.values()].reduce<Array<{ room: PipeRoom; at: number }>>((a, b) => (b.length > a.length ? b : a), []);
    return most.reduce<{ room: PipeRoom; at: number } | undefined>((oldest, next) => (!oldest || next.at < oldest.at ? next : oldest), undefined)?.room;
  }

  private acceptParticipant(socket: WebSocket, code: string, network: string): void {
    const room = this.rooms.get(code);
    if (!room) {
      this.log("warn", "participant.room_not_found", { room: code });
      this.refuse(socket, relayText.roomNotFound, closeCode.notFound);
      return;
    }
    room.addParticipant(socket, network);
  }

  private refuse(socket: WebSocket, reason: string, code: number): void { turnAway(socket, { code, reason, fatal: true }); }

  /** Clients from before the pipe protocol expect a JSON `room.error`; give them one they can show. */
  private refuseOutdatedClient(socket: WebSocket): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(outdatedClientRefusal.message);
    socket.close(outdatedClientRefusal.code, outdatedClientRefusal.reason);
  }

  private rejectUpgrade(socket: Duplex, status = "404 Not Found"): void {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}
