import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

/**
 * How the Node relay finds a client's address for its per-network limits.
 *
 * - `none` (the default): the socket address only. Behind a proxy that is the proxy's, so all its
 *   clients count as one network; the relay warns when a forwarding header shows there may be one.
 * - `legacy` (the default up to 0.7.12): trust a client-sent `CF-Connecting-IP`, then the leftmost
 *   `X-Forwarded-For` entry. Any client can fake these.
 * - `cloudflare`: `CF-Connecting-IP`, for a relay reachable only through Cloudflare or cloudflared.
 * - `hops`: the entry `hops` places from the right of `X-Forwarded-For`, which the trusted proxies appended.
 */
export type TrustProxy = { kind: "legacy" } | { kind: "none" } | { kind: "cloudflare" } | { kind: "hops"; hops: number };

export interface ClientIp {
  ip: string;
  from: "socket" | "cf-connecting-ip" | "x-forwarded-for";
  note?: "untrusted-header" | "ignored-header" | "missing-hop" | "invalid-header";
}

const maxHops = 10;

export function parseTrustProxy(value: string | undefined): TrustProxy {
  const mode = (value ?? "").trim().toLowerCase();
  if (mode === "" || mode === "none" || mode === "0") return { kind: "none" };
  if (mode === "legacy") return { kind: "legacy" };
  if (mode === "cloudflare") return { kind: "cloudflare" };
  if (/^\d+$/.test(mode)) {
    const hops = Number(mode);
    if (hops >= 1 && hops <= maxHops) return { kind: "hops", hops };
  }
  throw new Error(`Invalid MULTICODE_TRUST_PROXY "${value}": use none, cloudflare, legacy, or the number of proxies in front of the relay (1-${maxHops})`);
}

export function describeTrustProxy(trust: TrustProxy): string {
  return trust.kind === "hops" ? `${trust.hops} hop${trust.hops === 1 ? "" : "s"}` : trust.kind;
}

function headerValue(header: string | string[] | undefined): string | undefined {
  return Array.isArray(header) ? header.join(", ") : header;
}

/** One address from a header or socket, without a port, zone or IPv4-mapped prefix; undefined if it is not an IP. */
function normalize(entry: string | undefined): string | undefined {
  if (entry === undefined) return undefined;
  let address = entry.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (bracketed) address = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(address)) address = address.slice(0, address.lastIndexOf(":"));
  const zone = address.indexOf("%");
  if (zone !== -1) address = address.slice(0, zone);
  if (address.toLowerCase().startsWith("::ffff:") && isIP(address.slice(7)) === 4) address = address.slice(7);
  return isIP(address) === 0 ? undefined : address;
}

export function resolveClientIp(headers: IncomingHttpHeaders, socketAddress: string | undefined, trust: TrustProxy): ClientIp {
  const socket = (note?: ClientIp["note"]): ClientIp => ({ ip: normalize(socketAddress) ?? "unknown", from: "socket", ...(note ? { note } : {}) });
  const cloudflare = headers["cf-connecting-ip"];
  const forwarded = headers["x-forwarded-for"];
  switch (trust.kind) {
    case "legacy": {
      // Exactly the relay's original expression, quirks included: an empty CF header suppresses X-Forwarded-For.
      const fromCloudflare = cloudflare !== undefined;
      const headerIp = Array.isArray(cloudflare)
        ? cloudflare[0]
        : cloudflare ?? (Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0]);
      const trimmed = headerIp?.trim();
      const raw = trimmed || socketAddress || "unknown";
      const ip = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
      if (!trimmed) return { ip, from: "socket" };
      return { ip, from: fromCloudflare ? "cf-connecting-ip" : "x-forwarded-for", note: "untrusted-header" };
    }
    case "none":
      return socket(cloudflare !== undefined || forwarded !== undefined ? "ignored-header" : undefined);
    case "cloudflare": {
      const value = headerValue(cloudflare);
      if (value === undefined) return socket();
      const ip = normalize(value);
      return ip ? { ip, from: "cf-connecting-ip" } : socket("invalid-header");
    }
    case "hops": {
      const entries = (headerValue(forwarded) ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
      if (entries.length < trust.hops) return socket("missing-hop");
      const ip = normalize(entries[entries.length - trust.hops]);
      return ip ? { ip, from: "x-forwarded-for" } : socket("invalid-header");
    }
  }
}
