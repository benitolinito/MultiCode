import { DurableObject } from "cloudflare:workers";
import {
  canonicalRoomCode,
  closeCode,
  closeReason,
  decodePipeData,
  encodePipeData,
  kickDisposition,
  maxPipeFrameBytes,
  maxSealedPayloadBytes,
  pipeOp,
  pipeProtocolVersion,
  relayOutdatedMessage,
  roomCodeFromPath,
  type HostControl,
  type ParticipantControl,
  type RelayControl,
} from "@multicode/protocol/pipe";

/**
 * The MultiCode relay on Cloudflare Workers.
 *
 * It behaves like the Node relay in `packages/relay` and passes the same
 * tests: it creates rooms, connects participants to the host, and forwards
 * end-to-end encrypted frames it cannot read. Each room is one Durable
 * Object, so rooms are isolated from each other and cost nothing while
 * their connections are quiet (the WebSocket Hibernation API). The website
 * is published separately, on GitHub Pages.
 */

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  NETWORKS: DurableObjectNamespace<Network>;
  MAX_ROOMS_PER_IP?: string;
  MAX_PARTICIPANTS_PER_ROOM?: string;
  HOST_RESUME_WINDOW_MS?: string;
  WEBSITE_URL?: string;
  /** The deployed commit, set by scripts/deploy-relay.mjs (`--var RELAY_BUILD:<sha>`) and reported on /health. */
  RELAY_BUILD?: string;
}

const roomCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const setupTimeoutMs = 5_000;
// Set by the Worker for the room it routes to; a client cannot reach a Durable Object directly.
const routeHeader = "x-multicode-route";

// The Workers runtime only accepts 1000 and 3000–4999 as close codes; every code in `closeCode` is in that range.

interface Route {
  role: "host" | "participant";
  code: string;
  ip: string;
  /** For hosts: whether this connection may create the room, or only resume it. */
  intent?: "create" | "resume";
}

function numberVar(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function generateRoomCode(): string {
  // 32 symbols divide 256 evenly, so every symbol is equally likely.
  const raw = [...crypto.getRandomValues(new Uint8Array(10))].map((value) => roomCodeAlphabet[value % roomCodeAlphabet.length]).join("");
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function secretMatches(expected: string, received: string): Promise<boolean> {
  const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return crypto.subtle.timingSafeEqual(await digest(expected), await digest(received));
}

function send(socket: WebSocket, data: string | Uint8Array): void {
  try { socket.send(data); } catch { /* already closing */ }
}

function control(socket: WebSocket, message: RelayControl | ParticipantControl): void {
  send(socket, JSON.stringify(message));
}

/** A fatal error control carrying the code of the close that follows it. */
function refuse(socket: WebSocket, message: string, code: number): void {
  control(socket, { t: "error", message, fatal: true, code });
  closeSocket(socket, code, message);
}

/** A close with no control first: the client reconnects (rate limit, too large, a host's reconnect kick). */
function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try { socket.close(code, closeReason(reason)); } catch { /* already closing */ }
}

/** How to close a kicked participant: the host's code when the allowlist has it, otherwise the default for `fatal`. */
/** Refuse a connection the Worker itself answers, without involving a room. */
function refuseUpgrade(build: (socket: WebSocket) => void): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  build(server);
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, protocol: pipeProtocolVersion, ...(env.RELAY_BUILD ? { build: env.RELAY_BUILD } : {}) });
    }
    const isUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
    if (!isUpgrade && request.method === "GET" && url.pathname === "/" && env.WEBSITE_URL) return Response.redirect(env.WEBSITE_URL, 302);
    const participantCode = roomCodeFromPath(url.pathname);
    const legacy = url.pathname === "/host" || /^\/rooms\/[^/]+$/.test(url.pathname);
    if (!isUpgrade || (url.pathname !== "/v3/host" && !participantCode && !legacy)) return Response.json({ error: "Not found" }, { status: 404 });
    if (legacy) {
      // Clients from before the pipe protocol expect a JSON `room.error`; give them one they can show.
      return refuseUpgrade((socket) => {
        socket.send(JSON.stringify({ type: "room.error", message: relayOutdatedMessage, fatal: true }));
        socket.close(closeCode.outdated, "Update MultiCode");
      });
    }
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    let route: Route;
    if (participantCode) route = { role: "participant", code: participantCode, ip };
    else {
      const resumeCode = canonicalRoomCode(url.searchParams.get("room") ?? "");
      route = resumeCode ? { role: "host", code: resumeCode, ip, intent: "resume" } : { role: "host", code: generateRoomCode(), ip, intent: "create" };
    }
    const headers = new Headers(request.headers);
    headers.set(routeHeader, JSON.stringify(route));
    return env.ROOMS.get(env.ROOMS.idFromName(route.code)).fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env>;

/** A token bucket kept in memory; it resets when an idle room hibernates, which only ever loosens it. */
class TokenBucket {
  private tokens: number;
  private updatedAt = Date.now();
  constructor(private readonly capacity: number, private readonly refillPerSecond: number) { this.tokens = capacity; }
  take(count = 1): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.updatedAt) / 1_000) * this.refillPerSecond);
    this.updatedAt = now;
    if (this.tokens < count) return false;
    this.tokens -= count;
    return true;
  }
}

interface RoomState {
  code: string;
  resumeToken: string;
  ownerIp: string;
  nextConnection: number;
  /** Set while the host is away: when the room closes unless it comes back. */
  hostAwayUntil: number | null;
}

/** Survives hibernation with each socket. */
type Attachment =
  | { role: "pending"; route: Route; deadline: number }
  | { role: "host" }
  | { role: "participant"; conn: number }
  | { role: "gone" };

/** One room: the host's connection and its participants. */
export class Room extends DurableObject<Env> {
  private room: RoomState | undefined;
  private readonly participantLimits = new Map<number, { frames: TokenBucket; bytes: TokenBucket }>();
  private readonly hostBytes = new TokenBucket(96 * 1024 * 1024, 16 * 1024 * 1024);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.room = await ctx.storage.get<RoomState>("room");
      // After a deploy or restart every connection is gone. Give the host the usual window to resume.
      if (this.room && this.room.hostAwayUntil === null && !this.host()) {
        this.room.hostAwayUntil = Date.now() + this.hostResumeWindowMs;
        await ctx.storage.put("room", this.room);
        await this.wakeAt(this.room.hostAwayUntil);
      }
    });
  }

  private get maxParticipants(): number { return Math.max(1, numberVar(this.env.MAX_PARTICIPANTS_PER_ROOM, 32)); }
  private get maxRoomsPerIp(): number { return numberVar(this.env.MAX_ROOMS_PER_IP, 5); }
  private get hostResumeWindowMs(): number { return numberVar(this.env.HOST_RESUME_WINDOW_MS, 600_000); }

  override async fetch(request: Request): Promise<Response> {
    const route = JSON.parse(request.headers.get(routeHeader) ?? "null") as Route | null;
    if (!route) return new Response("Not found", { status: 404 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: "gone" } satisfies Attachment);
    if (route.role === "participant") await this.addParticipant(server);
    else {
      const deadline = Date.now() + setupTimeoutMs;
      server.serializeAttachment({ role: "pending", route, deadline } satisfies Attachment);
      await this.wakeAt(deadline);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = socket.deserializeAttachment() as Attachment;
    const size = typeof message === "string" ? message.length : message.byteLength;
    // A participant's frame reaches the host with a pipe header in front, so it must leave room for one.
    const limit = attachment.role === "participant" ? maxSealedPayloadBytes : maxPipeFrameBytes;
    if (size > limit) {
      if (attachment.role === "participant") this.dropParticipant(socket, attachment.conn, "Message is too large", closeCode.tooLarge, false);
      else closeSocket(socket, closeCode.tooLarge, "Message is too large");
      return;
    }
    if (attachment.role === "pending") await this.hostHello(socket, attachment.route, message);
    else if (attachment.role === "host") this.fromHost(socket, message);
    else if (attachment.role === "participant") this.fromParticipant(socket, attachment.conn, message);
  }

  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    // Complete the close handshake, repeating the client's code and reason where the runtime allows it.
    try {
      if (code === 1000 || (code >= 3000 && code <= 4999)) socket.close(code, reason);
      else socket.close();
    } catch { /* already closed */ }
    await this.disconnected(socket, code);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    await this.disconnected(socket, 1006);
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Attachment;
      if (attachment.role === "pending" && attachment.deadline <= now) {
        socket.serializeAttachment({ role: "gone" } satisfies Attachment);
        refuse(socket, "Room setup timed out", closeCode.setupTimeout);
      }
    }
    if (this.room?.hostAwayUntil != null && this.room.hostAwayUntil <= now && !this.host()) {
      await this.closeRoom("The host did not reconnect");
      return;
    }
    const next = this.nextDeadline();
    if (next !== undefined) await this.ctx.storage.setAlarm(next);
  }

  private host(): WebSocket | undefined {
    return this.ctx.getWebSockets().find((socket) => socket.readyState === WebSocket.OPEN && (socket.deserializeAttachment() as Attachment).role === "host");
  }

  private participants(): Array<{ socket: WebSocket; conn: number }> {
    const found: Array<{ socket: WebSocket; conn: number }> = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = socket.deserializeAttachment() as Attachment;
      if (attachment.role === "participant") found.push({ socket, conn: attachment.conn });
    }
    return found;
  }

  private nextDeadline(): number | undefined {
    const deadlines = this.ctx.getWebSockets()
      .map((socket) => socket.deserializeAttachment() as Attachment)
      .flatMap((attachment) => (attachment.role === "pending" ? [attachment.deadline] : []));
    if (this.room?.hostAwayUntil != null) deadlines.push(this.room.hostAwayUntil);
    return deadlines.length ? Math.min(...deadlines) : undefined;
  }

  private async wakeAt(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || time < current) await this.ctx.storage.setAlarm(time);
  }

  private async hostHello(socket: WebSocket, route: Route, message: string | ArrayBuffer): Promise<void> {
    let hello: HostControl;
    try { hello = JSON.parse(typeof message === "string" ? message : "") as HostControl; } catch {
      refuse(socket, "Expected a room create or resume request", closeCode.badSetup);
      return;
    }
    if (!hello || typeof hello !== "object") { refuse(socket, "Expected a room create or resume request", closeCode.badSetup); return; }
    // From here the socket is no host yet, so a close during the awaits below is not seen by `disconnected`; check before using it.
    socket.serializeAttachment({ role: "gone" } satisfies Attachment);

    if (hello.t === "resume") {
      const room = this.room;
      const valid = room !== undefined
        && canonicalRoomCode(String(hello.code ?? "")) === room.code
        && typeof hello.resumeToken === "string"
        && await secretMatches(room.resumeToken, hello.resumeToken);
      // `this.room !== room`: the room closed while the token was being checked.
      if (!valid || !room || this.room !== room) { refuse(socket, "This room has closed or the resume credentials are invalid", closeCode.notFound); return; }
      // Closed while checking: leave the room as it was, waiting for its host.
      if (socket.readyState !== WebSocket.OPEN) return;
      const previous = this.host();
      if (previous) {
        previous.serializeAttachment({ role: "gone" } satisfies Attachment);
        try { previous.close(closeCode.hostReplaced, "Host connection replaced"); } catch { /* already closing */ }
      }
      socket.serializeAttachment({ role: "host" } satisfies Attachment);
      room.hostAwayUntil = null;
      await this.ctx.storage.put("room", room);
      const participants = this.participants();
      control(socket, { t: "resumed", code: room.code, conns: participants.map((participant) => participant.conn) });
      for (const participant of participants) control(participant.socket, { t: "host", status: "back" });
      return;
    }

    if (hello.t !== "create") { refuse(socket, "Expected a room create or resume request", closeCode.badSetup); return; }
    // A resume connection names an existing room; it may not create one under a code of its choosing.
    if (route.intent !== "create" || this.room) { refuse(socket, "Could not create the room; try again", closeCode.busy); return; }
    const network = this.env.NETWORKS.get(this.env.NETWORKS.idFromName(route.ip));
    if (!(await network.claim(route.code, this.maxRoomsPerIp))) {
      refuse(socket, `This network already has ${this.maxRoomsPerIp} open rooms`, closeCode.busy);
      return;
    }
    // Closed while claiming: nobody will ever learn this room's code, so give the slot back.
    if (socket.readyState !== WebSocket.OPEN) { await network.release(route.code); return; }
    this.room = { code: route.code, resumeToken: randomToken(), ownerIp: route.ip, nextConnection: 1, hostAwayUntil: null };
    await this.ctx.storage.put("room", this.room);
    socket.serializeAttachment({ role: "host" } satisfies Attachment);
    control(socket, { t: "created", code: this.room.code, resumeToken: this.room.resumeToken });
  }

  private async addParticipant(socket: WebSocket): Promise<void> {
    const room = this.room;
    if (!room) { refuse(socket, "Room not found. It may have ended; ask the host for a new invite.", closeCode.notFound); return; }
    if (this.participants().length >= this.maxParticipants) { refuse(socket, `Room participant limit of ${this.maxParticipants} reached`, closeCode.full); return; }
    const conn = room.nextConnection++;
    await this.ctx.storage.put("room", room);
    socket.serializeAttachment({ role: "participant", conn } satisfies Attachment);
    const host = this.host();
    if (host) control(host, { t: "open", conn });
    else control(socket, { t: "host", status: "away", ...(room.hostAwayUntil ? { waitMs: Math.max(0, room.hostAwayUntil - Date.now()) } : {}) });
  }

  private fromParticipant(socket: WebSocket, conn: number, message: string | ArrayBuffer): void {
    if (typeof message === "string") { this.dropParticipant(socket, conn, "Room messages must be binary", closeCode.binaryOnly, true); return; }
    let limits = this.participantLimits.get(conn);
    if (!limits) {
      limits = { frames: new TokenBucket(200, 50), bytes: new TokenBucket(2 * 1024 * 1024, 512 * 1024) };
      this.participantLimits.set(conn, limits);
    }
    if (!limits.frames.take() || !limits.bytes.take(Math.max(1, message.byteLength))) {
      this.dropParticipant(socket, conn, "Rate limit exceeded", closeCode.rateLimited, false);
      return;
    }
    const host = this.host();
    if (!host) { control(socket, { t: "error", message: "The host is reconnecting; that message was not delivered." }); return; }
    send(host, encodePipeData(pipeOp.direct, conn, new Uint8Array(message)));
  }

  private fromHost(socket: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === "string") {
      let request: HostControl;
      try { request = JSON.parse(message) as HostControl; } catch { return; }
      if (!request || typeof request !== "object") return;
      if (request.t === "kick" && Number.isInteger(request.conn) && typeof request.reason === "string") {
        const target = this.participants().find((participant) => participant.conn === request.conn);
        if (target) {
          const { code, fatal } = kickDisposition(request);
          this.dropParticipant(target.socket, target.conn, request.reason.slice(0, 200) || "Removed by the host", code, fatal);
        }
      }
      return;
    }
    if (!this.hostBytes.take(Math.max(1, message.byteLength))) {
      socket.serializeAttachment({ role: "gone" } satisfies Attachment);
      closeSocket(socket, closeCode.rateLimited, "Rate limit exceeded");
      void this.hostAway();
      return;
    }
    let frame: ReturnType<typeof decodePipeData>;
    try { frame = decodePipeData(new Uint8Array(message)); } catch { control(socket, { t: "error", message: "Invalid data frame" }); return; }
    if (frame.op === pipeOp.broadcast) {
      for (const participant of this.participants()) send(participant.socket, frame.payload);
      return;
    }
    const target = this.participants().find((participant) => participant.conn === frame.conn);
    if (target) send(target.socket, frame.payload);
  }

  /**
   * Close a participant's connection and tell the host now, rather than when the close handshake finishes.
   * `fatal` refuses it (a coded error control, then the close); otherwise it only closes, so the participant reconnects.
   */
  private dropParticipant(socket: WebSocket, conn: number, reason: string, code: number, fatal: boolean): void {
    socket.serializeAttachment({ role: "gone" } satisfies Attachment);
    this.participantLimits.delete(conn);
    if (fatal) refuse(socket, reason, code);
    else closeSocket(socket, code, reason);
    const host = this.host();
    if (host) control(host, { t: "close", conn });
  }

  private async disconnected(socket: WebSocket, code: number): Promise<void> {
    const attachment = socket.deserializeAttachment() as Attachment;
    socket.serializeAttachment({ role: "gone" } satisfies Attachment);
    if (attachment.role === "participant") {
      this.participantLimits.delete(attachment.conn);
      const host = this.host();
      if (host) control(host, { t: "close", conn: attachment.conn });
      return;
    }
    if (attachment.role !== "host" || !this.room) return;
    if (code === 1000) { await this.closeRoom("The host ended the room"); return; }
    await this.hostAway();
  }

  private async hostAway(): Promise<void> {
    const room = this.room;
    if (!room || this.host()) return;
    room.hostAwayUntil = Date.now() + this.hostResumeWindowMs;
    await this.ctx.storage.put("room", room);
    for (const participant of this.participants()) control(participant.socket, { t: "host", status: "away", waitMs: this.hostResumeWindowMs });
    await this.wakeAt(room.hostAwayUntil);
  }

  private async closeRoom(reason: string): Promise<void> {
    const room = this.room;
    if (!room) return;
    this.room = undefined;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Attachment;
      socket.serializeAttachment({ role: "gone" } satisfies Attachment);
      if (attachment.role === "participant") refuse(socket, reason, closeCode.ended);
      else if (attachment.role === "host") closeSocket(socket, closeCode.ended, reason);
    }
    this.participantLimits.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await this.env.NETWORKS.get(this.env.NETWORKS.idFromName(room.ownerIp)).release(room.code);
  }
}

/** Counts the open rooms hosted from one network address. */
export class Network extends DurableObject<Env> {
  /** Rooms that somehow never released are forgotten after a day. */
  private static readonly staleAfterMs = 24 * 60 * 60 * 1_000;

  async claim(code: string, limit: number): Promise<boolean> {
    const rooms = await this.openRooms();
    if (Object.keys(rooms).length >= limit) return false;
    rooms[code] = Date.now();
    await this.ctx.storage.put("rooms", rooms);
    return true;
  }

  async release(code: string): Promise<void> {
    const rooms = await this.openRooms();
    delete rooms[code];
    if (Object.keys(rooms).length) await this.ctx.storage.put("rooms", rooms);
    else await this.ctx.storage.deleteAll();
  }

  private async openRooms(): Promise<Record<string, number>> {
    const rooms = (await this.ctx.storage.get<Record<string, number>>("rooms")) ?? {};
    const cutoff = Date.now() - Network.staleAfterMs;
    for (const [code, openedAt] of Object.entries(rooms)) if (openedAt < cutoff) delete rooms[code];
    return rooms;
  }
}
