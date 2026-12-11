import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { decodePipeData, encodePipeData, pipeOp, publicRelayUrl, relayHostUrl, roomCodeFromPath, roomJoinUrl } from "./pipe.js";
import { HostSession, ParticipantSession, SessionKeyError, newRejoinIdentity, sessionHelloSchema, type ParticipantHelloFields, newReviewerSecret, plainRoomToken, verifiedRejoinKey, openContent, openFrame, parseInvite, roomContentKeys, sealContent, sealFrame, sessionKey } from "./session.js";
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
    expect(sentHello({ name: "Grace" }).client).toEqual({ features: ["decision-digest-v1"] });
    expect(sentHello({ name: "Grace", client: { version: "0.5.0", features: ["future-v9", "decision-digest-v1"] } }).client).toEqual({ version: "0.5.0", features: ["decision-digest-v1", "future-v9"] });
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
                  expect(sessionHelloSchema.parse(hello).client).toEqual({ ...(version ? { version } : {}), features: ["decision-digest-v1"] });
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
