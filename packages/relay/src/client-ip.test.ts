import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import { describeTrustProxy, parseTrustProxy, resolveClientIp, type ClientIp, type TrustProxy } from "./client-ip.js";

const socketAddress = "10.0.0.5";
const legacy: TrustProxy = { kind: "legacy" };
const none: TrustProxy = { kind: "none" };
const cloudflare: TrustProxy = { kind: "cloudflare" };
const hops = (count: number): TrustProxy => ({ kind: "hops", hops: count });

const cases: Array<[string, TrustProxy, IncomingHttpHeaders, string | undefined, ClientIp]> = [
  // Legacy: frozen from the relay's original `originatingIp` before it was deleted.
  ["legacy: CF header only", legacy, { "cf-connecting-ip": "198.51.100.1" }, socketAddress, { ip: "198.51.100.1", from: "cf-connecting-ip", note: "untrusted-header" }],
  ["legacy: CF header wins over X-Forwarded-For", legacy, { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: "198.51.100.1", from: "cf-connecting-ip", note: "untrusted-header" }],
  ["legacy: X-Forwarded-For 'a, b' gives a", legacy, { "x-forwarded-for": "198.51.100.1, 203.0.113.9" }, socketAddress, { ip: "198.51.100.1", from: "x-forwarded-for", note: "untrusted-header" }],
  ["legacy: empty CF header plus XFF gives the socket", legacy, { "cf-connecting-ip": "", "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: socketAddress, from: "socket" }],
  ["legacy: no headers gives the socket", legacy, {}, socketAddress, { ip: socketAddress, from: "socket" }],
  ["legacy: IPv4-mapped socket address", legacy, {}, "::ffff:1.2.3.4", { ip: "1.2.3.4", from: "socket" }],
  ["legacy: IPv4-mapped header", legacy, { "x-forwarded-for": "::ffff:1.2.3.4" }, socketAddress, { ip: "1.2.3.4", from: "x-forwarded-for", note: "untrusted-header" }],
  ["legacy: garbage header is still used", legacy, { "x-forwarded-for": "evil" }, socketAddress, { ip: "evil", from: "x-forwarded-for", note: "untrusted-header" }],
  ["legacy: no socket address", legacy, {}, undefined, { ip: "unknown", from: "socket" }],
  // none
  ["none: ignores both headers, and says so", none, { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: socketAddress, from: "socket", note: "ignored-header" }],
  ["none: no headers", none, {}, socketAddress, { ip: socketAddress, from: "socket" }],
  ["none: IPv4-mapped socket address", none, {}, "::ffff:1.2.3.4", { ip: "1.2.3.4", from: "socket" }],
  // cloudflare
  ["cloudflare: uses CF and ignores XFF", cloudflare, { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: "198.51.100.1", from: "cf-connecting-ip" }],
  ["cloudflare: IPv6 CF header", cloudflare, { "cf-connecting-ip": "2001:db8::1" }, socketAddress, { ip: "2001:db8::1", from: "cf-connecting-ip" }],
  ["cloudflare: no CF header gives the socket", cloudflare, { "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: socketAddress, from: "socket" }],
  ["cloudflare: 'evil' is invalid", cloudflare, { "cf-connecting-ip": "evil" }, socketAddress, { ip: socketAddress, from: "socket", note: "invalid-header" }],
  ["cloudflare: a list is invalid", cloudflare, { "cf-connecting-ip": "1.2.3.4, 5.6.7.8" }, socketAddress, { ip: socketAddress, from: "socket", note: "invalid-header" }],
  // hops
  ["hops 1: rightmost entry", hops(1), { "x-forwarded-for": "spoof, 203.0.113.9" }, socketAddress, { ip: "203.0.113.9", from: "x-forwarded-for" }],
  ["hops 1: ignores CF header", hops(1), { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: "203.0.113.9", from: "x-forwarded-for" }],
  ["hops 2: second from the right", hops(2), { "x-forwarded-for": "spoof, 198.51.100.7, 172.16.0.2" }, socketAddress, { ip: "198.51.100.7", from: "x-forwarded-for" }],
  ["hops 2: repeated headers are joined", hops(2), { "x-forwarded-for": ["spoof, 198.51.100.7", "172.16.0.2"] as unknown as string }, socketAddress, { ip: "198.51.100.7", from: "x-forwarded-for" }],
  ["hops 2: one entry is a missing hop", hops(2), { "x-forwarded-for": "203.0.113.9" }, socketAddress, { ip: socketAddress, from: "socket", note: "missing-hop" }],
  ["hops 2: no XFF is a missing hop", hops(2), {}, socketAddress, { ip: socketAddress, from: "socket", note: "missing-hop" }],
  ["hops 1: bracketed IPv6 with port", hops(1), { "x-forwarded-for": "[2001:db8::1]:443" }, socketAddress, { ip: "2001:db8::1", from: "x-forwarded-for" }],
  ["hops 1: IPv4 with port", hops(1), { "x-forwarded-for": "203.0.113.9:5555" }, socketAddress, { ip: "203.0.113.9", from: "x-forwarded-for" }],
  ["hops 1: IPv6 zone is dropped", hops(1), { "x-forwarded-for": "fe80::1%en0" }, socketAddress, { ip: "fe80::1", from: "x-forwarded-for" }],
  ["hops 1: garbage entry is invalid", hops(1), { "x-forwarded-for": "203.0.113.9, garbage" }, socketAddress, { ip: socketAddress, from: "socket", note: "invalid-header" }],
];

describe("resolveClientIp", () => {
  it.each(cases)("%s", (_name, trust, headers, socket, expected) => {
    expect(resolveClientIp(headers, socket, trust)).toEqual(expected);
  });

  it("legacy notes untrusted-header only when a header value was used", () => {
    expect(resolveClientIp({}, socketAddress, legacy).note).toBeUndefined();
    expect(resolveClientIp({ "cf-connecting-ip": "" }, socketAddress, legacy).note).toBeUndefined();
    expect(resolveClientIp({ "x-forwarded-for": "203.0.113.9" }, socketAddress, legacy).note).toBe("untrusted-header");
  });
});

describe("parseTrustProxy", () => {
  it.each([
    [undefined, { kind: "none" }],
    ["", { kind: "none" }],
    ["legacy", { kind: "legacy" }],
    [" Legacy ", { kind: "legacy" }],
    ["none", { kind: "none" }],
    ["0", { kind: "none" }],
    ["cloudflare", { kind: "cloudflare" }],
    ["CloudFlare", { kind: "cloudflare" }],
    ["1", { kind: "hops", hops: 1 }],
    ["10", { kind: "hops", hops: 10 }],
  ] as const)("accepts %j", (value, expected) => {
    expect(parseTrustProxy(value)).toEqual(expected);
  });

  it.each(["11", "-1", "true", "x", "1.5", "cf"])("rejects %j", (value) => {
    expect(() => parseTrustProxy(value)).toThrow(`Invalid MULTICODE_TRUST_PROXY "${value}"`);
  });

  it("describes each mode for logs", () => {
    expect([legacy, none, cloudflare, hops(1), hops(2)].map(describeTrustProxy)).toEqual(["legacy", "none", "cloudflare", "1 hop", "2 hops"]);
  });
});
