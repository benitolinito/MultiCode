import { createHash } from "node:crypto";
import type { RoomClientMessage, WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { applyPortableWorkspaceCheckpoint, decryptWorkspaceCheckpointBundle } from "./checkpoints.js";
import type { MirroredWorkspaceState } from "./types.js";

export interface MirrorReceiverOptions {
  /** Where participant mirrors live; each room gets `mirrors/<room>` below it. */
  dataDirectory: string;
  /** The room ID from the welcome, or undefined before the room is ready. */
  roomId(): string | undefined;
  /** The room's checkpoint key, or undefined while there is no room connection. */
  checkpointKey(): Buffer | undefined;
  /** Seal and send a message to the host. False when it could not be sent. */
  send(message: RoomClientMessage): boolean;
  /** Called after a checkpoint is applied to the mirror and acknowledged. */
  onApplied(state: MirroredWorkspaceState): Promise<void> | void;
  onDiagnostic?(event: string, details: Record<string, unknown>): void;
  /** Reserved for later protocol features; none of them is implemented yet, so these are ignored. */
  features?: { have?: boolean; windowed?: boolean; skipUnchanged?: boolean };
  now?: () => number;
  setTimer?: typeof setTimeout;
}

/**
 * The participant side of workspace checkpoint transfer: request announced
 * checkpoints, reassemble and verify the chunks, decrypt the bundle, apply it
 * to the managed mirror, and acknowledge it to the host.
 *
 * Feed it the room messages in the order they arrive. `start`, `chunk` and
 * `complete` throw on a transfer that is out of order, oversized, tampered
 * with, or not requested; the caller should then call `reset()`. Every error
 * message mentions "workspace checkpoint", "workspace mirror" or "shared workspace".
 */
export class MirrorReceiver {
  private requestedSequence = 0;
  private transfer: { descriptor: WorkspaceCheckpointDescriptor; chunks: Buffer[]; nextIndex: number; receivedBytes: number } | undefined;

  constructor(private readonly options: MirrorReceiverOptions) {}

  /** A checkpoint the host announced (in `room.welcome` or `workspace.checkpoint.available`). Requests it if it is newer than the last request. */
  announced(descriptor: WorkspaceCheckpointDescriptor): Promise<void> {
    this.request(descriptor);
    return Promise.resolve();
  }

  /** `workspace.checkpoint.start`: begins the transfer of the requested checkpoint. */
  start(descriptor: WorkspaceCheckpointDescriptor): void {
    if (descriptor.sequence !== this.requestedSequence) throw new Error("Received an unexpected workspace checkpoint");
    this.transfer = { descriptor, chunks: [], nextIndex: 0, receivedBytes: 0 };
  }

  /** `workspace.checkpoint.chunk`: the next base64 chunk of the encrypted bundle, in order. */
  chunk(chunk: { sequence: number; index: number; data: string }): void {
    const transfer = this.transfer;
    if (!transfer || chunk.sequence !== transfer.descriptor.sequence || chunk.index !== transfer.nextIndex) throw new Error("Workspace checkpoint chunks arrived out of order");
    const decoded = Buffer.from(chunk.data, "base64");
    if (decoded.toString("base64") !== chunk.data) throw new Error("Workspace checkpoint chunk encoding is invalid");
    transfer.chunks.push(decoded);
    transfer.nextIndex += 1;
    transfer.receivedBytes += decoded.byteLength;
    if (transfer.receivedBytes > transfer.descriptor.bundleBytes) throw new Error("Workspace checkpoint exceeds its declared size");
  }

  /** `workspace.checkpoint.complete`: verify, decrypt and apply the bundle, then acknowledge it. */
  async complete(sequence: number): Promise<void> {
    const transfer = this.transfer;
    this.transfer = undefined;
    if (!transfer || sequence !== transfer.descriptor.sequence) throw new Error("Workspace checkpoint completion is invalid");
    const encrypted = Buffer.concat(transfer.chunks);
    if (
      transfer.nextIndex !== transfer.descriptor.chunkCount
      || encrypted.byteLength !== transfer.descriptor.bundleBytes
      || createHash("sha256").update(encrypted).digest("hex") !== transfer.descriptor.bundleHash
    ) throw new Error("Workspace checkpoint failed integrity validation");
    const key = this.options.checkpointKey();
    const roomId = this.options.roomId();
    if (!key || !this.options.dataDirectory || !roomId) throw new Error("Workspace checkpoint arrived before the room was ready");
    const bundle = decryptWorkspaceCheckpointBundle(key, sequence, encrypted);
    const workspace = await applyPortableWorkspaceCheckpoint({
      dataDirectory: this.options.dataDirectory,
      roomId,
      checkpoint: {
        sequence,
        baseCommit: transfer.descriptor.baseCommit,
        commit: transfer.descriptor.commit,
        ref: transfer.descriptor.ref,
        bundle: bundle.toString("base64"),
        createdAt: transfer.descriptor.createdAt,
      },
    });
    this.options.send({ type: "workspace.ack", sequence, commit: transfer.descriptor.commit });
    this.diagnostic("workspace.checkpoint_applied", { sequence, commit: transfer.descriptor.commit.slice(0, 12), bundleBytes: encrypted.byteLength, chunks: transfer.nextIndex });
    await this.options.onApplied(workspace);
  }

  /**
   * Forget the transfer in progress and the last request, so the next
   * announcement is requested again. Call it on reconnect, when the host goes
   * away, and after any transfer error.
   */
  reset(): void {
    this.requestedSequence = 0;
    this.transfer = undefined;
  }

  /** The host is back. Nothing to do in this version; later versions re-request here. */
  hostBack(): void {}

  private request(checkpoint: WorkspaceCheckpointDescriptor): void {
    if (checkpoint.sequence <= this.requestedSequence) return;
    if (!this.options.send({ type: "workspace.checkpoint.request", sequence: checkpoint.sequence })) return;
    this.requestedSequence = checkpoint.sequence;
    this.diagnostic("workspace.checkpoint_requested", { sequence: checkpoint.sequence, commit: checkpoint.commit.slice(0, 12), bundleBytes: checkpoint.bundleBytes, chunkCount: checkpoint.chunkCount });
  }

  private diagnostic(event: string, details: Record<string, unknown>): void {
    this.options.onDiagnostic?.(event, details);
  }
}
