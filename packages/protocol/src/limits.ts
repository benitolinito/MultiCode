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
export const relayLimits: Readonly<Record<"participantFrames" | "participantBytes" | "hostBytes" | "hostTextBytes", Readonly<TokenBucketOptions>>> = Object.freeze({
  participantFrames: Object.freeze({ capacity: 200, refillPerSecond: 50 }),
  participantBytes: Object.freeze({ capacity: 2 * 1024 * 1024, refillPerSecond: 512 * 1024 }),
  hostBytes: Object.freeze({ capacity: 96 * 1024 * 1024, refillPerSecond: 16 * 1024 * 1024 }),
  // A host's text messages: kicks, and a browser link's snapshots (at most 64 KiB, twice a second), which may come all
  // at once after a stall. Kept apart from its data, since hosts pace only that and a relay parses every text message.
  hostTextBytes: Object.freeze({ capacity: 8 * 1024 * 1024, refillPerSecond: 512 * 1024 }),
});

/** Defaults a relay operator may override. `maxParticipantsPerRoom` does not count the host. */
export const relayDefaults: Readonly<Record<"maxRooms" | "maxRoomsPerIp" | "maxParticipantsPerRoom" | "hostResumeWindowMs", number>> = Object.freeze({ maxRooms: 100, maxRoomsPerIp: 5, maxParticipantsPerRoom: 32, hostResumeWindowMs: 10 * 60_000 });

function ipv4Hextets(dotted: string): string[] | undefined {
  const octets = dotted.split(".");
  if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)) return undefined;
  const [a, b, c, d] = octets.map(Number) as [number, number, number, number];
  return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
}

/** The eight hextets of an IPv6 address as numbers, or undefined if it is not one. */
function ipv6Hextets(address: string): number[] | undefined {
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const groups = halves.map((half) => (half === "" ? [] : half.split(":")));
  const last = groups[groups.length - 1]!;
  if (last.length > 0 && last[last.length - 1]!.includes(".")) {
    const tail = ipv4Hextets(last.pop()!);
    if (!tail) return undefined;
    last.push(...tail);
  }
  if (!groups.every((group) => group.every((hextet) => /^[0-9a-f]{1,4}$/.test(hextet)))) return undefined;
  const count = groups.reduce((sum, group) => sum + group.length, 0);
  if (groups.length === 2 ? count > 7 : count !== 8) return undefined;
  const filled = groups.length === 2 ? [...groups[0]!, ...Array<string>(8 - count).fill("0"), ...groups[1]!] : groups[0]!;
  return filled.map((hextet) => parseInt(hextet, 16));
}

/**
 * The key a relay counts per-IP room limits against: an IPv4 address as is, an IPv6 address
 * by its /64 (one host normally controls a whole /64), and IPv4-mapped (::ffff:0:0/96) or
 * well-known NAT64 (64:ff9b::/96) addresses by the embedded IPv4 address. Anything else,
 * such as the `unknown` sentinel, comes back trimmed and lowercased; it never throws.
 */
export function networkKey(address: string): string {
  const cleaned = address.trim().toLowerCase();
  if (!cleaned.includes(":")) return cleaned;
  const zone = cleaned.indexOf("%");
  const hextets = ipv6Hextets(zone === -1 ? cleaned : cleaned.slice(0, zone));
  if (!hextets) return cleaned;
  const prefix = hextets.slice(0, 6).join(":");
  if (prefix === "0:0:0:0:0:65535" || prefix === "100:65435:0:0:0:0") {
    return [hextets[6]! >> 8, hextets[6]! & 255, hextets[7]! >> 8, hextets[7]! & 255].join(".");
  }
  return `${hextets.slice(0, 4).map((hextet) => hextet.toString(16)).join(":")}::/64`;
}
