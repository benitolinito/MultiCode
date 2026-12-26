import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalRoomCode, roomJoinUrl } from "./pipe.js";
import { baselineClientFeatures, featurePattern, type ProtocolCapability } from "./features.js";
import { HostProofError, type HostDelegation, type HostIdentity, type HostVerifier } from "./host-identity.js";
import type { RoomClientMessage, RoomServerMessage } from "./index.js";

/**
 * The end-to-end encrypted room session that runs over the relay pipe or a
 * direct connection.
 *
 * Every frame is AES-256-GCM sealed with a key derived from the invite's
 * secret, which never reaches the relay. Inside each frame is a channel label
 * and a counter, so a relay can drop or delay frames but cannot replay,
 * reorder, or redirect them undetected:
 *
 * - `x`          the host's challenge to a new connection
 * - `p:<sid>`    one participant's frames to the host
 * - `d:<sid>`    the host's frames to that participant
 * - `b:<epoch>`  the host's frames to everyone
 *
 * A participant proves it holds the key by answering the challenge with a
 * sealed `session.hello`; only then does the host admit it to the room.
 *
 * Everyone invited shares that key, so a fellow invitee who can see the
 * traffic (one who runs the relay, say) could seal frames too. Two things
 * keep them from passing for someone else.
 *
 * The host signs every frame it sends (`x`, `d:` and `b:`) with a key whose
 * public half is in the invite, as an `s` beside `ch`, `n` and `m`, over
 * their exact bytes. A client whose invite carries that key refuses a host
 * frame without a good signature; clients and invites from before host
 * signing ignore it. See host-identity.ts.
 *
 * A participant's own frames are not signed, so that invitee could still
 * forge an ordinary participant's `p:` frames. That is why a reviewer, who
 * can approve commands, gets a channel of their own: a reviewer invite carries a third segment, and the
 * reviewer's `p:` and `d:` frames are sealed with a key only its holder and
 * the host can derive. In a v1 invite that segment is a secret the host also
 * keeps (`reviewerChannelKey`). In a v2 invite it is a seed the host never
 * stores: the host keeps only its public keys, so a copy of the host's saved
 * state cannot make anyone a reviewer (see `reviewerSeed`).
 */

const frameAad = new TextEncoder().encode("multicode/v3/frame");
const nonceBytes = 12;
const tagBytes = 16;

export interface SessionFrame {
  ch: string;
  n: number;
  m: unknown;
}

/**
 * `reviewerDh`: the host's X25519 key for this connection, sent only by hosts holding v2 reviewer keys.
 * `hostDelegations`: the handoffs from the host the invite names to this one, sent only once there was one.
 * Older clients ignore both.
 */
export interface SessionChallenge { type: "session.challenge"; challenge: string; version: 3; reviewerDh?: string; hostDelegations?: HostDelegation[] }
/**
 * `hello`: the digest of the hello this answers (`frameDigest`), so a participant whose invite carries the host's key
 * knows that the host admitted them, and not a hello someone changed on the way. Older clients ignore it.
 */
export interface SessionAccepted { type: "session.accepted"; broadcastChannel: string; broadcastAfter: number; hello?: string }

/**
 * Display names are printed in other people's terminals and written into the
 * host's commits, so they are one line of printable text: no control
 * characters (C0, DEL, C1), no line or paragraph separators, and no
 * bidirectional embeddings, overrides or isolates that would reorder the text
 * printed around them. The invisible direction marks (LRM, RLM, ALM) often
 * come with names copied from right-to-left text and are allowed.
 */
const unsafeNameCharacter = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/;
export const displayNameRule = "a display name cannot contain control characters, line breaks or text-direction characters";
export function validDisplayName(name: string): boolean { return !unsafeNameCharacter.test(name); }

/**
 * Raised for a hello whose name breaks `displayNameRule`. Its message is the
 * close reason; "Invalid room" makes clients that predate it give up too
 * (`fatalCloseReason`).
 */
export class DisplayNameError extends Error {
  constructor() { super(`Invalid room handshake: ${displayNameRule}.`); }
}

export const sessionHelloSchema = z.object({
  type: z.literal("session.hello"),
  challenge: z.string().min(16).max(64),
  sid: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  name: z.string().trim().min(1).max(64).refine(validDisplayName, displayNameRule),
  /** Anything but the two real roles maps to 'viewer', the least privilege: undefined would mean the host's default. */
  requestedRole: z.unknown().transform((role) => role === undefined ? undefined : role === "viewer" || role === "participant" ? role : "viewer" as const).optional(),
  /**
   * Parsed per element, so one this host doesn't know costs only itself.
   * Clients send only `legacyProtocolCapabilities` (hosts before 0.5 refuse
   * anything else); the host keeps those for `RoomParticipant`.
   */
  protocolCapabilities: z.array(z.unknown()).max(32).optional().catch(undefined)
    .transform((values) => values?.filter((value): value is string => typeof value === "string" && value.length <= 64)).optional(),
  /**
   * The client's MultiCode version (informational only) and its features; see
   * features.ts. Hosts before 0.5 strip this key, so it can grow freely. Each
   * part is parsed on its own, so a malformed version keeps the features.
   */
  client: z.object({
    version: z.string().max(32).regex(/^[0-9A-Za-z.+-]+$/).optional().catch(undefined),
    features: z.array(z.unknown()).max(64).optional().catch(undefined)
      .transform((values) => values && [...new Set(values.filter((value): value is string => typeof value === "string" && featurePattern.test(value)))]).optional(),
  }).optional().catch(undefined),
  /**
   * The participant's git identity, for Co-authored-by credit when the host
   * opens a pull request. Only the host sees it; a malformed value is dropped
   * rather than failing the handshake.
   */
  author: z.object({ name: z.string().trim().min(1).max(128).refine(validDisplayName), email: z.string().trim().email().max(256) }).optional().catch(undefined),
  /**
   * Proof that this is the same participant as before a reconnect: an Ed25519
   * public key the participant keeps for the life of its room connection, and
   * its signature over this handshake. The host gives a returning key back its
   * participant ID and roles. Only the public key travels, so another invitee
   * who can read handshakes still cannot sign as someone else. Hosts that
   * predate it ignore the field.
   */
  rejoin: z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{43}$/), proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).optional().catch(undefined),
  /**
   * Present when the participant renders `room.history`. A participant that
   * reconnects names the room run and the last `seq` it saw, and gets only
   * what came after; a newcomer sends it empty and gets everything kept.
   */
  history: z.object({ epoch: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), after: z.number().int().min(0).optional() }).optional().catch(undefined),
  /**
   * Proof that the participant holds the room's reviewer invite: v1 an HMAC
   * (`reviewerProof`), v2 an Ed25519 signature by `key` (`reviewerProofV2`).
   * Hosts that predate v2 drop a v2 value (its proof is too long), so its
   * sender is admitted as an ordinary participant.
   */
  reviewer: z.union([
    z.object({ v: z.literal(2), key: z.string().regex(/^[A-Za-z0-9_-]{43}$/), proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }),
    z.object({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  ]).optional().catch(undefined),
});
export type SessionHello = z.infer<typeof sessionHelloSchema>;
/** A hello as a participant sends it. */
type SentHello = z.input<typeof sessionHelloSchema>;

/** Raised when a frame cannot be decrypted: almost always an invite whose secret does not match the room. */
export class SessionKeyError extends Error {
  constructor() { super("Could not decrypt a room message. The invite's secret does not match this room."); }
}

/** The 32-byte session key for a room, derived from the invite's secret and code. */
export function sessionKey(secret: string, code: string): Buffer {
  const canonical = canonicalRoomCode(code);
  if (!canonical) throw new Error("Invalid room code");
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"), Buffer.from(canonical.replace("-", "")), Buffer.from("multicode/v3/session"), 32));
}

/**
 * The keys for room content that travels inside the session, derived from the
 * same invite: `content` seals agent previews, `checkpoint` seals workspace
 * checkpoint bundles. The host and every participant must derive them
 * identically, so they are only ever derived here.
 */
export function roomContentKeys(secret: string, code: string): { content: Buffer; checkpoint: Buffer } {
  const canonical = canonicalRoomCode(code);
  if (!canonical) throw new Error("Invalid room code");
  const secretBytes = Buffer.from(secret, "base64url");
  return {
    content: Buffer.from(hkdfSync("sha256", secretBytes, Buffer.from(canonical), Buffer.from("multicode/v2/content"), 32)),
    checkpoint: Buffer.from(hkdfSync("sha256", secretBytes, Buffer.from(canonical.replace("-", "")), Buffer.from("multicode/v2/transport"), 32)),
  };
}

/** A payload sealed with the room's content key, as carried in a `collab.event`. */
export interface SealedContent {
  file: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}

export function sealContent(key: Buffer, file: string, payload: Uint8Array): SealedContent {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return {
    file,
    nonce: nonce.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

export function openContent(key: Buffer, sealed: SealedContent): Uint8Array {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.nonce, "base64url"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
  return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64url")), decipher.final()]));
}

/** `host`: sign the frame as the room's host. The proof goes last, so what it signs is the text before it, brace and all. */
export function sealFrame(key: Buffer, frame: SessionFrame, host?: HostIdentity): Uint8Array {
  const body = JSON.stringify(frame);
  const plaintext = host ? `${body.slice(0, -1)},"s":"${host.signFrame(Buffer.from(body, "utf8"))}"}` : body;
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(frameAad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return new Uint8Array(Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]));
}

export function openFrame(key: Buffer, bytes: Uint8Array): SessionFrame { return openSignedFrame(key, bytes).frame; }

/** The end of a signed frame's text: see `sealFrame`. */
const frameProofPattern = /^,"s":"([A-Za-z0-9_-]{86})"\}$/;
const frameProofBytes = 94;

/** A frame, and for a signed one the bytes its host signed and the signature. */
function openSignedFrame(key: Buffer, bytes: Uint8Array): { frame: SessionFrame; body: Uint8Array; proof?: string } {
  if (bytes.byteLength <= nonceBytes + tagBytes) throw new SessionKeyError();
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, buffer.subarray(0, nonceBytes));
    decipher.setAAD(frameAad);
    decipher.setAuthTag(buffer.subarray(buffer.byteLength - tagBytes));
    plaintext = Buffer.concat([decipher.update(buffer.subarray(nonceBytes, buffer.byteLength - tagBytes)), decipher.final()]);
  } catch {
    throw new SessionKeyError();
  }
  const value = JSON.parse(plaintext.toString("utf8")) as Partial<SessionFrame>;
  if (typeof value.ch !== "string" || typeof value.n !== "number" || !Number.isSafeInteger(value.n) || !("m" in value)) throw new Error("Malformed room frame");
  const frame = { ch: value.ch, n: value.n, m: value.m };
  const proof = frameProofPattern.exec(plaintext.subarray(-frameProofBytes).toString("latin1"))?.[1];
  return proof ? { frame, body: Buffer.concat([plaintext.subarray(0, -frameProofBytes), Buffer.from("}")]), proof } : { frame, body: plaintext };
}

/** Accepts each channel's counter only if it is higher than any seen before. */
export class ReplayGuard {
  private readonly last = new Map<string, number>();
  accept(channel: string, n: number): boolean {
    if (n <= (this.last.get(channel) ?? 0)) return false;
    this.last.set(channel, n);
    return true;
  }
  /** Ignore everything on `channel` up to and including `n`. */
  startAfter(channel: string, n: number): void { this.last.set(channel, n); }
}

const frameDigest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("base64url");

function randomId(bytes: number): string { return randomBytes(bytes).toString("base64url"); }

/** Connection ids a host remembers having answered; see `HostSession.sids`. */
const maxSids = 10_000;

/** The host's half of the session: challenges new connections and seals broadcasts. `identity` signs them; a room from before host signing has none. */
export class HostSession {
  readonly broadcastChannel = `b:${randomId(12)}`;
  private broadcastCount = 0;
  /**
   * The connection ids it has answered, open or not. Each names one connection's `d:` channel, so what the host signed
   * for one is never the next frame of another. Clients draw a new one for every connection.
   */
  private readonly sids = new Set<string>();

  constructor(private readonly key: Buffer, private readonly identity?: HostIdentity) {}

  /** A new challenge. `reviewerExchange`: also offer v2 reviewers this connection's X25519 key; pass the returned `exchange` to `acceptHello`. */
  challenge(reviewerExchange = false): { challenge: string; frame: Uint8Array; exchange?: ReviewerExchange } {
    const challenge = randomId(24);
    const exchange = reviewerExchange ? newReviewerExchange() : undefined;
    const message: SessionChallenge = { type: "session.challenge", challenge, version: 3, ...(exchange ? { reviewerDh: exchange.publicKey } : {}), ...(this.identity?.delegations.length ? { hostDelegations: [...this.identity.delegations] } : {}) };
    return { challenge, frame: sealFrame(this.key, { ch: "x", n: 0, m: message }, this.identity), ...(exchange ? { exchange } : {}) };
  }

  /**
   * Validate a connection's answer to `challenge`. Throws `SessionKeyError`
   * for the wrong key and `DisplayNameError` for a name that breaks
   * `displayNameRule`. `reviewer` is what the room's reviewer invites are
   * checked against, and `exchange` the challenge's (see `reviewerChannelFor`):
   * a hello that proves one gets a reviewer channel (`reviewer: "verified"`);
   * one that tries and fails is admitted as anyone else (`reviewer: "refused"`).
   */
  acceptHello(challenge: string, bytes: Uint8Array, reviewer?: ReviewerVerifier, exchange?: ReviewerExchange): { hello: SessionHello; channel: HostChannel; reviewer?: "verified" | "refused" } {
    const frame = openFrame(this.key, bytes);
    const parsed = sessionHelloSchema.safeParse(frame.m);
    if (!parsed.success) throw parsed.error.issues.some((issue) => issue.code === "custom" && issue.path[0] === "name") ? new DisplayNameError() : parsed.error;
    const hello = parsed.data;
    if (hello.challenge !== challenge) throw new Error("The room handshake was answered for a different challenge");
    if (frame.ch !== `p:${hello.sid}`) throw new Error("The room handshake used the wrong channel");
    if (this.sids.has(hello.sid)) throw new Error("The room handshake named a connection that was already used");
    this.sids.add(hello.sid);
    if (this.sids.size > maxSids) this.sids.delete(this.sids.values().next().value as string);
    const reviewerKey = hello.reviewer && reviewer ? reviewerChannelFor(hello, reviewer, exchange) : undefined;
    const status = hello.reviewer ? (reviewerKey ? "verified" : "refused") : undefined;
    const channel = new HostChannel(reviewerKey ?? this.key, hello.sid, this.identity, frameDigest(bytes));
    channel.markReceived(frame.n);
    return { hello, channel, ...(status ? { reviewer: status } : {}) };
  }

  /** Seal a message for every admitted participant. */
  broadcast(message: RoomServerMessage): Uint8Array {
    this.broadcastCount += 1;
    return sealFrame(this.key, { ch: this.broadcastChannel, n: this.broadcastCount, m: message }, this.identity);
  }

  /** Tell a newly admitted participant which broadcasts are theirs. */
  accepted(channel: HostChannel): Uint8Array {
    const message: SessionAccepted = { type: "session.accepted", broadcastChannel: this.broadcastChannel, broadcastAfter: this.broadcastCount, ...(channel.hello ? { hello: channel.hello } : {}) };
    return channel.seal(message);
  }
}

/** One admitted participant's channel, as the host sees it. `hello`: the digest of the hello that opened it. */
export class HostChannel {
  private sent = 0;
  private received = 0;

  constructor(private readonly key: Buffer, readonly sid: string, private readonly identity?: HostIdentity, readonly hello?: string) {}

  markReceived(n: number): void { this.received = Math.max(this.received, n); }

  seal(message: RoomServerMessage | SessionAccepted): Uint8Array {
    this.sent += 1;
    return sealFrame(this.key, { ch: `d:${this.sid}`, n: this.sent, m: message }, this.identity);
  }

  /** Decrypt a frame from this participant. Throws on the wrong key, channel, or a replayed counter. */
  open(bytes: Uint8Array): unknown {
    const frame = openFrame(this.key, bytes);
    if (frame.ch !== `p:${this.sid}`) throw new Error("Room frame arrived on the wrong channel");
    if (frame.n <= this.received) throw new Error("Room frame was replayed");
    this.received = frame.n;
    return frame.m;
  }
}

/**
 * A reviewer invite's third segment, and the room it belongs to. `secret` is
 * a v1 secret, or a v2 invite's `0x02 || seed` (see `reviewerSeed`).
 */
export interface ReviewerCredential { secret: string; code: string }

/** The public half of a v2 reviewer invite: all a host keeps of it (SavedRoom.reviewerKeys). `id` is its Ed25519 key. */
export interface ReviewerPublicKey { id: string; x25519Pub: string; createdAt: string }

/**
 * What a host checks reviewer proofs against: a v1 `secret` (a room saved
 * before v2, or started with --legacy-reviewer-invite), v2 public `keys`, or
 * both. A `ReviewerCredential` is a v1-only verifier.
 */
export interface ReviewerVerifier { code: string; secret?: string; keys?: readonly ReviewerPublicKey[] }

/**
 * The reviewer proof: an HMAC, keyed from the reviewer secret, over the
 * challenge and everything the host acts on in the hello (the connection, the
 * rejoin key that will carry the role across reconnects, and the name), so a
 * fellow invitee can't lift it onto a hello of their own.
 */
export function reviewerProof(credential: ReviewerCredential, challenge: string, sid: string, rejoinKey: string, name: string): string {
  const canonical = canonicalRoomCode(credential.code);
  if (!canonical) throw new Error("Invalid room code");
  const macKey = Buffer.from(hkdfSync("sha256", Buffer.from(credential.secret, "base64url"), Buffer.from(canonical), Buffer.from("multicode/v3/reviewer-mac"), 32));
  return createHmac("sha256", macKey).update(["multicode/v3/reviewer", challenge, sid, rejoinKey, name].join("\0"), "utf8").digest("base64url");
}

/** The key that seals one reviewer connection's own frames. Nobody without the reviewer secret can derive it. */
export function reviewerChannelKey(credential: ReviewerCredential, challenge: string, sid: string, rejoinKey: string): Buffer {
  const salt = createHash("sha256").update([challenge, sid, rejoinKey].join("\0"), "utf8").digest();
  return Buffer.from(hkdfSync("sha256", Buffer.from(credential.secret, "base64url"), salt, Buffer.from("multicode/v3/reviewer-channel"), 32));
}

/** Whether `hello` proves the v1 reviewer invite. It must also carry a verified rejoin key. */
export function verifyReviewerProof(hello: SessionHello, credential: ReviewerCredential): boolean {
  const rejoinKey = verifiedRejoinKey(hello);
  if (!hello.reviewer || "v" in hello.reviewer || !rejoinKey) return false;
  const expected = Buffer.from(reviewerProof(credential, hello.challenge, hello.sid, rejoinKey, hello.name), "base64url");
  const given = Buffer.from(hello.reviewer.proof, "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A new v1 reviewer secret (for --legacy-reviewer-invite). */
export function newReviewerSecret(): string { return randomBytes(32).toString("base64url"); }

// v2 reviewer invites. The segment is base64url(0x02 || seed32), 44 characters
// where a v1 secret has 43, so older clients take it for a v1 secret (and are
// refused). Ed25519 and X25519 keys are derived from the seed; the host keeps
// only their public halves, checks a signature over the handshake, and
// derives the channel key by Diffie-Hellman with a key of its own per challenge.

const reviewerSeedVersion = 0x02;
const ed25519Pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const x25519Pkcs8Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
const x25519SpkiPrefix = Buffer.from("302a300506032b656e032100", "hex");

/** The 32-byte seed of a v2 invite's third segment; undefined for a v1 secret. */
export function reviewerSeed(segment: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]{44}$/.test(segment)) return undefined;
  const bytes = Buffer.from(segment, "base64url");
  return bytes.length === 33 && bytes[0] === reviewerSeedVersion ? bytes.subarray(1) : undefined;
}

/** A public key's raw 32 bytes (both SPKI prefixes are 12 bytes), base64url. */
function rawPublicKey(key: KeyObject): string { return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(12).toString("base64url"); }

function reviewerKeyPair(seed: Buffer): { signing: KeyObject; dh: KeyObject; id: string; x25519Pub: string } {
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), Buffer.from(info), 32));
  const signing = createPrivateKey({ key: Buffer.concat([ed25519Pkcs8Prefix, derive("multicode/v4/reviewer-sign")]), format: "der", type: "pkcs8" });
  const dh = createPrivateKey({ key: Buffer.concat([x25519Pkcs8Prefix, derive("multicode/v4/reviewer-dh")]), format: "der", type: "pkcs8" });
  return { signing, dh, id: rawPublicKey(signing), x25519Pub: rawPublicKey(dh) };
}

/** A new v2 reviewer invite: the `segment` to hand out, which nothing stores, and the public `key` the host keeps. */
export function newReviewerInvite(createdAt = new Date()): { segment: string; key: ReviewerPublicKey } {
  const seed = randomBytes(32);
  const { id, x25519Pub } = reviewerKeyPair(seed);
  return { segment: Buffer.concat([Buffer.from([reviewerSeedVersion]), seed]).toString("base64url"), key: { id, x25519Pub, createdAt: createdAt.toISOString() } };
}

/** The host's X25519 key for one challenge. Its public half travels as `SessionChallenge.reviewerDh`. */
export interface ReviewerExchange { publicKey: string; privateKey: KeyObject }

export function newReviewerExchange(): ReviewerExchange {
  const { privateKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKey: rawPublicKey(privateKey) };
}

function rawKey(prefix: Buffer, raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32) throw new Error("Malformed public key");
  return createPublicKey({ key: Buffer.concat([prefix, bytes]), format: "der", type: "spki" });
}

/** What a v2 reviewer signs: the challenge, everything the host acts on in the hello, the host's key for this challenge, and the room. */
function reviewerPayloadV2(code: string, challenge: string, sid: string, rejoinKey: string, name: string, reviewerDh: string): Buffer {
  const canonical = canonicalRoomCode(code);
  if (!canonical) throw new Error("Invalid room code");
  return Buffer.from(["multicode/v4/reviewer", challenge, sid, rejoinKey, name, reviewerDh, canonical].join("\0"), "utf8");
}

function reviewerChannelKeyV2(shared: Buffer, challenge: string, sid: string, rejoinKey: string, reviewerDh: string): Buffer {
  const salt = createHash("sha256").update([challenge, sid, rejoinKey, reviewerDh].join("\0"), "utf8").digest();
  return Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from("multicode/v4/reviewer-channel"), 32));
}

/**
 * A v2 reviewer's answer to a challenge whose `reviewerDh` the host sent: the
 * hello's `reviewer` field and the channel key. Undefined for a damaged `reviewerDh`.
 */
export function reviewerProofV2(credential: ReviewerCredential, challenge: string, sid: string, rejoinKey: string, name: string, reviewerDh: string): { reviewer: { v: 2; key: string; proof: string }; channelKey: Buffer } | undefined {
  const seed = reviewerSeed(credential.secret);
  if (!seed) throw new Error("Not a v2 reviewer invite");
  const pair = reviewerKeyPair(seed);
  try {
    const shared = diffieHellman({ privateKey: pair.dh, publicKey: rawKey(x25519SpkiPrefix, reviewerDh) });
    const proof = sign(null, reviewerPayloadV2(credential.code, challenge, sid, rejoinKey, name, reviewerDh), pair.signing).toString("base64url");
    return { reviewer: { v: 2, key: pair.id, proof }, channelKey: reviewerChannelKeyV2(shared, challenge, sid, rejoinKey, reviewerDh) };
  } catch {
    return undefined;
  }
}

/**
 * The reviewer channel's key for `hello` when it proves an invite `verifier`
 * accepts, else undefined. A v1 proof needs the v1 secret; a v2 proof needs
 * one of the keys and the `exchange` of the challenge it answers. Either needs
 * a verified rejoin key.
 */
export function reviewerChannelFor(hello: SessionHello, verifier: ReviewerVerifier, exchange?: ReviewerExchange): Buffer | undefined {
  const rejoinKey = verifiedRejoinKey(hello);
  const reviewer = hello.reviewer;
  if (!reviewer || !rejoinKey) return undefined;
  if (!("v" in reviewer)) {
    const credential = verifier.secret ? { secret: verifier.secret, code: verifier.code } : undefined;
    return credential && verifyReviewerProof(hello, credential) ? reviewerChannelKey(credential, hello.challenge, hello.sid, rejoinKey) : undefined;
  }
  const known = verifier.keys?.find((key) => key.id === reviewer.key);
  if (!known || !exchange) return undefined;
  try {
    const payload = reviewerPayloadV2(verifier.code, hello.challenge, hello.sid, rejoinKey, hello.name, exchange.publicKey);
    if (!verify(null, payload, rawKey(ed25519SpkiPrefix, reviewer.key), Buffer.from(reviewer.proof, "base64url"))) return undefined;
    const shared = diffieHellman({ privateKey: exchange.privateKey, publicKey: rawKey(x25519SpkiPrefix, known.x25519Pub) });
    return reviewerChannelKeyV2(shared, hello.challenge, hello.sid, rejoinKey, exchange.publicKey);
  } catch {
    return undefined;
  }
}

export interface ParticipantHelloFields {
  name: string;
  /** Present when joining with a reviewer invite. */
  reviewer?: ReviewerCredential;
  author?: { name: string; email: string };
  requestedRole?: "viewer" | "participant";
  protocolCapabilities?: ProtocolCapability[];
  /** This client's version, and features beyond `baselineClientFeatures`. */
  client?: { version?: string; features?: string[] };
  rejoin?: RejoinIdentity;
  history?: { epoch?: string; after?: number };
}

/** The key pair a participant keeps across reconnects; see `SessionHello.rejoin`. */
export interface RejoinIdentity { publicKey: KeyObject; privateKey: KeyObject }

export function newRejoinIdentity(): RejoinIdentity { return generateKeyPairSync("ed25519"); }

const ed25519SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex");

function rejoinPayload(challenge: string, sid: string): Buffer {
  return Buffer.from(`multicode/v3/rejoin\0${challenge}\0${sid}`, "utf8");
}

function signRejoin(identity: RejoinIdentity, challenge: string, sid: string): { key: string; proof: string } {
  const raw = identity.publicKey.export({ format: "der", type: "spki" }).subarray(ed25519SpkiPrefix.length);
  return { key: raw.toString("base64url"), proof: sign(null, rejoinPayload(challenge, sid), identity.privateKey).toString("base64url") };
}

/** The verified rejoin key of a hello, or undefined when it carries none or its proof is wrong. */
export function verifiedRejoinKey(hello: SessionHello): string | undefined {
  if (!hello.rejoin) return undefined;
  try {
    const raw = Buffer.from(hello.rejoin.key, "base64url");
    if (raw.length !== 32) return undefined;
    const publicKey = createPublicKey({ key: Buffer.concat([ed25519SpkiPrefix, raw]), format: "der", type: "spki" });
    return verify(null, rejoinPayload(hello.challenge, hello.sid), publicKey, Buffer.from(hello.rejoin.proof, "base64url")) ? hello.rejoin.key : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a frame's message is part of a room handoff (`room.transfer.*`), which only a direct channel may carry. */
function isTransferMessage(message: unknown): boolean {
  return Boolean(message) && typeof message === "object" && typeof (message as { type?: unknown }).type === "string" && ((message as { type: string }).type).startsWith("room.transfer.");
}

/**
 * A participant's half of the session. Feed it every binary frame; it answers
 * the challenge, then returns the room messages addressed to this participant.
 * Create a new one for every connection.
 */
export class ParticipantSession {
  private readonly sid = randomId(16);
  private readonly guard = new ReplayGuard();
  private sent = 0;
  private answered = false;
  private broadcastChannel: string | undefined;
  /** The reviewer channel's key, once the challenge is answered with a reviewer proof. */
  private channelKey: Buffer | undefined;
  /** Whether the host admitted this connection on the reviewer channel. Room-key frames on `d:` are then refused. */
  private onReviewerChannel = false;

  /** The host that sent the challenge, when the invite says who may. */
  private host: { index: number; key: string } | undefined;
  private helloDigest: string | undefined;

  /** `verifier`: checks that the host's frames are the host's, for an invite that carries its key. One is kept across reconnects. */
  constructor(private readonly key: Buffer, private readonly hello: ParticipantHelloFields, private readonly verifier?: HostVerifier) {}

  /** True once the host has admitted this participant. */
  get accepted(): boolean { return this.broadcastChannel !== undefined; }

  /**
   * For a reviewer invite, once admitted: `granted` when the host opened a
   * reviewer channel, `refused` when it admitted this connection without one
   * (an older host, or an invite that was replaced).
   */
  get reviewerStatus(): "granted" | "refused" | undefined {
    if (!this.hello.reviewer || !this.accepted) return undefined;
    return this.onReviewerChannel ? "granted" : "refused";
  }

  /** Open a frame with the room key, or failing that the reviewer channel's key. */
  private open(bytes: Uint8Array): ReturnType<typeof openSignedFrame> & { reviewerChannel: boolean } {
    try {
      return { ...openSignedFrame(this.key, bytes), reviewerChannel: false };
    } catch (error) {
      if (!(error instanceof SessionKeyError) || !this.channelKey) throw error;
      return { ...openSignedFrame(this.channelKey, bytes), reviewerChannel: true };
    }
  }

  /** Throws `HostProofError` for a frame that isn't the host's, when the invite can tell. */
  private checkHost(body: Uint8Array, proof: string | undefined): void {
    if (!this.verifier) return;
    if (!this.host) throw new HostProofError();
    this.verifier.check(this.host, body, proof);
  }

  /** Throws `SessionKeyError` when the frame was sealed with a different key, and `HostProofError` when it should be the host's and isn't. */
  receive(bytes: Uint8Array): { reply?: Uint8Array; messages: RoomServerMessage[] } {
    const { frame, body, proof, reviewerChannel } = this.open(bytes);
    if (reviewerChannel && frame.ch !== `d:${this.sid}`) return { messages: [] };
    // Once on the reviewer channel, a room-key frame claiming to be ours is a fellow invitee's forgery.
    if (!reviewerChannel && this.onReviewerChannel && frame.ch === `d:${this.sid}`) return { messages: [] };
    if (frame.ch === "x") {
      const challenge = (frame.m && typeof frame.m === "object" ? frame.m : {}) as Partial<SessionChallenge>;
      if (this.answered || challenge.type !== "session.challenge" || typeof challenge.challenge !== "string") return { messages: [] };
      this.host = this.verifier?.candidate(challenge.hostDelegations);
      this.checkHost(body, proof);
      this.answered = true;
      // The host trims the name before checking the reviewer proof, so prove the name it will see.
      const name = this.hello.name.trim();
      const rejoin = this.hello.rejoin ? signRejoin(this.hello.rejoin, challenge.challenge, this.sid) : undefined;
      const answer = this.hello.reviewer && rejoin ? this.reviewerAnswer(this.hello.reviewer, challenge.challenge, challenge.reviewerDh, rejoin.key, name) : undefined;
      this.channelKey = answer?.channelKey;
      const reviewer = answer?.reviewer;
      const version = this.hello.client?.version;
      const hello: SentHello = {
        type: "session.hello",
        challenge: challenge.challenge,
        sid: this.sid,
        name,
        ...(this.hello.requestedRole ? { requestedRole: this.hello.requestedRole } : {}),
        ...(this.hello.protocolCapabilities ? { protocolCapabilities: this.hello.protocolCapabilities } : {}),
        client: { ...(version ? { version } : {}), features: [...new Set([...baselineClientFeatures, ...(this.hello.client?.features ?? [])])] },
        ...(this.hello.author ? { author: this.hello.author } : {}),
        ...(rejoin ? { rejoin } : {}),
        ...(this.hello.history ? { history: { ...this.hello.history } } : {}),
        ...(reviewer ? { reviewer } : {}),
      };
      const reply = this.sealRaw(hello);
      this.helloDigest = frameDigest(reply);
      return { reply, messages: [] };
    }
    if (frame.ch === `d:${this.sid}`) {
      this.checkHost(body, proof);
      if (!this.guard.accept(frame.ch, frame.n)) return { messages: [] };
      // A non-object `m` is passed on for RoomClient's message check to drop.
      const message = frame.m as { type?: unknown } | null;
      if (message && typeof message === "object" && message.type === "session.accepted") {
        if (this.accepted) return { messages: [] };
        const accepted = frame.m as SessionAccepted;
        if (this.verifier && this.host) {
          if (accepted.hello !== this.helloDigest) throw new HostProofError();
          this.verifier.meet(this.host);
        }
        this.onReviewerChannel = reviewerChannel;
        this.broadcastChannel = accepted.broadcastChannel;
        this.guard.startAfter(accepted.broadcastChannel, accepted.broadcastAfter);
        return { messages: [] };
      }
      // Before it admits a connection, all a host says is why it doesn't.
      if (!this.accepted && message?.type !== "room.error") return { messages: [] };
      return { messages: [frame.m as RoomServerMessage] };
    }
    // Broadcasts sealed before this participant was admitted are not its to read.
    if (frame.ch === this.broadcastChannel) {
      this.checkHost(body, proof);
      if (!this.guard.accept(frame.ch, frame.n)) return { messages: [] };
      // A room handoff is only ever sent to its one participant, on that participant's own channel. On the broadcast
      // channel of a room without a host key, it could come from any invitee who also carries the traffic.
      if (isTransferMessage(frame.m)) return { messages: [] };
      return { messages: [frame.m as RoomServerMessage] };
    }
    return { messages: [] };
  }

  /**
   * The hello's reviewer proof and the channel key it opens. A v2 invite needs
   * the host's `reviewerDh`: without one (an older host, or one holding only a
   * v1 invite) it proves nothing, and the host admits this connection as anyone else.
   */
  private reviewerAnswer(credential: ReviewerCredential, challenge: string, reviewerDh: unknown, rejoinKey: string, name: string): { reviewer: SentHello["reviewer"]; channelKey: Buffer } | undefined {
    if (!reviewerSeed(credential.secret)) {
      return { reviewer: { proof: reviewerProof(credential, challenge, this.sid, rejoinKey, name) }, channelKey: reviewerChannelKey(credential, challenge, this.sid, rejoinKey) };
    }
    return typeof reviewerDh === "string" ? reviewerProofV2(credential, challenge, this.sid, rejoinKey, name, reviewerDh) : undefined;
  }

  seal(message: RoomClientMessage): Uint8Array {
    if (!this.accepted) throw new Error("The room has not admitted this connection yet");
    return this.sealRaw(message);
  }

  private sealRaw(message: unknown): Uint8Array {
    this.sent += 1;
    const key = this.onReviewerChannel && this.channelKey ? this.channelKey : this.key;
    return sealFrame(key, { ch: `p:${this.sid}`, n: this.sent, m: message });
  }
}

export interface ParsedInvite {
  /** The relay, or for a direct invite the host, to connect to. */
  baseUrl: string;
  code: string;
  secret: string;
  /** Present in a reviewer invite: its third segment, a v1 secret or a v2 seed (see `reviewerSeed`). */
  reviewerSecret?: string;
  /** The URL to open for this room. */
  joinUrl: URL;
}

const secretPattern = /^[A-Za-z0-9_-]{40,}$/;

/**
 * Accepts `CODE.secret` or a reviewer invite `CODE.secret.reviewerSecret` (joined through `defaultRelayUrl`), or a direct invite
 * URL such as `ws://192.168.1.5:7337/v3/rooms/CODE#token=CODE.secret`.
 */
export function parseInvite(invite: string, defaultRelayUrl: string): ParsedInvite {
  const trimmed = invite.trim();
  let token = trimmed;
  let baseUrl = defaultRelayUrl;
  if (/^wss?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    token = new URLSearchParams(url.hash.replace(/^#/, "")).get("token") ?? url.searchParams.get("token") ?? "";
    if (!token) throw new Error("The invite link is missing its room token");
    url.hash = "";
    url.search = "";
    url.pathname = url.pathname.replace(/\/(?:v3\/)?rooms\/[^/]+\/?$/, "");
    baseUrl = url.toString();
  }
  const [rawCode, secret, reviewerSecret, ...rest] = token.split(".");
  const code = canonicalRoomCode(rawCode ?? "");
  if (!code) throw new Error("Invalid room code");
  if (!secret || !secretPattern.test(secret)) throw new Error("The room token is incomplete: it needs the secret after the dot");
  if (rest.length || (reviewerSecret !== undefined && !secretPattern.test(reviewerSecret))) throw new Error("The reviewer invite is incomplete or damaged");
  return { baseUrl, code, secret, ...(reviewerSecret ? { reviewerSecret } : {}), joinUrl: roomJoinUrl(baseUrl, code) };
}

/** A direct invite URL, up to whitespace or a quote; trailing punctuation is trimmed off afterwards. */
const inviteUrlPattern = /wss?:\/\/[^\s'"`<>]+/gi;
/** `CODE.secret` or `CODE.secret.reviewerSecret`, not touching other token characters. A sentence's final dot may follow. */
const inviteTokenPattern = /(?<![A-Za-z0-9_.-])[A-Za-z0-9]{5}-?[A-Za-z0-9]{5}(?:\.[A-Za-z0-9_-]{40,}){1,2}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/g;

/** A read-only browser link: `https://multicode.party/watch/#v1/CODE/id/key`, or the same page on another relay. */
const browserLinkPattern = /https?:\/\/\S+\/watch\/?#v1\//i;

/**
 * The one invite in pasted text: a whole invite message, a `multicode join`
 * line, a direct invite URL, or a bare token. Returns that token or URL, for
 * `parseInvite`, which stays the authority on whether it is valid. Text with
 * no whitespace and no complete invite comes back trimmed, so `parseInvite`
 * can say what is wrong with it. Throws when the text holds no invite, or two
 * different ones.
 */
export function extractInvite(text: string): string {
  const trimmed = text.trim();
  const found = new Map<string, { candidate: string; url: boolean }>();
  const add = (candidate: string, url: boolean): void => {
    let parsed: ParsedInvite;
    try { parsed = parseInvite(candidate, "wss://relay.invalid"); } catch { return; }
    const key = [parsed.code, parsed.secret, parsed.reviewerSecret ?? ""].join(".");
    // The same token as a URL and bare: the URL also says where the room is.
    if (!found.has(key) || (url && !found.get(key)?.url)) found.set(key, { candidate, url });
  };
  const withoutUrls = trimmed.replace(inviteUrlPattern, (match) => {
    add(match.replace(/[.,;:!?)\]]+$/, ""), true);
    return " ";
  });
  for (const match of withoutUrls.matchAll(inviteTokenPattern)) add(match[0], false);
  const invites = [...found.values()];
  if (invites.length > 1) throw new Error("That text has more than one room token. Paste one invite at a time.");
  if (invites[0]) return invites[0].candidate;
  if (browserLinkPattern.test(trimmed)) throw new Error("That is a browser link, for watching only: open it in your browser. To join the room, ask the host for an invite.");
  if (/^https?:\/\/\S+$/i.test(trimmed)) throw new Error("That link has no room token in it. Paste the whole invite message, or just the token.");
  if (trimmed && !/\s/.test(trimmed)) return trimmed;
  // A bare token that a terminal or chat app wrapped across lines.
  const unwrapped = trimmed.replace(/\s+/g, "");
  if (unwrapped) {
    try { parseInvite(unwrapped, "wss://relay.invalid"); return unwrapped; } catch { /* not a wrapped token */ }
  }
  throw new Error(trimmed ? "No room token found in that text. Paste the whole invite message, or just the token." : "Paste the invite message or the room token.");
}
