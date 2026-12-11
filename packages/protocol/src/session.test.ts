import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { decodePipeData, encodePipeData, pipeOp, publicRelayUrl, relayHostUrl, roomCodeFromPath, roomJoinUrl } from "./pipe.js";
import { HostSession, ParticipantSession, SessionKeyError, newRejoinIdentity, newReviewerSecret, plainRoomToken, verifiedRejoinKey, openContent, openFrame, parseInvite, roomContentKeys, sealContent, sealFrame, sessionKey } from "./session.js";
import { decisionDigest } from "./index.js";

const secret = randomBytes(32).toString("base64url");
const code = "K7MNP-4XQ2R";
const key = sessionKey(secret, code);

function handshake(host: HostSession, participant: ParticipantSession) {
  const { challenge, frame } = host.challenge();
  const { reply } = participant.receive(frame);
  const { hello, channel } = host.acceptHello(challenge, reply as Uint8Array);
  participant.receive(host.accepted(channel));
  return { hello, channel };
}

describe("room session", () => {
  it("admits a participant that holds the key and carries messages both ways", () => {
    const host = new HostSession(key);
    const participant = new ParticipantSession(sessionKey(secret, "k7mnp4xq2r"), { name: "Grace", requestedRole: "participant" });
    const { hello, channel } = handshake(host, participant);
    expect(hello).toMatchObject({ name: "Grace", requestedRole: "participant" });
    expect(participant.accepted).toBe(true);

    expect(channel.open(participant.seal({ type: "agent.interrupt.request" }))).toEqual({ type: "agent.interrupt.request" });
    expect(participant.receive(channel.seal({ type: "prompt.removed", promptId: "p1" })).messages).toEqual([{ type: "prompt.removed", promptId: "p1" }]);
    expect(participant.receive(host.broadcast({ type: "participant.left", participantId: "x", name: "X" })).messages).toHaveLength(1);
  });

  it("proves a rejoin key by signature, so a copied key or a replayed proof is refused", () => {
    const identity = newRejoinIdentity();
    const first = handshake(new HostSession(key), new ParticipantSession(key, { name: "Grace", rejoin: identity })).hello;
    const second = handshake(new HostSession(key), new ParticipantSession(key, { name: "Grace", rejoin: identity })).hello;
    expect(verifiedRejoinKey(first)).toBeDefined();
    expect(verifiedRejoinKey(second)).toBe(verifiedRejoinKey(first));

    const other = handshake(new HostSession(key), new ParticipantSession(key, { name: "Mallory", rejoin: newRejoinIdentity() })).hello;
    // Someone who read Grace's handshake can copy her public key, but not sign this handshake with it.
    expect(verifiedRejoinKey({ ...other, rejoin: { key: first.rejoin!.key, proof: other.rejoin!.proof } })).toBeUndefined();
    // Nor reuse her signature, which covers another challenge and session.
    expect(verifiedRejoinKey({ ...other, rejoin: first.rejoin! })).toBeUndefined();
    expect(verifiedRejoinKey(handshake(new HostSession(key), new ParticipantSession(key, { name: "Lin" })).hello)).toBeUndefined();
  });

  it("rejects the wrong key, replays, redirected frames, and stale handshakes", () => {
    const host = new HostSession(key);
    const outsider = new ParticipantSession(sessionKey(randomBytes(32).toString("base64url"), code), { name: "Mallory" });
    expect(() => outsider.receive(host.challenge().frame)).toThrow(SessionKeyError);

    const alice = new ParticipantSession(key, { name: "Alice" });
    const bob = new ParticipantSession(key, { name: "Bob" });
    const aliceChannel = handshake(host, alice).channel;
    const bobChannel = handshake(host, bob).channel;

    const prompt = alice.seal({ type: "prompt.remove", promptId: "p1" });
    aliceChannel.open(prompt);
    expect(() => aliceChannel.open(prompt)).toThrow(/replayed/);
    // A relay cannot pass Alice's frames off as Bob's.
    expect(() => bobChannel.open(alice.seal({ type: "prompt.remove", promptId: "p2" }))).toThrow(/wrong channel/);
    // Nor can it answer a new challenge with an old hello.
    const first = host.challenge();
    const carol = new ParticipantSession(key, { name: "Carol" });
    const oldHello = carol.receive(first.frame).reply as Uint8Array;
    expect(() => host.acceptHello(host.challenge().challenge, oldHello)).toThrow(/different challenge/);
    // Host frames replayed to a participant are ignored.
    const notice = aliceChannel.seal({ type: "prompt.removed", promptId: "p3" });
    expect(alice.receive(notice).messages).toHaveLength(1);
    expect(alice.receive(notice).messages).toHaveLength(0);
    // Another participant's direct frames are not delivered.
    expect(alice.receive(bobChannel.seal({ type: "prompt.removed", promptId: "p4" })).messages).toHaveLength(0);
  });

  it("only delivers broadcasts sealed after the participant was admitted", () => {
    const host = new HostSession(key);
    const early = host.broadcast({ type: "prompt.removed", promptId: "before" });
    const participant = new ParticipantSession(key, { name: "Dana" });
    handshake(host, participant);
    expect(participant.receive(early).messages).toHaveLength(0);
    expect(participant.receive(host.broadcast({ type: "prompt.removed", promptId: "after" })).messages).toHaveLength(1);
  });

  it("does not throw on a sealed frame whose message is null", () => {
    const participant = new ParticipantSession(key, { name: "Finn" });
    expect(participant.receive(sealFrame(key, { ch: "x", n: 0, m: null })).messages).toEqual([]);
    const { channel } = handshake(new HostSession(key), participant);
    // Passed on unchanged: RoomClient's message check drops it.
    expect(participant.receive(channel.seal(null as never)).messages).toEqual([null]);
  });

  it("refuses to seal before admission and tampered frames", () => {
    const participant = new ParticipantSession(key, { name: "Eve" });
    expect(() => participant.seal({ type: "agent.interrupt.request" })).toThrow(/not admitted/);
    const sealed = sealFrame(key, { ch: "x", n: 0, m: {} });
    sealed[20] = (sealed[20] as number) ^ 1;
    expect(() => openFrame(key, sealed)).toThrow(SessionKeyError);
  });
});

describe("invites and pipe framing", () => {
  it("uses the same public relay in the CLI and the VS Code setting default", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../../apps/vscode/package.json", import.meta.url), "utf8")) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } };
    expect(manifest.contributes.configuration.properties["multicode.relayUrl"]?.default).toBe(publicRelayUrl);
  });

  it("parses relay tokens and direct invite links", () => {
    expect(parseInvite(`k7mnp4xq2r.${secret}`, "wss://relay.example")).toMatchObject({ code, secret, baseUrl: "wss://relay.example" });
    expect(parseInvite(`k7mnp4xq2r.${secret}`, "wss://relay.example").joinUrl.toString()).toBe(`wss://relay.example/v3/rooms/${code}`);
    const direct = parseInvite(`ws://192.168.1.5:7337/v3/rooms/${code}#token=${code}.${secret}`, "wss://relay.example");
    expect(direct.joinUrl.toString()).toBe(`ws://192.168.1.5:7337/v3/rooms/${code}`);
    expect(() => parseInvite(code, "wss://relay.example")).toThrow(/secret/);
    expect(roomCodeFromPath(`/v3/rooms/${code}`)).toBe(code);
    expect(roomCodeFromPath("/rooms/K7MNP-4XQ2R")).toBeUndefined();
    expect(roomJoinUrl("wss://relay.example/base/", code).pathname).toBe(`/base/v3/rooms/${code}`);
    expect(relayHostUrl("wss://relay.example").href).toBe("wss://relay.example/v3/host");
    expect(relayHostUrl("wss://relay.example", code.replace("-", "").toLowerCase()).href).toBe(`wss://relay.example/v3/host?room=${code}`);
  });

  it("round-trips pipe data frames", () => {
    const payload = new Uint8Array([1, 2, 3]);
    expect(decodePipeData(encodePipeData(pipeOp.broadcast, 4_000_000_000, payload))).toEqual({ op: pipeOp.broadcast, conn: 4_000_000_000, payload });
    expect(() => decodePipeData(new Uint8Array([9, 0, 0, 0, 1, 5]))).toThrow(/opcode/);
  });
});

describe("room content keys", () => {
  it("derives the keys every host and participant version has used", () => {
    // Changing these values would stop hosts and participants on different versions from reading each other's previews and checkpoints.
    const keys = roomContentKeys("A".repeat(43), "K7MNP-4XQ2R");
    expect(keys.content.toString("hex")).toBe("68a7de0df72132808ecf83ac63d6dbfe72b118f1142fa3dc3a25125f90fb10df");
    expect(keys.checkpoint.toString("hex")).toBe("9fdec1b3726ea4849ada8ccb778202f9c8e8bd20f57d1b93b11caac8528e4e51");
    expect(roomContentKeys("A".repeat(43), "k7mnp4xq2r")).toEqual(keys);
  });

  it("seals content that only the same key opens", () => {
    const keys = roomContentKeys(secret, code);
    const sealed = sealContent(keys.content, "__preview__", new TextEncoder().encode("diff"));
    expect(sealed.file).toBe("__preview__");
    expect(new TextDecoder().decode(openContent(keys.content, sealed))).toBe("diff");
    expect(() => openContent(keys.checkpoint, sealed)).toThrow();
  });
});

describe("reviewer invites", () => {
  const reviewerSecret = newReviewerSecret();
  const credential = { secret: reviewerSecret, code };

  function reviewerHandshake(host: HostSession, participant: ParticipantSession, hostCredential = credential) {
    const { challenge, frame } = host.challenge();
    const { reply } = participant.receive(frame);
    const accepted = host.acceptHello(challenge, reply as Uint8Array, hostCredential);
    participant.receive(host.accepted(accepted.channel));
    return accepted;
  }

  it("parses a reviewer invite, and an ordinary invite is its first two parts", () => {
    const token = `${code}.${secret}.${reviewerSecret}`;
    expect(parseInvite(token, publicRelayUrl)).toMatchObject({ code, secret, reviewerSecret });
    expect(parseInvite(plainRoomToken(token), publicRelayUrl).reviewerSecret).toBeUndefined();
    expect(() => parseInvite(`${token}.extra`, publicRelayUrl)).toThrow(/reviewer invite/);
  });

  it("gives a reviewer a channel sealed with a key only the reviewer invite can derive", () => {
    const host = new HostSession(key);
    const reviewer = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential });
    const { channel, reviewer: status } = reviewerHandshake(host, reviewer);
    expect(status).toBe("verified");
    expect(reviewer.reviewerStatus).toBe("granted");
    expect(channel.open(reviewer.seal({ type: "agent.interrupt.request" }))).toEqual({ type: "agent.interrupt.request" });

    // A fellow invitee with only the room key can't forge a frame on the reviewer's channel, in either direction.
    const forged = sealFrame(key, { ch: `p:${channel.sid}`, n: 99, m: { type: "approval.resolve", requestId: 1, decision: "accept" } });
    expect(() => channel.open(forged)).toThrow(SessionKeyError);
    const fake = sealFrame(key, { ch: `d:${channel.sid}`, n: 99, m: { type: "room.error", message: "fake" } });
    expect(reviewer.receive(fake).messages).toEqual([]);
    // Broadcasts still use the room key.
    expect(reviewer.receive(host.broadcast({ type: "participant.left", participantId: "x", name: "X" })).messages).toHaveLength(1);
  });

  it("verifies a reviewer whose display name has surrounding whitespace", () => {
    const reviewer = new ParticipantSession(key, { name: "  Grace ", rejoin: newRejoinIdentity(), reviewer: credential });
    const { reviewer: status, hello } = reviewerHandshake(new HostSession(key), reviewer);
    expect(status).toBe("verified");
    expect(hello.name).toBe("Grace");
    expect(reviewer.reviewerStatus).toBe("granted");
  });

  it("admits a wrong or replaced reviewer invite as an ordinary participant", () => {
    const reviewer = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: { secret: newReviewerSecret(), code } });
    const { reviewer: status } = reviewerHandshake(new HostSession(key), reviewer);
    expect(status).toBe("refused");
    expect(reviewer.accepted).toBe(true);
    expect(reviewer.reviewerStatus).toBe("refused");
  });

  it("binds the proof to the hello, so it can't be moved onto another name", () => {
    const host = new HostSession(key);
    const reviewer = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential });
    const { challenge, frame } = host.challenge();
    const { reply } = reviewer.receive(frame);
    // A fellow invitee decrypts the hello, renames it, and seals it again.
    const opened = openFrame(key, reply as Uint8Array);
    const renamed = sealFrame(key, { ...opened, m: { ...(opened.m as object), name: "Mallory" } });
    expect(host.acceptHello(challenge, renamed, credential).reviewer).toBe("refused");
  });

  it("fingerprints a request the same way on both ends, whatever the key order", () => {
    const event = { type: "approval.requested" as const, requestId: 7, approvalKind: "command", details: { command: "rm -rf build", cwd: "/w" } };
    const reordered = JSON.parse('{"details":{"cwd":"/w","command":"rm -rf build"},"approvalKind":"command","requestId":7,"type":"approval.requested"}') as typeof event;
    expect(decisionDigest(reordered)).toBe(decisionDigest(event));
    expect(decisionDigest({ ...event, details: { command: "ls", cwd: "/w" } })).not.toBe(decisionDigest(event));
  });
});

