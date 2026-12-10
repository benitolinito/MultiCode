import { createHash } from "node:crypto";
import { checkpointChunkBytes, type WorkspaceCheckpoint, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { encryptWorkspaceCheckpointBundle } from "@multicode/workspace";

/** Framing for sending workspace checkpoints to participants. */

export function encryptedWorkspaceCheckpoint(key: Buffer, checkpoint: WorkspaceCheckpoint): WorkspaceCheckpoint {
  const encrypted = encryptWorkspaceCheckpointBundle(key, checkpoint.sequence, Buffer.from(checkpoint.bundle, "base64"));
  return { ...checkpoint, bundle: encrypted.toString("base64") };
}

export function workspaceCheckpointDescriptor(checkpoint: WorkspaceCheckpoint): { descriptor: WorkspaceCheckpointDescriptor; bundle: Buffer } {
  const bundle = Buffer.from(checkpoint.bundle, "base64");
  return {
    descriptor: {
      sequence: checkpoint.sequence,
      baseCommit: checkpoint.baseCommit,
      commit: checkpoint.commit,
      ref: checkpoint.ref,
      bundleBytes: bundle.byteLength,
      bundleHash: createHash("sha256").update(bundle).digest("hex"),
      chunkCount: Math.ceil(bundle.byteLength / checkpointChunkBytes),
      createdAt: checkpoint.createdAt,
    },
    bundle,
  };
}

export function serializeWorkspaceCheckpointPublisher(
  publish: (force?: boolean, targetParticipantId?: string) => Promise<void>,
): (force?: boolean, targetParticipantId?: string) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  return (force, targetParticipantId) => {
    const result = tail.then(() => publish(force, targetParticipantId));
    tail = result.catch(() => undefined);
    return result;
  };
}
