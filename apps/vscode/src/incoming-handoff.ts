import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { parseHandoffReceiveOutput, type HandoffReceiveInput, type RejoinIdentity, type RoomClientMessage, type TransferOffer, type TransferPhase } from "@multicode/protocol";
import type { TransferServerMessage } from "./collaboration.js";

/** The `multicode receive-handoff` child, as much of it as this uses. */
export interface ReceiveProcess {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  once(event: "close", listener: (code: number | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

/** How a handoff to this window ended. `hosting`: the room is saved in `checkout`, paused, for this window to carry on. */
export type IncomingOutcome =
  | { outcome: "hosting"; offer: TransferOffer; checkout: string; branch: string; conversation: string }
  | {
    outcome: "declined" | "cancelled" | "failed";
    offer: TransferOffer;
    reason: string;
    /** The checkout the room's state started arriving in before it ended: the room may be saved there, paused. */
    mayBeIn?: string;
  };

/** The plain sentences an offer says to the person it is made to, as the terminal says them (see `handoffOfferText`). */
export function offerLines(offer: TransferOffer): string[] {
  const agent = offer.agent.provider === "claude" ? "Claude" : "Codex";
  const size = offer.bytes >= 1024 * 1024 ? `${(offer.bytes / 1024 / 1024).toFixed(1)} MiB` : `${Math.max(1, Math.round(offer.bytes / 1024))} KiB`;
  const list = (paths: readonly string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}`;
  return [
    `${offer.from.name} offers to hand you this room. You'd host it from your own clean checkout of the same repository, and its ${agent} agent would run on your account and bill to you.`,
    `${offer.workspace.changedFiles === 1 ? "1 changed file arrives" : `${offer.workspace.changedFiles} changed files arrive`} as uncommitted changes on a new branch from ${offer.workspace.baseCommit.slice(0, 12)} (${size}).`,
    `The agent gets ${offer.conversation === "transcript" ? "the full conversation" : "a summary of the conversation"}${offer.agent.model ? `, on ${offer.agent.model}` : ""}, in ${offer.agent.permissionMode ?? "its default"} mode${offer.agent.provider === "claude" ? `, ${offer.agent.sandboxed ? "inside" : "without"} Claude's sandbox` : ""}.`,
    ...(offer.workspace.held.length ? [`Kept as they are in your checkout (settings, hooks and CI never come from another machine): ${list(offer.workspace.held)}`] : []),
    ...(offer.workspace.withheld.length ? [`Staying on ${offer.from.name}'s machine: ${list(offer.workspace.withheld)}`] : []),
  ];
}

/**
 * A room handoff offered to this window (see transfer.ts). This window holds the room connection, so the offer
 * arrives here and is shown here; the handoff itself runs in `multicode receive-handoff`, started in the checkout the
 * person picks, which checks it, answers the offer and puts the room in place exactly as `multicode join` does. This
 * carries the handoff's messages between the child and the connection. Declining needs no child: it is one answer.
 * Imports nothing from vscode.
 */
export class IncomingHandoff {
  private pending: TransferOffer | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  /** `committing`: the room's state, with its credentials, started arriving, so the checkout may end up holding the room. */
  private child: { process: ReceiveProcess; checkout: string; offer: TransferOffer; answered: boolean; committing: boolean; ended: boolean } | undefined;

  constructor(private readonly options: {
    /** Sends on this window's room connection; false when it can't. */
    send: (message: RoomClientMessage) => boolean;
    /** Starts `multicode receive-handoff` in `checkout`; throws when the CLI can't be started. */
    spawn: (checkout: string) => ReceiveProcess;
    /** The child's stderr, for the output channel. */
    log: (text: string) => void;
    onOffer: (offer: TransferOffer) => void;
    /** The offer is gone before it was taken: the host cancelled it, or it expired. */
    onWithdrawn: (offer: TransferOffer, reason: string) => void;
    /** The checkout can't take the room, or the CLI couldn't start; nothing was answered and the offer still stands. */
    onRefused: (offer: TransferOffer, reason: string) => void;
    onProgress?: (phase: TransferPhase, received: number, total: number) => void;
    /** The room's state started arriving in `checkout`: from now on the room may be saved there, whatever happens next. */
    onCommitting?: (offer: TransferOffer, checkout: string) => void;
    onEnd: (outcome: IncomingOutcome) => void;
    now?: () => number;
  }) {}

  /** The offer waiting for an answer, if any. */
  get offer(): TransferOffer | undefined { return this.pending; }
  /** Whether the handoff is being received (the child is running). */
  get receiving(): boolean { return this.child !== undefined; }

  receive(message: TransferServerMessage): void {
    if (message.type === "room.transfer.offer") {
      const { offer } = message;
      // One at a time, as TransferReceiver does.
      if (this.pending || this.child) { this.options.send({ type: "room.transfer.answer", transferId: offer.transferId, accept: false, reason: "Another handoff is already under way" }); return; }
      const left = offer.expiresAt - (this.options.now ?? Date.now)();
      if (left <= 0) { this.options.send({ type: "room.transfer.answer", transferId: offer.transferId, accept: false, reason: "The offer had already expired by this machine's clock. Check both clocks, then offer again." }); return; }
      this.pending = offer;
      this.expiry = setTimeout(() => this.withdraw(offer, "The offer expired"), left);
      this.expiry.unref?.();
      this.options.onOffer(offer);
      return;
    }
    const child = this.child;
    if (child && message.transferId === child.offer.transferId) { this.write({ kind: "message", message }); return; }
    if (message.type === "room.transfer.cancelled" && message.transferId === this.pending?.transferId) this.withdraw(this.pending, message.reason);
  }

  /** Say no to the pending offer, telling the host why. */
  decline(reason = "They declined"): boolean {
    const offer = this.pending;
    if (!offer || this.child) return false;
    this.options.send({ type: "room.transfer.answer", transferId: offer.transferId, accept: false, reason: reason.slice(0, 300) });
    this.clearOffer();
    this.options.onEnd({ outcome: "declined", offer, reason });
    return true;
  }

  /**
   * Take the pending offer in `checkout`: start the child there and hand it the offer, the room code, the new host's
   * name and the connection's key. It checks the checkout first and answers only if it can take the room.
   */
  accept(checkout: string, connection: { code: string; name: string; identity: RejoinIdentity }): boolean {
    const offer = this.pending;
    if (!offer || this.child) return false;
    let process: ReceiveProcess;
    try {
      process = this.options.spawn(checkout);
    } catch (error) {
      this.options.onRefused(offer, `MultiCode could not start its CLI: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    const child = this.child = { process, checkout, offer, answered: false, committing: false, ended: false };
    process.stderr?.on("data", (data: Buffer) => this.options.log(data.toString()));
    process.stdin?.on("error", () => undefined);
    const lines = process.stdout ? createInterface({ input: process.stdout, crlfDelay: Infinity }) : undefined;
    lines?.on("line", (line) => this.childLine(child, line));
    let closed = false;
    const exited = (reason: string) => {
      if (closed) return;
      closed = true;
      lines?.close();
      this.childExited(child, reason);
    };
    process.once("error", (error) => exited(`MultiCode could not start its CLI: ${error.message}`));
    process.once("close", (code) => exited(`the MultiCode CLI stopped (code ${code ?? "unknown"})`));
    this.write({ kind: "start", code: connection.code, name: connection.name, identity: connection.identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"), offer });
    return true;
  }

  /** This window is leaving the room: give up on a handoff under way and forget the offer, without a word to the window. */
  dispose(reason = "The window taking the room over left the room"): void {
    const child = this.child;
    if (child && !child.ended) {
      this.write({ kind: "fail", reason });
      child.ended = true;
    }
    this.child = undefined;
    child?.process.stdin?.end();
    this.clearOffer();
  }

  private childLine(child: NonNullable<IncomingHandoff["child"]>, text: string): void {
    if (this.child !== child) return;
    const line = parseHandoffReceiveOutput(text);
    if (!line) return;
    if (line.kind === "send") {
      if (line.message.type === "room.transfer.answer") child.answered = true;
      if (!this.options.send(line.message)) this.write({ kind: "fail", reason: "This window lost its room connection" });
      return;
    }
    if (line.kind === "progress") {
      if (line.phase === "commit" && !child.committing) {
        child.committing = true;
        this.options.onCommitting?.(child.offer, child.checkout);
      }
      this.options.onProgress?.(line.phase, line.received, line.total);
      return;
    }
    child.ended = true;
    this.child = undefined;
    child.process.stdin?.end();
    if (line.kind === "refused") { this.refused(child, line.reason); return; }
    // It ended before answering (it couldn't even start, say): answer, or the host holds the room's prompts until the
    // offer runs out. A cancelled offer needs no answer.
    if (line.outcome !== "hosting" && line.outcome !== "cancelled" && !child.answered) this.options.send({ type: "room.transfer.answer", transferId: child.offer.transferId, accept: false, reason: line.reason.slice(0, 300) });
    this.clearOffer();
    this.options.onEnd(line.outcome === "hosting"
      ? { outcome: "hosting", offer: child.offer, checkout: child.checkout, branch: line.branch, conversation: line.conversation }
      : { outcome: line.outcome, offer: child.offer, reason: line.reason, ...(child.committing ? { mayBeIn: child.checkout } : {}) });
  }

  /** The child exited without saying how it ended: before it answered, the offer still stands; after, the handoff failed. */
  private childExited(child: NonNullable<IncomingHandoff["child"]>, reason: string): void {
    if (this.child !== child || child.ended) return;
    this.child = undefined;
    if (!child.answered) {
      // A CLI from before handoffs in VS Code (a custom multicode.executable) has no receive-handoff command.
      this.refused(child, `${reason}. See the MultiCode output; a MultiCode CLI from before VS Code handoffs can't take a room over, so update the one multicode.executable names.`);
      return;
    }
    // The host would otherwise wait for its stall timeout.
    this.options.send({ type: "room.transfer.failed", transferId: child.offer.transferId, reason: "The new host's MultiCode stopped partway" });
    this.clearOffer();
    this.options.onEnd({ outcome: "failed", offer: child.offer, reason: `${reason} partway through the handoff`, ...(child.committing ? { mayBeIn: child.checkout } : {}) });
  }

  /** Nothing was answered, so the offer stands for another folder, unless it ran out while the child was checking this one. */
  private refused(child: NonNullable<IncomingHandoff["child"]>, reason: string): void {
    if (child.offer.expiresAt <= (this.options.now ?? Date.now)()) this.withdraw(child.offer, "The offer expired");
    else this.options.onRefused(child.offer, reason);
  }

  private write(line: HandoffReceiveInput): void {
    const stdin = this.child?.process.stdin;
    if (stdin && !stdin.destroyed && stdin.writable) stdin.write(`${JSON.stringify(line)}\n`);
  }

  private withdraw(offer: TransferOffer, reason: string): void {
    if (this.pending !== offer || this.child) return;
    this.clearOffer();
    this.options.onWithdrawn(offer, reason);
  }

  private clearOffer(): void {
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = undefined;
    this.pending = undefined;
  }
}
