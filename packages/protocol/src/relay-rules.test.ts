import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { TokenBucket } from "./limits.js";
import { closeCode, maxSealedPayloadBytes, messageBytes } from "./pipe.js";
import { admitParticipantFrame, findPlace, idleLimitReached, issueToken, keepToken, maxUnadmittedBytes, nextStage, outdatedClientRefusal, parseHostHello, parseHostRequest, parseRelayControl, relayRoute, relayText, resumeTokens, type Place, type PlaceStage, type ResumeTokens } from "./relay-rules.js";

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
    const admit = (isBinary: boolean, size: number) => admitParticipantFrame(isBinary, size, limits, "admitted");
    expect(admit(false, 10)).toEqual({ ok: false, code: closeCode.binaryOnly, reason: relayText.binaryOnly, fatal: true });
    expect(admit(true, maxSealedPayloadBytes + 1)).toEqual({ ok: false, code: closeCode.tooLarge, reason: relayText.tooLarge, fatal: false });
    expect(admit(true, maxSealedPayloadBytes)).toEqual({ ok: true });
    expect(admit(true, 0)).toEqual({ ok: true });
    expect(admit(true, 1)).toEqual({ ok: false, code: closeCode.rateLimited, reason: relayText.rateLimited, fatal: false });
  });

  it("lets a participant the host has not admitted send little more than its answer to the challenge", () => {
    const limits = { frames: new TokenBucket({ capacity: 100, refillPerSecond: 1 }), bytes: new TokenBucket({ capacity: 1_000_000, refillPerSecond: 1 }) };
    const refused = { ok: false, code: closeCode.rateLimited, reason: relayText.rateLimited, fatal: false };
    expect(admitParticipantFrame(true, maxUnadmittedBytes, limits, "challenged")).toEqual({ ok: true });
    expect(admitParticipantFrame(true, 1, limits, "answered")).toEqual(refused);
    expect(admitParticipantFrame(true, 100_000, limits, "admitted")).toEqual({ ok: true });
  });

  it("knows an admitted participant by the shape of the handshake", () => {
    const after = (...frames: Array<"host" | "participant">) => frames.reduce<PlaceStage>(nextStage, "new");
    expect(after("host", "participant", "host")).toBe("admitted");
    expect(after("host", "participant", "host", "participant", "host")).toBe("admitted");
    // Speaking before the challenge, or a second frame nobody answered, shows nothing.
    for (const frames of [["participant", "host"], ["participant", "participant", "host", "host"], ["host", "host", "participant"], ["host", "participant", "participant"]] as const) expect(after(...frames), frames.join()).not.toBe("admitted");
  });

  it("lets a few networks' idle connections keep only their own networks out", () => {
    expect([idleLimitReached(0, 0), idleLimitReached(127, 127), idleLimitReached(128, 128)]).toEqual([false, false, true]);
    // Four networks hold all of it: another still gets in, with a few connections.
    expect([idleLimitReached(512, 128), idleLimitReached(512, 0), idleLimitReached(519, 7), idleLimitReached(520, 8)]).toEqual([true, false, false, true]);
    expect([idleLimitReached(640, 20, 640), idleLimitReached(600, 20, 640), idleLimitReached(2_048, 0)]).toEqual([true, false, true]);
  });

  describe("findPlace", () => {
    const place = (network: string, joinedAt: number, stage: PlaceStage = "challenged"): Place => ({ network, joinedAt, stage });
    const find = (places: Place[], network: string, options: Partial<Parameters<typeof findPlace>[1]> = {}) => findPlace(places, { network, limit: 3, hostPresent: true, now: 100_000, ...options });
    const busy = { ok: false, code: closeCode.busy, reason: relayText.placesBusy, fatal: false };

    it("gives out free places whatever the network", () => {
      expect(find([place("a", 0), place("a", 0)], "a")).toEqual({ ok: true });
      expect(find([place("a", 0), place("a", 0)], "a", { held: 2 })).toEqual(busy);
    });

    it("refuses for good only when the host admitted everyone", () => {
      const full = [place("a", 0, "admitted"), place("b", 0, "admitted"), place("c", 0, "admitted")];
      expect(find(full, "d")).toEqual({ ok: false, code: closeCode.full, reason: relayText.participantLimit(3), fatal: true });
      expect(find(full.slice(1), "d", { held: 1 })).toEqual({ ...busy, reason: relayText.clearing });
    });

    it("takes the oldest unadmitted place of the network that holds the most of them", () => {
      const places = [place("b", 1), place("a", 3), place("a", 2)];
      expect(find(places, "c")).toEqual({ ok: true, displaces: places[2] });
      // Also at once, and while the host is away.
      expect(find(places, "c", { now: 3, hostPresent: false })).toEqual({ ok: true, displaces: places[2] });
      const admitted = [place("a", 1, "admitted"), place("a", 2, "admitted"), place("b", 3)];
      expect(find(admitted, "a")).toEqual({ ok: true, displaces: admitted[2] });
    });

    it("takes a network's own places only once their handshake should be over", () => {
      const places = [place("b", 1), place("a", 2), place("a", 3)];
      expect(find(places, "a", { now: 4_000 })).toEqual(busy);
      expect(find(places, "a", { now: 6_000 })).toEqual({ ok: true, displaces: places[1] });
      expect(find(places, "a", { now: 6_000, hostPresent: false })).toEqual(busy);
    });

    it("counts the networks of one IPv6 /48 together", () => {
      const places = [place("2001:db8:1:1::/64", 2), place("2001:db8:1:2::/64", 3), place("192.0.2.1", 1)];
      expect(find(places, "192.0.2.2")).toEqual({ ok: true, displaces: places[0] });
    });
  });

  it("retires a resume token once a host has saved another, and none before", () => {
    const room: ResumeTokens = { resumeToken: "old" };
    issueToken(room, "first");
    issueToken(room, "second");
    expect(resumeTokens(room)).toEqual(["old", "first", "second"]);
    expect(keepToken(room, "unknown")).toBe(false);
    expect(keepToken(room, "old")).toBe(false);
    expect(resumeTokens(room)).toEqual(["old", "first", "second"]);
    expect(keepToken(room, "second")).toBe(true);
    expect(resumeTokens(room)).toEqual(["second"]);
    // A host that never saves one cannot pile them up, nor lose the one it has.
    for (let index = 0; index < 20; index += 1) issueToken(room, `unsaved-${index}`);
    expect(resumeTokens(room)).toHaveLength(5);
    expect(resumeTokens(room)[0]).toBe("second");
  });

  it("reads a relay's controls only in their known shapes", () => {
    const code = "K7MNP-4XQ2R";
    for (const control of [
      { t: "open", conn: 0 }, { t: "close", conn: 0xffff_ffff }, { t: "error", message: "x" }, { t: "error", message: "x", fatal: true, code: 4004 },
      { t: "created", code, resumeToken: "t", watch: 1 }, { t: "resumed", code, conns: [] }, { t: "resumed", code, conns: [1, 2], resumeToken: "t" },
    ]) expect(parseRelayControl(JSON.stringify(control)), JSON.stringify(control)).toEqual(control);
    for (const text of ["", "{", "null", "[]", "7", "{}", ...[
      { t: "open" }, { t: "open", conn: -1 }, { t: "open", conn: 1.5 }, { t: "close", conn: "1" }, { t: "open", conn: 0x1_0000_0000 }, { t: "error" }, { t: "error", message: 1 },
      { t: "created", code: "nope", resumeToken: "t" }, { t: "created", code }, { t: "resumed", code }, { t: "resumed", code, conns: [null] }, { t: "resumed", code, conns: [], resumeToken: 1 }, { t: "toString" },
    ].map((control) => JSON.stringify(control))]) expect(parseRelayControl(text), text).toBeUndefined();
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
