import { randomBytes } from "node:crypto";
import { checkpointAckEvery, checkpointChunkBytes, checkpointWindowChunks, type RoomServerMessage, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { TokenBucket } from "@multicode/protocol/limits";
import type { RoomTransport } from "./room-host.js";

const mib = 1024 * 1024;

/** The limits a transfer is paced by. Exported for tests. */
export const checkpointPacing = Object.freeze({
  /** No chunk goes while the host's uplink holds this much. */
  uplinkBytes: 2 * mib,
  /** On a direct transport, no chunk goes to a reader whose socket holds this much. */
  directSocketBytes: 1 * mib,
  /** A client that doesn't report progress gets at most this through a relay, which can't tell the host it is slow. */
  legacyRelayBytesPerSecond: 2 * mib,
  legacyRelayBurstBytes: 512 * 1024,
  /** How often a transfer held back by a socket backlog looks again. */
  pollMs: 25,
  /** A windowed transfer whose reader reports nothing for this long is dropped; the reader asks again. */
  noProgressMs: 60_000,
});

/** A sealed chunk frame's size, near enough for pacing: the base64 data plus the JSON envelope and the seal. */
const frameEstimate = (rawBytes: number) => Math.ceil(rawBytes / 3) * 4 + 256;

export interface CheckpointRequest {
  conn: number;
  descriptor: WorkspaceCheckpointDescriptor;
  /** The encrypted bundle `descriptor` describes. */
  bundle: Buffer;
  /** The reader asked with `windowed` and reports progress; otherwise it is paced without hearing from it. */
  windowed: boolean;
}

interface Transfer extends CheckpointRequest {
  transferId: string | undefined;
  /** Chunks sent, and chunks the reader reported (windowed only). */
  sent: number;
  received: number;
  completeSent: boolean;
  /** When the reader last reported progress, or when it last had nothing outstanding. */
  progressAt: number;
  /** The legacy relay rate, per transfer. */
  rate: TokenBucket | undefined;
}

/**
 * Streams workspace checkpoints to participants without flooding anyone:
 * every chunk is sealed when it goes, and a single pump takes the transfers in
 * turn. A windowed reader acknowledges chunks, so at most `window` are ever in
 * flight to it; an older reader is paced (2 MiB/s through a relay, by its
 * socket's backlog on a direct transport). Through a relay, chunks go only
 * while the host's uplink is short and the relay's host budget keeps its
 * reserve (`RoomTransport.bulkDelayMs`).
 *
 * A newer checkpoint never cancels a transfer: it would never finish while
 * an agent writes checkpoints every few seconds. Each connection keeps at
 * most one pending request, the newest, which starts when the current
 * transfer ends. Shipped clients handle that order: they finish the older
 * checkpoint, then accept the start of the one they asked for last.
 */
export class CheckpointSender {
  private readonly active = new Map<number, Transfer>();
  private readonly pending = new Map<number, CheckpointRequest>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = Number.POSITIVE_INFINITY;
  private turn = 0;
  private pumping = false;

  constructor(private readonly options: { transport: RoomTransport; send(conn: number, message: RoomServerMessage): void }) {}

  /**
   * A participant asked for a checkpoint. Starts it when nothing is in
   * flight to them; restarts the transfer when they ask again for the same
   * sequence (they reset); otherwise keeps it as their pending request if it
   * is newer than what they get now. Older requests are dropped.
   */
  request(request: CheckpointRequest): void {
    const current = this.active.get(request.conn);
    const sequence = request.descriptor.sequence;
    if (current && sequence < current.descriptor.sequence) return;
    if (current && sequence > current.descriptor.sequence) {
      const queued = this.pending.get(request.conn);
      if (!queued || queued.descriptor.sequence <= sequence) this.pending.set(request.conn, request);
      return;
    }
    this.begin(request);
    this.pump();
  }

  /** `workspace.checkpoint.progress`. Anything but a forward step of the connection's own transfer is ignored. */
  progress(conn: number, report: { sequence: number; transferId: string; received: number }): void {
    const transfer = this.active.get(conn);
    if (!transfer?.transferId || transfer.transferId !== report.transferId || transfer.descriptor.sequence !== report.sequence) return;
    if (report.received <= transfer.received || report.received > transfer.sent) return;
    transfer.received = report.received;
    transfer.progressAt = Date.now();
    this.pump();
  }

  /** The connection closed. */
  cancel(conn: number): void {
    this.active.delete(conn);
    this.pending.delete(conn);
    this.pump();
  }

  /** The transport dropped: what was in flight to these connections may be lost, and their receivers reset and ask again. */
  cancelAll(affects: (conn: number) => boolean = () => true): void {
    for (const conn of [...this.active.keys(), ...this.pending.keys()]) {
      if (affects(conn)) { this.active.delete(conn); this.pending.delete(conn); }
    }
    this.pump();
  }

  private begin(request: CheckpointRequest): void {
    const { transferId: _id, window: _window, ackEvery: _ackEvery, ...descriptor } = request.descriptor;
    const transferId = request.windowed ? randomBytes(9).toString("base64url") : undefined;
    const now = Date.now();
    this.active.set(request.conn, {
      ...request,
      descriptor,
      transferId,
      sent: 0,
      received: 0,
      completeSent: false,
      progressAt: now,
      rate: request.windowed ? undefined : new TokenBucket({ capacity: checkpointPacing.legacyRelayBurstBytes, refillPerSecond: checkpointPacing.legacyRelayBytesPerSecond, now: () => Date.now() }),
    });
    this.options.send(request.conn, {
      type: "workspace.checkpoint.start",
      checkpoint: transferId ? { ...descriptor, transferId, window: checkpointWindowChunks, ackEvery: checkpointAckEvery } : descriptor,
    });
  }

  /** The transfer ended (or was given up): start the connection's pending request, if any. */
  private finish(transfer: Transfer): void {
    this.active.delete(transfer.conn);
    const next = this.pending.get(transfer.conn);
    if (!next) return;
    this.pending.delete(transfer.conn);
    this.begin(next);
  }

  /** Send what may go now, one chunk per transfer in turn, then sleep until the earliest one may send again. */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let wake = Number.POSITIVE_INFINITY;
      for (let moved = true; moved && this.active.size;) {
        moved = false;
        wake = Number.POSITIVE_INFINITY;
        const transfers = [...this.active.values()];
        const first = this.turn++ % transfers.length;
        for (let index = 0; index < transfers.length; index += 1) {
          const transfer = transfers[(first + index) % transfers.length] as Transfer;
          if (this.active.get(transfer.conn) !== transfer) continue;
          const wait = this.step(transfer);
          if (wait === 0) moved = true;
          else wake = Math.min(wake, wait);
        }
      }
      this.schedule(this.active.size ? wake : Number.POSITIVE_INFINITY);
    } finally {
      this.pumping = false;
    }
  }

  /** Move `transfer` one step: 0 when it did, otherwise how long until it may (in ms). */
  private step(transfer: Transfer): number {
    const now = Date.now();
    const { chunkCount } = transfer.descriptor;
    const stalled = transfer.progressAt + checkpointPacing.noProgressMs - now;
    if (transfer.transferId && transfer.sent > transfer.received && stalled <= 0) { this.finish(transfer); return 0; }
    if (transfer.sent >= chunkCount) {
      if (!transfer.completeSent) {
        transfer.completeSent = true;
        this.options.send(transfer.conn, { type: "workspace.checkpoint.complete", sequence: transfer.descriptor.sequence });
      }
      // A windowed transfer holds its place until the reader has it all, so the next one can't overrun its window.
      if (transfer.transferId && transfer.received < chunkCount) return stalled;
      this.finish(transfer);
      return 0;
    }
    const lane = this.options.transport.partFor?.(transfer.conn) ?? { transport: this.options.transport, conn: transfer.conn };
    const { transport } = lane;
    const direct = transport.kind === "direct";
    if (transport.connected === false) return checkpointPacing.pollMs;
    if ((transport.bufferedAmount?.() ?? 0) >= checkpointPacing.uplinkBytes) return checkpointPacing.pollMs;
    if (direct && (transport.bufferedAmount?.(lane.conn) ?? 0) >= checkpointPacing.directSocketBytes) return checkpointPacing.pollMs;
    if (transfer.transferId && transfer.sent >= transfer.received + checkpointWindowChunks) return stalled;
    const start = transfer.sent * checkpointChunkBytes;
    const chunk = transfer.bundle.subarray(start, start + checkpointChunkBytes);
    const bytes = frameEstimate(chunk.byteLength);
    if (!direct) {
      const delay = transport.bulkDelayMs?.(bytes) ?? 0;
      if (delay > 0) return delay;
      if (transfer.rate) {
        const taken = transfer.rate.take(bytes);
        if (!taken.allowed) return taken.retryAfterMs;
      }
    }
    if (transfer.sent === transfer.received) transfer.progressAt = now;
    const index = transfer.sent;
    transfer.sent += 1;
    this.options.send(transfer.conn, { type: "workspace.checkpoint.chunk", chunk: { sequence: transfer.descriptor.sequence, index, data: chunk.toString("base64") } });
    return 0;
  }

  private schedule(ms: number): void {
    if (!Number.isFinite(ms)) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.wakeAt = Number.POSITIVE_INFINITY;
      return;
    }
    const delay = Math.max(1, Math.ceil(ms));
    const at = Date.now() + delay;
    if (this.timer && this.wakeAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = setTimeout(() => { this.timer = undefined; this.wakeAt = Number.POSITIVE_INFINITY; this.pump(); }, delay);
    this.timer.unref?.();
  }
}
