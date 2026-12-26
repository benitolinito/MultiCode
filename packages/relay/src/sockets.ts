import { closeCode, closeReason, type ParticipantControl, type RelayControl, relayText } from "@multicode/protocol";
import WebSocket from "ws";

/**
 * Socket handling for a relay built on `ws`: the Node relay, and the CLI's direct listener, where the host is the
 * relay. The rules themselves are protocol's (`relay-rules.ts`), which the Cloudflare Worker shares too.
 */

/** How far behind the relay lets a connection fall before closing it; the Worker uses the same bound. */
export const relayMaxBufferedBytes = 4 * 1024 * 1024;

/** The same in messages, since each costs memory beyond its bytes: well above a whole conversation's replay to a slow reader. */
const maxBufferedMessages = 32_768;

/** About what a message waiting to be sent costs beyond its bytes. */
const queuedMessageBytes = 512;

/** How many messages wait to be sent on each socket. */
const queuedMessages = new WeakMap<object, number>();

/** What a socket's backlog holds in memory, about. */
const heldBytes = (socket: Pick<WebSocket, "bufferedAmount">) => (socket.bufferedAmount === 0 ? 0 : socket.bufferedAmount + (queuedMessages.get(socket) ?? 0) * queuedMessageBytes);

/** Send, closing the socket instead of buffering without bound for a reader that has stopped. */
export function deliver(socket: WebSocket, data: Uint8Array | string, maxBufferedBytes = relayMaxBufferedBytes): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const queued = queuedMessages.get(socket) ?? 0;
  if (socket.bufferedAmount > maxBufferedBytes || queued >= maxBufferedMessages) {
    socket.close(closeCode.tooSlow, relayText.tooSlow);
    return;
  }
  queuedMessages.set(socket, queued + 1);
  socket.send(data, () => queuedMessages.set(socket, (queuedMessages.get(socket) ?? 1) - 1));
}

/** What `BacklogBound` needs of a socket. */
type Backlogged = Pick<WebSocket, "bufferedAmount" | "terminate" | "once">;

/** Bytes queued between two sums of everything held, which is how far past its bound a relay can go. */
const backlogCheckBytes = 1024 * 1024;

/**
 * Bounds what one relay process holds for all its connections together: each may be `relayMaxBufferedBytes` behind, so
 * enough rooms full of readers that have stopped would otherwise use up its memory and end every room on it. Past
 * `maxBytes` it drops the connection furthest behind on the network whose rooms hold the most, at once (a close would
 * wait behind the backlog), and its client reconnects. Below that it does nothing.
 */
export class BacklogBound {
  /** Connections with something still queued, and the network their room counts against. */
  private readonly behind = new Map<Backlogged, string>();
  private readonly watched = new WeakSet<Backlogged>();
  private uncheckedBytes = 0;

  constructor(private readonly maxBytes: number, private readonly onDrop: (heldBytes: number) => void = () => undefined) {}

  /** Call after sending `bytes` to a connection of a room of `network`. */
  sent(socket: Backlogged, network: string, bytes: number): void {
    if (socket.bufferedAmount === 0) return;
    if (!this.watched.has(socket)) {
      this.watched.add(socket);
      socket.once("close", () => this.behind.delete(socket));
    }
    this.behind.set(socket, network);
    this.uncheckedBytes += bytes + queuedMessageBytes;
    if (this.uncheckedBytes < backlogCheckBytes) return;
    this.uncheckedBytes = 0;
    this.enforce();
  }

  private enforce(): void {
    let total = 0;
    const networks = new Map<string, { bytes: number; sockets: Array<{ socket: Backlogged; bytes: number }> }>();
    for (const [socket, network] of this.behind) {
      const bytes = heldBytes(socket);
      if (bytes === 0) { this.behind.delete(socket); continue; }
      total += bytes;
      const held = networks.get(network) ?? { bytes: 0, sockets: [] };
      held.bytes += bytes;
      held.sockets.push({ socket, bytes });
      networks.set(network, held);
    }
    while (total > this.maxBytes) {
      const most = [...networks.values()].reduce((a, b) => (b.bytes > a.bytes ? b : a));
      const furthest = most.sockets.reduce((a, b) => (b.bytes > a.bytes ? b : a));
      this.onDrop(total);
      this.behind.delete(furthest.socket);
      furthest.socket.terminate();
      most.sockets.splice(most.sockets.indexOf(furthest), 1);
      most.bytes -= furthest.bytes;
      total -= furthest.bytes;
    }
  }
}

export function control(socket: WebSocket, message: RelayControl | ParticipantControl): void {
  deliver(socket, JSON.stringify(message));
}

/**
 * A fatal error control carrying the code of the close that follows it. Sent whatever the socket's backlog, so a
 * refusal never turns into a too-slow close, which the client would reconnect after.
 */
export function refuse(socket: WebSocket, message: string, code: number): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "error", message, fatal: true, code } satisfies ParticipantControl));
  socket.close(code, closeReason(message));
}

/** How long a connection gets to read what it was sent and why it was closed. */
const closeGraceMs = 5_000;

/** Drop a connection for good: `ws` alone would leave one that doesn't answer the close half a minute. */
export function turnAway(socket: WebSocket, verdict: { code: number; reason: string; fatal: boolean }): void {
  drop(socket, verdict);
  setTimeout(() => socket.terminate(), closeGraceMs).unref();
}

/** Close as `admitParticipantFrame` or a kick says: a fatal refusal, or a plain close to reconnect after. */
function drop(socket: WebSocket, verdict: { code: number; reason: string; fatal: boolean }): void {
  if (verdict.fatal) refuse(socket, verdict.reason, verdict.code);
  else socket.close(verdict.code, closeReason(verdict.reason));
}
