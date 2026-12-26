/**
 * Handing a room to another participant ("Hand off the room"): the cryptography and framing of the transfer, which
 * travels inside the room session on the target's own channel.
 *
 * The room key is shared by every invitee, so a fellow invitee who can see the traffic (one who runs the relay, say)
 * could read or swap anything sealed with it alone. The transfer carries the room's relay resume token, which lets
 * its holder take the host's place, so it gets keys of its own:
 *
 * - The host offers with an ephemeral X25519 key (`hostDh`). The offer, like every frame, carries the host's signature,
 *   so the target knows who made it (`host-identity.ts`). In a room from before host keys nothing proves that, and the
 *   offer says so (`unproven`).
 * - The target accepts with an ephemeral X25519 key of its own (`targetDh`), signed with the Ed25519 rejoin key it was
 *   admitted under (`transferProof`). The host checks that signature against the key it verified at admission, so
 *   nobody else can put their key in the target's place.
 * - Each phase (`package`, then `commit`) is sealed with AES-256-GCM under a key derived from the X25519 exchange and
 *   bound to the transfer, the room and both public keys (`transferKey`), then sent as chunks (`transferChunks`).
 *
 * The plaintext of each phase is a header and binary parts (`encodeTransferPackage`); what they hold is the CLI's.
 */
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, hkdfSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import type { AgentPermissionMode, AgentProvider } from "./agent-config.js";
import { canonicalRoomCode } from "./pipe.js";
import { newReviewerExchange, type RejoinIdentity } from "./session.js";

/** The two sealed parts of a transfer: the bulky `package` (workspace and conversation), then the small `commit` (the room and its credentials). */
export type TransferPhase = "package" | "commit";
export const transferPhases: readonly TransferPhase[] = ["package", "commit"];

/** Ciphertext bytes per chunk: 128 KiB once base64-encoded, well inside a sealed frame. */
export const transferChunkBytes = 96 * 1024;
/** The most one phase may carry, sealed. */
export const maxTransferBytes = 96 * 1024 * 1024;
export const maxTransferChunks = Math.ceil(maxTransferBytes / transferChunkBytes);
/** A transfer ID: 16 random bytes, base64url. */
export const transferIdPattern = /^[A-Za-z0-9_-]{16,64}$/;
/** A raw 32-byte public key, base64url. */
export const transferKeyPattern = /^[A-Za-z0-9_-]{43}$/;
/** An Ed25519 signature, base64url. */
export const transferProofPattern = /^[A-Za-z0-9_-]{86}$/;

/**
 * What the host offers the person it picked, shown to them before they accept. `workspace.withheld` lists sensitive
 * files that stay on the old host; `workspace.held` lists protected paths (agent and editor settings, hooks, CI) the
 * room changed, which the new host's checkout keeps as they were at the base commit. `bytes` is the package's size.
 */
export interface TransferOffer {
  transferId: string;
  from: { name: string };
  hostDh: string;
  /** Milliseconds since the epoch, by the host's clock. */
  expiresAt: number;
  /** `sandboxDomains`: with `sandboxed`, what sandboxed commands may reach; older hosts don't say. */
  agent: { provider: AgentProvider; model?: string; effort?: string; permissionMode?: AgentPermissionMode; sandboxed?: boolean; sandboxDomains?: string[] };
  conversation: "transcript" | "summary";
  workspace: { baseCommit: string; branch?: string; changedFiles: number; withheld: string[]; held: string[] };
  /** The room's limits, which the new host pays under: prompts a person, and dollars for the room. Older hosts don't say. */
  limits?: { prompts: number | null; spendUsd: number | null };
  bytes: number;
  /** Set by the client that received it (`readTransferOffer`): the room is from before host keys, so nothing proves who made the offer. */
  unproven?: true;
}

/** What binds a transfer's keys and proof: the transfer, the room, and both ephemeral public keys. */
export interface TransferBinding { transferId: string; code: string; hostDh: string; targetDh: string }

export class TransferIntegrityError extends Error {
  constructor(message = "The room handoff's data was damaged or not meant for this transfer") { super(message); this.name = "TransferIntegrityError"; }
}

export function newTransferId(): string { return randomBytes(16).toString("base64url"); }

/** An ephemeral X25519 key pair for one transfer; `publicKey` is raw base64url. */
export function newTransferExchange(): { publicKey: string; privateKey: KeyObject } { return newReviewerExchange(); }

const ed25519SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
const x25519SpkiPrefix = Buffer.from("302a300506032b656e032100", "hex");

function rawPublicKey(prefix: Buffer, raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32) throw new TransferIntegrityError("Malformed handoff key");
  return createPublicKey({ key: Buffer.concat([prefix, bytes]), format: "der", type: "spki" });
}

function bindingText(binding: TransferBinding): string {
  const code = canonicalRoomCode(binding.code);
  if (!code) throw new Error("Invalid room code");
  return [binding.transferId, code, binding.hostDh, binding.targetDh].join("\0");
}

function proofPayload(binding: TransferBinding): Buffer {
  return Buffer.from(`multicode/v5/transfer-accept\0${bindingText(binding)}`, "utf8");
}

/** A rejoin identity's public key as the host records it at admission: raw, base64url. */
export function rejoinPublicKey(identity: RejoinIdentity): string {
  return identity.publicKey.export({ format: "der", type: "spki" }).subarray(ed25519SpkiPrefix.length).toString("base64url");
}

/** The target's signature over the binding, with the rejoin key it was admitted under. */
export function transferProof(identity: RejoinIdentity, binding: TransferBinding): string {
  return sign(null, proofPayload(binding), identity.privateKey).toString("base64url");
}

/** Whether `proof` is `rejoinKey`'s signature over `binding`. */
export function verifyTransferProof(rejoinKey: string, proof: string, binding: TransferBinding): boolean {
  if (!transferKeyPattern.test(rejoinKey) || !transferProofPattern.test(proof)) return false;
  try {
    return verify(null, proofPayload(binding), rawPublicKey(ed25519SpkiPrefix, rejoinKey), Buffer.from(proof, "base64url"));
  } catch {
    return false;
  }
}

/** The AES-256 key for one phase, from this side's private key and the other side's public key. Both sides derive the same. */
export function transferKey(privateKey: KeyObject, peerPublicKey: string, binding: TransferBinding, phase: TransferPhase): Buffer {
  const shared = diffieHellman({ privateKey, publicKey: rawPublicKey(x25519SpkiPrefix, peerPublicKey) });
  const salt = createHash("sha256").update(bindingText(binding), "utf8").digest();
  return Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from(`multicode/v5/transfer/${phase}`), 32));
}

const nonceBytes = 12;
const tagBytes = 16;
const aad = (transferId: string, phase: TransferPhase) => Buffer.from(`multicode/v5/transfer\0${transferId}\0${phase}`, "utf8");

/** `plaintext` sealed for one phase: nonce, ciphertext, tag. */
export function sealTransfer(key: Buffer, transferId: string, phase: TransferPhase, plaintext: Uint8Array): Buffer {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(transferId, phase));
  const sealed = Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  if (sealed.byteLength > maxTransferBytes) throw new Error(`The room handoff is too large to send (${Math.ceil(sealed.byteLength / 1024 / 1024)} MiB; the most is ${maxTransferBytes / 1024 / 1024} MiB)`);
  return sealed;
}

/** Throws `TransferIntegrityError` for a phase sealed with another key, for another transfer or phase, or changed on the way. */
export function openTransfer(key: Buffer, transferId: string, phase: TransferPhase, sealed: Uint8Array): Buffer {
  const bytes = Buffer.from(sealed);
  if (bytes.byteLength < nonceBytes + tagBytes) throw new TransferIntegrityError();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, nonceBytes));
    decipher.setAAD(aad(transferId, phase));
    decipher.setAuthTag(bytes.subarray(bytes.byteLength - tagBytes));
    return Buffer.concat([decipher.update(bytes.subarray(nonceBytes, bytes.byteLength - tagBytes)), decipher.final()]);
  } catch {
    throw new TransferIntegrityError();
  }
}

/** A sealed phase as base64 chunks, in order. */
export function transferChunks(sealed: Uint8Array): string[] {
  const bytes = Buffer.from(sealed);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += transferChunkBytes) chunks.push(bytes.subarray(offset, offset + transferChunkBytes).toString("base64"));
  return chunks.length ? chunks : [""];
}

/** Gathers one phase's chunks, which must arrive in order. */
export class TransferAssembly {
  private readonly parts: Buffer[] = [];
  private bytes = 0;
  private count: number | undefined;

  /** How many chunks have arrived. */
  get received(): number { return this.parts.length; }
  get total(): number | undefined { return this.count; }

  /** Adds the next chunk; returns the whole sealed phase once the last one arrived. Throws on a chunk out of order or over the limits. */
  add(chunk: { index: number; count: number; data: string }): Buffer | undefined {
    if (!Number.isSafeInteger(chunk.count) || chunk.count < 1 || chunk.count > maxTransferChunks) throw new TransferIntegrityError("The room handoff named an impossible number of parts");
    if (this.count !== undefined && chunk.count !== this.count) throw new TransferIntegrityError("The room handoff changed its number of parts");
    if (chunk.index !== this.parts.length) throw new TransferIntegrityError("A part of the room handoff arrived out of order");
    this.count = chunk.count;
    const part = Buffer.from(chunk.data, "base64");
    if (part.byteLength > transferChunkBytes) throw new TransferIntegrityError("A part of the room handoff is too large");
    this.bytes += part.byteLength;
    if (this.bytes > maxTransferBytes) throw new TransferIntegrityError("The room handoff is too large");
    this.parts.push(part);
    return this.parts.length === this.count ? Buffer.concat(this.parts) : undefined;
  }
}

/** A JSON header followed by binary parts, each with a 32-bit big-endian length in front. */
export function encodeTransferPackage(header: unknown, parts: readonly Uint8Array[] = []): Buffer {
  const encoded = Buffer.from(JSON.stringify(header), "utf8");
  const pieces: Buffer[] = [];
  for (const part of [encoded, ...parts.map((part) => Buffer.from(part))]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.byteLength);
    pieces.push(length, part);
  }
  return Buffer.concat(pieces);
}

/** More parts than any package has: each is an object of its own, so a package of empty ones would fill the memory. */
const maxPackageParts = 8;

/** The header (parsed JSON, still unchecked) and the binary parts of `encodeTransferPackage`. */
export function decodeTransferPackage(bytes: Uint8Array): { header: unknown; parts: Buffer[] } {
  const buffer = Buffer.from(bytes);
  const pieces: Buffer[] = [];
  let offset = 0;
  while (offset < buffer.byteLength) {
    if (pieces.length > maxPackageParts) throw new TransferIntegrityError("The room handoff has too many parts");
    if (offset + 4 > buffer.byteLength) throw new TransferIntegrityError("The room handoff ends partway through a part");
    const length = buffer.readUInt32BE(offset);
    offset += 4;
    if (offset + length > buffer.byteLength) throw new TransferIntegrityError("The room handoff ends partway through a part");
    pieces.push(buffer.subarray(offset, offset + length));
    offset += length;
  }
  const [header, ...parts] = pieces;
  if (!header) throw new TransferIntegrityError("The room handoff has no header");
  let parsed: unknown;
  try { parsed = JSON.parse(header.toString("utf8")); } catch { throw new TransferIntegrityError("The room handoff's header is not JSON"); }
  return { header: parsed, parts };
}
