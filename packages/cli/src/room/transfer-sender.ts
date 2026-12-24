import {
  newTransferExchange,
  newTransferId,
  sealTransfer,
  transferChunks,
  transferKey,
  verifyTransferProof,
  type RoomClientMessage,
  type RoomServerMessage,
  type TransferBinding,
  type TransferOffer,
  type TransferPhase,
} from "@multicode/protocol";

/** The messages the target sends about a transfer. */
export type TransferClientMessage = Extract<RoomClientMessage, { type: "room.transfer.answer" | "room.transfer.progress" | "room.transfer.ready" | "room.transfer.failed" }>;

/** How a handoff ended for the old host. `taken-over`: the new host has the room. */
export type TransferOutcome =
  | { outcome: "taken-over" }
  | { outcome: "declined" | "cancelled" | "failed" | "timed-out"; reason: string };

export interface TransferTimeouts {
  /** For the target to answer the offer. */
  offerMs: number;
  /** For the next acknowledgement while chunks are in flight. */
  stallMs: number;
  /** For the target to put the package in place. */
  applyMs: number;
  /** After the commit arrived, for the new host to take the room over on the relay. */
  takeoverMs: number;
}

export const defaultTransferTimeouts: Readonly<TransferTimeouts> = Object.freeze({ offerMs: 120_000, stallMs: 60_000, applyMs: 5 * 60_000, takeoverMs: 5 * 60_000 });

/** Chunks in flight before the target acknowledges: about 1.5 MiB sealed, leaving room for the room's own messages under the relays' 2.5 MiB slow-reader budget. */
const window = 12;

type State =
  | { stage: "offered" }
  | { stage: "sending"; phase: TransferPhase; chunks: string[]; sent: number; acked: number }
  | { stage: "applying" }
  | { stage: "packing" }
  | { stage: "awaiting-takeover" }
  | { stage: "done" };

/**
 * The old host's side of a handoff, for one target. Offers the room, checks the target's answer against the rejoin
 * key it was admitted with, then sends the sealed package and, once the target has put it in place, the sealed
 * commit (the room's credentials), each as acknowledged chunks. Then it waits for the new host to take the room
 * over; `takenOver()` says it did. Every wait has a time limit, and the host can cancel until the commit is out.
 */
export class TransferSender {
  readonly transferId = newTransferId();
  readonly done: Promise<TransferOutcome>;
  private settle!: (outcome: TransferOutcome) => void;
  private readonly exchange = newTransferExchange();
  private readonly timeouts: TransferTimeouts;
  private state: State = { stage: "offered" };
  private binding: TransferBinding | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Set once a chunk of the commit went out, and never cleared: see `committed`. */
  private credentialsOut = false;

  constructor(private readonly options: {
    code: string;
    /** The rejoin key the target was admitted with. */
    rejoinKey: string;
    offer: Omit<TransferOffer, "transferId" | "hostDh" | "expiresAt" | "bytes">;
    /** The package's plaintext, built before the offer so its size can be shown. */
    package: Buffer;
    /** Builds the commit's plaintext once the package is in place. */
    commit: () => Promise<Buffer>;
    /** Sends to the target only; false when it is no longer connected. */
    send: (message: RoomServerMessage) => boolean;
    /** Once the first chunk of the commit is out: the target may hold the room's credentials, so it can no longer be cancelled. */
    onCommitted?: () => void;
    timeouts?: Partial<TransferTimeouts>;
    now?: () => number;
  }) {
    this.done = new Promise((resolve) => { this.settle = resolve; });
    this.timeouts = { ...defaultTransferTimeouts, ...options.timeouts };
  }

  /**
   * Whether any of the commit went out, so the target may hold the room's credentials (its acknowledgement may never
   * arrive). It stays true after the handoff ends: this host must then never carry the room on as if nothing had
   * happened, only pause it. Taking it back with `multicode host --resume` gives the room a new resume token, and the
   * target's copy stops working then (on a relay that can do that; see `RelayTransport.reopen`).
   */
  get committed(): boolean { return this.credentialsOut; }
  get finished(): boolean { return this.state.stage === "done"; }

  /** Send the offer. */
  start(): void {
    const sealedBytes = this.options.package.byteLength + 28;
    const offer: TransferOffer = { ...this.options.offer, transferId: this.transferId, hostDh: this.exchange.publicKey, expiresAt: (this.options.now ?? Date.now)() + this.timeouts.offerMs, bytes: sealedBytes };
    if (!this.options.send({ type: "room.transfer.offer", offer })) { this.finish({ outcome: "failed", reason: "they are no longer in the room" }, false); return; }
    this.wait(this.timeouts.offerMs, "they didn't answer the offer");
  }

  /** A transfer message from the target. Messages for another transfer are ignored. */
  receive(message: TransferClientMessage): void {
    if (message.transferId !== this.transferId || this.state.stage === "done") return;
    switch (message.type) {
      case "room.transfer.answer": {
        if (this.state.stage !== "offered") return;
        if (!message.accept) { this.finish({ outcome: "declined", reason: message.reason?.trim() || "they declined" }, false); return; }
        if (!message.targetDh || !message.proof) { this.finish({ outcome: "failed", reason: "their answer was incomplete" }); return; }
        const binding = { transferId: this.transferId, code: this.options.code, hostDh: this.exchange.publicKey, targetDh: message.targetDh };
        if (!verifyTransferProof(this.options.rejoinKey, message.proof, binding)) { this.finish({ outcome: "failed", reason: "their answer didn't come from the person the room admitted" }); return; }
        this.binding = binding;
        this.sendPhase("package", this.options.package);
        return;
      }
      case "room.transfer.progress": {
        const state = this.state;
        if (state.stage !== "sending" || message.phase !== state.phase || message.received <= state.acked || message.received > state.sent) return;
        state.acked = message.received;
        this.pump();
        return;
      }
      case "room.transfer.ready": {
        if (this.state.stage !== "applying") return;
        this.state = { stage: "packing" };
        this.wait(this.timeouts.stallMs, "the room's state took too long to pack");
        void this.options.commit().then((plaintext) => {
          if (this.state.stage === "packing") this.sendPhase("commit", plaintext);
        }, (error: unknown) => {
          if (this.state.stage === "packing") this.finish({ outcome: "failed", reason: `the room's state could not be packed (${error instanceof Error ? error.message : String(error)})` });
        });
        return;
      }
      case "room.transfer.failed": {
        this.finish({ outcome: "failed", reason: message.reason.trim() || "it failed on their side" }, false);
        return;
      }
    }
  }

  /** Stop the handoff, telling the target; false once the commit is out (see `committed`) or it already ended. */
  cancel(reason = "The host cancelled the handoff"): boolean {
    if (this.state.stage === "done" || this.committed) return false;
    this.finish({ outcome: "cancelled", reason });
    return true;
  }

  /**
   * The target left the room. Before the commit that ends the handoff. After any of the commit went out it ends
   * nothing: leaving is how the new host takes over, and a reconnect may have lost the last acknowledgement; the
   * takeover's time limit decides.
   */
  targetLeft(): void {
    if (this.state.stage === "done" || this.committed) return;
    this.finish({ outcome: "failed", reason: "they left the room" }, false);
  }

  /** The relay gave the room to another host: the new host has it. */
  takenOver(): void {
    if (this.state.stage === "done") return;
    this.finish({ outcome: "taken-over" }, false);
  }

  private sendPhase(phase: TransferPhase, plaintext: Buffer): void {
    const binding = this.binding as TransferBinding;
    let chunks: string[];
    try {
      const key = transferKey(this.exchange.privateKey, binding.targetDh, binding, phase);
      chunks = transferChunks(sealTransfer(key, this.transferId, phase, plaintext));
    } catch (error) {
      this.finish({ outcome: "failed", reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.state = { stage: "sending", phase, chunks, sent: 0, acked: 0 };
    this.pump();
  }

  /** Send what the window allows; move on once the target has every chunk of the phase. */
  private pump(): void {
    const state = this.state;
    if (state.stage !== "sending") return;
    if (state.acked === state.chunks.length) {
      if (state.phase === "package") {
        this.state = { stage: "applying" };
        this.wait(this.timeouts.applyMs, "they took too long to put the room's files in place");
      } else {
        this.state = { stage: "awaiting-takeover" };
        this.wait(this.timeouts.takeoverMs, "the new host didn't take the room over");
      }
      return;
    }
    while (state.sent < state.chunks.length && state.sent - state.acked < window) {
      const index = state.sent;
      if (!this.options.send({ type: "room.transfer.chunk", transferId: this.transferId, phase: state.phase, index, count: state.chunks.length, data: state.chunks[index] as string })) {
        this.finish({ outcome: "failed", reason: "they are no longer in the room" }, false);
        return;
      }
      state.sent += 1;
      if (state.phase === "commit" && !this.credentialsOut) { this.credentialsOut = true; this.options.onCommitted?.(); }
    }
    this.wait(this.timeouts.stallMs, "the transfer stalled");
  }

  private wait(ms: number, reason: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.finish({ outcome: "timed-out", reason }), ms);
    this.timer.unref?.();
  }

  /**
   * End the handoff; `tell` sends the target a cancellation, so it stops waiting and discards what it has. Not once
   * the commit is out: the target may already be taking the room, and this host pauses rather than carry on.
   */
  private finish(outcome: TransferOutcome, tell = true): void {
    if (this.state.stage === "done") return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.state = { stage: "done" };
    if (tell && !this.credentialsOut && outcome.outcome !== "taken-over") this.options.send({ type: "room.transfer.cancelled", transferId: this.transferId, reason: outcome.reason.slice(0, 300) });
    this.settle(outcome);
  }
}
