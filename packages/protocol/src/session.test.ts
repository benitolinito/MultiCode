import { createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { decodePipeData, encodePipeData, fatalCloseReason, pipeOp, publicRelayUrl, relayHostUrl, roomCodeFromPath, roomJoinUrl } from "./pipe.js";
import { DisplayNameError, HostSession, ParticipantSession, SessionKeyError, newRejoinIdentity, newReviewerInvite, reviewerChannelFor, reviewerProof, reviewerProofV2, reviewerSeed, sessionHelloSchema, type ParticipantHelloFields, type RejoinIdentity, type ReviewerExchange, type ReviewerVerifier, newReviewerSecret, verifiedRejoinKey, openContent, openFrame, extractInvite, parseInvite, roomContentKeys, sealContent, sealFrame, sessionKey } from "./session.js";
import { decisionDigest, helloFloorRefusal, hostFeatures, hostOutdatedMessage, type ProtocolCapability } from "./index.js";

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

  it("gives each connection a channel no other ever had", () => {
    const host = new HostSession(key);
    const alice = new ParticipantSession(key, { name: "Alice" });
    const first = host.challenge();
    const hello = openFrame(key, alice.receive(first.frame).reply as Uint8Array);
    const { channel } = host.acceptHello(first.challenge, sealFrame(key, hello));
    // Another connection can't take the same id, whether the first is still open or not.
    const second = host.challenge();
    expect(() => host.acceptHello(second.challenge, sealFrame(key, { ...hello, m: { ...hello.m as object, challenge: second.challenge } }))).toThrow(/already used/);
    // Until it is admitted, a participant hears only why it isn't.
    expect(alice.receive(channel.seal({ type: "prompt.removed", promptId: "p1" })).messages).toEqual([]);
    expect(alice.receive(channel.seal({ type: "room.error", message: "Full", fatal: true })).messages).toHaveLength(1);
    alice.receive(host.accepted(channel));
    expect(alice.receive(channel.seal({ type: "prompt.removed", promptId: "p1" })).messages).toHaveLength(1);
  });

  it("takes a room handoff only on the participant's own channel, never a broadcast", () => {
    const host = new HostSession(key);
    const participant = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity() });
    const { channel } = handshake(host, participant);
    const offer = { type: "room.transfer.offer", offer: { transferId: "t".repeat(22) } } as never;
    // Anyone holding the room key can seal a broadcast, so one carrying a handoff is dropped.
    expect(participant.receive(host.broadcast(offer)).messages).toEqual([]);
    expect(participant.receive(host.broadcast({ type: "room.transfer.cancelled", transferId: "t".repeat(22), reason: "x" })).messages).toEqual([]);
    expect(participant.receive(host.broadcast({ type: "prompt.removed", promptId: "p1" })).messages).toHaveLength(1);
    expect(participant.receive(channel.seal(offer)).messages).toEqual([offer]);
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

  it("refuses a display name that could act on a terminal or a commit message, with a reason clients give up on", () => {
    const base = { type: "session.hello", challenge: "c".repeat(32), sid: "s".repeat(22) };
    for (const name of ["\u001b]0;title\u0007Mallory", "Mal\u001b[2Klory", "Mallory\n\nSigned-off-by: Alice <alice@example.invalid>", "Mal\rlory", "Mal\tlory", "Mal\u0085lory", "Mal\u009b2Klory", "Mal\u2028lory", "Mal\u202elory", "Mal\u2066lory"]) {
      expect(sessionHelloSchema.safeParse({ ...base, name }).success, JSON.stringify(name)).toBe(false);
    }
    for (const name of ["Grace", "  Grace  ", "José Ñúñez", "李雷", "Ada 👩‍💻", "O'Brien-Smith", "\u05d3\u05e0\u05d4\u200f", "\u0644\u064a\u0644\u0649\u061c 2"]) {
      expect(sessionHelloSchema.parse({ ...base, name }).name, name).toBe(name.trim());
    }
    // A git name that breaks the rule costs only the co-author credit.
    expect(sessionHelloSchema.parse({ ...base, name: "Grace", author: { name: "Grace\nHopper", email: "grace@example.com" } }).author).toBeUndefined();

    const host = new HostSession(key);
    const { challenge, frame } = host.challenge();
    const hello = new ParticipantSession(key, { name: "\u001b]0;title\u0007Mallory" }).receive(frame).reply as Uint8Array;
    expect(() => host.acceptHello(challenge, hello)).toThrow(DisplayNameError);
    expect(new DisplayNameError().message).toMatch(fatalCloseReason);
    expect(new TextEncoder().encode(new DisplayNameError().message).byteLength).toBeLessThanOrEqual(120);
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

describe("extractInvite", () => {
  const token = `${code}.${secret}`;
  const direct = `ws://192.168.1.5:7337/v3/rooms/${code}#token=${token}`;
  const message = [
    "Join my MultiCode room: one shared Codex or Claude Code session you can prompt, steer and review with me, live.",
    "",
    "To join, open https://multicode.party/join/ and paste this whole message into MultiCode.",
    "npx @benitolinito/multicode join",
    "",
    "Room token (keep it private):",
    token,
  ].join("\n");

  it("finds the token in a whole invite message, with or without its line breaks", () => {
    expect(extractInvite(message)).toBe(token);
    expect(extractInvite(message.replace(/\n/g, " "))).toBe(token);
    // A single-line text field drops the line breaks entirely.
    expect(extractInvite(message.replace(/\n/g, ""))).toBe(token);
    expect(extractInvite(message.replace(/\n/g, "\r\n"))).toBe(token);
  });

  it("rejoins a bare token that was wrapped across lines", () => {
    expect(extractInvite(`${token.slice(0, 30)}\n${token.slice(30)}`)).toBe(token);
    expect(extractInvite(`  ${token.slice(0, 20)}\r\n  ${token.slice(20)}  `)).toBe(token);
  });

  it("takes a bare token, a direct invite URL, or a join command line", () => {
    expect(extractInvite(`  ${token}\n`)).toBe(token);
    expect(extractInvite(direct)).toBe(direct);
    expect(extractInvite(`multicode join ${token}`)).toBe(token);
    expect(extractInvite(`npx @benitolinito/multicode join ${token} --name 'Grace'`)).toBe(token);
    expect(extractInvite(`multicode join '${direct}' --name 'Their name'`)).toBe(direct);
    expect(extractInvite(`multicode join ${token} --relay 'wss://relay.example'`)).toBe(token);
    expect(extractInvite(`Join with ${token}.`)).toBe(token);
    expect(extractInvite(`(${direct}).`)).toBe(direct);
    expect(extractInvite(`k7mnp4xq2r.${secret}`)).toBe(`k7mnp4xq2r.${secret}`);
    expect(parseInvite(extractInvite(message), publicRelayUrl)).toMatchObject({ code, secret });
  });

  it("keeps a reviewer invite's third segment", () => {
    const reviewer = `${token}.${newReviewerInvite().segment}`;
    expect(extractInvite(message.replace(token, reviewer))).toBe(reviewer);
    expect(extractInvite(`multicode join ${reviewer}`)).toBe(reviewer);
    expect(parseInvite(extractInvite(reviewer), publicRelayUrl).reviewerSecret).toBeDefined();
  });

  it("counts the same invite once, and prefers the URL, which says where the room is", () => {
    expect(extractInvite(`multicode join ${token}\n\n${token}`)).toBe(token);
    expect(extractInvite(`${token}\n${direct}`)).toBe(direct);
    expect(extractInvite(`${direct} ${direct}`)).toBe(direct);
  });

  it("refuses two different invites", () => {
    const other = `${code}.${randomBytes(32).toString("base64url")}`;
    expect(() => extractInvite(`${token}\n${other}`)).toThrow(/more than one room token/);
    expect(() => extractInvite(`${token} ${token}.${newReviewerInvite().segment}`)).toThrow(/more than one/);
    expect(() => extractInvite(`ABCDE-FGHJK.${secret} ${token}`)).toThrow(/more than one/);
  });

  it("says when there is no invite, and leaves a lone damaged token for parseInvite to explain", () => {
    expect(() => extractInvite("")).toThrow(/Paste the invite message or the room token/);
    expect(() => extractInvite("   \n ")).toThrow(/Paste the invite message/);
    expect(() => extractInvite("Join my MultiCode room: https://multicode.party/join/")).toThrow(/No room token found/);
    expect(() => extractInvite("https://multicode.party/join/")).toThrow(/That link has no room token in it/);
    // A truncated token inside a message is not an invite.
    expect(() => extractInvite(message.replace(token, token.slice(0, 30)))).toThrow(/No room token found/);
    // Letters a room code never uses.
    expect(() => extractInvite(`Token: OOOOO-IIIII.${secret}`)).toThrow(/No room token found/);
    expect(extractInvite(code)).toBe(code);
    expect(() => parseInvite(extractInvite(code), publicRelayUrl)).toThrow(/secret/);
    expect(extractInvite("invalid-token")).toBe("invalid-token");
    expect(() => parseInvite(extractInvite("invalid-token"), publicRelayUrl)).toThrow(/Invalid room code/);
    expect(() => parseInvite(extractInvite(`${token}.extra`), publicRelayUrl)).toThrow(/reviewer invite/);
    expect(() => parseInvite(extractInvite("ws://192.168.1.5:7337/v3/rooms/K7MNP-4XQ2R"), publicRelayUrl)).toThrow(/missing its room token/);
  });

  it("says a browser link is for watching, alone or in a message, and still finds an invite beside one", () => {
    const link = `https://multicode.party/watch/#v1/${code}/${"i".repeat(22)}/${"k".repeat(43)}`;
    expect(() => extractInvite(link)).toThrow(/browser link, for watching only: open it in your browser/);
    expect(() => extractInvite(`Watch here:\n${link}`)).toThrow(/browser link/);
    expect(() => extractInvite(link.replace("https://multicode.party", "http://localhost:7337"))).toThrow(/browser link/);
    expect(extractInvite(`${link}\n${token}`)).toBe(token);
  });

  it("never finds a token inside a longer run of token characters", () => {
    expect(() => extractInvite(`x${token} y`)).toThrow(/No room token found/);
    expect(() => extractInvite(`${token}.${"a".repeat(10)} y`)).toThrow(/No room token found/);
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
    expect(parseInvite(`${code}.${secret}`, publicRelayUrl).reviewerSecret).toBeUndefined();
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

describe("v2 reviewer invites", () => {
  const minted = newReviewerInvite();
  const credential = { secret: minted.segment, code };
  const verifier: ReviewerVerifier = { code, keys: [minted.key] };

  function handshakeWith(host: HostSession, participant: ParticipantSession, hostVerifier: ReviewerVerifier | undefined, offerExchange = true) {
    const { challenge, frame, exchange } = host.challenge(offerExchange);
    const { reply } = participant.receive(frame);
    const accepted = host.acceptHello(challenge, reply as Uint8Array, hostVerifier, exchange);
    participant.receive(host.accepted(accepted.channel));
    return { ...accepted, plaintext: openFrame(key, reply as Uint8Array).m as Record<string, unknown> };
  }

  it("encodes the seed as a 44-character third segment that old parsers take for a plain secret", () => {
    expect(minted.segment).toMatch(/^[A-Za-z0-9_-]{44}$/);
    expect(reviewerSeed(minted.segment)).toHaveLength(32);
    expect(reviewerSeed(newReviewerSecret())).toBeUndefined();
    const token = `${code}.${secret}.${minted.segment}`;
    expect(parseInvite(token, publicRelayUrl)).toMatchObject({ code, secret, reviewerSecret: minted.segment });
    expect(frozenParseInvite(token)).toEqual({ code, secret, reviewerSecret: minted.segment });
  });

  it("admits a v2 reviewer on a channel of its own, with only public keys on the host", () => {
    const host = new HostSession(key);
    const grace = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential });
    const { channel, reviewer: status, plaintext } = handshakeWith(host, grace, verifier);
    expect(status).toBe("verified");
    expect(grace.reviewerStatus).toBe("granted");
    expect(plaintext.reviewer).toMatchObject({ v: 2, key: minted.key.id });
    // Both ends derived the same channel key.
    expect(channel.open(grace.seal({ type: "agent.interrupt.request" }))).toEqual({ type: "agent.interrupt.request" });
    expect(grace.receive(channel.seal({ type: "prompt.removed", promptId: "p1" })).messages).toEqual([{ type: "prompt.removed", promptId: "p1" }]);
    // A fellow invitee with the room key can't forge frames on it, in either direction.
    expect(() => channel.open(sealFrame(key, { ch: `p:${channel.sid}`, n: 99, m: { type: "approval.resolve", requestId: 1, decision: "accept" } }))).toThrow(SessionKeyError);
    expect(grace.receive(sealFrame(key, { ch: `d:${channel.sid}`, n: 99, m: { type: "room.error", message: "fake" } })).messages).toEqual([]);
    // Nothing secret is in what the host keeps.
    expect(JSON.stringify(verifier)).not.toContain(minted.segment);
    expect(JSON.stringify(verifier)).not.toContain(Buffer.from(reviewerSeed(minted.segment) as Buffer).toString("base64url"));
  });

  it("refuses a revoked key, a v1 proof against a v2-only host, and a v2 proof against a v1-only host", () => {
    const rotated: ReviewerVerifier = { code, keys: [newReviewerInvite().key] };
    const revoked = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential });
    expect(handshakeWith(new HostSession(key), revoked, rotated).reviewer).toBe("refused");
    expect(revoked.reviewerStatus).toBe("refused");

    const v1Client = new ParticipantSession(key, { name: "Rita", rejoin: newRejoinIdentity(), reviewer: { secret: newReviewerSecret(), code } });
    expect(handshakeWith(new HostSession(key), v1Client, verifier).reviewer).toBe("refused");
    expect(v1Client.reviewerStatus).toBe("refused");

    const v1Host = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential });
    expect(handshakeWith(new HostSession(key), v1Host, { secret: newReviewerSecret(), code }, false).reviewer).toBeUndefined();
    expect(v1Host.reviewerStatus).toBe("refused");
  });

  it("keeps a saved v1 secret verifying alongside v2 keys until rotation drops it", () => {
    const legacy = newReviewerSecret();
    const v1 = () => new ParticipantSession(key, { name: "Rita", rejoin: newRejoinIdentity(), reviewer: { secret: legacy, code } });
    expect(handshakeWith(new HostSession(key), v1(), { code, secret: legacy }, false).reviewer).toBe("verified");
    expect(handshakeWith(new HostSession(key), v1(), { code, secret: legacy, keys: [minted.key] }).reviewer).toBe("verified");
    expect(handshakeWith(new HostSession(key), new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential }), { code, secret: legacy, keys: [minted.key] }).reviewer).toBe("verified");
    // After `--new`: only the new key.
    expect(handshakeWith(new HostSession(key), v1(), { code, keys: [newReviewerInvite().key] }).reviewer).toBe("refused");
  });

  it("joins an older host as a participant: no proof without the host's reviewerDh, and old hosts drop a v2 value", () => {
    const grace = new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential });
    const { reviewer: status, plaintext } = handshakeWith(new HostSession(key), grace, undefined, false);
    expect(status).toBeUndefined();
    expect(plaintext).not.toHaveProperty("reviewer");
    expect(grace.accepted).toBe(true);
    expect(grace.reviewerStatus).toBe("refused");
    // A deployed host given a v2 hello anyway admits it without the reviewer field.
    const { plaintext: v2Hello } = handshakeWith(new HostSession(key), new ParticipantSession(key, { name: "Grace", rejoin: newRejoinIdentity(), reviewer: credential }), verifier);
    for (const [label, schema] of Object.entries(frozenHelloSchemas)) {
      const parsed = schema.safeParse(v2Hello);
      expect(parsed.success, label).toBe(true);
      expect((parsed.data as Record<string, unknown> | undefined)?.reviewer).toBeUndefined();
    }
  });

  it("refuses an old client's v1 proof made from a v2 segment", () => {
    const identity = newRejoinIdentity();
    const { challenge, frame, exchange } = new HostSession(key).challenge(true);
    const sid = "s".repeat(22);
    const rejoin = rejoinFor(identity, openFrame(key, frame).m as { challenge: string }, sid);
    const hello = sessionHelloSchema.parse({ type: "session.hello", challenge, sid, name: "Grace", rejoin, reviewer: { proof: reviewerProof(credential, challenge, sid, rejoin.key, "Grace") } });
    expect(reviewerChannelFor(hello, verifier, exchange)).toBeUndefined();
  });

  describe("binds the proof to the handshake", () => {
    const identity = newRejoinIdentity();
    const other = newRejoinIdentity();
    const challenge = "c".repeat(32);
    const sid = "s".repeat(22);
    const exchange = new HostSession(key).challenge(true).exchange as ReviewerExchange;
    const otherExchange = new HostSession(key).challenge(true).exchange as ReviewerExchange;
    /** A hello for `challenge`/`sid` as Grace, whose v2 proof was made over `signed` instead. */
    const helloSigned = (signed: { sid?: string; rejoinKey?: string; name?: string; reviewerDh?: string; code?: string } = {}) => {
      const rejoin = rejoinFor(identity, { challenge }, sid);
      const proof = reviewerProofV2({ secret: minted.segment, code: signed.code ?? code }, challenge, signed.sid ?? sid, signed.rejoinKey ?? rejoin.key, signed.name ?? "Grace", signed.reviewerDh ?? exchange.publicKey);
      return sessionHelloSchema.parse({ type: "session.hello", challenge, sid, name: "Grace", rejoin, reviewer: proof?.reviewer });
    };

    it("verifies, and the participant's channel key equals the host's", () => {
      const rejoin = rejoinFor(identity, { challenge }, sid);
      const participant = reviewerProofV2(credential, challenge, sid, rejoin.key, "Grace", exchange.publicKey);
      expect(reviewerChannelFor(helloSigned(), verifier, exchange)?.equals(participant?.channelKey as Buffer)).toBe(true);
    });

    it.each([
      ["a different sid", { sid: "t".repeat(22) }],
      ["a different rejoin key", { rejoinKey: rejoinFor(other, { challenge }, sid).key }],
      ["a different name", { name: "Mallory" }],
      ["a swapped reviewerDh", { reviewerDh: otherExchange.publicKey }],
      ["another room", { code: "ABCDE-FGHJK" }],
    ])("fails for %s", (_label, signed) => {
      expect(reviewerChannelFor(helloSigned(signed), verifier, exchange)).toBeUndefined();
    });

    it("fails when the host answers with another challenge's key, or the key was revoked", () => {
      expect(reviewerChannelFor(helloSigned(), verifier, otherExchange)).toBeUndefined();
      expect(reviewerChannelFor(helloSigned(), verifier)).toBeUndefined();
      expect(reviewerChannelFor(helloSigned(), { code, keys: [] })).toBeUndefined();
    });
  });

  it("matches the golden vector (the v2 wire format is frozen)", () => {
    const seed = Buffer.alloc(32, 0x11);
    const segment = Buffer.concat([Buffer.from([2]), seed]).toString("base64url");
    const rejoinIdentity = identityFrom(Buffer.alloc(32, 0x22));
    const exchangeKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.alloc(32, 0x33)]), format: "der", type: "pkcs8" });
    const exchange: ReviewerExchange = { privateKey: exchangeKey, publicKey: createPublicKey(exchangeKey).export({ format: "der", type: "spki" }).subarray(12).toString("base64url") };
    const challenge = "golden-challenge-0123456789abcd";
    const sid = "golden-sid-012345";
    const rejoin = rejoinFor(rejoinIdentity, { challenge }, sid);
    const answer = reviewerProofV2({ secret: segment, code }, challenge, sid, rejoin.key, "Grace", exchange.publicKey);
    const hello = sessionHelloSchema.parse({ type: "session.hello", challenge, sid, name: "Grace", rejoin, reviewer: answer?.reviewer });
    // The keys come from the seed by HKDF-SHA256 (empty salt) with these labels.
    const derived = (prefix: string, info: string) => createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from(prefix, "hex"), Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), Buffer.from(info), 32))]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(12).toString("base64url");
    expect(derived("302e020100300506032b657004220420", "multicode/v4/reviewer-sign")).toBe(GOLDEN.id);
    expect(derived("302e020100300506032b656e04220420", "multicode/v4/reviewer-dh")).toBe(GOLDEN.x25519Pub);
    expect(segment).toBe(GOLDEN.segment);
    expect(exchange.publicKey).toBe(GOLDEN.reviewerDh);
    expect(answer?.reviewer).toEqual({ v: 2, key: GOLDEN.id, proof: GOLDEN.proof });
    const host = reviewerChannelFor(hello, { code, keys: [{ id: GOLDEN.id, x25519Pub: GOLDEN.x25519Pub, createdAt: "2026-12-12T00:00:00.000Z" }] }, exchange);
    expect(host?.toString("base64url")).toBe(GOLDEN.channelKey);
    expect(answer?.channelKey.toString("base64url")).toBe(GOLDEN.channelKey);
  });
});

/** Golden values for the v2 reviewer handshake. FROZEN: a change here breaks deployed clients and hosts. */
const GOLDEN = {
  segment: "AhERERERERERERERERERERERERERERERERERERERERER",
  id: "1lJwYmQebGrR4yHw80jsdxX5TCy271NrDjw_s6UPsqI",
  x25519Pub: "9r4uOXZyySQVwg11zyd13P5tF57-y1VN1AiqM7-4_RQ",
  reviewerDh: "ew1H2TQn-DERYHgcfHM_2J-IlwrvSQ2KoO4ZpMuKGxQ",
  proof: "SvMAl-emMYyKCzXWE22GVIst_3IZzmGqsXq7BnO5PI7Ec_W8vyJZQNe5TYOoB603m7UWwG_qTy27mPdPaTAVBQ",
  channelKey: "Ftf4abL1hI1JNxgHH2V04B7719A_RuGcQWBpl4IWOKU",
};

/** An Ed25519 rejoin identity from a fixed 32-byte seed. */
function identityFrom(seed: Buffer): RejoinIdentity {
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

/** A hello's `rejoin` field, as ParticipantSession signs it. */
function rejoinFor(identity: RejoinIdentity, { challenge }: { challenge: string }, sid: string): { key: string; proof: string } {
  return {
    key: identity.publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64url"),
    proof: sign(null, Buffer.from(`multicode/v3/rejoin\0${challenge}\0${sid}`, "utf8"), identity.privateKey).toString("base64url"),
  };
}

/** FROZEN: how deployed clients (through v0.4.x and 0.5) split an invite token. Never update it. */
function frozenParseInvite(token: string): { code: string; secret: string; reviewerSecret?: string } {
  const secretPattern = /^[A-Za-z0-9_-]{40,}$/;
  const [rawCode, secret, reviewerSecret, ...rest] = token.split(".");
  if (!rawCode || !secret || !secretPattern.test(secret)) throw new Error("The room token is incomplete: it needs the secret after the dot");
  if (rest.length || (reviewerSecret !== undefined && !secretPattern.test(reviewerSecret))) throw new Error("The reviewer invite is incomplete or damaged");
  return { code: rawCode, secret, ...(reviewerSecret ? { reviewerSecret } : {}) };
}


/**
 * FROZEN copies of sessionHelloSchema as deployed hosts parse hellos: the
 * first pipe-v3 host (4550694), v0.4.18 (a7aacab), and this branch before
 * feature negotiation (631e0de). Never update them: they stand for hosts in
 * the field.
 */
const legacyCapability = z.enum(["agent-config-v1", "generic-tools-v1", "structured-input-v1", "workspace-mirror-v1"]);
const frozenHello4550694 = z.object({
  type: z.literal("session.hello"),
  challenge: z.string().min(16).max(64),
  sid: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  name: z.string().trim().min(1).max(64),
  requestedRole: z.enum(["viewer", "participant"]).optional(),
  protocolCapabilities: z.array(legacyCapability).max(16).optional(),
});
const frozenHelloV0418 = frozenHello4550694.extend({
  author: z.object({ name: z.string().trim().min(1).max(128), email: z.string().trim().email().max(256) }).optional().catch(undefined),
  rejoin: z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{43}$/), proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).optional().catch(undefined),
  history: z.object({ epoch: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), after: z.number().int().min(0).optional() }).optional().catch(undefined),
});
const frozenHelloHead = frozenHelloV0418.extend({
  reviewer: z.object({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).optional().catch(undefined),
});
const frozenHelloSchemas = { "4550694": frozenHello4550694, "v0.4.18": frozenHelloV0418, "HEAD before 0.5": frozenHelloHead };

/** The hello a participant sends, as plaintext. */
function sentHello(fields: ParticipantHelloFields): Record<string, unknown> {
  const { frame } = new HostSession(key).challenge();
  const { reply } = new ParticipantSession(key, fields).receive(frame);
  return openFrame(key, reply as Uint8Array).m as Record<string, unknown>;
}

describe("feature negotiation in the hello", () => {
  const base = { type: "session.hello", challenge: "c".repeat(32), sid: "s".repeat(22), name: "Grace" };

  it("parses each field on its own: unknown capabilities and features pass, malformed elements drop alone", () => {
    const hello = sessionHelloSchema.parse({
      ...base,
      protocolCapabilities: ["agent-config-v1", "some-later-capability", 42, "x".repeat(65)],
      client: { version: "0.5.0", features: ["decision-digest-v1", "future-v9", "Bad Feature", 7, "decision-digest-v1"] },
    });
    expect(hello.protocolCapabilities).toEqual(["agent-config-v1", "some-later-capability"]);
    expect(hello.client).toEqual({ version: "0.5.0", features: ["decision-digest-v1", "future-v9"] });
    // A malformed version costs only itself.
    expect(sessionHelloSchema.parse({ ...base, client: { version: "0.5.0; rm -rf", features: ["future-v9"] } }).client).toEqual({ features: ["future-v9"] });
    expect(sessionHelloSchema.parse({ ...base, client: { version: "1".repeat(33) } }).client).toEqual({});
    // A malformed list or client object is dropped, never the hello.
    expect(sessionHelloSchema.parse({ ...base, protocolCapabilities: "agent-config-v1", client: "0.5.0" })).toMatchObject({ protocolCapabilities: undefined, client: undefined });
    expect(sessionHelloSchema.parse({ ...base, protocolCapabilities: Array(33).fill("agent-config-v1") }).protocolCapabilities).toBeUndefined();
  });

  it("maps an unknown requested role to viewer, the least privilege", () => {
    expect(sessionHelloSchema.parse({ ...base, requestedRole: "reviewer" }).requestedRole).toBe("viewer");
    expect(sessionHelloSchema.parse({ ...base, requestedRole: 42 }).requestedRole).toBe("viewer");
    expect(sessionHelloSchema.parse({ ...base, requestedRole: "participant" }).requestedRole).toBe("participant");
    expect(sessionHelloSchema.parse({ ...base, requestedRole: "viewer" }).requestedRole).toBe("viewer");
    expect(sessionHelloSchema.parse(base).requestedRole).toBeUndefined();
  });

  it("always sends the client's baseline features, its own, and its version when it has one", () => {
    expect(sentHello({ name: "Grace" }).client).toEqual({ features: ["decision-digest-v1", "approval-view-v2"] });
    expect(sentHello({ name: "Grace", client: { version: "0.5.0", features: ["future-v9", "decision-digest-v1"] } }).client).toEqual({ version: "0.5.0", features: ["decision-digest-v1", "approval-view-v2", "future-v9"] });
  });

  it("is parsed by every frozen host schema for every hello the extension and CLI can send", () => {
    const base3: ProtocolCapability[] = ["agent-config-v1", "generic-tools-v1", "structured-input-v1"];
    const capabilitySets: ProtocolCapability[][] = [base3, [...base3, "workspace-mirror-v1"]];
    const credential = { secret: newReviewerSecret(), code };
    let checked = 0;
    for (const protocolCapabilities of capabilitySets) {
      for (const requestedRole of [undefined, "viewer", "participant"] as const) {
        for (const reviewer of [false, true]) {
          for (const rejoin of [false, true]) {
            for (const history of [undefined, {}, { epoch: "epoch-0001", after: 12 }]) {
              for (const author of [undefined, { name: "Grace Hopper", email: "grace@example.com" }]) {
                for (const version of [undefined, "0.5.0"]) {
                  const fields: ParticipantHelloFields = {
                    name: "Grace",
                    protocolCapabilities,
                    ...(requestedRole ? { requestedRole } : {}),
                    ...(reviewer ? { reviewer: credential } : {}),
                    ...(rejoin ? { rejoin: newRejoinIdentity() } : {}),
                    ...(history ? { history } : {}),
                    ...(author ? { author } : {}),
                    ...(version ? { client: { version } } : {}),
                  };
                  const hello = sentHello(fields);
                  for (const [label, schema] of Object.entries(frozenHelloSchemas)) {
                    const parsed = schema.safeParse(hello);
                    expect(parsed.success, `${label}: ${JSON.stringify(fields)}`).toBe(true);
                    // Older hosts strip what they don't know, and see the capabilities exactly as before.
                    expect(parsed.data).not.toHaveProperty("client");
                    expect(parsed.data?.protocolCapabilities).toEqual(protocolCapabilities);
                    expect(parsed.data?.requestedRole).toBe(requestedRole);
                  }
                  expect(sessionHelloSchema.parse(hello).client).toEqual({ ...(version ? { version } : {}), features: ["decision-digest-v1", "approval-view-v2"] });
                  checked += 1;
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(2 * 3 * 2 * 2 * 3 * 2 * 2);
  });

  it("reads host features from the welcome, and none from a host that predates them", () => {
    const welcome = { type: "room.welcome" as const, roomId: "r", selfId: "s", participants: [], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] };
    expect([...hostFeatures(welcome)]).toEqual([]);
    expect([...hostFeatures({ ...welcome, host: { version: "0.5.0", features: ["agent.status"] } })]).toEqual(["agent.status"]);
    expect([...hostFeatures({ ...welcome, host: { features: "nope" } } as unknown as typeof welcome)]).toEqual([]);
  });
});

describe("the hello security floor", () => {
  const hello = (fields: ParticipantHelloFields) => sessionHelloSchema.parse(sentHello(fields));

  it("refuses a hello without rejoin or without history, as outdated", () => {
    expect(helloFloorRefusal(hello({ name: "Grace", rejoin: newRejoinIdentity(), history: {} }))).toBeUndefined();
    expect(helloFloorRefusal(hello({ name: "Grace", history: {} }))).toBe(hostOutdatedMessage);
    expect(helloFloorRefusal(hello({ name: "Grace", rejoin: newRejoinIdentity() }))).toBe(hostOutdatedMessage);
  });

  it("needs rejoin present, not verified: a bad proof is treated downstream as no rejoin key", () => {
    const parsed = hello({ name: "Grace", rejoin: newRejoinIdentity(), history: {} });
    const tampered = { ...parsed, rejoin: { key: parsed.rejoin?.key as string, proof: "A".repeat(86) } };
    expect(helloFloorRefusal(tampered)).toBeUndefined();
    expect(verifiedRejoinKey(tampered)).toBeUndefined();
  });
});
