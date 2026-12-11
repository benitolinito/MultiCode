/** Relay runtime policy, shared by both relays and the host's direct transport. No imports, so it is safe for Workers; exported only as `@multicode/protocol/limits`. */

export interface TokenBucketOptions { capacity: number; refillPerSecond: number; now?: () => number }
export interface TokenBucketResult { allowed: boolean; retryAfterMs: number }

/** A monotonic token bucket that permits bounded bursts without fixed-window edges. */
export class TokenBucket {
  private tokens: number;
  private updatedAt: number;
  private readonly now: () => number;

  constructor(private readonly options: TokenBucketOptions) {
    if (!(options.capacity > 0) || !(options.refillPerSecond > 0)) throw new Error("Token bucket limits must be positive");
    this.tokens = options.capacity;
    this.now = options.now ?? Date.now;
    this.updatedAt = this.now();
  }

  take(cost = 1): TokenBucketResult {
    if (!(cost > 0) || cost > this.options.capacity) {
      return { allowed: false, retryAfterMs: Math.ceil((Math.max(cost, 1) / this.options.refillPerSecond) * 1_000) };
    }
    const now = this.now();
    const elapsedMs = Math.max(0, now - this.updatedAt);
    this.tokens = Math.min(this.options.capacity, this.tokens + (elapsedMs / 1_000) * this.options.refillPerSecond);
    this.updatedAt = now;
    if (this.tokens >= cost) { this.tokens -= cost; return { allowed: true, retryAfterMs: 0 }; }
    return { allowed: false, retryAfterMs: Math.max(1, Math.ceil(((cost - this.tokens) / this.options.refillPerSecond) * 1_000)) };
  }
}

/**
 * Per-connection budgets. Relays enforce these and clients must pace below
 * them; lowering one in a deployed relay disconnects existing clients, so
 * treat a change like a protocol change. Frozen: buckets keep their options by reference.
 */
export const relayLimits: Readonly<Record<"participantFrames" | "participantBytes" | "hostBytes", Readonly<TokenBucketOptions>>> = Object.freeze({
  participantFrames: Object.freeze({ capacity: 200, refillPerSecond: 50 }),
  participantBytes: Object.freeze({ capacity: 2 * 1024 * 1024, refillPerSecond: 512 * 1024 }),
  hostBytes: Object.freeze({ capacity: 96 * 1024 * 1024, refillPerSecond: 16 * 1024 * 1024 }),
});

/** Defaults a relay operator may override. `maxParticipantsPerRoom` does not count the host. */
export const relayDefaults: Readonly<Record<"maxRooms" | "maxRoomsPerIp" | "maxParticipantsPerRoom" | "hostResumeWindowMs", number>> = Object.freeze({ maxRooms: 100, maxRoomsPerIp: 5, maxParticipantsPerRoom: 32, hostResumeWindowMs: 10 * 60_000 });
