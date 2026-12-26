import { createHash } from "node:crypto";
import type { RoomClientMessage, WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { adoptUnchangedPortableCheckpoint, applyPortableWorkspaceCheckpoint, decryptWorkspaceCheckpointBundle, MirrorCheckoutIncompleteError, MirrorCheckoutTooLargeError, readMirrorState } from "./checkpoints.js";
import type { MirroredWorkspaceState } from "./types.js";

export interface MirrorReceiverOptions {
  /** Where participant mirrors live; each room, key and address gets its own directory under `mirrors/` below it. */
  dataDirectory: string;
  /** The room ID the invite names, or undefined before the room is ready. */
  roomId(): string | undefined;
  /** The room's checkpoint key, or undefined while there is no room connection. */
  checkpointKey(): Buffer | undefined;
  /** The address the invite reaches the room at (its relay, or the direct host's URL), or undefined while there is no room connection. */
  origin(): string | undefined;
  /** Seal and send a message to the host. False when it could not be sent. */
  send(message: RoomClientMessage): boolean;
  /** Called after a checkpoint is applied to the mirror and acknowledged. */
  onApplied(state: MirroredWorkspaceState): Promise<void> | void;
  onDiagnostic?(event: string, details: Record<string, unknown>): void;
  /**
   * `windowed`: ask for windowed transfers and report progress, and send no
   * request while a transfer is in flight. Turn it on only where the client
   * handles `start` replacing a transfer (every MirrorReceiver does).
   * `have`: name the mirror's commit in requests, so the host may send a thin
   * bundle. `skipUnchanged`: when the mirror already holds the announced
   * commit (a host restarted over an unchanged tree), take it as applied and
   * acknowledge it with no transfer.
   */
  features?: { have?: boolean; windowed?: boolean; skipUnchanged?: boolean };
  now?: () => number;
  setTimer?: typeof setTimeout;
}

/** How long a transfer may go without a chunk before the receiver gives up on it and asks again. */
const mirrorWatchdogMs = 60_000;

interface Transfer {
  descriptor: WorkspaceCheckpointDescriptor;
  chunks: Buffer[];
  nextIndex: number;
  receivedBytes: number;
  lastChunkAt: number;
  /** The host's transfer parameters, when it asked for progress reports. */
  progress?: { transferId: string; ackEvery: number };
}

/**
 * The participant side of workspace checkpoint transfer: request announced
 * checkpoints, reassemble and verify the chunks, decrypt the bundle, apply it
 * to the managed mirror, and acknowledge it to the host.
 *
 * Feed it the room messages in the order they arrive. A transfer that is out
 * of order or fails validation is dropped and asked for once more at once;
 * if that fails too, `chunk`/`complete` throw, and the caller should then call
 * `reset()`. A `start` that wasn't asked for, and chunks or a completion with
 * no transfer (leftovers of one that was dropped), are ignored and reported
 * as diagnostics. Every error message mentions "workspace checkpoint",
 * "workspace mirror" or "shared workspace".
 */
export class MirrorReceiver {
  private requestedSequence = 0;
  /** The last transfer that ended (applied or failed) since the last reset: a later `start` for it is a leftover. */
  private endedSequence = 0;
  private transfer: Transfer | undefined;
  /** A completed transfer being decrypted and applied. */
  private applying = false;
  /** The latest checkpoint the host announced, asked for again after a failure, a stall, or the host's return. */
  private latest: WorkspaceCheckpointDescriptor | undefined;
  private appliedCommit: string | undefined;
  /** The sequence whose one immediate retry was used. */
  private retriedSequence = 0;
  /** A request whose `have` is being read from the mirror; it counts as made. */
  private preparingSequence = 0;

  constructor(private readonly options: MirrorReceiverOptions) {}

  /** A checkpoint the host announced (in `room.welcome` or `workspace.checkpoint.available`). Requests it if it is newer than the last request. */
  async announced(descriptor: WorkspaceCheckpointDescriptor): Promise<void> {
    this.latest = descriptor;
    // A windowed client asks for it once the transfer in flight ends, so the host keeps no queue for it.
    if (!(this.windowed && this.inFlight)) await this.request(descriptor);
  }

  /** `workspace.checkpoint.start`: begins (or restarts) the transfer of a requested checkpoint. */
  start(descriptor: WorkspaceCheckpointDescriptor): void {
    if (descriptor.sequence > this.requestedSequence || descriptor.sequence <= this.endedSequence) {
      this.diagnostic("workspace.checkpoint_ignored", { message: "start", sequence: descriptor.sequence });
      return;
    }
    const { transferId, ackEvery } = descriptor;
    const progress = this.windowed && typeof transferId === "string" && transferId.length >= 1 && transferId.length <= 32 && Number.isInteger(ackEvery) && (ackEvery as number) >= 1 && (ackEvery as number) <= 32
      ? { transferId, ackEvery: ackEvery as number }
      : undefined;
    const transfer: Transfer = { descriptor, chunks: [], nextIndex: 0, receivedBytes: 0, lastChunkAt: this.now(), ...(progress ? { progress } : {}) };
    this.transfer = transfer;
    this.watch(transfer);
  }

  /** `workspace.checkpoint.chunk`: the next base64 chunk of the encrypted bundle, in order. */
  chunk(chunk: { sequence: number; index: number; data: string }): void {
    const transfer = this.transfer;
    if (!transfer) { this.diagnostic("workspace.checkpoint_ignored", { message: "chunk", sequence: chunk.sequence, index: chunk.index }); return; }
    if (chunk.sequence !== transfer.descriptor.sequence || chunk.index !== transfer.nextIndex) { this.failed(new Error("Workspace checkpoint chunks arrived out of order")); return; }
    const decoded = Buffer.from(chunk.data, "base64");
    if (decoded.toString("base64") !== chunk.data) { this.failed(new Error("Workspace checkpoint chunk encoding is invalid")); return; }
    transfer.chunks.push(decoded);
    transfer.nextIndex += 1;
    transfer.receivedBytes += decoded.byteLength;
    transfer.lastChunkAt = this.now();
    if (transfer.receivedBytes > transfer.descriptor.bundleBytes) { this.failed(new Error("Workspace checkpoint exceeds its declared size")); return; }
    const { progress } = transfer;
    if (progress && (transfer.nextIndex % progress.ackEvery === 0 || transfer.nextIndex === transfer.descriptor.chunkCount)) {
      this.options.send({ type: "workspace.checkpoint.progress", sequence: chunk.sequence, transferId: progress.transferId, received: transfer.nextIndex });
    }
  }

  /** `workspace.checkpoint.complete`: verify, decrypt and apply the bundle, then acknowledge it. */
  async complete(sequence: number): Promise<void> {
    const transfer = this.transfer;
    if (!transfer) { this.diagnostic("workspace.checkpoint_ignored", { message: "complete", sequence }); return; }
    if (sequence !== transfer.descriptor.sequence) { this.failed(new Error("Workspace checkpoint completion is invalid")); return; }
    this.transfer = undefined;
    this.endedSequence = sequence;
    const encrypted = Buffer.concat(transfer.chunks);
    if (
      transfer.nextIndex !== transfer.descriptor.chunkCount
      || encrypted.byteLength !== transfer.descriptor.bundleBytes
      || createHash("sha256").update(encrypted).digest("hex") !== transfer.descriptor.bundleHash
    ) { this.failed(new Error("Workspace checkpoint failed integrity validation"), transfer); return; }
    const key = this.options.checkpointKey();
    const roomId = this.options.roomId();
    const origin = this.options.origin();
    if (!key || !this.options.dataDirectory || !roomId || !origin) throw new Error("Workspace checkpoint arrived before the room was ready");
    let bundle: Buffer;
    try { bundle = decryptWorkspaceCheckpointBundle(key, sequence, encrypted); } catch (error) { this.failed(error instanceof Error ? error : new Error(String(error)), transfer); return; }
    const { prerequisite } = transfer.descriptor;
    this.applying = true;
    try {
      let workspace: MirroredWorkspaceState;
      try {
        workspace = await applyPortableWorkspaceCheckpoint({
          dataDirectory: this.options.dataDirectory,
          roomId,
          checkpointKey: key,
          origin,
          checkpoint: {
            sequence,
            baseCommit: transfer.descriptor.baseCommit,
            commit: transfer.descriptor.commit,
            ref: transfer.descriptor.ref,
            bundle: bundle.toString("base64"),
            createdAt: transfer.descriptor.createdAt,
          },
          ...(typeof prerequisite === "string" ? { prerequisite } : {}),
        });
      } catch (error) {
        // A thin bundle that would not apply (the mirror lost its `have`, say) is asked for again in full. A tree too
        // large to check out is refused in full too, and one written in part leaves a mirror that takes no other, so
        // those are not asked for again.
        if (typeof prerequisite !== "string" || error instanceof MirrorCheckoutTooLargeError || error instanceof MirrorCheckoutIncompleteError) throw error;
        this.failed(error instanceof Error ? error : new Error(String(error)), transfer);
        return;
      }
      // Apply keeps a mirror that already holds a later sequence. Its version is not this checkpoint, so acknowledging
      // the checkpoint would tell the host the mirror has it, and opening the mirror would show another version as
      // this room's.
      if (workspace.commit !== transfer.descriptor.commit) {
        this.diagnostic("workspace.checkpoint_superseded", { sequence, mirrorSequence: workspace.sequence });
        throw new Error("Shared workspace mirror holds a later version than the host's workspace checkpoint; it was left unchanged");
      }
      this.appliedCommit = transfer.descriptor.commit;
      this.options.send({ type: "workspace.ack", sequence, commit: transfer.descriptor.commit });
      this.diagnostic("workspace.checkpoint_applied", { sequence, commit: transfer.descriptor.commit.slice(0, 12), bundleBytes: encrypted.byteLength, chunks: transfer.nextIndex });
      await this.options.onApplied(workspace);
    } finally {
      this.applying = false;
    }
    // A newer one announced meanwhile (held back while windowed, or forgotten by a reset during the apply).
    if (this.latest && this.latest.sequence > sequence) await this.request(this.latest);
  }

  /**
   * Forget the transfer in progress and the last request, so the next
   * announcement is requested again. Call it on reconnect, when the host goes
   * away, and after any transfer error.
   */
  reset(): void {
    this.requestedSequence = 0;
    this.endedSequence = 0;
    this.preparingSequence = 0;
    this.transfer = undefined;
  }

  /** The host is back: ask again for the latest checkpoint unless the mirror has it or it is on its way. */
  hostBack(): void {
    if (this.latest && this.latest.commit !== this.appliedCommit && !this.inFlight) this.requestSoon(this.latest);
  }

  private get windowed(): boolean { return this.options.features?.windowed === true; }

  private get inFlight(): boolean { return this.transfer !== undefined || this.applying; }

  private now(): number { return (this.options.now ?? Date.now)(); }

  /**
   * Ask for `checkpoint`, unless it was asked for already. With `have` or
   * `skipUnchanged`, first read the mirror's version: adopt the checkpoint
   * when the mirror holds it, else name it as `have` (not when `full`).
   */
  private async request(checkpoint: WorkspaceCheckpointDescriptor, full = false): Promise<void> {
    if (checkpoint.sequence <= Math.max(this.requestedSequence, this.preparingSequence)) return;
    const { have: declareHave, skipUnchanged } = this.options.features ?? {};
    const roomId = this.options.roomId();
    const checkpointKey = this.options.checkpointKey();
    const origin = this.options.origin();
    if (full || !(declareHave || skipUnchanged) || !roomId || !checkpointKey || !origin) { this.send(checkpoint); return; }
    this.preparingSequence = checkpoint.sequence;
    // The key and address pick the mirror, so a mirror another room or address wrote is never named as `have` nor adopted.
    const state = await readMirrorState({ dataDirectory: this.options.dataDirectory, roomId, checkpointKey, origin });
    if (skipUnchanged && state?.commit === checkpoint.commit && this.preparingSequence === checkpoint.sequence) {
      const { sequence, commit } = checkpoint;
      let adopted = false;
      this.applying = true;
      try {
        const workspace = await adoptUnchangedPortableCheckpoint({ dataDirectory: this.options.dataDirectory, roomId, sequence, commit, checkpointKey, origin })
          .catch((error: unknown) => { this.diagnostic("workspace.checkpoint_adopt_failed", { sequence, message: error instanceof Error ? error.message : String(error) }); });
        if (workspace) {
          adopted = true;
          if (this.preparingSequence === sequence) {
            this.preparingSequence = 0;
            this.requestedSequence = sequence;
            this.endedSequence = sequence;
          }
          this.appliedCommit = commit;
          this.options.send({ type: "workspace.ack", sequence, commit });
          this.diagnostic("workspace.checkpoint_unchanged", { sequence, commit: commit.slice(0, 12) });
          await this.options.onApplied(workspace);
        }
      } finally {
        this.applying = false;
      }
      if (adopted) {
        if (this.latest && this.latest.sequence > sequence) await this.request(this.latest);
        return;
      }
      // A newer one announced while adopting was held back (windowed): ask for it instead, as the host serves only the latest.
      if (this.preparingSequence === sequence && this.latest && this.latest.sequence > sequence) {
        this.preparingSequence = 0;
        await this.request(this.latest);
        return;
      }
    }
    // A reset, or a newer request, took over meanwhile.
    if (this.preparingSequence !== checkpoint.sequence) return;
    this.preparingSequence = 0;
    this.send(checkpoint, declareHave && state && state.commit !== checkpoint.commit ? state.commit : undefined);
  }

  /** `request` from a timer or a failure, where nobody awaits it. */
  private requestSoon(checkpoint: WorkspaceCheckpointDescriptor, full = false): void {
    this.request(checkpoint, full).catch((error: unknown) => this.diagnostic("workspace.checkpoint_request_failed", { sequence: checkpoint.sequence, message: error instanceof Error ? error.message : String(error) }));
  }

  private send(checkpoint: WorkspaceCheckpointDescriptor, have?: string): void {
    if (!this.options.send({ type: "workspace.checkpoint.request", sequence: checkpoint.sequence, ...(this.windowed ? { windowed: true as const } : {}), ...(have ? { have } : {}) })) return;
    this.requestedSequence = checkpoint.sequence;
    this.diagnostic("workspace.checkpoint_requested", { sequence: checkpoint.sequence, commit: checkpoint.commit.slice(0, 12), bundleBytes: checkpoint.bundleBytes, chunkCount: checkpoint.chunkCount, ...(have ? { have: have.slice(0, 12) } : {}) });
  }

  /**
   * Drop the transfer that failed and ask for the latest checkpoint once
   * more, in full when the failed one was thin; the host restarts the
   * transfer. A second failure of the same sequence throws `error`.
   */
  private failed(error: Error, transfer = this.transfer): void {
    const sequence = transfer?.descriptor.sequence ?? 0;
    const thin = typeof transfer?.descriptor.prerequisite === "string";
    this.transfer = undefined;
    this.requestedSequence = 0;
    this.endedSequence = 0;
    this.preparingSequence = 0;
    if (!this.latest || this.retriedSequence === sequence) throw error;
    this.retriedSequence = sequence;
    this.diagnostic(thin ? "workspace.checkpoint_thin_failed" : "workspace.checkpoint_retry", { sequence, message: error.message });
    this.requestSoon(this.latest, thin);
  }

  /** Give up on a transfer that brought no chunk for `mirrorWatchdogMs`, and ask again. */
  private watch(transfer: Transfer): void {
    const check = () => {
      if (this.transfer !== transfer) return;
      const idle = this.now() - transfer.lastChunkAt;
      if (idle < mirrorWatchdogMs) { arm(mirrorWatchdogMs - idle); return; }
      this.diagnostic("workspace.checkpoint_stalled", { sequence: transfer.descriptor.sequence, received: transfer.nextIndex });
      this.transfer = undefined;
      this.requestedSequence = 0;
      this.endedSequence = 0;
      if (this.latest) this.requestSoon(this.latest);
    };
    const arm = (ms: number) => { (this.options.setTimer ?? setTimeout)(check, ms).unref?.(); };
    arm(mirrorWatchdogMs);
  }

  private diagnostic(event: string, details: Record<string, unknown>): void {
    this.options.onDiagnostic?.(event, details);
  }
}
