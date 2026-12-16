import { DurableObject } from "cloudflare:workers";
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
  pipeProtocolVersion,
  relayOutdatedMessage,
  roomCodeFromPath,
  type HostControl,
  type ParticipantControl,
  type RelayControl,
} from "@multicode/protocol/pipe";
import { ViewerFeed, watchHeaders, watchRoute } from "@multicode/protocol/viewer";
import { TokenBucket, networkKey, relayDefaults, relayLimits } from "@multicode/protocol/limits";
import { HeldBacklogs, type HeldState } from "./held.js";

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

const setupTimeoutMs = 5_000;
// Set by the Worker for the room it routes to; a client cannot reach a Durable Object directly.
const routeHeader = "x-multicode-route";
// The Node relay's bound. A connection this far behind has stopped reading, and the runtime would otherwise keep
// everything sent to it in memory; a host stays under it per reader (`relayReaderInFlightBudgetBytes`).
const maxSocketBufferedBytes = 4 * 1024 * 1024;
const tooSlowReason = "Connection is too slow to keep up with the room";
// How long a closed connection's backlog counts against its room at most (see `HeldBacklogs`): about how long a
// server's TCP stack keeps trying a peer that vanished, so a backlog left by a lost network is usually gone by then.
const heldBacklogMs = 15 * 60_000;
const clearingReason = "The relay is still clearing this room's old connections";

// The Workers runtime only accepts 1000 and 3000–4999 as close codes; every code in `closeCode` is in that range.

interface Route {
  role: "host" | "participant";
  code: string;
  /** The client's network key (`networkKey`: an IPv4 address, or an IPv6 /64), not always a full address; the name is kept so stored state needs no migration. */
  ip: string;
  /** For hosts: whether this connection may create the room, or only resume it. */
  intent?: "create" | "resume";
}

function numberVar(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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
    if (!isUpgrade && request.method === "GET") {
      const watch = watchRoute(url.pathname);
      if (watch) {
        const room = env.ROOMS.get(env.ROOMS.idFromName(watch.code));
        return room.fetch(new Request(url, { method: "GET" }));
      }
    }
    const participantCode = roomCodeFromPath(url.pathname);
    const legacy = url.pathname === "/host" || /^\/rooms\/[^/]+$/.test(url.pathname);
    if (!isUpgrade || (url.pathname !== "/v3/host" && !participantCode && !legacy)) return Response.json({ error: "Not found" }, { status: 404 });
    // Browsers send Origin on every WebSocket upgrade; MultiCode's clients (Node `ws`) never do. Refusing it keeps
    // a web page from creating rooms that count against its visitor's network.
    if (request.headers.has("Origin")) return Response.json({ error: "Browser connections are not accepted" }, { status: 403 });
    if (legacy) {
      // Clients from before the pipe protocol expect a JSON `room.error`; give them one they can show.
      return refuseUpgrade((socket) => {
        socket.send(JSON.stringify({ type: "room.error", message: relayOutdatedMessage, fatal: true }));
        socket.close(closeCode.outdated, "Update MultiCode"); // FROZEN: matched by deployed clients
      });
    }
    const ip = networkKey(request.headers.get("CF-Connecting-IP") ?? "unknown");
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

interface RoomState {
  code: string;
  resumeToken: string;
  /** The owner's network key (see `Route.ip`). Rooms saved before keys existed hold a full address; close releases whatever is stored. */
  ownerIp: string;
  nextConnection: number;
  /** Set while the host is away: when the room closes unless it comes back. */
  hostAwayUntil: number | null;
  /** Networks the room moved away from that could not be told then (see `resume`); close releases them too. */
  owedReleases?: string[];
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
  private readonly viewers = new ViewerFeed();
  // Token buckets are kept in memory; they reset when an idle room hibernates, which only ever loosens them.
  private readonly participantLimits = new Map<number, { frames: TokenBucket; bytes: TokenBucket }>();
  private readonly hostBytes = new TokenBucket(relayLimits.hostBytes);
  private held = this.heldBacklogs({ slots: [] });

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.room = await ctx.storage.get<RoomState>("room");
      this.held = this.heldBacklogs((await ctx.storage.get<HeldState>("held")) ?? { slots: [] });
      // After a deploy or restart every connection is gone. Give the host the usual window to resume.
      if (this.room && this.room.hostAwayUntil === null && !this.host()) {
        this.room.hostAwayUntil = Date.now() + this.hostResumeWindowMs;
        await ctx.storage.put("room", this.room);
        await this.wakeAt(this.room.hostAwayUntil);
      }
    });
  }

  private get maxParticipants(): number { return Math.max(1, numberVar(this.env.MAX_PARTICIPANTS_PER_ROOM, relayDefaults.maxParticipantsPerRoom)); }
  private get maxRoomsPerIp(): number { return numberVar(this.env.MAX_ROOMS_PER_IP, relayDefaults.maxRoomsPerIp); }
  private get hostResumeWindowMs(): number { return numberVar(this.env.HOST_RESUME_WINDOW_MS, relayDefaults.hostResumeWindowMs); }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const watch = watchRoute(url.pathname);
    if (watch) {
      const feed = this.host() && this.viewers.read(watch.id, url.searchParams.get("after"));
      return new Response(feed?.body ?? null, { status: feed?.status ?? 404, headers: watchHeaders });
    }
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

  override async webSocketClose(socket: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // Complete the close handshake, repeating the client's code and reason where the runtime allows it.
    try {
      if (code === 1000 || (code >= 3000 && code <= 4999)) socket.close(code, reason);
      else socket.close();
    } catch { /* already closed */ }
    // A connection that dropped took its backlog with it. One that sent a close frame may still be holding its backlog
    // unread, and the socket leaves getWebSockets() now, so it is charged here. (A close frame can carry 1006; only a
    // real drop is unclean.)
    if (wasClean) this.chargeBacklog(socket); else this.held.dropped(socket);
    await this.disconnected(socket, code);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.chargeBacklog(socket);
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
      await this.closeRoom("The host did not reconnect"); // FROZEN: matched by deployed clients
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

  private heldBacklogs(state: HeldState): HeldBacklogs<WebSocket> {
    return new HeldBacklogs<WebSocket>(state, (saved) => { void this.ctx.storage.put("held", saved); }, { holdMs: heldBacklogMs, placeBytes: maxSocketBufferedBytes });
  }

  /**
   * Charge what is still queued for a connection that is no longer open against the room (see `HeldBacklogs`), so a
   * reader cannot join, stall and leave over and over, leaving a backlog each time. `role` is the one it had; without
   * it, the socket's attachment says.
   */
  private chargeBacklog(socket: WebSocket, role?: "host" | "participant"): void {
    if (!this.room) return;
    const attachment = socket.deserializeAttachment() as Attachment;
    this.held.closed(socket, role ?? (attachment.role === "host" || attachment.role === "participant" ? attachment.role : undefined));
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
      // Nothing else in this room (a close, the alarm, another resume) runs until the resume is done. It awaits other
      // objects while it moves the room between networks, and an interleaving there could leave the room counted against
      // no network. An error is rethrown outside: thrown inside, it would reset the object and every connection with it.
      const failure = await this.ctx.blockConcurrencyWhile(async () => {
        try { await this.resume(socket, route, hello); return undefined; } catch (error) { return { error }; }
      });
      if (failure) throw failure.error;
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
    this.viewers.clear();
    socket.serializeAttachment({ role: "host" } satisfies Attachment);
    control(socket, { t: "created", watch: 1, code: this.room.code, resumeToken: this.room.resumeToken });
  }

  private async resume(socket: WebSocket, route: Route, hello: Extract<HostControl, { t: "resume" }>): Promise<void> {
    const room = this.room;
    const valid = room !== undefined
      && canonicalRoomCode(String(hello.code ?? "")) === room.code
      && typeof hello.resumeToken === "string"
      && await secretMatches(room.resumeToken, hello.resumeToken);
    if (!valid || !room) { refuse(socket, "This room has closed or the resume credentials are invalid", closeCode.notFound); return; }
    // Ending frees a slot rather than taking one, so it needs none on the network asking.
    if (hello.end === true) {
      await this.closeRoom("The host ended the room");
      refuse(socket, "The host ended the room", closeCode.ended);
      return;
    }
    // A host closed for falling behind leaves its backlog held too, so a host that keeps resuming and stalling could
    // otherwise pile one up per connection. Its latest connection's backlog never counts here, so a host whose network
    // died while the room was full gets straight back in; older ones do, and the host has one place beyond the
    // participant limit. A host retries a busy refusal until those backlogs are delivered, dropped or expired.
    if (this.participants().length + this.held.places({ exceptHost: true }) > this.maxParticipants) {
      refuse(socket, clearingReason, closeCode.busy);
      return;
    }
    // The room moves to the network now hosting it, so it cannot be held from one network while it counts against another.
    if (room.ownerIp !== route.ip) {
      const network = this.env.NETWORKS.get(this.env.NETWORKS.idFromName(route.ip));
      if (!(await network.claim(room.code, this.maxRoomsPerIp))) {
        refuse(socket, `This network already has ${this.maxRoomsPerIp} open rooms`, closeCode.busy);
        return;
      }
      // Closed while claiming: give the new slot back and leave the room as it was, waiting for its host.
      if (socket.readyState !== WebSocket.OPEN) { await network.release(room.code); return; }
      const previousIp = room.ownerIp;
      room.ownerIp = route.ip;
      await this.ctx.storage.put("room", room);
      // The room has moved either way. An old network that can't be told now is told when the room closes,
      // rather than keeping the slot until it goes stale a day later.
      try { await this.env.NETWORKS.get(this.env.NETWORKS.idFromName(previousIp)).release(room.code); } catch {
        room.owedReleases = [...new Set([...(room.owedReleases ?? []), previousIp])];
        await this.ctx.storage.put("room", room);
      }
    }
    // Closed while checking: leave the room as it was, waiting for its host.
    if (socket.readyState !== WebSocket.OPEN) return;
    // Never confirm a room that has ended; its close released whichever network held it.
    if (this.room !== room) { refuse(socket, "This room has closed or the resume credentials are invalid", closeCode.notFound); return; }
    const previous = this.host();
    if (previous) {
      previous.serializeAttachment({ role: "gone" } satisfies Attachment);
      try { previous.close(closeCode.hostReplaced, "Host connection replaced"); } catch { /* already closing */ } // FROZEN: matched by deployed clients
      this.chargeBacklog(previous, "host");
    }
    this.viewers.clear();
    socket.serializeAttachment({ role: "host" } satisfies Attachment);
    room.hostAwayUntil = null;
    await this.ctx.storage.put("room", room);
    const participants = this.participants();
    control(socket, { t: "resumed", watch: 1, code: room.code, conns: participants.map((participant) => participant.conn) });
    for (const participant of participants) control(participant.socket, { t: "host", status: "back" });
  }

  private async addParticipant(socket: WebSocket): Promise<void> {
    const room = this.room;
    if (!room) { refuse(socket, "Room not found. It may have ended; ask the host for a new invite.", closeCode.notFound); return; } // FROZEN: matched by deployed clients
    const open = this.participants().length;
    if (open >= this.maxParticipants) { refuse(socket, `Room participant limit of ${this.maxParticipants} reached`, closeCode.full); return; } // FROZEN: matched by deployed clients
    // Full only because closed connections' backlogs still take places: a close with no control, which participants
    // retry, since those places free up once the backlogs are delivered, dropped or expired.
    if (open + this.held.places() >= this.maxParticipants) { closeSocket(socket, closeCode.busy, clearingReason); return; }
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
      limits = { frames: new TokenBucket(relayLimits.participantFrames), bytes: new TokenBucket(relayLimits.participantBytes) };
      this.participantLimits.set(conn, limits);
    }
    if (!limits.frames.take().allowed || !limits.bytes.take(Math.max(1, message.byteLength)).allowed) {
      this.dropParticipant(socket, conn, "Rate limit exceeded", closeCode.rateLimited, false);
      return;
    }
    const host = this.host();
    if (!host || !this.deliver(host, encodePipeData(pipeOp.direct, conn, new Uint8Array(message)))) {
      control(socket, { t: "error", message: "The host is reconnecting; that message was not delivered." });
    }
  }

  private fromHost(socket: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === "string") {
      let request: HostControl;
      try { request = JSON.parse(message) as HostControl; } catch { return; }
      if (!request || typeof request !== "object") return;
      if (request.t === "watch") return this.viewers.publish(request);
      if (request.t === "kick" && Number.isInteger(request.conn) && typeof request.reason === "string") {
        const target = this.participants().find((participant) => participant.conn === request.conn);
        if (target) {
          const { code, fatal } = kickDisposition(request);
          this.dropParticipant(target.socket, target.conn, request.reason.slice(0, 200) || "Removed by the host", code, fatal);
        }
      }
      return;
    }
    if (!this.hostBytes.take(Math.max(1, message.byteLength)).allowed) { this.dropHost(socket, closeCode.rateLimited, "Rate limit exceeded"); return; }
    let frame: ReturnType<typeof decodePipeData>;
    try { frame = decodePipeData(new Uint8Array(message)); } catch { control(socket, { t: "error", message: "Invalid data frame" }); return; }
    if (frame.op === pipeOp.broadcast) {
      for (const participant of this.participants()) this.deliver(participant.socket, frame.payload);
      return;
    }
    const target = this.participants().find((participant) => participant.conn === frame.conn);
    if (target) this.deliver(target.socket, frame.payload);
  }

  /**
   * Send room data, as the Node relay does: a connection more than 4 MiB behind is closed rather than sent more,
   * so one that stops reading cannot make the room hold everything sent to it. Nothing is skipped quietly: a slow
   * participant is dropped (the host gets `close`) and reconnects to catch up; a slow host is dropped like a
   * rate-limited one, and the room waits for it to resume. Returns whether the data was sent.
   */
  private deliver(socket: WebSocket, data: Uint8Array): boolean {
    if (socket.bufferedAmount <= maxSocketBufferedBytes) { send(socket, data); return true; }
    const attachment = socket.deserializeAttachment() as Attachment;
    if (attachment.role === "participant") this.dropParticipant(socket, attachment.conn, tooSlowReason, closeCode.tooSlow, false);
    else if (attachment.role === "host") this.dropHost(socket, closeCode.tooSlow, tooSlowReason);
    return false;
  }

  /** Close the host's connection with a code its client reconnects on, and tell participants now that it is away. */
  private dropHost(socket: WebSocket, code: number, reason: string): void {
    socket.serializeAttachment({ role: "gone" } satisfies Attachment);
    closeSocket(socket, code, reason);
    this.chargeBacklog(socket, "host");
    void this.hostAway();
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
    this.chargeBacklog(socket, "participant");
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
    if (code === 1000) { await this.closeRoom("The host ended the room"); return; } // FROZEN: matched by deployed clients
    await this.hostAway();
  }

  private async hostAway(): Promise<void> {
    const room = this.room;
    if (!room || this.host()) return;
    this.viewers.clear();
    room.hostAwayUntil = Date.now() + this.hostResumeWindowMs;
    await this.ctx.storage.put("room", room);
    for (const participant of this.participants()) control(participant.socket, { t: "host", status: "away", waitMs: this.hostResumeWindowMs });
    await this.wakeAt(room.hostAwayUntil);
  }

  private async closeRoom(reason: string): Promise<void> {
    const room = this.room;
    if (!room) return;
    this.viewers.clear();
    this.room = undefined;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Attachment;
      // A host connection still owes its hello: its resume is refused like any for a closed room, or it times out.
      if (attachment.role === "pending") continue;
      socket.serializeAttachment({ role: "gone" } satisfies Attachment);
      if (attachment.role === "participant") refuse(socket, reason, closeCode.ended);
      else if (attachment.role === "host") closeSocket(socket, closeCode.ended, reason);
    }
    this.participantLimits.clear();
    this.held = this.heldBacklogs({ slots: [] });
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    const next = this.nextDeadline();
    if (next !== undefined) await this.ctx.storage.setAlarm(next);
    for (const ip of room.owedReleases ?? []) {
      try { await this.env.NETWORKS.get(this.env.NETWORKS.idFromName(ip)).release(room.code); } catch { /* it goes stale in a day */ }
    }
    await this.env.NETWORKS.get(this.env.NETWORKS.idFromName(room.ownerIp)).release(room.code);
  }
}

/** Counts the open rooms hosted from one network address. */
export class Network extends DurableObject<Env> {
  /** Rooms that somehow never released are forgotten after a day. */
  private static readonly staleAfterMs = 24 * 60 * 60 * 1_000;

  async claim(code: string, limit: number): Promise<boolean> {
    const rooms = await this.openRooms();
    // A room this network already holds (one whose earlier release never arrived) only refreshes its time; it does not take a second slot.
    if (!(code in rooms) && Object.keys(rooms).length >= limit) return false;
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
