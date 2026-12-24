import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalRoomCode } from "./pipe.js";
import type { RejoinIdentity } from "./session.js";

/**
 * What proves that a frame came from the room's host.
 *
 * Everyone invited holds the room key, so sealing alone proves only that a
 * frame came from someone in the room. A room therefore has an Ed25519 key of
 * its own that only its host holds, and the host signs every frame it sends
 * (see `sealFrame` in session.ts). The public half travels in the invite, at
 * the end of the room secret: base64url(secret32 || hostKey32), 86 characters.
 * Clients from before host signing take all 64 bytes for the secret, derive
 * the same keys from them as everyone else, and ignore the signatures.
 * Someone who alters the key in an invite alters the room key with it, so an
 * invite can't be stripped of its proof and still open the room.
 *
 * An invite can't change once it is sent. When a room is handed to another
 * host, the old host signs a `HostDelegation` to the new host's own key, and
 * the new host shows the chain of them in its challenge. The old host never
 * sends its private key, and a client that has met the new host refuses the
 * old one from then on (`HostVerifier`).
 *
 * See docs/design/HOST-IDENTITY.md.
 */

const secretBytes = 32;
const keyBytes = 32;
/** Longest chain of handoffs a room keeps, so a challenge stays small. */
const maxDelegations = 64;
const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");

/** The previous host's signature giving the room to the holder of `key` (raw Ed25519, base64url). */
const hostDelegationSchema = z.object({ key: z.string(), proof: z.string() });
export type HostDelegation = z.infer<typeof hostDelegationSchema>;
export const hostDelegationsSchema = z.array(hostDelegationSchema).max(maxDelegations);

/** A host's signing key as saved with its room: PKCS#8 DER, base64url, and the handoffs that gave it the room (none for the host that started it). */
export const savedHostIdentitySchema = z.object({ privateKey: z.string(), delegations: hostDelegationsSchema });
export type SavedHostIdentity = z.infer<typeof savedHostIdentitySchema>;

/** Raised for a host frame that should carry the host's proof and doesn't. Its message is what the person joining reads. */
export class HostProofError extends Error {
  constructor() {
    super("This room couldn't prove that it is run by the host who invited you, so MultiCode didn't join it. The host may have gone back to an older MultiCode, or someone else is answering in their place. Ask the host to update MultiCode, or for an invite to a new room.");
  }
}

const rawKey = (key: KeyObject): string => key.export({ format: "der", type: "spki" }).subarray(spkiPrefix.length).toString("base64url");

function publicKey(raw: string): KeyObject | undefined {
  const bytes = Buffer.from(raw, "base64url");
  return bytes.length === keyBytes ? createPublicKey({ key: Buffer.concat([spkiPrefix, bytes]), format: "der", type: "spki" }) : undefined;
}

function roomCode(code: string): string {
  const canonical = canonicalRoomCode(code);
  if (!canonical) throw new Error("Invalid room code");
  return canonical;
}

function verifies(key: string, payload: Buffer, proof: unknown): boolean {
  if (typeof proof !== "string") return false;
  try {
    const known = publicKey(key);
    return known !== undefined && verify(null, payload, known, Buffer.from(proof, "base64url"));
  } catch {
    return false;
  }
}

/** The host key an invite's room secret carries, or undefined for an invite from before host signing. */
export function invitedHostKey(secret: string): string | undefined {
  const bytes = Buffer.from(secret, "base64url");
  return bytes.length === secretBytes + keyBytes ? bytes.subarray(secretBytes).toString("base64url") : undefined;
}

const framePayload = (code: string, body: Uint8Array): Buffer => Buffer.concat([Buffer.from(`multicode/v6/host-frame\0${code}\0`, "utf8"), body]);

/** `index` is the delegation's place in the chain, so one can't be moved or repeated. */
const delegationPayload = (code: string, index: number, key: string): Buffer => Buffer.from(["multicode/v6/host-delegation", code, String(index), key].join("\0"), "utf8");

/** The keys that have held the room, the invited one first, or undefined when the chain is broken. */
function hostKeys(code: string, invited: string, delegations: unknown): string[] | undefined {
  if (!Array.isArray(delegations) || delegations.length > maxDelegations) return undefined;
  const keys = [invited];
  for (const [index, value] of delegations.entries()) {
    const { key, proof } = (value ?? {}) as Partial<HostDelegation>;
    if (typeof key !== "string" || !verifies(keys[index] as string, delegationPayload(code, index + 1, key), proof)) return undefined;
    keys.push(key);
  }
  return keys;
}

/** A new room's secret, with the host's public key in it, and the private half for the host to keep. */
export function newHostIdentity(): { secret: string; saved: SavedHostIdentity } {
  const { privateKey, publicKey: key } = generateKeyPairSync("ed25519");
  const secret = Buffer.concat([randomBytes(secretBytes), Buffer.from(rawKey(key), "base64url")]).toString("base64url");
  return { secret, saved: { privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"), delegations: [] } };
}

/** The host's side: signs its frames, and the handoff that gives the room to someone else. */
export class HostIdentity {
  private readonly code: string;
  private readonly privateKey: KeyObject;

  /** Throws when `saved` isn't the key the room's invites name, or one they lead to. */
  constructor(code: string, secret: string, readonly saved: SavedHostIdentity) {
    this.code = roomCode(code);
    this.privateKey = createPrivateKey({ key: Buffer.from(saved.privateKey, "base64url"), format: "der", type: "pkcs8" });
    const invited = invitedHostKey(secret);
    if (!invited || hostKeys(this.code, invited, saved.delegations)?.at(-1) !== rawKey(createPublicKey(this.privateKey))) throw new Error("This machine's host key doesn't match the room's invites");
  }

  /** A resumed room's identity, or undefined when what was saved doesn't fit its invites. */
  static restore(code: string, secret: string, saved: SavedHostIdentity | undefined): HostIdentity | undefined {
    try { return saved && new HostIdentity(code, secret, saved); } catch { return undefined; }
  }

  get delegations(): readonly HostDelegation[] { return this.saved.delegations; }

  signFrame(body: Uint8Array): string { return sign(null, framePayload(this.code, body), this.privateKey).toString("base64url"); }

  /** What the holder of `key` (the rejoin key it was admitted with) needs to host this room: see `delegatedHostIdentity`. */
  delegate(key: string): HostDelegation[] {
    const index = this.saved.delegations.length + 1;
    if (index > maxDelegations) throw new Error("This room has been handed over too many times to move again. Start a new room instead.");
    return [...this.saved.delegations, { key, proof: sign(null, delegationPayload(this.code, index, key), this.privateKey).toString("base64url") }];
  }
}

/** The new host's key after a handoff: its own rejoin key, which the old host's delegation names. Throws when it doesn't. */
export function delegatedHostIdentity(code: string, secret: string, delegations: HostDelegation[], identity: RejoinIdentity): SavedHostIdentity {
  const saved = { privateKey: identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"), delegations };
  new HostIdentity(code, secret, saved);
  return saved;
}

/**
 * A participant's side, kept for the life of its room connection. It starts
 * from the invite's key and follows the room's handoffs, never back: once a
 * new host has admitted this participant, the ones before it are refused.
 */
export class HostVerifier {
  private met: { index: number; key: string };

  private constructor(private readonly code: string, private readonly invited: string) { this.met = { index: 0, key: invited }; }

  /** Undefined for an invite without a host key, whose room's host can't be checked. */
  static fromInvite(invite: { code: string; secret: string }): HostVerifier | undefined {
    const key = invitedHostKey(invite.secret);
    return key ? new HostVerifier(roomCode(invite.code), key) : undefined;
  }

  /** The host whose challenge carries `delegations`. Throws `HostProofError` for a broken chain, or one without the host met last. */
  candidate(delegations: unknown): { index: number; key: string } {
    const keys = hostKeys(this.code, this.invited, delegations ?? []);
    if (!keys || keys[this.met.index] !== this.met.key) throw new HostProofError();
    return { index: keys.length - 1, key: keys.at(-1) as string };
  }

  /** Throws `HostProofError` unless `proof` is `host`'s signature of `body`. */
  check(host: { key: string }, body: Uint8Array, proof: string | undefined): void {
    if (!verifies(host.key, framePayload(this.code, body), proof)) throw new HostProofError();
  }

  /** `host` has admitted this participant. */
  meet(host: { index: number; key: string }): void { this.met = host; }
}
