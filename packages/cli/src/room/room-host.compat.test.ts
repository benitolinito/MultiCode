/**
 * L2 of the golden wire fixtures (compat-fixtures/wire, see its README): this
 * tree's RoomHost admits the hellos real older clients sent, with the roles
 * those clients got, and acts on their messages as it should.
 *
 * Each old hello is rebuilt from its plaintext for a new challenge and
 * connection, with the rejoin proof re-signed by a test identity and a v1
 * reviewer proof recomputed from the capture's reviewer secret: everything
 * else is exactly what the old client sent.
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { newReviewerSecret, openFrame, reviewerChannelKey, reviewerProof, sealFrame, sessionKey, type Capability, type ReviewerCredential, type RoomServerMessage } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { RoomHost, type RoomTransport, type RoomTransportEvents } from "./room-host.js";

const fixtures = path.resolve(import.meta.dirname, "../../../../compat-fixtures/wire");

interface Entry { label: string; sameAs?: string; mode?: string; expect?: string }
interface Frame { i: number; dir: "h2c" | "c2h"; conn: number; who?: string; deliver?: boolean; plaintext: Record<string, unknown> }

const manifest = JSON.parse(readFileSync(path.join(fixtures, "manifest.json"), "utf8")) as { captures: Entry[] };
// Captures made by old clients; the in-process one is this tree talking to itself.
const oldClientCaptures = manifest.captures.filter((entry) => !entry.sameAs && entry.mode === "process" && entry.expect === "accepted");

function load(label: string) {
  const directory = path.join(fixtures, label);
  const room = JSON.parse(readFileSync(path.join(directory, "room.json"), "utf8")) as { code: string; secret: string; reviewerSecret?: string };
  const frames = readFileSync(path.join(directory, "frames.jsonl"), "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Frame);
  return { room, frames };
}

const spkiPrefixBytes = 12;

/** A participant connection driven with recorded plaintext. */
class Replayed {
  readonly sid = randomBytes(16).toString("base64url");
  readonly messages: RoomServerMessage[] = [];
  private readonly identity = generateKeyPairSync("ed25519");
  private sent = 0;
  private broadcastChannel: string | undefined;
  private broadcastAfter = 0;
  /** A reviewer connection's own key, once its hello proved the reviewer invite. */
  private channelKey: Buffer | undefined;

  constructor(readonly conn: number, private readonly key: Buffer, private readonly reviewer?: ReviewerCredential) {}

  get selfId(): string | undefined {
    const welcome = this.messages.find((message) => message.type === "room.welcome");
    return welcome?.type === "room.welcome" ? welcome.selfId : undefined;
  }

  receive(frame: Uint8Array): void {
    let opened: ReturnType<typeof openFrame> | undefined;
    if (this.channelKey) { try { opened = openFrame(this.channelKey, frame); } catch { /* a broadcast, under the room key */ } }
    const { ch, n, m } = opened ?? openFrame(this.key, frame);
    const message = m as RoomServerMessage | { type: "session.accepted"; broadcastChannel: string; broadcastAfter: number } | { type: "session.challenge" };
    if (ch === `d:${this.sid}` && message.type === "session.accepted") { this.broadcastChannel = message.broadcastChannel; this.broadcastAfter = message.broadcastAfter; return; }
    if (ch === `d:${this.sid}` || (ch === this.broadcastChannel && n > this.broadcastAfter)) this.messages.push(message as RoomServerMessage);
  }

  /** The old hello, answered for `challenge` on this connection. */
  hello(recorded: Record<string, unknown>, challenge: string): Uint8Array {
    const raw = this.identity.publicKey.export({ format: "der", type: "spki" }).subarray(spkiPrefixBytes);
    const proof = sign(null, Buffer.from(`multicode/v3/rejoin\0${challenge}\0${this.sid}`, "utf8"), this.identity.privateKey);
    const rejoinKey = raw.toString("base64url");
    const hello: Record<string, unknown> = { ...recorded, challenge, sid: this.sid, ...(recorded.rejoin ? { rejoin: { key: rejoinKey, proof: proof.toString("base64url") } } : {}) };
    // A v1 reviewer proof covers the challenge, connection and rejoin key, so it is made again; the connection then uses its own key.
    if (recorded.reviewer && this.reviewer && recorded.rejoin) {
      hello.reviewer = { proof: reviewerProof(this.reviewer, challenge, this.sid, rejoinKey, String(recorded.name)) };
      const sealed = this.seal(hello);
      this.channelKey = reviewerChannelKey(this.reviewer, challenge, this.sid, rejoinKey);
      return sealed;
    }
    return this.seal(hello);
  }

  seal(message: unknown): Uint8Array {
    this.sent += 1;
    return sealFrame(this.channelKey ?? this.key, { ch: `p:${this.sid}`, n: this.sent, m: message });
  }
}

class MemoryTransport implements RoomTransport {
  events: RoomTransportEvents | undefined;
  readonly kicks: Array<{ conn: number; reason: string }> = [];
  readonly challenges = new Map<number, Uint8Array>();
  readonly peers = new Map<number, Replayed>();

  attach(events: RoomTransportEvents): void { this.events = events; }
  send(conn: number, frame: Uint8Array): void {
    const peer = this.peers.get(conn);
    if (peer) peer.receive(frame);
    else this.challenges.set(conn, frame);
  }
  broadcast(frame: Uint8Array): void { for (const peer of this.peers.values()) peer.receive(frame); }
  kick(conn: number, reason: string): void { this.kicks.push({ conn, reason }); this.peers.delete(conn); }
}

const settle = async () => { for (let index = 0; index < 3; index += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

describe.each(oldClientCaptures.map((entry) => [entry.label] as const))("wire capture %s (L2: this RoomHost with old clients)", (label) => {
  it("admits the old hellos with their roles, queues prompts, interrupts, and refuses a granted reviewer's digest-less approval with an upgrade message", async () => {
    const { room, frames } = load(label);
    const key = sessionKey(room.secret, room.code);
    const transport = new MemoryTransport();
    const calls = { prompts: [] as string[], interrupts: [] as string[], approvals: [] as Array<{ name: string; requestId: string | number; decision: string }> };
    const host = new RoomHost({
      roomId: room.code,
      hostName: "Hana",
      key,
      transport,
      // Hosts always have a reviewer invite now. Clients from before it never use it; later ones prove the capture's.
      reviewer: { secret: room.reviewerSecret ?? newReviewerSecret(), code: room.code },
      onPrompt: async (prompt) => { calls.prompts.push(prompt.promptId); await new Promise<void>(() => undefined); },
      onSteer: async () => undefined,
      onInterrupt: async (participant) => { calls.interrupts.push(participant.name); },
      onWorkspaceAction: async () => undefined,
      onApproval: async (participant, requestId, decision) => { calls.approvals.push({ name: participant.name, requestId, decision }); },
      onInput: async () => undefined,
      onCheckpointRequest: () => undefined,
    });

    // What each participant was admitted with, and the most it was granted, at capture time.
    const recordedSelf = new Map<string, string>();
    const admittedWith = new Map<string, Capability[]>();
    const grantedMost = new Map<string, Set<Capability>>();
    for (const frame of frames) {
      const who = frame.who as string;
      const message = frame.plaintext;
      if (frame.dir !== "h2c" || !frame.deliver) continue;
      if (message.type === "room.welcome" && !recordedSelf.has(who)) {
        const self = (message.participants as Array<{ id: string; capabilities: Capability[] }>).find((entry) => entry.id === message.selfId);
        recordedSelf.set(who, message.selfId as string);
        admittedWith.set(who, self?.capabilities ?? []);
        grantedMost.set(who, new Set(self?.capabilities ?? []));
      }
      if (message.type === "participant.capabilities" && message.participantId === recordedSelf.get(who)) {
        for (const capability of message.capabilities as Capability[]) grantedMost.get(who)?.add(capability);
      }
    }

    // Admit each participant's first hello.
    const peers = new Map<string, Replayed>();
    let nextConn = 0;
    for (const frame of frames.filter((candidate) => candidate.dir === "c2h" && candidate.plaintext.type === "session.hello")) {
      const who = frame.who as string;
      if (peers.has(who)) continue;
      const conn = ++nextConn;
      const peer = new Replayed(conn, key, room.reviewerSecret ? { secret: room.reviewerSecret, code: room.code } : undefined);
      transport.events?.open(conn);
      const challenge = openFrame(key, transport.challenges.get(conn) as Uint8Array).m as { challenge: string; version: number };
      expect(challenge.version).toBe(3);
      transport.peers.set(conn, peer);
      transport.events?.data(conn, peer.hello(frame.plaintext, challenge.challenge));
      expect(transport.kicks, `${who}'s hello`).toEqual([]);
      expect(peer.selfId, `${who} is admitted`).toBeDefined();
      const welcome = peer.messages.find((message) => message.type === "room.welcome") as Extract<RoomServerMessage, { type: "room.welcome" }>;
      expect(welcome.participants.find((entry) => entry.id === peer.selfId)?.capabilities, `${who}'s roles`).toEqual(admittedWith.get(who));
      peers.set(who, peer);
    }
    expect(peers.size).toBeGreaterThanOrEqual(2);
    for (const [who, peer] of peers) host.setParticipantCapabilities(peer.selfId as string, [...(grantedMost.get(who) ?? [])]);
    await settle();

    // Replay every old client message, in the order they were sent.
    const replayed = frames.filter((frame) => frame.dir === "c2h" && frame.plaintext.type !== "session.hello" && peers.has(frame.who as string));
    expect(replayed.length).toBeGreaterThan(0);
    let refusedAnswers = 0;
    for (const frame of replayed) {
      const peer = peers.get(frame.who as string) as Replayed;
      const from = peer.messages.length;
      const message = frame.plaintext;
      transport.events?.data(peer.conn, peer.seal(message));
      await settle();
      const answers = peer.messages.slice(from);
      const errors = answers.flatMap((answer) => answer.type === "room.error" ? [answer.message] : []);
      expect(errors, `frame ${frame.i} (${String(message.type)})`).not.toContain("Invalid room message");
      const isReviewer = grantedMost.get(frame.who as string)?.has("reviewer");
      if (message.type === "prompt.submit") {
        expect(answers.some((answer) => answer.type === "prompt.queued" && answer.prompt.promptId === message.promptId), `prompt ${String(message.promptId)} is queued`).toBe(true);
      } else if (message.type === "agent.interrupt.request") {
        expect(calls.interrupts).toContain(frame.who);
      } else if (message.type === "approval.resolve" && isReviewer && message.digest !== undefined) {
        // With a digest: this host never made the request, so the answer is refused as not open and never reaches the agent.
        expect(errors, `${String(frame.who)}'s approval of a request this host never made is refused`).toContain("That request is no longer open, or isn't the one the agent made. Nothing was answered.");
        refusedAnswers += 1;
      } else if (message.type === "approval.resolve" && isReviewer) {
        // No digest: since 0.5.0 a reviewer must prove which request they saw, so the answer is
        // refused with an upgrade message and never reaches the agent.
        expect(message.digest).toBeUndefined();
        expect(errors, `${String(frame.who)}'s digest-less approval is refused`).toContain("Update MultiCode to answer requests in this room.");
        expect(calls.approvals).not.toContainEqual({ name: frame.who, requestId: message.requestId, decision: message.decision });
        refusedAnswers += 1;
      } else if (message.type === "approval.resolve") {
        expect(errors.some((error) => /reviewer role/.test(error)), `${String(frame.who)}'s approval is refused`).toBe(true);
      }
    }
    expect(calls.prompts.length).toBeGreaterThan(0);
    expect(refusedAnswers).toBeGreaterThan(0);
    expect(calls.approvals).toEqual([]);
    host.close();
  });
});
