import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalRoomCode, roomJoinUrl } from "./pipe.js";
import { baselineClientFeatures, featurePattern, type ProtocolCapability } from "./features.js";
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
 * traffic (one who runs the relay, say) could forge frames on another
 * person's channel. That is why a reviewer, who can approve commands, gets a
 * channel of their own: a reviewer invite carries a second secret, and the
 * reviewer's `p:` and `d:` frames are sealed with a key derived from it (see
 * `reviewerChannelKey`).
 */

const frameAad = new TextEncoder().encode("multicode/v3/frame");
const nonceBytes = 12;
const tagBytes = 16;

export interface SessionFrame {
  ch: string;
  n: number;
  m: unknown;
}

export interface SessionChallenge { type: "session.challenge"; challenge: string; version: 3 }
export interface SessionAccepted { type: "session.accepted"; broadcastChannel: string; broadcastAfter: number }

export const sessionHelloSchema = z.object({
  type: z.literal("session.hello"),
  challenge: z.string().min(16).max(64),
  sid: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  name: z.string().trim().min(1).max(64),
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
  author: z.object({ name: z.string().trim().min(1).max(128), email: z.string().trim().email().max(256) }).optional().catch(undefined),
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
  /** Proof that the participant holds the room's reviewer invite; see `reviewerProof`. */
  reviewer: z.object({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).optional().catch(undefined),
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

export function sealFrame(key: Buffer, frame: SessionFrame): Uint8Array {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(frameAad);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(frame), "utf8"), cipher.final()]);
  return new Uint8Array(Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]));
}

export function openFrame(key: Buffer, bytes: Uint8Array): SessionFrame {
  if (bytes.byteLength <= nonceBytes + tagBytes) throw new SessionKeyError();
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, buffer.subarray(0, nonceBytes));
    decipher.setAAD(frameAad);
    decipher.setAuthTag(buffer.subarray(buffer.byteLength - tagBytes));
    plaintext = Buffer.concat([decipher.update(buffer.subarray(nonceBytes, buffer.byteLength - tagBytes)), decipher.final()]).toString("utf8");
  } catch {
    throw new SessionKeyError();
  }
  const value = JSON.parse(plaintext) as Partial<SessionFrame>;
  if (typeof value.ch !== "string" || typeof value.n !== "number" || !Number.isSafeInteger(value.n) || !("m" in value)) throw new Error("Malformed room frame");
  return { ch: value.ch, n: value.n, m: value.m };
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

function randomId(bytes: number): string { return randomBytes(bytes).toString("base64url"); }

/** The host's half of the session: challenges new connections and seals broadcasts. */
export class HostSession {
  readonly broadcastChannel = `b:${randomId(12)}`;
  private broadcastCount = 0;

  constructor(private readonly key: Buffer) {}

  challenge(): { challenge: string; frame: Uint8Array } {
    const challenge = randomId(24);
    const message: SessionChallenge = { type: "session.challenge", challenge, version: 3 };
    return { challenge, frame: sealFrame(this.key, { ch: "x", n: 0, m: message }) };
  }

  /**
   * Validate a connection's answer to `challenge`. Throws `SessionKeyError`
   * for the wrong key. `reviewer` is the room's current reviewer invite: a
   * hello that proves it gets a reviewer channel (`reviewer: "verified"`); one
   * that tries and fails is admitted as anyone else (`reviewer: "refused"`).
   */
  acceptHello(challenge: string, bytes: Uint8Array, reviewer?: ReviewerCredential): { hello: SessionHello; channel: HostChannel; reviewer?: "verified" | "refused" } {
    const frame = openFrame(this.key, bytes);
    const hello = sessionHelloSchema.parse(frame.m);
    if (hello.challenge !== challenge) throw new Error("The room handshake was answered for a different challenge");
    if (frame.ch !== `p:${hello.sid}`) throw new Error("The room handshake used the wrong channel");
    let channelKey = this.key;
    let status: "verified" | "refused" | undefined;
    if (hello.reviewer) {
      const rejoinKey = verifiedRejoinKey(hello);
      if (reviewer && rejoinKey && verifyReviewerProof(hello, reviewer)) {
        channelKey = reviewerChannelKey(reviewer, hello.challenge, hello.sid, rejoinKey);
        status = "verified";
      } else status = "refused";
    }
    const channel = new HostChannel(channelKey, hello.sid);
    channel.markReceived(frame.n);
    return { hello, channel, ...(status ? { reviewer: status } : {}) };
  }

  /** Seal a message for every admitted participant. */
  broadcast(message: RoomServerMessage): Uint8Array {
    this.broadcastCount += 1;
    return sealFrame(this.key, { ch: this.broadcastChannel, n: this.broadcastCount, m: message });
  }

  /** Tell a newly admitted participant which broadcasts are theirs. */
  accepted(channel: HostChannel): Uint8Array {
    const message: SessionAccepted = { type: "session.accepted", broadcastChannel: this.broadcastChannel, broadcastAfter: this.broadcastCount };
    return channel.seal(message);
  }
}

/** One admitted participant's channel, as the host sees it. */
export class HostChannel {
  private sent = 0;
  private received = 0;

  constructor(private readonly key: Buffer, readonly sid: string) {}

  markReceived(n: number): void { this.received = Math.max(this.received, n); }

  seal(message: RoomServerMessage | SessionAccepted): Uint8Array {
    this.sent += 1;
    return sealFrame(this.key, { ch: `d:${this.sid}`, n: this.sent, m: message });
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

/** The second secret of a reviewer invite, and the room it belongs to. */
export interface ReviewerCredential { secret: string; code: string }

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

/** Whether `hello` proves the reviewer invite. It must also carry a verified rejoin key. */
export function verifyReviewerProof(hello: SessionHello, credential: ReviewerCredential): boolean {
  const rejoinKey = verifiedRejoinKey(hello);
  if (!hello.reviewer || !rejoinKey) return false;
  const expected = Buffer.from(reviewerProof(credential, hello.challenge, hello.sid, rejoinKey, hello.name), "base64url");
  const given = Buffer.from(hello.reviewer.proof, "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A new reviewer secret. */
export function newReviewerSecret(): string { return randomBytes(32).toString("base64url"); }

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

  constructor(private readonly key: Buffer, private readonly hello: ParticipantHelloFields) {}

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
  private open(bytes: Uint8Array): { frame: SessionFrame; reviewerChannel: boolean } {
    try {
      return { frame: openFrame(this.key, bytes), reviewerChannel: false };
    } catch (error) {
      if (!(error instanceof SessionKeyError) || !this.channelKey) throw error;
      return { frame: openFrame(this.channelKey, bytes), reviewerChannel: true };
    }
  }

  /** Throws `SessionKeyError` when the frame was sealed with a different key. */
  receive(bytes: Uint8Array): { reply?: Uint8Array; messages: RoomServerMessage[] } {
    const { frame, reviewerChannel } = this.open(bytes);
    if (reviewerChannel && frame.ch !== `d:${this.sid}`) return { messages: [] };
    // Once on the reviewer channel, a room-key frame claiming to be ours is a fellow invitee's forgery.
    if (!reviewerChannel && this.onReviewerChannel && frame.ch === `d:${this.sid}`) return { messages: [] };
    if (frame.ch === "x") {
      const challenge = (frame.m && typeof frame.m === "object" ? frame.m : {}) as Partial<SessionChallenge>;
      if (this.answered || challenge.type !== "session.challenge" || typeof challenge.challenge !== "string") return { messages: [] };
      this.answered = true;
      // The host trims the name before checking the reviewer proof, so prove the name it will see.
      const name = this.hello.name.trim();
      const rejoin = this.hello.rejoin ? signRejoin(this.hello.rejoin, challenge.challenge, this.sid) : undefined;
      const reviewer = this.hello.reviewer && rejoin ? { proof: reviewerProof(this.hello.reviewer, challenge.challenge, this.sid, rejoin.key, name) } : undefined;
      if (this.hello.reviewer && rejoin) this.channelKey = reviewerChannelKey(this.hello.reviewer, challenge.challenge, this.sid, rejoin.key);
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
      return { reply: this.sealRaw(hello), messages: [] };
    }
    if (frame.ch === `d:${this.sid}`) {
      if (!this.guard.accept(frame.ch, frame.n)) return { messages: [] };
      // A non-object `m` is passed on for RoomClient's message check to drop.
      const message = frame.m as { type?: unknown } | null;
      if (message && typeof message === "object" && message.type === "session.accepted") {
        if (this.accepted) return { messages: [] };
        const accepted = frame.m as SessionAccepted;
        this.onReviewerChannel = reviewerChannel;
        this.broadcastChannel = accepted.broadcastChannel;
        this.guard.startAfter(accepted.broadcastChannel, accepted.broadcastAfter);
        return { messages: [] };
      }
      return { messages: [frame.m as RoomServerMessage] };
    }
    // Broadcasts sealed before this participant was admitted are not its to read.
    if (frame.ch === this.broadcastChannel && this.guard.accept(frame.ch, frame.n)) return { messages: [frame.m as RoomServerMessage] };
    return { messages: [] };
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
  /** Present in a reviewer invite. */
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

/** The room token without its reviewer part: what an ordinary invite would be. */
export function plainRoomToken(token: string): string { return token.split(".").slice(0, 2).join("."); }
