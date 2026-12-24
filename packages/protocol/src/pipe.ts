/**
 * The relay's wire format. The relay is a pipe: it creates rooms, connects
 * people to the host, and forwards end-to-end encrypted frames it cannot read.
 * Everything a room means (who may prompt, the queue, approvals) is decided
 * by the host, inside the encrypted session in `session.ts`.
 *
 * Host ↔ relay text frames are JSON control messages. Binary frames carry
 * data: one opcode byte, a 32-bit connection number, then the sealed payload.
 * Participant ↔ relay binary frames are the sealed payload alone; text frames
 * from the relay are `ParticipantControl` notices.
 */

export const pipeProtocolVersion = 3 as const;
/** The public relay. The VS Code `multicode.relayUrl` setting's default in apps/vscode/package.json must match. */
export const publicRelayUrl = "wss://multicode-relay.blin97198.workers.dev";
/** Largest WebSocket message the relay accepts, in bytes. */
export const maxPipeFrameBytes = 256 * 1024;
/** Five bytes of opcode and connection number precede host ↔ relay data. */
export const pipeDataHeaderBytes = 5;
/** Largest sealed payload that fits in one frame on every hop. */
export const maxSealedPayloadBytes = maxPipeFrameBytes - pipeDataHeaderBytes;
/**
 * The most a host may keep in flight (sent and not yet acknowledged) to one
 * reader. Relays may close a reader whose backlog grows past 4 MiB (both
 * MultiCode relays do, with `closeCode.tooSlow`; older Node relays used 1013,
 * and older Workers never closed one); staying under this budget leaves room
 * for the room's broadcasts to the same reader.
 * A host must treat such a close as non-fatal: the reader reconnects and
 * catches up.
 */
export const relayReaderInFlightBudgetBytes = 2.5 * 1024 * 1024;
/** The WebSocket limit on a close reason, in UTF-8 bytes. */
export const maxCloseReasonBytes = 123;

/**
 * `text` cut to at most `maxBytes` UTF-8 bytes on a code-point boundary, so it
 * is always a valid WebSocket close reason. A longer reason makes `close()`
 * throw, in `ws` and in the Workers runtime alike.
 */
export function closeReason(text: string, maxBytes = maxCloseReasonBytes): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const point = char.codePointAt(0) as number;
    // A lone surrogate is encoded as U+FFFD, three bytes.
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return end === text.length ? text : text.slice(0, end);
}

/** Viewer frames can only arrive over the existing host connection. Omit data to revoke. */
export type WatchFrame = { t: "watch"; id: string; data?: string; expires: number };

export type HostControl =
  | WatchFrame
  | { t: "create" }
  /**
   * `end`: end the room instead of taking it over. The relay ends it without
   * counting it against the network asking, so a full network can still end
   * it, and refuses the connection with `closeCode.ended`. Relays that predate
   * it resume the room as usual, and the host then ends it with a 1000 close.
   * `rotate`: answer with a new resume token, so the one it resumed with,
   * which another machine may hold (a room handoff sends it), can be retired.
   */
  | { t: "resume"; code: string; resumeToken: string; end?: boolean; rotate?: boolean }
  /**
   * The host has saved the resume token its `rotate` was answered with, so every other token of the room stops
   * working. Only sent to a relay that issued one. Until then the token it resumed with works too, so a host that
   * stops, or loses the reply, before saving the new one can still come back.
   */
  | { t: "token-saved"; resumeToken: string }
  /**
   * Close one connection, for example one that never proved it holds the room
   * key. `fatal: false` asks it to reconnect instead (the host restarted, say):
   * the relay closes it without telling it the room is over. `code` picks the
   * close code from `fatalKickCodes` or `reconnectKickCodes`; relays that
   * predate it read only `fatal`. Build one with `kickControl`.
   */
  | { t: "kick"; conn: number; reason: string; fatal?: boolean; code?: number };

/** `code` is present iff a close with that code follows. */
type ErrorControl = { t: "error"; message: string; fatal?: boolean; code?: number };

export type RelayControl =
  | { t: "created"; code: string; resumeToken: string; watch?: 1 }
  /**
   * `conns` lists the connections still open, so the host can reconcile after a reconnect. `resumeToken` only answers
   * `rotate`: a new token to save, then confirm with `token-saved`. Relays that predate it send none.
   */
  | { t: "resumed"; code: string; conns: number[]; watch?: 1; resumeToken?: string }
  | { t: "open"; conn: number }
  | { t: "close"; conn: number }
  | ErrorControl;

export type ParticipantControl =
  /** `waitMs`: how much longer the relay keeps the room open for its host. */
  | { t: "host"; status: "away" | "back"; waitMs?: number }
  | ErrorControl;

/**
 * WebSocket close codes on every pipe hop. A host that closes its socket with
 * 1000 ends the room. Host-socket only: hostReplaced, setupTimeout, badSetup.
 * busy is mostly for hosts; a relay also closes a participant with it, and
 * no control first, when the room may have a place later (participants
 * reconnect on it): its network connects too often, connections the host has
 * not admitted fill the room, or, on the Worker, closed connections' backlogs
 * do. Host → relay only:
 * hostPaused. Relays and clients from before this
 * table used other codes for some of these, so `closeDisposition` decides by
 * code only where every generation agrees.
 */
export const closeCode = {
  hostReplaced: 4000,
  setupTimeout: 4001,
  badSetup: 4002,
  kicked: 4003,
  notFound: 4004,
  ended: 4005,
  binaryOnly: 4006,
  full: 4007,
  rateLimited: 4008,
  tooLarge: 4009,
  outdated: 4010,
  tooSlow: 4012,
  busy: 4013,
  hostPaused: 4020,
  catchUp: 4021,
  reconnect: 4022,
} as const;

/** Kick codes a relay honours as a fatal refusal; any other fatal kick closes with `kicked`. */
export const fatalKickCodes = [closeCode.kicked, closeCode.ended, closeCode.outdated] as const;
/** Kick codes a relay honours for `fatal: false`; any other closes with `catchUp`. */
export const reconnectKickCodes = [closeCode.catchUp, closeCode.reconnect] as const;

/** The close code and fatality a relay applies to a host's kick, per the allowlists above. */
export function kickDisposition(kick: Extract<HostControl, { t: "kick" }>): { code: number; fatal: boolean } {
  const fatal = kick.fatal !== false;
  const allowed: readonly number[] = fatal ? fatalKickCodes : reconnectKickCodes;
  const code = typeof kick.code === "number" && allowed.includes(kick.code) ? kick.code : fatal ? closeCode.kicked : closeCode.catchUp;
  return { code, fatal };
}

export type KickKind = "removed" | "ended" | "outdated" | "catch-up" | "reconnect";

const kickCodes = { removed: closeCode.kicked, ended: closeCode.ended, outdated: closeCode.outdated, "catch-up": closeCode.catchUp, reconnect: closeCode.reconnect } as const;

/** A kick old relays read exactly as before: they see only `fatal`, which stays absent (fatal) except for the two reconnect kinds. */
export function kickControl(conn: number, reason: string, kind: KickKind): HostControl {
  const code = kickCodes[kind];
  return kind === "catch-up" || kind === "reconnect" ? { t: "kick", conn, reason, fatal: false, code } : { t: "kick", conn, reason, code };
}

/** Sent by relays to clients from before the pipe protocol, as a fatal JSON `room.error`. Frozen text. */
export const relayOutdatedMessage = "This MultiCode version is too old for the relay. Update the MultiCode extension or CLI, then try again.";
/** Sent by a host to clients too old for it. Matches `fatalCloseReason` and fits a close reason. */
export const hostOutdatedMessage = "This MultiCode version is too old for this room's host. Update MultiCode (the extension, or the CLI), then join again.";

/**
 * Close reasons from the relay or host that retrying cannot fix. Legacy path,
 * kept verbatim for relays and hosts that send no close-code table codes; the
 * reasons they match are frozen.
 */
export const fatalCloseReason = /room not found|invalid room|room key|participant limit|room (?:has )?(?:ended|closed)|ended the room|did not reconnect|update multicode|expired/i;
/** Reconnects the host asks for (to catch up, or because a newer connection took over); not errors. Legacy path, verbatim. */
export const routineCloseReason = /^(The host reconnected|The host restarted|Replaced by a newer connection)/;

/**
 * What a client does about a relay error control or a socket close.
 * fatal: leave the room with `message`. reconnect: reconnect, showing
 * `message` if there is one. routine: reconnect silently. notice: show
 * `message` and stay. ignore: nothing (the close that follows decides).
 */
export type Disposition = { kind: "fatal" | "reconnect" | "routine" | "notice" | "ignore"; message?: string; code?: number; outdated: boolean };

const fatalCloseCodes: ReadonlySet<number> = new Set([closeCode.notFound, closeCode.ended, closeCode.binaryOnly, closeCode.full, closeCode.outdated]);
const reconnectCloseCodes: ReadonlySet<number> = new Set([closeCode.reconnect, closeCode.rateLimited, closeCode.tooLarge, closeCode.tooSlow]);

function fatalDisposition(message: string, code: number): Disposition {
  return { kind: "fatal", message: message || (code === closeCode.outdated ? "Update MultiCode" : "The room is no longer available."), code, outdated: code === closeCode.outdated };
}

export function controlDisposition(control: { message: string; fatal?: boolean; code?: number }): Disposition {
  const { message, code } = control;
  if (typeof code === "number") return fatalCloseCodes.has(code) ? fatalDisposition(message, code) : { kind: "ignore", code, outdated: false };
  // Uncoded, from a relay that predates the table. Older relays mark every removal fatal, including the host asking this client to reconnect.
  if (control.fatal && routineCloseReason.test(message)) return { kind: "ignore", outdated: false };
  if (control.fatal) return { kind: "fatal", message, outdated: false };
  return { kind: "notice", message, outdated: false };
}

export function closeDisposition(close: { code: number; reason: string }): Disposition {
  const { code, reason } = close;
  if (fatalCloseCodes.has(code)) return fatalDisposition(reason, code);
  if (code === closeCode.catchUp) return { kind: "routine", code, outdated: false };
  if (reconnectCloseCodes.has(code)) return reason ? { kind: "reconnect", message: reason, code, outdated: false } : { kind: "reconnect", code, outdated: false };
  return legacyCloseDisposition(reason);
}

/** Today's reason-only decision, verbatim, for codes whose meaning differs between relay and host generations (4003, 1001, 1006, 1008, ...). */
export function legacyCloseDisposition(reason: string): Disposition {
  if (reason && fatalCloseReason.test(reason)) return { kind: "fatal", message: reason, outdated: false };
  if (reason && routineCloseReason.test(reason)) return { kind: "routine", outdated: false };
  return reason ? { kind: "reconnect", message: reason, outdated: false } : { kind: "reconnect", outdated: false };
}

/** Whether a host's resume was refused because the room is gone, so retrying is pointless. */
export function isRoomGoneClose(code: number | undefined, message: string): boolean {
  return code === closeCode.notFound || code === closeCode.ended || /room has closed|credentials are invalid|room not found/i.test(message);
}

export const pipeOp = {
  /** Host → relay: deliver to one connection. Relay → host: data from one connection. */
  direct: 1,
  /** Host → relay: deliver to every connection in the room. */
  broadcast: 2,
} as const;
export type PipeOp = (typeof pipeOp)[keyof typeof pipeOp];

export function encodePipeData(op: PipeOp, conn: number, payload: Uint8Array): Uint8Array {
  if (!Number.isInteger(conn) || conn < 0 || conn > 0xffff_ffff) throw new Error("Invalid pipe connection number");
  const frame = new Uint8Array(pipeDataHeaderBytes + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint8(0, op);
  view.setUint32(1, conn);
  frame.set(payload, pipeDataHeaderBytes);
  return frame;
}

export function decodePipeData(frame: Uint8Array): { op: PipeOp; conn: number; payload: Uint8Array } {
  if (frame.byteLength <= pipeDataHeaderBytes) throw new Error("Pipe data frame is too short");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const op = view.getUint8(0);
  if (op !== pipeOp.direct && op !== pipeOp.broadcast) throw new Error("Unknown pipe opcode");
  return { op, conn: view.getUint32(1), payload: frame.subarray(pipeDataHeaderBytes) };
}

/** 32 symbols divide 256 evenly, so `byte % 32` is unbiased. `roomCodePattern` must accept exactly these symbols. */
export const roomCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Ten random bytes → `K7MNP-4XQ2R`. Pure, for tests; use `generateRoomCode` for real codes. */
export function roomCodeFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== 10) throw new Error("A room code takes exactly 10 bytes");
  const raw = Array.from(bytes, (byte) => roomCodeAlphabet[byte % 32]).join("");
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}
/** A new room code from the platform CSPRNG (Node and Workers alike). */
export function generateRoomCode(): string { return roomCodeFromBytes(crypto.getRandomValues(new Uint8Array(10))); }

const roomCodePattern = /^[A-HJ-NP-Z2-9]{10}$/;

/** `K7MNP4XQ2R`, `k7mnp-4xq2r` → `K7MNP-4XQ2R`, or undefined when it is not a room code. */
export function canonicalRoomCode(value: string): string | undefined {
  const compact = value.replace(/-/g, "").toUpperCase();
  return roomCodePattern.test(compact) ? `${compact.slice(0, 5)}-${compact.slice(5)}` : undefined;
}

function pipeUrl(base: string, path: string): URL {
  const url = new URL(base);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("Relay URL must use ws:// or wss://");
  url.hash = "";
  url.search = "";
  url.pathname = `${url.pathname.replace(/\/$/, "").replace(/\/v3\/rooms\/[^/]+$/, "")}${path}`;
  return url;
}

/**
 * Where a host opens its room, or resumes it. Resuming names the room in the
 * URL so a relay that runs each room separately can route the connection.
 */
export function relayHostUrl(base: string, resumeCode?: string): URL {
  const url = pipeUrl(base, "/v3/host");
  if (resumeCode !== undefined) {
    const canonical = canonicalRoomCode(resumeCode);
    if (!canonical) throw new Error("Invalid room code");
    url.searchParams.set("room", canonical);
  }
  return url;
}

/** Where a participant connects; the same path is served by direct (local network) hosts. */
export function roomJoinUrl(base: string, code: string): URL {
  const canonical = canonicalRoomCode(code);
  if (!canonical) throw new Error("Invalid room code");
  return pipeUrl(base, `/v3/rooms/${canonical}`);
}

interface PingableSocket {
  /** Not being read, on purpose (`pause()` in the `ws` library). */
  readonly isPaused?: boolean;
  ping(): void;
  terminate(): void;
  on(event: string, listener: () => void): unknown;
}

/**
 * How long a WebSocket connection attempt may go unanswered. A network that accepts the connection and then says
 * nothing (a proxy, a captive portal, a path lost while the laptop slept) would otherwise hold up reconnecting for good.
 */
export const connectTimeoutMs = 15_000;

/**
 * Ping the other end every `intervalMs` and drop the connection when a ping
 * goes unanswered, so a silently dead link is noticed and reconnected. Relays
 * are not required to ping (a Cloudflare Durable Object cannot run a timer
 * while it sleeps), so clients do. While the socket is paused no answer can be
 * read, so a missing one says nothing about the link.
 */
export function keepAlive(socket: PingableSocket, intervalMs = 25_000): void {
  let answered = true;
  socket.on("pong", () => { answered = true; });
  const timer = setInterval(() => {
    if (socket.isPaused) { answered = true; return; }
    if (!answered) { socket.terminate(); return; }
    answered = false;
    try { socket.ping(); } catch { /* the socket is closing */ }
  }, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  socket.on("close", () => clearInterval(timer));
}

/**
 * A WebSocket message's bytes, in any of the forms the `ws` library hands one over (a Buffer, an ArrayBuffer, or
 * a fragmented message's Buffers), as a plain view without copying where it can.
 */
export function messageBytes(data: Uint8Array | ArrayBuffer | readonly Uint8Array[]): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const joined = new Uint8Array(data.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of data) { joined.set(part, offset); offset += part.byteLength; }
  return joined;
}

/** The room code in a `/v3/rooms/<code>` path, if the path is one. */
export function roomCodeFromPath(pathname: string): string | undefined {
  const match = /^(?:.*)\/v3\/rooms\/([A-Za-z0-9-]{10,11})$/.exec(pathname);
  return match ? canonicalRoomCode(match[1] as string) : undefined;
}
