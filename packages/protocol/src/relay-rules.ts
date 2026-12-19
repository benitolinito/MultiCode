/**
 * The rules a relay applies to the sockets it serves, shared by the Node relay, the Cloudflare Worker and the CLI's
 * direct listener (where the host is the relay). Each keeps only its own socket handling. No zod and no Node
 * modules, so the Worker can use it; exported as `@multicode/protocol/relay-rules`.
 */
import type { TokenBucket } from "./limits.js";
import { type HostControl, closeCode, kickDisposition, maxSealedPayloadBytes, relayOutdatedMessage, roomCodeFromPath } from "./pipe.js";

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
  networkFull: (limit: number) => `This network already has ${limit} open rooms`,
  hostReconnecting: "The host is reconnecting; that message was not delivered.",
  rateLimited: "Rate limit exceeded",
  tooLarge: "Message is too large",
  binaryOnly: "Room messages must be binary",
  invalidFrame: "Invalid data frame",
  removed: "Removed by the host",
  tooSlow: "Connection is too slow to keep up with the room",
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

/** A host control a relay acts on once the room is open: a viewer frame to publish, or a participant to remove. */
export type HostRequest =
  | Extract<HostControl, { t: "watch" }>
  | { t: "kick"; conn: number; reason: string; code: number; fatal: boolean };

/** A text message from a room's host, read as a request; undefined for anything a relay ignores. */
export function parseHostRequest(text: string): HostRequest | undefined {
  const message = parseObject(text);
  if (message?.t === "watch") return message as Extract<HostControl, { t: "watch" }>;
  if (message?.t !== "kick") return undefined;
  const kick = message as Extract<HostControl, { t: "kick" }>;
  if (!Number.isInteger(kick.conn) || typeof kick.reason !== "string") return undefined;
  return { t: "kick", conn: kick.conn, reason: kick.reason.slice(0, 200) || relayText.removed, ...kickDisposition(kick) };
}

/** The per-participant buckets every relay keeps (`relayLimits.participantFrames` and `participantBytes`). */
export interface ParticipantBuckets { frames: TokenBucket; bytes: TokenBucket }

/**
 * Whether a relay passes a participant's message on to the host, or how it drops the participant. `fatal` drops
 * get an error control with the code before the close; the others are a plain close the client reconnects after.
 */
export type FrameVerdict = { ok: true } | { ok: false; code: number; reason: string; fatal: boolean };

export function admitParticipantFrame(isBinary: boolean, byteLength: number, buckets: ParticipantBuckets): FrameVerdict {
  if (!isBinary) return { ok: false, code: closeCode.binaryOnly, reason: relayText.binaryOnly, fatal: true };
  // The host gets this with a pipe header in front, so anything larger would not fit in its frame limit.
  if (byteLength > maxSealedPayloadBytes) return { ok: false, code: closeCode.tooLarge, reason: relayText.tooLarge, fatal: false };
  if (!buckets.frames.take().allowed || !buckets.bytes.take(Math.max(1, byteLength)).allowed) {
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
