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

export function decryptPromptMessage(message: RoomServerMessage, key: Buffer): RoomServerMessage {
  if (message.type === "prompt.queued" || message.type === "prompt.started" || message.type === "prompt.updated" || message.type === "prompt.steered" || message.type === "prompt.steer") return { ...message, prompt: { ...message.prompt, text: openPrompt(key, message.prompt.promptId, message.prompt.text) } };
  if (message.type !== "room.welcome") return message;
  return {
    ...message,
    activePrompt: message.activePrompt ? { ...message.activePrompt, text: openPrompt(key, message.activePrompt.promptId, message.activePrompt.text) } : null,
    queue: message.queue.map((prompt) => ({ ...prompt, text: openPrompt(key, prompt.promptId, prompt.text) })),
  };
}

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

export function sealPrompt(key: Buffer, promptId: string, text: string): string { return sealTransport(key, new TextEncoder().encode(text), `prompt:${promptId}`); }
export function openPrompt(key: Buffer, promptId: string, text: string): string { return new TextDecoder().decode(openTransport(key, text, `prompt:${promptId}`)); }
export function sealInputAnswers(key: Buffer, requestId: string, answers: AgentInputAnswers | null): string { return sealTransport(key, new TextEncoder().encode(JSON.stringify({ answers })), `input:${requestId}`); }
export function openInputAnswers(key: Buffer, requestId: string, payload: string): AgentInputAnswers | null {
  const decoded = JSON.parse(new TextDecoder().decode(openTransport(key, payload, `input:${requestId}`))) as unknown;
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded) || !("answers" in decoded)) throw new Error("Encrypted input response has no answers");
  return parseAgentInputAnswers((decoded as { answers: unknown }).answers);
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

export function sendRemoteWorkspaceCheckpoint(
  send: (message: unknown) => void,
  checkpoint: WorkspaceCheckpoint,
  targetParticipantId?: string,
): void {
  const { descriptor, bundle } = workspaceCheckpointDescriptor(checkpoint);
  send({ type: "relay.workspace.checkpoint.start", checkpoint: descriptor, ...(targetParticipantId ? { targetParticipantId } : {}) });
  for (let index = 0; index < descriptor.chunkCount; index += 1) {
    send({
      type: "relay.workspace.checkpoint.chunk",
      chunk: {
        sequence: checkpoint.sequence,
        index,
        data: bundle.subarray(index * checkpointChunkBytes, (index + 1) * checkpointChunkBytes).toString("base64"),
      },
      ...(targetParticipantId ? { targetParticipantId } : {}),
    });
  }
  send({ type: "relay.workspace.checkpoint.complete", sequence: checkpoint.sequence, ...(targetParticipantId ? { targetParticipantId } : {}) });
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
export function sealAgentEvent(key: Buffer, event: AgentEvent): string {
  const safe = { ...event } as AgentEvent & { text?: string; output?: string; truncated?: boolean };
  if (typeof safe.text === "string" && safe.text.length > 96_000) { safe.text = safe.text.slice(0, 96_000); safe.truncated = true; }
  if (typeof safe.output === "string" && safe.output.length > 96_000) { safe.output = safe.output.slice(0, 96_000); safe.truncated = true; }
  return sealTransport(key, new TextEncoder().encode(JSON.stringify(safe)));
}
