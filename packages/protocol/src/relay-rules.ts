/**
 * The rules a relay applies to the sockets it serves, shared by the Node relay, the Cloudflare Worker and the CLI's
 * direct listener (where the host is the relay). Each keeps only its own socket handling. No zod and no Node
 * modules, so the Worker can use it; exported as `@multicode/protocol/relay-rules`.
 */
import { type TokenBucket, networkGroup } from "./limits.js";
import { type HostControl, type RelayControl, canonicalRoomCode, closeCode, kickDisposition, maxSealedPayloadBytes, relayOutdatedMessage, roomCodeFromPath } from "./pipe.js";

/**
 * What relays say when they refuse or drop a connection. FROZEN: deployed clients match these (fatalCloseReason,
 * isRoomGoneClose), so never reword one. The conformance suite keeps its own copies on purpose.
 */
export const relayText = Object.freeze({
  roomNotFound: "Room not found. It may have ended; ask the host for a new invite.",
  participantLimit: (limit: number) => `Room participant limit of ${limit} reached`,
  hostEnded: "The host ended the room",
  hostGone: "The host did not reconnect",
  hostReplaced: "Host connection replaced",
  resumeRefused: "This room has closed or the resume credentials are invalid",
  setupTimedOut: "Room setup timed out",
  badSetup: "Expected a room create or resume request",
  createRefused: "Could not create the room; try again",
  networkBusy: "This network has made too many connections to the relay; try again in a minute",
  networkFull: (limit: number) => `This network already has ${limit} open rooms`,
  hostReconnecting: "The host is reconnecting; that message was not delivered.",
  rateLimited: "Rate limit exceeded",
  tooLarge: "Message is too large",
  binaryOnly: "Room messages must be binary",
  invalidFrame: "Invalid data frame",
  removed: "Removed by the host",
  tooSlow: "Connection is too slow to keep up with the room",
  placesBusy: "The room is busy with new connections; trying again shortly",
  clearing: "The relay is still clearing this room's old connections",
});

/**
 * Which kind of connection a WebSocket upgrade path asks for: the host's, a participant's for a room code, or one
 * from a client older than the pipe protocol (0.4.12 and earlier, which used `/host` and `/rooms/<code>`). Undefined
 * for anything else.
 */
export type RelayRoute = { kind: "host" } | { kind: "participant"; code: string } | { kind: "outdated" };

export function relayRoute(pathname: string): RelayRoute | undefined {
  if (pathname === "/v3/host") return { kind: "host" };
  const code = roomCodeFromPath(pathname);
  if (code) return { kind: "participant", code };
  if (pathname === "/host" || /^\/rooms\/[^/]+$/.test(pathname)) return { kind: "outdated" };
  return undefined;
}

/**
 * What a relay sends a client older than the pipe protocol, then how it closes: those clients expect a JSON
 * `room.error`, and show its message.
 */
export const outdatedClientRefusal = Object.freeze({
  message: JSON.stringify({ type: "room.error", message: relayOutdatedMessage, fatal: true }),
  code: closeCode.outdated,
  reason: "Update MultiCode",
});

export type HostHello = Extract<HostControl, { t: "create" } | { t: "resume" }>;

/** A host's first message, if it is a room create or resume request; `text` is undefined for a binary message. */
export function parseHostHello(text: string | undefined): HostHello | undefined {
  const message = parseObject(text);
  return message?.t === "create" || message?.t === "resume" ? message as HostHello : undefined;
}

/** A host control a relay acts on once the room is open: a viewer frame to publish, a resume token to keep, or a participant to remove. */
export type HostRequest =
  | Extract<HostControl, { t: "watch" | "token-saved" }>
  | { t: "kick"; conn: number; reason: string; code: number; fatal: boolean };

/** A text message from a room's host, read as a request; undefined for anything a relay ignores. */
export function parseHostRequest(text: string): HostRequest | undefined {
  const message = parseObject(text);
  if (message?.t === "watch") return message as Extract<HostControl, { t: "watch" }>;
  if (message?.t === "token-saved") {
    const { resumeToken } = message as { resumeToken?: unknown };
    return typeof resumeToken === "string" ? { t: "token-saved", resumeToken } : undefined;
  }
  if (message?.t !== "kick") return undefined;
  const kick = message as Extract<HostControl, { t: "kick" }>;
  if (!Number.isInteger(kick.conn) || typeof kick.reason !== "string") return undefined;
  return { t: "kick", conn: kick.conn, reason: kick.reason.slice(0, 200) || relayText.removed, ...kickDisposition(kick) };
}

/**
 * A relay's message to its host, or undefined for one of no known shape: the relay is not trusted, so nothing it sends
 * may reach code that expects better.
 */
export function parseRelayControl(text: string): RelayControl | undefined {
  const message = parseObject(text) as Record<string, unknown> | undefined;
  if (!message) return undefined;
  const { t, code, conn, conns, resumeToken, message: said } = message;
  const isConn = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffff_ffff;
  const isCode = (value: unknown) => typeof value === "string" && canonicalRoomCode(value) !== undefined;
  const isToken = (value: unknown) => typeof value === "string" && value.length > 0;
  const known = t === "open" || t === "close" ? isConn(conn)
    : t === "created" ? isCode(code) && isToken(resumeToken)
    : t === "resumed" ? isCode(code) && Array.isArray(conns) && conns.every(isConn) && (resumeToken === undefined || isToken(resumeToken))
    : t === "error" && typeof said === "string" && (code === undefined || Number.isInteger(code));
  return known ? message as unknown as RelayControl : undefined;
}

/** The tokens that resume a room. `issuedTokens`: ones given out by `rotate` that no host has yet shown it saved. */
export interface ResumeTokens { resumeToken: string; issuedTokens?: string[] }

/** Unconfirmed tokens a room keeps. A host that resumes again with the old one never saved these, so the oldest go first. */
const maxIssuedTokens = 4;

/** Every token that resumes the room now. */
export function resumeTokens(room: ResumeTokens): string[] { return [room.resumeToken, ...(room.issuedTokens ?? [])]; }

/**
 * On a host's connection to resume a room: shows, before its first message, that it holds a token of the room, so a relay
 * that is turning strangers away lets it in. Not the token itself, since headers end up in more places than messages do;
 * it resumes nothing. A relay that doesn't know the header ignores it.
 */
export const resumeProofHeader = "x-multicode-resume-proof";

/** What `resumeProofHeader` holds the SHA-256 of, in lowercase hex. */
export const resumeProofText = (token: string): string => `multicode resume proof\0${token}`;

/** What `resumeProofHeader` holds for `token`. */
export async function resumeProof(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resumeProofText(token)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Give `token`, a new one, to the host that is resuming. The others keep working until `keepToken`, and each resume
 * gets one of its own, so a machine that held the room before never knows the one that is kept.
 */
export function issueToken(room: ResumeTokens, token: string): void {
  room.issuedTokens = [...(room.issuedTokens ?? []), token].slice(-maxIssuedTokens);
}

/**
 * A host saved `token` (it said so, or resumed with it): from now on it is the only one that works. Returns whether
 * that changed anything; an unknown token does not.
 */
export function keepToken(room: ResumeTokens, token: string): boolean {
  if (!room.issuedTokens?.includes(token)) return false;
  room.resumeToken = token;
  delete room.issuedTokens;
  return true;
}

/**
 * How far a participant's connection has come. A relay can't read the handshake, but it sees its shape, the same with
 * every host since the pipe protocol: the host sends each new connection a challenge, the participant answers, and only
 * one that holds the room key gets another frame; any other is kicked. So a host needs to say nothing for a relay to
 * know whom it has admitted, and a host's handshake must keep that shape.
 */
export type PlaceStage = "new" | "challenged" | "answered" | "admitted";

/** The stage after a frame `from` one side to the other: a host's broadcasts are no part of the handshake. */
export function nextStage(stage: PlaceStage, from: "host" | "participant"): PlaceStage {
  if (from === "host") return stage === "new" ? "challenged" : stage === "answered" ? "admitted" : stage;
  return stage === "challenged" ? "answered" : stage;
}

/** A connection that takes one of a room's participant places. Plain data, so the Worker can keep it with the socket. */
export interface Place {
  /** The client's `networkKey`. */
  network: string;
  joinedAt: number;
  stage: PlaceStage;
}

/** How long a connection may keep its place unadmitted before another from its own network can have it: several times a slow handshake. */
const handshakeGraceMs = 5_000;

/** Whether a connection gets a place, and which unadmitted one it takes that from; a refusal is as in `FrameVerdict`. */
export type PlaceVerdict<T> = { ok: true; displaces?: T } | { ok: false; code: number; reason: string; fatal: boolean };

/**
 * A participant place for a new connection from `network`. Whoever has the room's code can connect without holding its
 * key, and a whole office may share one address, so there is no limit per network. Instead a connection the host has not
 * admitted keeps its place only while nobody else needs it: in a full room a new connection takes the oldest such place
 * from the network that holds the most of them. A network takes one of its own only after `handshakeGraceMs`, so
 * people who arrive together don't push each other out. `held`: places taken by connections already closed.
 */
export function findPlace<T extends Place>(places: readonly T[], { network, limit, held = 0, hostPresent, now }: { network: string; limit: number; held?: number; hostPresent: boolean; now: number }): PlaceVerdict<T> {
  if (places.length + held < limit) return { ok: true };
  const waiting = places.filter((place) => place.stage !== "admitted");
  if (places.length - waiting.length >= limit) return { ok: false, code: closeCode.full, reason: relayText.participantLimit(limit), fatal: true };
  const busy = { ok: false, code: closeCode.busy, reason: waiting.length ? relayText.placesBusy : relayText.clearing, fatal: false } as const;
  if (places.length - 1 + held >= limit) return busy;
  const byNetwork = new Map<string, T[]>();
  for (const place of waiting) byNetwork.set(networkGroup(place.network), [...(byNetwork.get(networkGroup(place.network)) ?? []), place]);
  const most = Math.max(0, ...[...byNetwork.values()].map((group) => group.length));
  const own = byNetwork.get(networkGroup(network)) ?? [];
  const candidates = own.length < most ? [...byNetwork.values()].filter((group) => group.length === most).flat()
    : hostPresent ? own.filter((place) => now - place.joinedAt >= handshakeGraceMs) : [];
  const displaces = candidates.reduce<T | undefined>((oldest, place) => (!oldest || place.joinedAt < oldest.joinedAt ? place : oldest), undefined);
  return displaces ? { ok: true, displaces } : busy;
}

/** How many connections that hold no place one network may have, and all networks together before each gets few. */
const maxIdlePerNetwork = 128;
const maxIdle = 512;
const maxIdleWhenCrowded = 8;

/**
 * Whether to refuse a new connection because of those that hold no place: a host's that has not said hello, or ones
 * closed whose other end has not answered. `idle` of them in all, `own` of its network. Past `limit` only the networks
 * with several are refused, so a few of them can't keep everyone else out; past four times that, everyone is.
 */
export function idleLimitReached(idle: number, own: number, limit = maxIdle): boolean {
  return own >= (idle < limit ? maxIdlePerNetwork : maxIdleWhenCrowded) || idle >= limit * 4;
}

/** The most a participant may send before the host admits it: its answer to the challenge is a few KiB. */
export const maxUnadmittedBytes = 32 * 1024;

/** The per-participant buckets every relay keeps (`relayLimits.participantFrames` and `participantBytes`), and what it sent unadmitted. */
export interface ParticipantBuckets { frames: TokenBucket; bytes: TokenBucket; unadmittedBytes?: number }

/**
 * Whether a relay passes a participant's message on to the host, or how it drops the participant. `fatal` drops
 * get an error control with the code before the close; the others are a plain close the client reconnects after.
 */
export type FrameVerdict = { ok: true } | { ok: false; code: number; reason: string; fatal: boolean };

export function admitParticipantFrame(isBinary: boolean, byteLength: number, buckets: ParticipantBuckets, stage: PlaceStage): FrameVerdict {
  if (!isBinary) return { ok: false, code: closeCode.binaryOnly, reason: relayText.binaryOnly, fatal: true };
  // The host gets this with a pipe header in front, so anything larger would not fit in its frame limit.
  if (byteLength > maxSealedPayloadBytes) return { ok: false, code: closeCode.tooLarge, reason: relayText.tooLarge, fatal: false };
  if (stage !== "admitted") buckets.unadmittedBytes = (buckets.unadmittedBytes ?? 0) + Math.max(1, byteLength);
  if (!buckets.frames.take().allowed || !buckets.bytes.take(Math.max(1, byteLength)).allowed || (stage !== "admitted" && (buckets.unadmittedBytes as number) > maxUnadmittedBytes)) {
    return { ok: false, code: closeCode.rateLimited, reason: relayText.rateLimited, fatal: false };
  }
  return { ok: true };
}

function parseObject(text: string | undefined): { t?: unknown } | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as { t?: unknown } : undefined;
}
