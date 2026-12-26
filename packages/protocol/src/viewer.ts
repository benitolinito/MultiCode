import { KeyedBuckets, TokenBucket } from "./limits.js";
import { canonicalRoomCode, type WatchFrame } from "./pipe.js";

export const viewerLifetimeMs = 60 * 60_000;
export const maxViewerFrame = 65_536;
const maxAgeMs = 25_000;
const idPattern = /^[A-Za-z0-9_-]{22}$/;

export function watchRoute(path: string): { code: string; id: string } | undefined {
  const match = /^\/v3\/watch\/([A-Z0-9]{5}-[A-Z0-9]{5})\/([A-Za-z0-9_-]{22})$/.exec(path);
  const code = match && canonicalRoomCode(match[1]!);
  if (code) return { code, id: match![2]! };
}

export const watchHeaders = {
  "Cache-Control": "private, no-store",
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Access-Control-Allow-Origin": "https://multicode.party",
  "Referrer-Policy": "no-referrer",
};

/** A single opaque, short-lived snapshot per host. Never persisted. The browser
 * reads over HTTP, outside the participant pipe and its connection budget. */
export class ViewerFeed {
  private current: { id: string; until: number; data: string } | undefined;
  // Distinguish a host revoking a link from a temporary disconnect. No
  // ciphertext survives revocation. Remember only the last ID for one poll window.
  private revoked: { id: string; until: number } | undefined;
  // One network's readers can't use up the room's whole allowance and leave everyone else's page stale. A page reads every
  // 1.2 s at most, so a class or a meeting of about 57 behind one address still sees everything as it happens.
  private readonly networkReads = new KeyedBuckets({ capacity: 96, refillPerSecond: 48 });
  // For what the room sends to all of them, several networks' worth.
  private readonly reads = new TokenBucket({ capacity: 384, refillPerSecond: 192 });
  private readonly writes = new TokenBucket({ capacity: 10, refillPerSecond: 5 });

  clear(): void { this.current = this.revoked = undefined; }

  publish(frame: WatchFrame): void {
    if (typeof frame.id !== "string" || !idPattern.test(frame.id)) return;
    if (frame.data === undefined) {
      if (frame.id === this.current?.id && frame.expires === 0) {
        this.revoked = { id: frame.id, until: Date.now() + maxAgeMs };
        this.current = undefined;
      }
      return;
    }
    if (this.revoked?.id === frame.id || !this.writes.take().allowed || typeof frame.data !== "string" || frame.data.length > maxViewerFrame ||
        frame.data.length < 38 || !/^[\w-]+$/.test(frame.data)) return;
    const now = Date.now();
    if (!Number.isSafeInteger(frame.expires) || frame.expires <= now || frame.expires > now + viewerLifetimeMs + 60_000) return;
    this.current = { id: frame.id, until: Math.min(frame.expires, now + maxAgeMs), data: frame.data };
  }

  /** `network`: the reader's (`networkGroup`). */
  read(id: string, after: string | null, network: string): { status: number; body?: string } {
    const now = Date.now();
    if (this.current && this.current.until <= now) this.current = undefined;
    if (this.revoked && this.revoked.until <= now) this.revoked = undefined;
    if (this.revoked?.id === id) return { status: 410 };
    if (!this.current || this.current.id !== id) return { status: 404 };
    if (!this.networkReads.take(network).allowed) return { status: 429 };
    // The first 12 bytes are a fresh nonce on every publication.
    if (after === this.current.data.slice(0, 16)) return { status: 204 };
    if (!this.reads.take().allowed) return { status: 429 };
    return { status: 200, body: this.current.data };
  }
}
