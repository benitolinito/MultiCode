import { describe, expect, it } from "vitest";
import { TokenBucket, relayDefaults, relayLimits } from "./limits.js";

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

describe("relay budgets", () => {
  it("are pinned, so a change is a deliberate diff", () => {
    expect(relayLimits).toEqual({
      participantFrames: { capacity: 200, refillPerSecond: 50 },
      participantBytes: { capacity: 2_097_152, refillPerSecond: 524_288 },
      hostBytes: { capacity: 100_663_296, refillPerSecond: 16_777_216 },
    });
    expect(relayDefaults).toEqual({ maxRooms: 100, maxRoomsPerIp: 5, maxParticipantsPerRoom: 32, hostResumeWindowMs: 600_000 });
  });

  it("are frozen, since buckets keep their options by reference", () => {
    expect(Object.isFrozen(relayLimits)).toBe(true);
    expect(Object.isFrozen(relayLimits.hostBytes)).toBe(true);
    expect(Object.isFrozen(relayLimits.participantFrames)).toBe(true);
    expect(Object.isFrozen(relayLimits.participantBytes)).toBe(true);
    expect(Object.isFrozen(relayDefaults)).toBe(true);
  });
});
