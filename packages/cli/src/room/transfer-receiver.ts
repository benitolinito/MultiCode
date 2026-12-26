import {
  newTransferExchange,
  openTransfer,
  readTransferOffer,
  transferProof,
  TransferAssembly,
  transferKey,
  type RejoinIdentity,
  type RoomClientMessage,
  type RoomServerMessage,
  type TransferBinding,
  type TransferOffer,
  type TransferPhase,
} from "@multicode/protocol";

/** The messages the host sends about a transfer. */
export type TransferServerMessage = Extract<RoomServerMessage, { type: "room.transfer.offer" | "room.transfer.chunk" | "room.transfer.cancelled" }>;

export function isTransferServerMessage(message: RoomServerMessage): message is TransferServerMessage {
  return message.type === "room.transfer.offer" || message.type === "room.transfer.chunk" || message.type === "room.transfer.cancelled";
}

/** How a handoff ended for the person it was offered to. `hosting`: the room is theirs to start. */
export type ReceiveOutcome = { outcome: "hosting" } | { outcome: "declined" | "cancelled" | "failed"; reason: string };

/**
 * What the person has read of the offers made to them, so an answer goes to the offer they read. An offer that took the
 * place of a different one they hadn't answered is shown once more before it can be taken: `/accept-handoff` may have
 * been meant for the first.
 */
export class ShownOffers {
  private current: { offer: TransferOffer; text: string; replaced: boolean } | undefined;

  constructor(private readonly text: (offer: TransferOffer) => string) {}

  /** The person was shown this offer. */
  shown(offer: TransferOffer): void {
    const before = this.current, text = this.text(offer);
    this.current = { offer, text, replaced: before !== undefined && (before.replaced || before.text !== text) };
  }

  /** They answered, so the next offer stands on its own. */
  answered(): void { this.current = undefined; }

  /** What an accept of the pending offer means: take it, show it `again` first, or it was `unseen` so far. */
  accept(pending: TransferOffer): "take" | "again" | "unseen" {
    if (this.current?.offer !== pending) return "unseen";
    if (!this.current.replaced) return "take";
    this.current.replaced = false;
    return "again";
  }
}

/** Acknowledge every this many chunks, and the last one. */
const ackEvery = 4;
const defaultStallMs = 90_000;

type State =
  | { stage: "idle" }
  | { stage: "offered"; offer: TransferOffer }
  | { stage: "receiving"; offer: TransferOffer; phase: TransferPhase; assembly: TransferAssembly; binding: TransferBinding; privateKey: ReturnType<typeof newTransferExchange>["privateKey"] }
  /** `ending`: how it ends once the apply under way settles, after a failure or cancellation meanwhile. */
  | { stage: "applying"; offer: TransferOffer; phase: TransferPhase; ending?: ReceiveOutcome };

/**
 * The target's side of a handoff. Shows an offer (`onOffer`), answers it with a fresh X25519 key signed by this
 * client's rejoin key, then gathers each sealed phase, opens it and hands it on: the package to `applyPackage`
 * (which receives the files and conversation, touching nothing yet), the commit to `applyCommit` (which puts the
 * room in place on this machine). A failure on either side, a cancellation or a stall ends it (`onEnd`).
 */
export class TransferReceiver {
  private state: State = { stage: "idle" };
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: {
    code: string;
    /** Whether the invite names the room's host key, so that an offer is known to come from the host. */
    signed?: boolean;
    identity: RejoinIdentity;
    send: (message: RoomClientMessage) => boolean;
    /** The offer as `readTransferOffer` gives it: checked, with the host's text safe to show. */
    onOffer: (offer: TransferOffer) => void;
    /** An offer this client can't take as it is, already declined; `reason` is plain text about the room. */
    onUnusable?: (from: string, reason: string) => void;
    applyPackage: (offer: TransferOffer, plaintext: Buffer) => Promise<void>;
    applyCommit: (offer: TransferOffer, plaintext: Buffer) => Promise<void>;
    onEnd: (outcome: ReceiveOutcome, offer: TransferOffer) => void;
    /** Called as chunks arrive, for a progress line. */
    onProgress?: (phase: TransferPhase, received: number, total: number) => void;
    stallMs?: number;
    now?: () => number;
  }) {}

  /** The offer waiting for an answer, if any. */
  get pending(): TransferOffer | undefined { return this.state.stage === "offered" ? this.state.offer : undefined; }
  /** Whether a handoff is under way (offered, or accepted and not yet over). */
  get active(): boolean { return this.state.stage !== "idle"; }

  receive(message: TransferServerMessage): void {
    if (message.type === "room.transfer.offer") {
      const read = readTransferOffer(message.offer, this.options.signed);
      if (!read.ok) {
        // Without a usable ID there is nothing the host could match an answer to.
        if (read.transferId) this.options.send({ type: "room.transfer.answer", transferId: read.transferId, accept: false, reason: `The room can't be taken over here: ${read.reason}`.slice(0, 300) });
        if (this.state.stage === "idle") this.options.onUnusable?.(read.from, read.reason);
        return;
      }
      const { offer } = read;
      // One handoff at a time; a new offer while one runs is a mistake on the host's side.
      if (this.state.stage !== "idle") { this.options.send({ type: "room.transfer.answer", transferId: offer.transferId, accept: false, reason: "Another handoff is already under way" }); return; }
      // Said rather than dropped: the host's clock may just be ahead of this one.
      if (offer.expiresAt <= (this.options.now ?? Date.now)()) { this.options.send({ type: "room.transfer.answer", transferId: offer.transferId, accept: false, reason: "The offer had already expired by this machine's clock. Check both clocks, then offer again." }); return; }
      this.state = { stage: "offered", offer };
      this.wait(Math.max(0, offer.expiresAt - (this.options.now ?? Date.now)()), () => this.end({ outcome: "cancelled", reason: "The offer expired" }));
      this.options.onOffer(offer);
      return;
    }
    const offer = "offer" in this.state ? this.state.offer : undefined;
    if (!offer || message.transferId !== offer.transferId) return;
    if (message.type === "room.transfer.cancelled") {
      // Once the commit is coming the room may already be this machine's: finish putting it in place, and report that.
      if ("phase" in this.state && this.state.phase === "commit") return;
      // The package is still being put down: end once that settles, so nothing writes to the checkout after the end.
      if (this.state.stage === "applying") { this.endAfterApply({ outcome: "cancelled", reason: message.reason }); return; }
      this.end({ outcome: "cancelled", reason: message.reason });
      return;
    }
    const state = this.state;
    if (state.stage !== "receiving") return;
    if (message.phase !== state.phase) { this.fail("A part of the handoff arrived out of order"); return; }
    let sealed: Buffer | undefined;
    try {
      sealed = state.assembly.add(message);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }
    const received = state.assembly.received;
    this.options.onProgress?.(state.phase, received, message.count);
    if (received % ackEvery === 0 || sealed) this.options.send({ type: "room.transfer.progress", transferId: offer.transferId, phase: state.phase, received });
    this.wait(this.options.stallMs ?? defaultStallMs, () => this.fail("The handoff stalled"));
    if (!sealed) return;
    let plaintext: Buffer;
    try {
      plaintext = openTransfer(transferKey(state.privateKey, state.binding.hostDh, state.binding, state.phase), offer.transferId, state.phase, sealed);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }
    const phase = state.phase;
    this.state = { stage: "applying", offer, phase };
    if (this.timer) clearTimeout(this.timer);
    void (phase === "package" ? this.options.applyPackage(offer, plaintext) : this.options.applyCommit(offer, plaintext)).then(() => {
      if (this.state.stage !== "applying" || this.state.offer !== offer) return;
      if (this.state.ending) { this.end(this.state.ending); return; }
      if (phase === "commit") { this.end({ outcome: "hosting" }); return; }
      this.state = { ...state, stage: "receiving", phase: "commit", assembly: new TransferAssembly() };
      this.options.send({ type: "room.transfer.ready", transferId: offer.transferId });
      this.wait(this.options.stallMs ?? defaultStallMs, () => this.fail("The room's state didn't arrive"));
    }, (error: unknown) => {
      if (this.state.stage !== "applying" || this.state.offer !== offer) return;
      if (this.state.ending) this.end(this.state.ending);
      else this.abort(error instanceof Error ? error.message : String(error));
    });
  }

  /**
   * Accept `offer`, the one the person was shown. False when it is no longer the pending one: a host can withdraw an
   * offer and make another while they answer.
   */
  accept(offer: TransferOffer): boolean {
    if (this.state.stage !== "offered" || this.state.offer !== offer) return false;
    const exchange = newTransferExchange();
    const binding: TransferBinding = { transferId: offer.transferId, code: this.options.code, hostDh: offer.hostDh, targetDh: exchange.publicKey };
    if (!this.options.send({ type: "room.transfer.answer", transferId: offer.transferId, accept: true, targetDh: exchange.publicKey, proof: transferProof(this.options.identity, binding) })) return false;
    this.state = { stage: "receiving", offer, phase: "package", assembly: new TransferAssembly(), binding, privateKey: exchange.privateKey };
    this.wait(this.options.stallMs ?? defaultStallMs, () => this.fail("The handoff didn't start"));
    return true;
  }

  /** Decline the pending offer, saying why; with `offer`, only while that is the one pending. */
  decline(reason = "They declined", offer?: TransferOffer): boolean {
    if (this.state.stage !== "offered" || (offer && this.state.offer !== offer)) return false;
    this.options.send({ type: "room.transfer.answer", transferId: this.state.offer.transferId, accept: false, reason: reason.slice(0, 300) });
    this.end({ outcome: "declined", reason });
    return true;
  }

  /** Give up on a handoff under way, telling the host. */
  fail(reason: string): void {
    // Putting the room in place finishes either way, and says itself whether it worked.
    if (this.state.stage === "applying" && this.state.phase === "commit") return;
    if (this.state.stage === "applying") {
      // The host hears now; this ends once the package is down, so nothing writes to the checkout after the end.
      if (this.state.ending) return;
      this.options.send({ type: "room.transfer.failed", transferId: this.state.offer.transferId, reason: reason.slice(0, 300) });
      this.endAfterApply({ outcome: "failed", reason });
      return;
    }
    this.abort(reason);
  }

  /** Ends with `outcome` once the apply under way settles, or after the stall time should it never settle. */
  private endAfterApply(outcome: ReceiveOutcome): void {
    if (this.state.stage !== "applying" || this.state.ending) return;
    this.state.ending = outcome;
    const offer = this.state.offer;
    this.wait(this.options.stallMs ?? defaultStallMs, () => { if (this.state.stage === "applying" && this.state.offer === offer) this.end(outcome); });
  }

  private abort(reason: string): void {
    if (!("offer" in this.state)) return;
    this.options.send({ type: "room.transfer.failed", transferId: this.state.offer.transferId, reason: reason.slice(0, 300) });
    this.end({ outcome: "failed", reason });
  }

  private wait(ms: number, then: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(then, ms);
    this.timer.unref?.();
  }

  private end(outcome: ReceiveOutcome): void {
    if (!("offer" in this.state)) return;
    const { offer } = this.state;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.state = { stage: "idle" };
    this.options.onEnd(outcome, offer);
  }
}
