import { closeCode, closeReason, type ParticipantControl, type RelayControl, relayText } from "@multicode/protocol";
import WebSocket from "ws";

/**
 * Socket handling for a relay built on `ws`: the Node relay, and the CLI's direct listener, where the host is the
 * relay. The rules themselves are protocol's (`relay-rules.ts`), which the Cloudflare Worker shares too.
 */

/** How far behind the relay lets a connection fall before closing it; the Worker uses the same bound. */
export const relayMaxBufferedBytes = 4 * 1024 * 1024;

/** Send, closing the socket instead of buffering without bound for a reader that has stopped. */
export function deliver(socket: WebSocket, data: Uint8Array | string, maxBufferedBytes = relayMaxBufferedBytes): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > maxBufferedBytes) {
    socket.close(closeCode.tooSlow, relayText.tooSlow);
    return;
  }
  socket.send(data);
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

/** Drop a participant as `admitParticipantFrame` or a kick says: a fatal refusal, or a plain close to reconnect after. */
export function drop(socket: WebSocket, verdict: { code: number; reason: string; fatal: boolean }): void {
  if (verdict.fatal) refuse(socket, verdict.reason, verdict.code);
  else socket.close(verdict.code, closeReason(verdict.reason));
}
