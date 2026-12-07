import { createHash, hkdfSync } from "node:crypto";
import { checkpointChunkBytes, type WorkspaceCheckpoint, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { encryptWorkspaceCheckpointBundle } from "@multicode/workspace";

/** Keys and framing for sending workspace checkpoints and previews to participants. */

export interface EncryptedContentPayload {
  file: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}

/** The key participants use to decrypt workspace checkpoint bundles. */
export function transportKey(secret: string, roomCode: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"), Buffer.from(roomCode.replace(/-/g, "").toUpperCase()), Buffer.from("multicode/v2/transport"), 32));
}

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
