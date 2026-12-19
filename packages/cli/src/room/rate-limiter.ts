/** Participants whose request rates are remembered, so a reconnect keeps its window. */
const maxRateParticipants = 512;
const windowMs = 60_000;

/**
 * Participants' request rates: a 60-second window per participant and kind of
 * request, shared by every connection that participant opens, so reconnecting
 * doesn't start a fresh budget.
 */
export class RateLimiter {
  private readonly rates = new Map<string, Map<string, { startedAt: number; count: number }>>();

  /** Counts one request of kind `key`; false once the participant has made more than `limit` in the current window. */
  allow(participantId: string, key: string, limit: number): boolean {
    const now = Date.now();
    let windows = this.rates.get(participantId);
    if (!windows) {
      windows = new Map();
      this.rates.set(participantId, windows);
      if (this.rates.size > maxRateParticipants) this.rates.delete(this.rates.keys().next().value as string);
    }
    let window = windows.get(key);
    if (!window || now - window.startedAt >= windowMs) { window = { startedAt: now, count: 0 }; windows.set(key, window); }
    window.count += 1;
    return window.count <= limit;
  }
}
