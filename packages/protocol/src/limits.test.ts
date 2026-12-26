import { describe, expect, it, vi } from "vitest";
import { KeyedBuckets, TokenBucket, networkGroup, networkKey, relayDefaults, relayLimits } from "./limits.js";
import { ViewerFeed } from "./viewer.js";

describe("TokenBucket", () => {
  it("allows a bounded burst and reports when another token is available", () => {
    let now = 0;
    const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 4, now: () => now });

    expect(bucket.take()).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(bucket.take()).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(bucket.take()).toEqual({ allowed: false, retryAfterMs: 250 });
    now = 250;
    expect(bucket.take()).toEqual({ allowed: true, retryAfterMs: 0 });
  });

  it("never accumulates beyond its burst capacity", () => {
    let now = 0;
    const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 1, now: () => now });
    bucket.take();
    bucket.take();
    now = 10_000;

    expect(bucket.take().allowed).toBe(true);
    expect(bucket.take().allowed).toBe(true);
    expect(bucket.take().allowed).toBe(false);
  });

  it("refuses a zero cost and a cost above capacity, with a retry hint", () => {
    const bucket = new TokenBucket({ capacity: 4, refillPerSecond: 2, now: () => 0 });
    for (const cost of [0, 5]) {
      const result = bucket.take(cost);
      expect(result.allowed).toBe(false);
      expect(result.retryAfterMs).toBeGreaterThan(0);
    }
    expect(bucket.take(4).allowed).toBe(true);
  });

  it("does not mint tokens when the clock moves backwards", () => {
    let now = 10_000;
    const bucket = new TokenBucket({ capacity: 1, refillPerSecond: 1, now: () => now });
    expect(bucket.take().allowed).toBe(true);
    now = 0;
    expect(bucket.take().allowed).toBe(false);
    now = 500;
    expect(bucket.take().allowed).toBe(false);
  });

  it("rejects non-positive limits", () => {
    expect(() => new TokenBucket({ capacity: 0, refillPerSecond: 1 })).toThrow();
    expect(() => new TokenBucket({ capacity: 1, refillPerSecond: 0 })).toThrow();
  });
});

describe("KeyedBuckets", () => {
  it("keeps a bucket per key, forgetting the least recently used", () => {
    const buckets = new KeyedBuckets({ capacity: 1, refillPerSecond: 0.001, now: () => 0 }, 2);
    expect(["a", "b", "a", "b"].map((key) => buckets.take(key).allowed)).toEqual([true, true, false, false]);
    // c pushes a out, so a starts afresh; b then goes for a.
    expect(["c", "a", "c"].map((key) => buckets.take(key).allowed)).toEqual([true, true, false]);
  });
});

describe("ViewerFeed", () => {
  it("lets no network's readers use up the room's reads", () => {
    const feed = new ViewerFeed();
    const id = "v".repeat(22);
    feed.publish({ t: "watch", id, data: "Y".repeat(80), expires: Date.now() + 60_000 });
    const statuses = Array.from({ length: 200 }, () => feed.read(id, null, "flood").status);
    expect(statuses).toContain(429);
    expect(feed.read(id, null, "office").status).toBe(200);
  });

  it("serves other networks while two flood it, and doesn't count a page that is up to date against the room", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const feed = new ViewerFeed();
      const id = "v".repeat(22);
      const data = "Y".repeat(80);
      feed.publish({ t: "watch", id, data, expires: Date.now() + 60_000 });
      for (const network of ["a", "b", "c"]) for (let index = 0; index < 200; index += 1) feed.read(id, null, network);
      expect(feed.read(id, null, "office").status).toBe(200);
      const upToDate = new ViewerFeed();
      upToDate.publish({ t: "watch", id, data, expires: Date.now() + 60_000 });
      for (let network = 0; network < 10; network += 1) for (let index = 0; index < 90; index += 1) expect(upToDate.read(id, data.slice(0, 16), `n${network}`).status).toBe(204);
      expect(upToDate.read(id, null, "office").status).toBe(200);
    } finally { clock.mockRestore(); }
  });
});

describe("networkGroup", () => {
  it("widens an IPv6 /64 to its /48 and nothing else", () => {
    expect(networkGroup(networkKey("2001:db8:1:2::a"))).toBe("2001:db8:1::/48");
    expect(networkGroup(networkKey("2001:db8:1:ff::a"))).toBe("2001:db8:1::/48");
    expect(networkGroup(networkKey("2001:db8:2:2::a"))).toBe("2001:db8:2::/48");
    for (const key of ["203.0.113.9", "unknown", "", "2001:db8::1"]) expect(networkGroup(key)).toBe(key);
    // What it gives is its own group.
    expect(networkGroup("2001:db8:1::/48")).toBe("2001:db8:1::/48");
  });
});

describe("relay budgets", () => {
  it("are pinned, so a change is a deliberate diff", () => {
    expect(relayLimits).toEqual({
      participantFrames: { capacity: 200, refillPerSecond: 50 },
      participantBytes: { capacity: 2_097_152, refillPerSecond: 524_288 },
      hostFrames: { capacity: 250_000, refillPerSecond: 2_000 },
      hostBytes: { capacity: 100_663_296, refillPerSecond: 16_777_216 },
      hostTextBytes: { capacity: 8_388_608, refillPerSecond: 524_288 },
    });
    expect(relayDefaults).toEqual({ maxRooms: 100, maxRoomsPerIp: 5, maxParticipantsPerRoom: 32, hostResumeWindowMs: 600_000 });
  });

  it("are frozen, since buckets keep their options by reference", () => {
    expect(Object.isFrozen(relayLimits)).toBe(true);
    expect(Object.isFrozen(relayLimits.hostFrames)).toBe(true);
    expect(Object.isFrozen(relayLimits.hostBytes)).toBe(true);
    expect(Object.isFrozen(relayLimits.hostTextBytes)).toBe(true);
    expect(Object.isFrozen(relayLimits.participantFrames)).toBe(true);
    expect(Object.isFrozen(relayLimits.participantBytes)).toBe(true);
    expect(Object.isFrozen(relayDefaults)).toBe(true);
  });
});

describe("networkKey", () => {
  it.each([
    ["203.0.113.9", "203.0.113.9"],
    ["unknown", "unknown"],
    ["::ffff:203.0.113.9", "203.0.113.9"],
    ["::FFFF:cb00:7109", "203.0.113.9"],
    ["64:ff9b::192.0.2.1", "192.0.2.1"],
    ["2001:DB8:abcd:0012:1:2:3:4", "2001:db8:abcd:12::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1%en0", "fe80:0:0:0::/64"],
    [" 2001:db8:1:2::a ", "2001:db8:1:2::/64"],
    ["::ffff:1.2.3.4.5", "::ffff:1.2.3.4.5"],
  ])("maps %j to %j", (address, key) => {
    expect(networkKey(address)).toBe(key);
  });

  it("groups addresses in one /64 and separates adjacent /64s", () => {
    expect(networkKey("2001:db8:1:2::a")).toBe(networkKey("2001:db8:1:2:ffff:ffff:ffff:ffff"));
    expect(networkKey("2001:db8:1:2::a")).not.toBe(networkKey("2001:db8:1:3::a"));
  });

  it.each([
    ["2001:db8::1::2", "2001:db8::1::2"],
    ["1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8:9"],
    [" ZZZ ", "zzz"],
    ["1:2:3:4:5:6:7::8", "1:2:3:4:5:6:7::8"],
    ["12345::1", "12345::1"],
  ])("returns invalid %j trimmed and lowercased without throwing", (address, key) => {
    expect(networkKey(address)).toBe(key);
  });
});
