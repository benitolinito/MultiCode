import { DurableObject } from "cloudflare:workers";
import {
  canonicalRoomCode,
  closeCode,
  closeReason,
  decodePipeData,
  encodePipeData,
  generateRoomCode,
  maxPipeFrameBytes,
  pipeOp,
  pipeProtocolVersion,
  type ParticipantControl,
  type RelayControl,
} from "@multicode/protocol/pipe";
import { admitParticipantFrame, findPlace, idleLimitReached, issueToken, keepToken, nextStage, outdatedClientRefusal, parseHostHello, parseHostRequest, relayRoute, relayText, resumeProof, resumeProofHeader, resumeTokens, type HostHello, type ParticipantBuckets, type Place, type ResumeTokens } from "@multicode/protocol/relay-rules";
import { ViewerFeed, watchHeaders, watchRoute } from "@multicode/protocol/viewer";
import { KeyedBuckets, TokenBucket, networkGroup, networkGroupShare, networkKey, relayDefaults, relayLimits, roomJoinLimit } from "@multicode/protocol/limits";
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
  /**
   * How often a network may connect, and an IPv6 one's wider network; how many hosts that say they hold their room are let
   * on past those; and a browser viewer's reads. Optional, so a relay configured without them still runs.
   */
  CONNECTION_RATE?: RateLimit;
  WIDE_CONNECTION_RATE?: RateLimit;
  RESUME_RATE?: RateLimit;
  VIEWER_RATE?: RateLimit;
  MAX_ROOMS_PER_IP?: string;
  MAX_PARTICIPANTS_PER_ROOM?: string;
  HOST_RESUME_WINDOW_MS?: string;
  /** How long a network's room counts against it unless the room renews that, for a room that never got to say it closed; a day by default. */
  ROOM_CLAIM_MS?: string;
  WEBSITE_URL?: string;
  /** The deployed commit, set by scripts/deploy-relay.mjs (`--var RELAY_BUILD:<sha>`) and reported on /health. */
  RELAY_BUILD?: string;
}

const setupTimeoutMs = 5_000;
// Set by the Worker for the room it routes to; a client cannot reach a Durable Object directly.
const routeHeader = "x-multicode-route";
// On a room's response: it turned the connection away, and the Worker answers the client (see `Refusal`).
const refusalHeader = "x-multicode-refusal";
// The network a browser viewer reads from, set by the Worker as `routeHeader` is.
const networkHeader = "x-multicode-network";
// The Node relay's bound. A connection this far behind has stopped reading, and the runtime would otherwise keep
// everything sent to it in memory; a host stays under it per reader (`relayReaderInFlightBudgetBytes`).
const maxSocketBufferedBytes = 4 * 1024 * 1024;
// How long a closed connection's backlog counts against its room at most (see `HeldBacklogs`): about how long a
// server's TCP stack keeps trying a peer that vanished, so a backlog left by a lost network is usually gone by then.
const heldBacklogMs = 15 * 60_000;
// Connections that neither host the room nor hold a place in it, but are still attached to it: a host's that has not said
// hello, and ones the room closed whose other end has not answered (the runtime can't drop them, and still hands over
// what they send). Clients answer at once, but a whole office whose network died leaves its connections behind. The host
// is let in past all of it when it shows that it holds the room (`resumeProofHeader`); one from before that header gets
// in past the total for participants. See `idleLimitReached`.
const maxIdle = { participant: 512, host: 640 } as const;

// The Workers runtime only accepts 1000 and 3000–4999 as close codes; every code in `closeCode` is in that range.

/**
 * How many of the hosts that say they hold their room (`resumeProofHeader`) go on to it from a network that has used up its
 * connections. Only the room can tell whether it is true, and waking rooms is what those limits are for. A host retries for
 * minutes, so it gets in, while anyone who makes proofs up has to send several for each room they wake.
 */
const resumeChance = 1 / 4;

/** Why a room turned a connection away. The Worker says so on a socket of its own, so none is attached to the room. */
interface Refusal { reason: string; code: number; fatal: boolean }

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

/** Whether `network` may make another request that wakes a room. The count is Cloudflare's own and costs the account nothing. */
async function withinRate(limiter: RateLimit | undefined, network: string): Promise<boolean> {
  if (!limiter) return true;
  try { return (await limiter.limit({ key: network })).success; } catch { return true; }
}

/** Whether a connection may go on to its room, by how many its network made lately. `proof`: its host says it holds the room. */
async function mayConnect(env: Env, { ip, intent }: Route, proof: boolean): Promise<boolean> {
  const group = networkGroup(ip);
  if (await withinRate(env.CONNECTION_RATE, ip) && (group === ip || await withinRate(env.WIDE_CONNECTION_RATE ?? env.CONNECTION_RATE, group))) return true;
  // Without a limit of its own, this would be a way around the others.
  return env.RESUME_RATE !== undefined && proof && intent === "resume" && Math.random() < resumeChance && await withinRate(env.RESUME_RATE, ip);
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
        const network = networkGroup(networkKey(request.headers.get("CF-Connecting-IP") ?? "unknown"));
        if (!await withinRate(env.VIEWER_RATE, network)) return new Response(null, { status: 429, headers: watchHeaders });
        const room = env.ROOMS.get(env.ROOMS.idFromName(watch.code));
        return room.fetch(new Request(url, { method: "GET", headers: { [networkHeader]: network } }));
      }
    }
    const upgradeRoute = relayRoute(url.pathname);
    if (!isUpgrade || !upgradeRoute) return Response.json({ error: "Not found" }, { status: 404 });
    // Browsers send Origin on every WebSocket upgrade; MultiCode's clients (Node `ws`) never do. Refusing it keeps
    // a web page from creating rooms that count against its visitor's network.
    if (request.headers.has("Origin")) return Response.json({ error: "Browser connections are not accepted" }, { status: 403 });
    if (upgradeRoute.kind === "outdated") {
      return refuseUpgrade((socket) => {
        socket.send(outdatedClientRefusal.message);
        socket.close(outdatedClientRefusal.code, outdatedClientRefusal.reason);
      });
    }
    const ip = networkKey(request.headers.get("CF-Connecting-IP") ?? "unknown");
    let route: Route;
    if (upgradeRoute.kind === "participant") route = { role: "participant", code: upgradeRoute.code, ip };
    else {
      const resumeCode = canonicalRoomCode(url.searchParams.get("room") ?? "");
      route = resumeCode ? { role: "host", code: resumeCode, ip, intent: "resume" } : { role: "host", code: generateRoomCode(), ip, intent: "create" };
    }
    if (!await mayConnect(env, route, request.headers.has(resumeProofHeader))) {
      return refuseUpgrade((socket) => closeSocket(socket, closeCode.busy, route.intent === "create" ? relayText.networkBusy : relayText.placesBusy));
    }
    const headers = new Headers(request.headers);
    headers.set(routeHeader, JSON.stringify(route));
    const response = await env.ROOMS.get(env.ROOMS.idFromName(route.code)).fetch(new Request(request, { headers }));
    const turnedAway = response.headers.get(refusalHeader);
    if (!turnedAway) return response;
    const { reason, code, fatal } = JSON.parse(turnedAway) as Refusal;
    return refuseUpgrade((socket) => { if (fatal) refuse(socket, reason, code); else closeSocket(socket, code, reason); });
  },
} satisfies ExportedHandler<Env>;

/** Saved, and loaded after a deploy: a field added later is optional. */
interface RoomState extends ResumeTokens {
  code: string;
  /** The owner's network key (see `Route.ip`). Rooms saved before keys existed hold a full address; close releases whatever is stored. */
  ownerIp: string;
  nextConnection: number;
  /** Set while the host is away: when the room closes unless it comes back. */
  hostAwayUntil: number | null;
  /** Networks the room moved away from that could not be told then (see `resume`); close releases them too. */
  owedReleases?: string[];
  /** When to renew the room's claim on its network, which would otherwise be forgotten with the room still open. */
  renewAt?: number;
}

/** Survives hibernation with each socket. */
type Attachment =
  | { role: "pending"; route: Route; deadline: number }
  | { role: "host" }
  | ({ role: "participant"; conn: number } & Place)
  /** `network`: the client's network key. */
  | { role: "gone"; network?: string };

type ParticipantSocket = { socket: WebSocket } & Extract<Attachment, { role: "participant" }>;

/** One room: the host's connection and its participants. */
export class Room extends DurableObject<Env> {
  private room: RoomState | undefined;
  private readonly viewers = new ViewerFeed();
  // Token buckets are kept in memory; they reset when an idle room hibernates, which only ever loosens them.
  private readonly participantLimits = new Map<number, ParticipantBuckets>();
  private readonly joins = new KeyedBuckets(roomJoinLimit);
  // Resumes that don't show they hold the room: hosts from before `resumeProofHeader`, and anyone who has the code.
  private readonly unprovenResumes = new KeyedBuckets(roomJoinLimit);
  private readonly hostFrames = new TokenBucket(relayLimits.hostFrames);
  private readonly hostBytes = new TokenBucket(relayLimits.hostBytes);
  private readonly hostTextBytes = new TokenBucket(relayLimits.hostTextBytes);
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
  private get renewalMs(): number { return numberVar(this.env.ROOM_CLAIM_MS, roomClaimMs) / 2; }
  private get hostResumeWindowMs(): number { return numberVar(this.env.HOST_RESUME_WINDOW_MS, relayDefaults.hostResumeWindowMs); }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const watch = watchRoute(url.pathname);
    if (watch) {
      const feed = this.host() && this.viewers.read(watch.id, url.searchParams.get("after"), request.headers.get(networkHeader) ?? "unknown");
      return new Response(feed?.body ?? null, { status: feed?.status ?? 404, headers: watchHeaders });
    }
    const route = JSON.parse(request.headers.get(routeHeader) ?? "null") as Route | null;
    if (!route) return new Response("Not found", { status: 404 });
    const crowded = this.crowded(route) ?? (route.intent === "resume" && !this.unprovenResumes.take(networkGroup(route.ip)).allowed ? { reason: relayText.clearing, code: closeCode.busy, fatal: false } : undefined);
    const refusal = (crowded && !await this.holdsRoom(route, request) ? crowded : undefined) ?? (route.role === "participant" ? this.makePlace(route.ip) : undefined);
    // The reason is one of `relayText`'s, plain ASCII like any header must be.
    if (refusal) return new Response(null, { status: 409, headers: { [refusalHeader]: JSON.stringify(refusal) } });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    if (route.role === "participant") await this.addParticipant(server, route.ip);
    else {
      const deadline = Date.now() + setupTimeoutMs;
      server.serializeAttachment({ role: "pending", route, deadline } satisfies Attachment);
      await this.wakeAt(deadline);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = socket.deserializeAttachment() as Attachment;
    if (attachment.role === "gone") return;
    // A participant's message is checked against its own, smaller limit in fromParticipant.
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (attachment.role !== "participant" && size > maxPipeFrameBytes) { closeSocket(socket, closeCode.tooLarge, relayText.tooLarge); return; }
    if (attachment.role === "pending") await this.hostHello(socket, attachment.route, message);
    else if (attachment.role === "host") this.fromHost(socket, message);
    else this.fromParticipant({ socket, ...attachment }, message);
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
        this.detach(socket);
        refuse(socket, relayText.setupTimedOut, closeCode.setupTimeout);
      }
    }
    if (this.room?.hostAwayUntil != null && this.room.hostAwayUntil <= now && !this.host()) {
      await this.closeRoom(relayText.hostGone);
      return;
    }
    if (this.room?.renewAt !== undefined && this.room.renewAt <= now) await this.renewClaim(this.room);
    const next = this.nextDeadline();
    if (next !== undefined) await this.ctx.storage.setAlarm(next);
  }

  private host(): WebSocket | undefined {
    return this.ctx.getWebSockets().find((socket) => socket.readyState === WebSocket.OPEN && (socket.deserializeAttachment() as Attachment).role === "host");
  }

  private participants(): ParticipantSocket[] {
    const found: ParticipantSocket[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = socket.deserializeAttachment() as Attachment;
      if (attachment.role === "participant") found.push({ socket, ...attachment });
    }
    return found;
  }

  /** The socket is no host, participant or host-to-be any more. It stays attached until its other end answers the close, counted against its network. */
  private detach(socket: WebSocket): void {
    const attachment = socket.deserializeAttachment() as Attachment | null;
    const network = attachment?.role === "participant" || attachment?.role === "gone" ? attachment.network : attachment?.role === "pending" ? attachment.route.ip : undefined;
    socket.serializeAttachment({ role: "gone", ...(network !== undefined ? { network } : {}) } satisfies Attachment);
  }

  /** Whether too many connections that neither host the room nor hold a place in it are still attached to it. */
  private crowded(route: Route): Refusal | undefined {
    const group = networkGroup(route.ip);
    let idle = 0;
    let own = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Attachment;
      if (attachment.role !== "gone" && attachment.role !== "pending") continue;
      idle += 1;
      const network = attachment.role === "gone" ? attachment.network : attachment.route.ip;
      if (network !== undefined && networkGroup(network) === group) own += 1;
    }
    return idleLimitReached(idle, own, maxIdle[route.role]) ? { reason: relayText.clearing, code: closeCode.busy, fatal: false } : undefined;
  }

  /** Whether a connecting host shows that it holds a token of this room, before it is let in to say so. */
  private async holdsRoom(route: Route, request: Request): Promise<boolean> {
    const proof = request.headers.get(resumeProofHeader);
    if (route.role !== "host" || !proof || !this.room) return false;
    for (const token of resumeTokens(this.room)) if (await secretMatches(await resumeProof(token), proof)) return true;
    return false;
  }

  private heldBacklogs(state: HeldState): HeldBacklogs<WebSocket> {
    return new HeldBacklogs<WebSocket>(state, (saved) => { void this.ctx.storage.put("held", saved); }, { holdMs: heldBacklogMs, placeBytes: maxSocketBufferedBytes, networkPlaces: this.maxParticipants / 2 });
  }

  /**
   * Charge what is still queued for a connection that is no longer open against the room (see `HeldBacklogs`), so a
   * reader cannot join, stall and leave over and over, leaving a backlog each time. `role` is the one it had; without
   * it, the socket's attachment says.
   */
  private chargeBacklog(socket: WebSocket, role?: "host" | "participant"): void {
    if (!this.room) return;
    const attachment = socket.deserializeAttachment() as Attachment;
    const network = attachment.role === "participant" || attachment.role === "gone" ? attachment.network : undefined;
    this.held.closed(socket, role ?? (attachment.role === "host" || attachment.role === "participant" ? attachment.role : undefined), network && networkGroup(network));
  }

  private nextDeadline(): number | undefined {
    const deadlines = this.ctx.getWebSockets()
      .map((socket) => socket.deserializeAttachment() as Attachment)
      .flatMap((attachment) => (attachment.role === "pending" ? [attachment.deadline] : []));
    if (this.room?.hostAwayUntil != null) deadlines.push(this.room.hostAwayUntil);
    if (this.room?.renewAt !== undefined) deadlines.push(this.room.renewAt);
    return deadlines.length ? Math.min(...deadlines) : undefined;
  }

  private async wakeAt(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || time < current) await this.ctx.storage.setAlarm(time);
  }

  private async hostHello(socket: WebSocket, route: Route, message: string | ArrayBuffer): Promise<void> {
    // From here the socket is no host yet, so a close during the awaits below is not seen by `disconnected`; check
    // before using it. Marked first, so a refused hello's socket takes no second message while it closes.
    this.detach(socket);
    const hello = parseHostHello(typeof message === "string" ? message : undefined);
    if (!hello) { refuse(socket, relayText.badSetup, closeCode.badSetup); return; }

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

    // A resume connection names an existing room; it may not create one under a code of its choosing.
    if (route.intent !== "create" || this.room) { refuse(socket, relayText.createRefused, closeCode.busy); return; }
    const full = await this.claim(route.ip, route.code);
    if (full) { refuse(socket, relayText.networkFull(full), closeCode.busy); return; }
    // Closed while claiming: nobody will ever learn this room's code, so give the slot back.
    if (socket.readyState !== WebSocket.OPEN) { await this.release(route.ip, route.code); return; }
    this.room = { code: route.code, resumeToken: randomToken(), ownerIp: route.ip, nextConnection: 1, hostAwayUntil: null, renewAt: Date.now() + this.renewalMs };
    await this.ctx.storage.put("room", this.room);
    await this.wakeAt(this.room.renewAt as number);
    this.viewers.clear();
    socket.serializeAttachment({ role: "host" } satisfies Attachment);
    control(socket, { t: "created", watch: 1, code: this.room.code, resumeToken: this.room.resumeToken });
  }

  private async resume(socket: WebSocket, route: Route, hello: Extract<HostHello, { t: "resume" }>): Promise<void> {
    const room = this.room;
    const token = room && canonicalRoomCode(String(hello.code ?? "")) === room.code && typeof hello.resumeToken === "string"
      ? await this.matchingToken(room, hello.resumeToken) : undefined;
    if (token === undefined || !room) { refuse(socket, relayText.resumeRefused, closeCode.notFound); return; }
    // Ending frees a slot rather than taking one, so it needs none on the network asking.
    if (hello.end === true) {
      await this.closeRoom(relayText.hostEnded);
      refuse(socket, relayText.hostEnded, closeCode.ended);
      return;
    }
    // A host closed for falling behind leaves its backlog held too, so a host that keeps resuming and stalling could
    // otherwise pile one up per connection. Its latest connection's backlog never counts here, so a host whose network
    // died while the room was full gets straight back in; older ones do, and the host has one place beyond the
    // participant limit. A host retries a busy refusal until those backlogs are delivered, dropped or expired.
    if (this.participants().length + this.held.places({ exceptHost: true }) > this.maxParticipants) {
      refuse(socket, relayText.clearing, closeCode.busy);
      return;
    }
    // The room moves to the network now hosting it, so it cannot be held from one network while it counts against another.
    if (room.ownerIp !== route.ip) {
      const full = await this.claim(route.ip, room.code);
      if (full) { refuse(socket, relayText.networkFull(full), closeCode.busy); return; }
      // Closed while claiming: give the new slot back and leave the room as it was, waiting for its host.
      if (socket.readyState !== WebSocket.OPEN) { await this.release(route.ip, room.code, room.ownerIp); return; }
      const previousIp = room.ownerIp;
      room.ownerIp = route.ip;
      room.renewAt = Date.now() + this.renewalMs;
      await this.ctx.storage.put("room", room);
      // The room has moved either way. An old network that can't be told now is told when the room closes,
      // rather than keeping the slot until it goes stale a day later.
      try { await this.release(previousIp, room.code, route.ip); } catch {
        room.owedReleases = [...new Set([...(room.owedReleases ?? []), previousIp])];
        await this.ctx.storage.put("room", room);
      }
    }
    // Closed while checking: leave the room as it was, waiting for its host.
    if (socket.readyState !== WebSocket.OPEN) return;
    // Never confirm a room that has ended; its close released whichever network held it.
    if (this.room !== room) { refuse(socket, relayText.resumeRefused, closeCode.notFound); return; }
    const previous = this.host();
    if (previous) {
      this.detach(previous);
      try { previous.close(closeCode.hostReplaced, relayText.hostReplaced); } catch { /* already closing */ }
      this.chargeBacklog(previous, "host");
    }
    this.viewers.clear();
    socket.serializeAttachment({ role: "host" } satisfies Attachment);
    room.hostAwayUntil = null;
    // A room saved before claims were renewed renews its own now.
    room.renewAt ??= Date.now();
    keepToken(room, token);
    const resumeToken = hello.rotate === true ? randomToken() : undefined;
    if (resumeToken) issueToken(room, resumeToken);
    // Saved before the host hears of its new token: what a room sends waits for what it stored.
    await this.ctx.storage.put("room", room);
    await this.wakeAt(room.renewAt);
    const participants = this.participants();
    control(socket, { t: "resumed", watch: 1, code: room.code, conns: participants.map((participant) => participant.conn), ...(resumeToken ? { resumeToken } : {}) });
    for (const participant of participants) control(participant.socket, { t: "host", status: "back" });
  }

  private async matchingToken(room: RoomState, received: string): Promise<string | undefined> {
    for (const token of resumeTokens(room)) if (await secretMatches(token, received)) return token;
    return undefined;
  }

  /**
   * Count a room against `network`, and an IPv6 one against its wider network too; returns the limit that refuses it, if one does.
   * `renewing`: the room is open already, so it is never refused.
   */
  private async claim(network: string, code: string, renewing = false): Promise<number | undefined> {
    const limit = this.maxRoomsPerIp;
    if (!(await this.network(network).claim(code, renewing ? Infinity : limit))) return limit;
    const group = networkGroup(network);
    if (group === network || await this.network(group).claim(code, renewing ? Infinity : limit * networkGroupShare)) return undefined;
    await this.network(network).release(code);
    return limit * networkGroupShare;
  }

  /** Undo `claim`. `now`: the network the room counts against instead, if any, whose wider network may be the same. */
  private async release(network: string, code: string, now?: string): Promise<void> {
    await this.network(network).release(code);
    const group = networkGroup(network);
    if (group !== network && (now === undefined || networkGroup(now) !== group)) await this.network(group).release(code);
  }

  private network(name: string): DurableObjectStub<Network> { return this.env.NETWORKS.get(this.env.NETWORKS.idFromName(name)); }

  private async renewClaim(room: RoomState): Promise<void> {
    const network = room.ownerIp;
    let next = this.renewalMs;
    // Tried again well before the claim is forgotten.
    try { await this.claim(network, room.code, true); } catch { next /= 12; }
    // Closed or moved meanwhile: the release may have come before the claim, so make sure of it.
    if (this.room !== room) { await this.release(network, room.code).catch(() => undefined); return; }
    if (room.ownerIp !== network) { await this.release(network, room.code, room.ownerIp).catch(() => undefined); return; }
    room.renewAt = Date.now() + next;
    await this.ctx.storage.put("room", room);
  }

  /** Whether a new connection from `network` can have a participant place, taking one from an unadmitted connection if it must (see `findPlace`). */
  private makePlace(network: string): Refusal | undefined {
    if (!this.room) return { reason: relayText.roomNotFound, code: closeCode.notFound, fatal: true };
    const busy = { reason: relayText.placesBusy, code: closeCode.busy, fatal: false };
    if (!this.joins.take(networkGroup(network)).allowed) return busy;
    // One network's held backlogs can't take every place: past half of them it waits, and everyone else still gets in.
    if (this.held.places({ network: networkGroup(network) }) > this.maxParticipants / 2) return { ...busy, reason: relayText.clearing };
    const place = findPlace(this.participants(), { network, limit: this.maxParticipants, held: this.held.places(), hostPresent: this.host() !== undefined, now: Date.now() });
    if (!place.ok) return { reason: place.reason, code: place.code, fatal: place.fatal };
    if (place.displaces) this.dropParticipant(place.displaces.socket, place.displaces.conn, busy.reason, busy.code, busy.fatal);
    return undefined;
  }

  private async addParticipant(socket: WebSocket, network: string): Promise<void> {
    const room = this.room as RoomState;
    const conn = room.nextConnection++;
    // Before the write, so a connection that arrives during it finds this place taken.
    socket.serializeAttachment({ role: "participant", conn, network, joinedAt: Date.now(), stage: "new" } satisfies Attachment);
    await this.ctx.storage.put("room", room);
    const host = this.host();
    if (host) control(host, { t: "open", conn });
    else control(socket, { t: "host", status: "away", ...(room.hostAwayUntil ? { waitMs: Math.max(0, room.hostAwayUntil - Date.now()) } : {}) });
  }

  /** Note what a frame between the host and a participant says about the handshake; saved only when it changes. */
  private advance({ socket, ...place }: ParticipantSocket, from: "host" | "participant"): void {
    const stage = nextStage(place.stage, from);
    if (stage !== place.stage) socket.serializeAttachment({ ...place, stage } satisfies Attachment);
  }

  private fromParticipant(participant: ParticipantSocket, message: string | ArrayBuffer): void {
    const { socket, conn, stage } = participant;
    let limits = this.participantLimits.get(conn);
    if (!limits) {
      limits = { frames: new TokenBucket(relayLimits.participantFrames), bytes: new TokenBucket(relayLimits.participantBytes) };
      this.participantLimits.set(conn, limits);
    }
    const verdict = admitParticipantFrame(typeof message !== "string", typeof message === "string" ? message.length : message.byteLength, limits, stage);
    if (!verdict.ok) { this.dropParticipant(socket, conn, verdict.reason, verdict.code, verdict.fatal); return; }
    const host = this.host();
    if (!host || !this.deliver(host, encodePipeData(pipeOp.direct, conn, new Uint8Array(message as ArrayBuffer)))) {
      control(socket, { t: "error", message: relayText.hostReconnecting });
      return;
    }
    this.advance(participant, "participant");
  }

  private fromHost(socket: WebSocket, message: string | ArrayBuffer): void {
    const [budget, size] = typeof message === "string" ? [this.hostTextBytes, message.length] : [this.hostBytes, message.byteLength];
    if (!this.hostFrames.take().allowed || !budget.take(Math.max(1, size)).allowed) { this.dropHost(socket, closeCode.rateLimited, relayText.rateLimited); return; }
    if (typeof message === "string") {
      const request = parseHostRequest(message);
      if (request?.t === "watch") return this.viewers.publish(request);
      if (request?.t === "token-saved") {
        if (this.room && keepToken(this.room, request.resumeToken)) void this.ctx.storage.put("room", this.room);
        return;
      }
      const target = request && this.participants().find((participant) => participant.conn === request.conn);
      if (target) this.dropParticipant(target.socket, target.conn, request.reason, request.code, request.fatal);
      return;
    }
    let frame: ReturnType<typeof decodePipeData>;
    try { frame = decodePipeData(new Uint8Array(message)); } catch { control(socket, { t: "error", message: relayText.invalidFrame }); return; }
    if (frame.op === pipeOp.broadcast) {
      // Participants skip what was broadcast before the host admitted them, so nobody else is sent it.
      for (const participant of this.participants()) if (participant.stage === "admitted") this.deliver(participant.socket, frame.payload);
      return;
    }
    const target = this.participants().find((participant) => participant.conn === frame.conn);
    if (target && this.deliver(target.socket, frame.payload)) this.advance(target, "host");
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
    if (attachment.role === "participant") this.dropParticipant(socket, attachment.conn, relayText.tooSlow, closeCode.tooSlow, false);
    else if (attachment.role === "host") this.dropHost(socket, closeCode.tooSlow, relayText.tooSlow);
    return false;
  }

  /** Close the host's connection with a code its client reconnects on, and tell participants now that it is away. */
  private dropHost(socket: WebSocket, code: number, reason: string): void {
    this.detach(socket);
    closeSocket(socket, code, reason);
    this.chargeBacklog(socket, "host");
    void this.hostAway();
  }

  /**
   * Close a participant's connection and tell the host now, rather than when the close handshake finishes.
   * `fatal` refuses it (a coded error control, then the close); otherwise it only closes, so the participant reconnects.
   */
  private dropParticipant(socket: WebSocket, conn: number, reason: string, code: number, fatal: boolean): void {
    this.detach(socket);
    this.participantLimits.delete(conn);
    if (fatal) refuse(socket, reason, code);
    else closeSocket(socket, code, reason);
    this.chargeBacklog(socket, "participant");
    const host = this.host();
    if (host) control(host, { t: "close", conn });
  }

  private async disconnected(socket: WebSocket, code: number): Promise<void> {
    const attachment = socket.deserializeAttachment() as Attachment;
    this.detach(socket);
    if (attachment.role === "participant") {
      this.participantLimits.delete(attachment.conn);
      const host = this.host();
      if (host) control(host, { t: "close", conn: attachment.conn });
      return;
    }
    if (attachment.role !== "host" || !this.room) return;
    if (code === 1000) { await this.closeRoom(relayText.hostEnded); return; }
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
      this.detach(socket);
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
      try { await this.release(ip, room.code); } catch { /* it goes stale in a day */ }
    }
    await this.release(room.ownerIp, room.code);
  }
}

/** A room that somehow never released its network is forgotten after a day (`ROOM_CLAIM_MS`); an open one renews its claim twice in that time. */
const roomClaimMs = 24 * 60 * 60 * 1_000;

/** Counts the open rooms hosted from one network, or from the wider network of several (`networkGroup`). */
export class Network extends DurableObject<Env> {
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
    const cutoff = Date.now() - numberVar(this.env.ROOM_CLAIM_MS, roomClaimMs);
    for (const [code, openedAt] of Object.entries(rooms)) if (openedAt < cutoff) delete rooms[code];
    return rooms;
  }
}
