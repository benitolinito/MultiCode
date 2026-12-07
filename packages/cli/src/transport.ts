import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import {
  checkpointChunkBytes,
  type AgentEvent,
  type AgentInputAnswers,
  type RoomServerMessage,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpointDescriptor,
} from "@multicode/protocol";
import { encryptWorkspaceCheckpointBundle } from "@multicode/workspace";
import { parseAgentInputAnswers } from "./agent.js";

export interface EncryptedContentPayload {
  file: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}

export function transportKey(secret: string, roomCode: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"), Buffer.from(roomCode.replace(/-/g, "").toUpperCase()), Buffer.from("multicode/v2/transport"), 32));
}

export function sealTransport(key: Buffer, plaintext: Uint8Array, aad?: string): string {
  const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, nonce); if (aad) cipher.setAAD(new TextEncoder().encode(aad)); const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return JSON.stringify({ version: 1, nonce: nonce.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url") });
}

export function openTransport(key: Buffer, sealed: string, aad?: string): Uint8Array {
  const value = JSON.parse(sealed) as { version?: unknown; nonce?: unknown; tag?: unknown; ciphertext?: unknown };
  if (value.version !== 1 || typeof value.nonce !== "string" || typeof value.tag !== "string" || typeof value.ciphertext !== "string") throw new Error("Invalid encrypted transport payload");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.nonce, "base64url")); if (aad) decipher.setAAD(new TextEncoder().encode(aad)); decipher.setAuthTag(Buffer.from(value.tag, "base64url"));
  return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64url")), decipher.final()]));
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
