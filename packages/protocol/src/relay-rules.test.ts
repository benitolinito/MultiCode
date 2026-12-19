import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { TokenBucket } from "./limits.js";
import { closeCode, maxSealedPayloadBytes, messageBytes } from "./pipe.js";
import { admitParticipantFrame, outdatedClientRefusal, parseHostHello, parseHostRequest, relayRoute, relayText } from "./relay-rules.js";

const buckets = () => ({ frames: new TokenBucket({ capacity: 2, refillPerSecond: 0.001 }), bytes: new TokenBucket({ capacity: 1_000_000, refillPerSecond: 0.001 }) });

describe("relay rules", () => {
  it("imports nothing the Worker can't bundle", async () => {
    const source = await readFile(new URL("./relay-rules.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1])).toEqual(["./limits.js", "./pipe.js"]);
  });

  it("routes upgrades, including clients from before the pipe protocol", () => {
    expect(relayRoute("/v3/host")).toEqual({ kind: "host" });
    expect(relayRoute("/v3/rooms/k7mnp4xq2r")).toEqual({ kind: "participant", code: "K7MNP-4XQ2R" });
    expect(relayRoute("/host")).toEqual({ kind: "outdated" });
    expect(relayRoute("/rooms/ABCDE")).toEqual({ kind: "outdated" });
    for (const path of ["/", "/v3/hosts", "/rooms/a/b", "/v3/rooms/short", "/health"]) expect(relayRoute(path), path).toBeUndefined();
  });

  it("tells clients older than the pipe protocol to update", () => {
    expect(JSON.parse(outdatedClientRefusal.message)).toMatchObject({ type: "room.error", fatal: true, message: expect.stringMatching(/Update the MultiCode extension/) });
    expect(outdatedClientRefusal).toMatchObject({ code: closeCode.outdated, reason: "Update MultiCode" });
  });

  it("reads a host's first message only as a create or resume request", () => {
    expect(parseHostHello(JSON.stringify({ t: "create" }))).toEqual({ t: "create" });
    expect(parseHostHello(JSON.stringify({ t: "resume", code: "x", resumeToken: "y", end: true }))).toEqual({ t: "resume", code: "x", resumeToken: "y", end: true });
    for (const text of [undefined, "", "not json", "null", "[]", "7", JSON.stringify({ t: "kick" })]) expect(parseHostHello(text), String(text)).toBeUndefined();
  });

  it("reads a host's kicks with the relay's default reason, a 200-character cap and the allowed codes", () => {
    expect(parseHostRequest(JSON.stringify({ t: "kick", conn: 3, reason: "" }))).toEqual({ t: "kick", conn: 3, reason: relayText.removed, code: closeCode.kicked, fatal: true });
    expect(parseHostRequest(JSON.stringify({ t: "kick", conn: 3, reason: "x".repeat(300), fatal: false }))).toEqual({ t: "kick", conn: 3, reason: "x".repeat(200), code: closeCode.catchUp, fatal: false });
    expect(parseHostRequest(JSON.stringify({ t: "kick", conn: 3, reason: "Bye", code: 4999 }))).toMatchObject({ code: closeCode.kicked, fatal: true });
    const watch = { t: "watch", id: "a", expires: 1 };
    expect(parseHostRequest(JSON.stringify(watch))).toEqual(watch);
    for (const text of ["{", "null", JSON.stringify({ t: "kick", conn: 1.5, reason: "x" }), JSON.stringify({ t: "kick", conn: 1 }), JSON.stringify({ t: "create" })]) expect(parseHostRequest(text), text).toBeUndefined();
  });

  it("admits a participant's binary frames within the size and rate limits", () => {
    const limits = buckets();
    expect(admitParticipantFrame(false, 10, limits)).toEqual({ ok: false, code: closeCode.binaryOnly, reason: relayText.binaryOnly, fatal: true });
    expect(admitParticipantFrame(true, maxSealedPayloadBytes + 1, limits)).toEqual({ ok: false, code: closeCode.tooLarge, reason: relayText.tooLarge, fatal: false });
    expect(admitParticipantFrame(true, maxSealedPayloadBytes, limits)).toEqual({ ok: true });
    expect(admitParticipantFrame(true, 0, limits)).toEqual({ ok: true });
    expect(admitParticipantFrame(true, 1, limits)).toEqual({ ok: false, code: closeCode.rateLimited, reason: relayText.rateLimited, fatal: false });
  });

  it("reads a WebSocket message's bytes from each form ws hands over", () => {
    const expected = [1, 2, 3, 4];
    const backing = new Uint8Array([9, 1, 2, 3, 4, 9]);
    expect([...messageBytes(backing.subarray(1, 5))]).toEqual(expected);
    expect([...messageBytes(new Uint8Array(expected).buffer)]).toEqual(expected);
    expect([...messageBytes([new Uint8Array([1, 2]), new Uint8Array([3, 4])])]).toEqual(expected);
    expect(messageBytes(Buffer.from(expected))).not.toBeInstanceOf(Buffer);
  });
});
