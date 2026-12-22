/**
 * The per-frame rules every MultiCode relay applies, so they are written once: the Node relay (packages/relay), the
 * Worker relay (apps/relay-worker) and a host serving its room itself (`DirectTransport`, which is the relay for its
 * participants). It imports only the zod-free pipe and limits modules, so it is safe for Workers; exported only as
 * `@multicode/protocol/relay-rules`.
 */
import { TokenBucket, relayLimits } from "./limits.js";
import { canonicalRoomCode, closeCode, kickDisposition, maxSealedPayloadBytes, type HostControl, type WatchFrame } from "./pipe.js";

/**
 * FROZEN: what relays say when they refuse or drop a connection. Deployed clients match these texts (see
 * `fatalCloseReason` and `routineCloseReason` in pipe.ts), so never reword one; add a new entry instead.
 */
export const relayText = Object.freeze({
  binaryOnly: "Room messages must be binary",
  tooLarge: "Message is too large",
  rateLimited: "Rate limit exceeded",
  tooSlow: "Connection is too slow to keep up with the room",
  badSetup: "Expected a room create or resume request",
  setupTimeout: "Room setup timed out",
  resumeRefused: "This room has closed or the resume credentials are invalid",
  createRefused: "Could not create the room; try again",
  relayFull: "The relay has reached its room limit; try again later",
  clearing: "The relay is still clearing this room's old connections",
  hostEnded: "The host ended the room",
  hostGone: "The host did not reconnect",
  hostReplaced: "Host connection replaced",
  hostReconnecting: "The host is reconnecting; that message was not delivered.",
  roomNotFound: "Room not found. It may have ended; ask the host for a new invite.",
  roomClosed: "Room is closed",
  invalidFrame: "Invalid data frame",
  removed: "Removed by the host",
  outdated: "Update MultiCode",
  relayRestarting: "The relay is restarting",
});

/** FROZEN, like `relayText`: a host's network holds as many rooms as the relay allows. */
export const networkFullText = (limit: number): string => `This network already has ${limit} open rooms`;
/** FROZEN, like `relayText`: the room has as many participants as it allows. */
export const participantLimitText = (limit: number): string => `Room participant limit of ${limit} reached`;

/**
 * A relay closes a reader whose socket holds more than this, with `closeCode.tooSlow`, rather than keep everything
 * sent to it in memory. A host keeps less than this in flight to each reader (`relayReaderInFlightBudgetBytes`).
 */
export const relayReaderMaxBufferedBytes = 4 * 1024 * 1024;
/**
 * The same bound for a host's direct transport, deliberately twice the relays'. There the host is the relay and the
 * backlog is in its own memory, its readers are its own window or the local network, and it paces checkpoint chunks
 * by each socket's backlog (`checkpointPacing.directSocketBytes`) instead of by a relay's. The extra room keeps a
 * burst of broadcasts on top of that from dropping the host's own window. No client depends on its value: a reader
 * dropped by either bound reconnects and catches up.
 */
export const directReaderMaxBufferedBytes = 8 * 1024 * 1024;

/** A participant connection's rate limits (`relayLimits`). */
export interface ParticipantLimits { frames: TokenBucket; bytes: TokenBucket }

export function participantLimits(): ParticipantLimits {
  return { frames: new TokenBucket(relayLimits.participantFrames), bytes: new TokenBucket(relayLimits.participantBytes) };
}

/** Close with `code` and `reason`. `fatal` sends a coded error control first, so the client leaves; otherwise it reconnects. */
export interface Refusal { code: number; reason: string; fatal: boolean }

/**
 * Whether a relay may forward a participant's frame to the host, or how it drops the connection. In this order: a
 * text frame is refused, a frame that would not fit in the host's frame once the pipe header is added is closed, and
 * a connection over its rate limits is closed. Only a binary frame of an acceptable size spends from the limits.
 */
export function participantFrameRefusal(binary: boolean, byteLength: number, limits: ParticipantLimits): Refusal | undefined {
  if (!binary) return { code: closeCode.binaryOnly, reason: relayText.binaryOnly, fatal: true };
  if (byteLength > maxSealedPayloadBytes) return { code: closeCode.tooLarge, reason: relayText.tooLarge, fatal: false };
  if (!limits.frames.take().allowed || !limits.bytes.take(Math.max(1, byteLength)).allowed) return { code: closeCode.rateLimited, reason: relayText.rateLimited, fatal: false };
  return undefined;
}

/**
 * Whether a host connection may create a room. One whose URL names a room (`?room=`) may only resume it, even when
 * the name is not a valid room code; `code` is then the canonical code, or undefined.
 */
export function hostRoute(search: URLSearchParams): { resume: false } | { resume: true; code: string | undefined } {
  return search.has("room") ? { resume: true, code: canonicalRoomCode(search.get("room") ?? "") } : { resume: false };
}

/** A host's first message, checked. `code` is the canonical room code, or undefined; so is a `resumeToken` that is not a string. */
export type HostHello = { t: "create" } | { t: "resume"; code: string | undefined; resumeToken: string | undefined; end: boolean };

/**
 * Read a host's first message; undefined means anything else, which a relay refuses with `closeCode.badSetup` and
 * `relayText.badSetup`. `text` is undefined for a binary frame.
 */
export function parseHostHello(text: string | undefined): HostHello | undefined {
  let message: unknown;
  try { message = JSON.parse(text ?? ""); } catch { return undefined; }
  if (!message || typeof message !== "object") return undefined;
  const hello = message as Record<string, unknown>;
  if (hello.t === "create") return { t: "create" };
  if (hello.t !== "resume") return undefined;
  // Only a string names a room. String() of anything else can throw: `{"toString":1}` is valid JSON.
  const code = typeof hello.code === "string" ? canonicalRoomCode(hello.code) : undefined;
  return { t: "resume", code, resumeToken: typeof hello.resumeToken === "string" ? hello.resumeToken : undefined, end: hello.end === true };
}

/** A host's kick, with the reason to give and the close code and fatality the relay honours (`kickDisposition`). */
export type HostKick = { t: "kick"; conn: number; reason: string; code: number; fatal: boolean };

/**
 * Read a host's text frame once its room is set up: a viewer snapshot (which `ViewerFeed.publish` checks) or a kick.
 * Anything else is ignored, so undefined.
 */
export function parseHostControl(text: string): WatchFrame | HostKick | undefined {
  let message: HostControl;
  try { message = JSON.parse(text) as HostControl; } catch { return undefined; }
  if (!message || typeof message !== "object") return undefined;
  if (message.t === "watch") return message;
  if (message.t === "kick" && Number.isInteger(message.conn) && typeof message.reason === "string") {
    return { t: "kick", conn: message.conn, reason: message.reason.slice(0, 200) || relayText.removed, ...kickDisposition(message) };
  }
  return undefined;
}
