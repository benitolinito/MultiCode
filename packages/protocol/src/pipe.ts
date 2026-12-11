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
 * reader. Relays may close a reader whose backlog grows past 4 MiB (the Node
 * relay does, with 1013); staying under this budget leaves room for the
 * room's broadcasts to the same reader. A host must treat such a close as
 * non-fatal: the reader reconnects and catches up.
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

export type HostControl =
  | { t: "create" }
  | { t: "resume"; code: string; resumeToken: string }
  /**
   * Close one connection, for example one that never proved it holds the room
   * key. `fatal: false` asks it to reconnect instead (the host restarted, say):
   * the relay closes it without telling it the room is over.
   */
  | { t: "kick"; conn: number; reason: string; fatal?: boolean };

export type RelayControl =
  | { t: "created"; code: string; resumeToken: string }
  /** `conns` lists the connections still open, so the host can reconcile after a reconnect. */
  | { t: "resumed"; code: string; conns: number[] }
  | { t: "open"; conn: number }
  | { t: "close"; conn: number }
  | { t: "error"; message: string; fatal?: boolean };

export type ParticipantControl =
  /** `waitMs`: how much longer the relay keeps the room open for its host. */
  | { t: "host"; status: "away" | "back"; waitMs?: number }
  | { t: "error"; message: string; fatal?: boolean };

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
  ping(): void;
  terminate(): void;
  on(event: string, listener: () => void): unknown;
}

/**
 * Ping the other end every `intervalMs` and drop the connection when a ping
 * goes unanswered, so a silently dead link is noticed and reconnected. Relays
 * are not required to ping (a Cloudflare Durable Object cannot run a timer
 * while it sleeps), so clients do.
 */
export function keepAlive(socket: PingableSocket, intervalMs = 25_000): void {
  let answered = true;
  socket.on("pong", () => { answered = true; });
  const timer = setInterval(() => {
    if (!answered) { socket.terminate(); return; }
    answered = false;
    try { socket.ping(); } catch { /* the socket is closing */ }
  }, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  socket.on("close", () => clearInterval(timer));
}

/** The room code in a `/v3/rooms/<code>` path, if the path is one. */
export function roomCodeFromPath(pathname: string): string | undefined {
  const match = /^(?:.*)\/v3\/rooms\/([A-Za-z0-9-]{10,11})$/.exec(pathname);
  return match ? canonicalRoomCode(match[1] as string) : undefined;
}
