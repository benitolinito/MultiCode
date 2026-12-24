import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HostIdentity, HostProofError, HostVerifier, delegatedHostIdentity, extractInvite, invitedHostKey, newHostIdentity, parseInvite, rejoinPublicKey, type SavedHostIdentity } from "./index.js";
import { HostSession, ParticipantSession, newRejoinIdentity, openFrame, sealFrame, sessionKey, type HostChannel } from "./session.js";

const code = "K7MNP-4XQ2R";
const room = newHostIdentity();
const key = sessionKey(room.secret, code);
const identity = (saved: SavedHostIdentity = room.saved) => new HostIdentity(code, room.secret, saved);
const verifier = () => HostVerifier.fromInvite({ code, secret: room.secret }) as HostVerifier;
const hello = { name: "Grace", rejoin: newRejoinIdentity() };
const chat = (text: string) => ({ type: "chat.message", text }) as never;

function join(host: HostSession, participant: ParticipantSession): HostChannel {
  const { challenge, frame } = host.challenge();
  const { channel } = host.acceptHello(challenge, participant.receive(frame).reply as Uint8Array);
  participant.receive(host.accepted(channel));
  return channel;
}
const handOver = (from: SavedHostIdentity, to = newRejoinIdentity()) => delegatedHostIdentity(code, room.secret, identity(from).delegate(rejoinPublicKey(to)), to);

describe("host identity", () => {
  it("puts the host's key in the invite, where every client since 0.4 takes it for part of the secret", () => {
    expect(room.secret).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(invitedHostKey(room.secret)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(invitedHostKey(randomBytes(32).toString("base64url"))).toBeUndefined();
    const reviewer = `${code}.${room.secret}.${randomBytes(33).toString("base64url")}`;
    for (const invite of [`${code}.${room.secret}`, reviewer, `ws://192.168.1.5:7337/v3/rooms/${code}#token=${code}.${room.secret}`]) {
      expect(extractInvite(`Join me: multicode join ${invite}.`)).toBe(invite);
      expect(parseInvite(invite, "wss://relay.invalid").secret).toBe(room.secret);
    }
    // Swapping the key in an invite changes the room key too, so it no longer opens the room.
    const swapped = Buffer.concat([Buffer.from(room.secret, "base64url").subarray(0, 32), randomBytes(32)]).toString("base64url");
    expect(sessionKey(swapped, code).equals(key)).toBe(false);
  });

  it("admits a participant and carries the host's messages, whatever they hold", () => {
    const host = new HostSession(key, identity());
    const participant = new ParticipantSession(key, hello, verifier());
    const channel = join(host, participant);
    expect(participant.accepted).toBe(true);
    const text = `naïve "quote" 😀 \u2028 ,"s":"${"A".repeat(86)}"}`;
    expect(participant.receive(channel.seal(chat(text))).messages).toEqual([{ type: "chat.message", text }]);
    expect(participant.receive(host.broadcast(chat(text))).messages).toEqual([{ type: "chat.message", text }]);
  });

  it("refuses a host frame another invitee made, and still takes the real one", () => {
    const host = new HostSession(key, identity());
    const participant = new ParticipantSession(key, hello, verifier());
    const channel = join(host, participant);
    const stranger = newHostIdentity();
    const strangers = new HostIdentity(code, stranger.secret, stranger.saved);
    for (const ch of [`d:${channel.sid}`, host.broadcastChannel]) {
      expect(() => participant.receive(sealFrame(key, { ch, n: 50, m: chat("forged") }))).toThrow(HostProofError);
      expect(() => participant.receive(sealFrame(key, { ch, n: 50, m: chat("forged") }, strangers))).toThrow(HostProofError);
    }
    // A refused frame doesn't use up the counter.
    expect(participant.receive(host.broadcast(chat("real"))).messages).toHaveLength(1);
    expect(participant.receive(channel.seal(chat("real"))).messages).toHaveLength(1);
  });

  it("refuses the host's own frame once anything in it is changed", () => {
    const host = new HostSession(key, identity());
    const participant = new ParticipantSession(key, hello, verifier());
    join(host, participant);
    const real = host.broadcast(chat("run the tests"));
    const text = JSON.stringify({ ...openFrame(key, real), m: chat("delete the tests") });
    // The host's signature, moved onto the changed text.
    const proof = identity().signFrame(Buffer.from(JSON.stringify(openFrame(key, real))));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from("multicode/v3/frame"));
    const sealed = Buffer.concat([nonce, cipher.update(`${text.slice(0, -1)},"s":"${proof}"}`), cipher.final(), cipher.getAuthTag()]);
    expect(() => participant.receive(new Uint8Array(sealed))).toThrow(HostProofError);
    expect(participant.receive(real).messages).toHaveLength(1);
  });

  it("answers no challenge the host didn't sign, and takes no message before one", () => {
    const participant = new ParticipantSession(key, hello, verifier());
    expect(() => participant.receive(new HostSession(key).challenge().frame)).toThrow(HostProofError);
    expect(() => participant.receive(new HostSession(key).broadcast(chat("x")))).not.toThrow();
    expect(participant.receive(new HostSession(key, identity()).challenge().frame).reply).toBeDefined();
  });

  it("notices when the host admitted a hello changed on the way", () => {
    const host = new HostSession(key, identity());
    const participant = new ParticipantSession(key, hello, verifier());
    const { challenge, frame } = host.challenge();
    const sent = openFrame(key, participant.receive(frame).reply as Uint8Array);
    const { rejoin: _dropped, ...changed } = sent.m as Record<string, unknown>;
    const { channel } = host.acceptHello(challenge, sealFrame(key, { ...sent, m: changed }));
    expect(() => participant.receive(host.accepted(channel))).toThrow(HostProofError);
    expect(participant.accepted).toBe(false);
  });

  it("works as before when either side predates it", () => {
    // An older client, or an invite from before host keys: the proof is ignored.
    const signing = new HostSession(key, identity());
    const older = new ParticipantSession(key, hello);
    const channel = join(signing, older);
    expect(older.receive(channel.seal(chat("hi"))).messages).toHaveLength(1);
    const secret = randomBytes(32).toString("base64url");
    expect(HostVerifier.fromInvite({ code, secret })).toBeUndefined();
    const oldKey = sessionKey(secret, code);
    const participant = new ParticipantSession(oldKey, hello, HostVerifier.fromInvite({ code, secret }));
    join(new HostSession(oldKey), participant);
    expect(participant.accepted).toBe(true);
  });

  it("follows the room to a new host, and never back to the one that gave it away", () => {
    const people = verifier();
    const first = new HostSession(key, identity());
    join(first, new ParticipantSession(key, hello, people));
    const second = handOver(room.saved);
    const third = handOver(second);
    expect(JSON.stringify(third)).not.toContain(room.saved.privateKey);

    const participant = new ParticipantSession(key, hello, people);
    const host = new HostSession(key, identity(second));
    const channel = join(host, participant);
    expect(participant.receive(channel.seal(chat("hi"))).messages).toHaveLength(1);
    // The one that gave the room away can still sign with its old key, or give the room to a second key.
    for (const saved of [room.saved, handOver(room.saved)]) {
      expect(() => new ParticipantSession(key, hello, people).receive(new HostSession(key, identity(saved)).challenge().frame)).toThrow(HostProofError);
    }
    const later = new ParticipantSession(key, hello, people);
    join(new HostSession(key, identity(third)), later);
    expect(later.accepted).toBe(true);
    // Someone joining now, with the first invite.
    const newcomer = new ParticipantSession(key, { name: "Lin" }, verifier());
    join(new HostSession(key, identity(third)), newcomer);
    expect(newcomer.accepted).toBe(true);
  });

  it("stays with the host it met when a challenge from a later one goes nowhere", () => {
    const people = verifier();
    new ParticipantSession(key, hello, people).receive(new HostSession(key, identity(handOver(room.saved))).challenge().frame);
    const participant = new ParticipantSession(key, hello, people);
    join(new HostSession(key, identity()), participant);
    expect(participant.accepted).toBe(true);
  });

  it("takes over only with a delegation to its own key, for this room, in its place", () => {
    const target = newRejoinIdentity();
    const chain = identity().delegate(rejoinPublicKey(target));
    expect(() => delegatedHostIdentity(code, room.secret, chain, newRejoinIdentity())).toThrow(/doesn't match/);
    expect(() => delegatedHostIdentity("K7MNP-4XQ2S", room.secret, chain, target)).toThrow(/doesn't match/);
    expect(() => delegatedHostIdentity(code, room.secret, [...chain, ...chain], target)).toThrow(/doesn't match/);
    expect(() => delegatedHostIdentity(code, room.secret, [], target)).toThrow(/doesn't match/);
    expect(HostIdentity.restore(code, room.secret, { privateKey: "damaged", delegations: [] })).toBeUndefined();
    expect(HostIdentity.restore(code, room.secret, undefined)).toBeUndefined();
  });
});
