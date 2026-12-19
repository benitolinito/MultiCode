import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RateLimiter } from "./rate-limiter.js";

beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
afterEach(() => { vi.useRealTimers(); });

describe("RateLimiter", () => {
  it("allows `limit` requests of a kind per participant in a 60-second window", () => {
    const rates = new RateLimiter();
    for (let index = 0; index < 3; index += 1) expect(rates.allow("a", "prompt", 3)).toBe(true);
    expect(rates.allow("a", "prompt", 3)).toBe(false);
    // Other kinds and other participants have budgets of their own.
    expect(rates.allow("a", "queue", 3)).toBe(true);
    expect(rates.allow("b", "prompt", 3)).toBe(true);
    vi.advanceTimersByTime(59_999);
    expect(rates.allow("a", "prompt", 3)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(rates.allow("a", "prompt", 3)).toBe(true);
  });

  it("forgets the oldest participant past 512, who then starts afresh", () => {
    const rates = new RateLimiter();
    expect(rates.allow("first", "prompt", 1)).toBe(true);
    expect(rates.allow("first", "prompt", 1)).toBe(false);
    for (let index = 0; index < 512; index += 1) rates.allow(`p${index}`, "prompt", 1);
    expect(rates.allow("first", "prompt", 1)).toBe(true);
  });
});
