/** The most domains a host may allow, so the room's policy statement stays readable. */
export const maxSandboxAllowedDomains = 50;

const hostLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const exactHost = new RegExp(`^${hostLabel}(?:\\.${hostLabel})*$`);
const wildcardHost = new RegExp(`^\\*\\.${hostLabel}(?:\\.${hostLabel})+$`);
const ipv4Octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
/** A dotted-quad IPv4 address in its usual spelling (no leading zeros), as a command would name it. */
const ipv4Address = new RegExp(`^${ipv4Octet}(?:\\.${ipv4Octet}){3}$`);
const numericLabel = /^[0-9]+$/;

/**
 * Second-level labels that country registries hand out, as in co.uk, com.au,
 * ac.jp or gouv.fr. Under a two-letter country code these are public
 * suffixes: each site beneath them belongs to a different registrant, so
 * `*.co.uk` reaches as many unrelated sites as `*.com`. Some (gov, ac, sch)
 * only register particular kinds of organization, but a wildcard over one
 * still covers every one of those organizations. A built-in list rather than the
 * full Public Suffix List, because the host alone sets the allowlist and the
 * risk is a slip, not an attacker. It covers the labels most countries use;
 * rarer ones (geographic suffixes such as nsw.gov.au) still get through. A
 * rare site really named like one of these, such as web.de, has to list its
 * exact hosts instead, which costs little.
 */
const registryLabels = new Set([
  "ac", "art", "biz", "co", "com", "ed", "edu", "firm", "gen", "go", "gob", "gouv", "gov", "govt", "gub", "gv",
  "ind", "info", "int", "lg", "ltd", "me", "mil", "mod", "ne", "net", "nhs", "nic", "nom", "or", "org", "per",
  "plc", "police", "pro", "rec", "res", "sch", "tm", "web",
]);

/**
 * Hosting suffixes where anyone can publish a site of their own. Allowing a
 * wildcard over one is allowed (a team may really serve itself from
 * pages.dev), but sandboxed commands could then send data to any stranger's
 * site there, so sandboxDomainWarnings says so. Best-effort: it names the
 * hosts people most often reach for, not every such service, and a warning is
 * all that rides on it.
 */
const sharedHostingSuffixes = [
  "appspot.com", "azureedge.net", "azurestaticapps.net", "azurewebsites.net", "blob.core.windows.net", "blogspot.com",
  "cloudfront.net", "cloudfunctions.net", "deno.dev", "firebaseapp.com", "fly.dev", "github.io",
  "githubusercontent.com", "gitlab.io", "glitch.me", "herokuapp.com", "netlify.app", "ngrok-free.app", "ngrok.app",
  "ngrok.io", "onrender.com", "pages.dev", "r2.dev", "repl.co", "replit.app", "run.app", "s3.amazonaws.com",
  "storage.googleapis.com", "surge.sh", "trycloudflare.com", "up.railway.app", "vercel.app", "web.app", "workers.dev",
];

/** S3's regional endpoints, such as s3.us-east-1.amazonaws.com or s3-website-us-west-2.amazonaws.com, where anyone can host a bucket. */
const regionalS3 = /^s3[.-][a-z0-9.-]+\.amazonaws\.com$/;

/** Blogger's country domains, such as blogspot.co.uk or blogspot.de, where anyone can publish a blog. */
const countryBlogspot = /^blogspot\.(?:[a-z0-9-]+\.)?[a-z]{2}$/;

/** The shared hosting a wildcard's base reaches: listed suffixes at or below it, or the base itself when it is a regional S3 or Blogger domain. */
function sharedHostingUnder(base: string): string[] {
  const listed = sharedHostingSuffixes.filter((suffix) => suffix === base || suffix.endsWith(`.${base}`));
  if (listed.length) return listed;
  return regionalS3.test(base) || countryBlogspot.test(base) ? [base] : [];
}

/** Whether a wildcard's base, such as co.uk in *.co.uk, is a country registry's public suffix. */
function isCountryPublicSuffix(base: string): boolean {
  const match = /^([a-z0-9-]+)\.[a-z]{2}$/.exec(base);
  return match !== null && registryLabels.has(match[1] ?? "");
}

/**
 * One domain for Claude's sandbox allowlist, lowercased: an exact host such
 * as `registry.npmjs.org` or `127.0.0.1`, or a leading wildcard such as
 * `*.example.com` (subdomains only), as Claude Code's
 * sandbox.network.allowedDomains takes them. Throws a message naming the
 * problem for anything else: a URL, a port, a path, IPv6, a malformed IPv4
 * address, nothing, or a wildcard that would cover unrelated sites: a bare
 * `*`, a top-level domain (`*.com`), a country registry's public suffix
 * (`*.co.uk`) or an IP address (`*.0.0.1`). This check is the only one:
 * Claude Code 2.1 takes `*` or `*.com` from --settings and then lets
 * sandboxed commands reach every host. Wildcards over shared hosting such as
 * `*.github.io` pass; sandboxDomainWarnings flags them.
 */
export function parseSandboxDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  const fail = (why: string) => new Error(`Invalid sandbox domain ${JSON.stringify(value)}: ${why}. Use a host name such as example.com, or *.example.com for its subdomains.`);
  if (!domain) throw fail("it is empty");
  if (domain.includes("://")) throw fail("give the host name, not a URL");
  if (domain.includes("/")) throw fail("paths are not allowed");
  if (domain.includes(":") || domain.startsWith("[")) throw fail("ports and IPv6 addresses are not allowed");
  if (domain === "*" || domain === "*.") throw fail("allowing every domain would give sandboxed commands the whole network");
  if (domain.startsWith("*.") && !wildcardHost.test(domain)) throw fail(domain.slice(2).includes(".") ? "it is not a valid host name" : "a wildcard must sit under a domain, such as *.example.com, not a top-level domain");
  if (domain.includes("*") && !domain.startsWith("*.")) throw fail("a wildcard may only lead, as in *.example.com");
  if (domain.length > 253 || (!domain.startsWith("*.") && !exactHost.test(domain))) throw fail("it is not a valid host name");
  if (domain.startsWith("*.")) checkWildcardBase(domain.slice(2), fail);
  // No top-level domain is all digits, so a host ending in one is meant as an IPv4 address.
  else if (numericLabel.test(domain.slice(domain.lastIndexOf(".") + 1)) && !ipv4Address.test(domain)) throw fail("an IP address must be four numbers from 0 to 255, such as 127.0.0.1");
  return domain;
}

/** Throws when a wildcard's base, the part after `*.`, would let it cover unrelated sites. */
function checkWildcardBase(base: string, fail: (why: string) => Error): void {
  if (numericLabel.test(base.slice(base.lastIndexOf(".") + 1))) throw fail("a wildcard cannot cover an IP address; list the address itself, such as 192.168.1.10");
  if (isCountryPublicSuffix(base)) throw fail(`*.${base} covers every site registered under ${base}; name one site's subdomains, such as *.example.${base}`);
}

/**
 * Warnings for allowlist wildcards that parseSandboxDomain accepts but that
 * reach shared hosting, one per domain: `*.github.io`, a regional S3 endpoint
 * such as `*.s3.us-east-1.amazonaws.com`, or a parent such as
 * `*.amazonaws.com` that includes s3.amazonaws.com. Exact hosts, and
 * wildcards under one site such as `*.example.github.io`, get none.
 */
export function sandboxDomainWarnings(domains: readonly string[]): string[] {
  return domains.flatMap((domain) => {
    if (!domain.startsWith("*.")) return [];
    const base = domain.slice(2);
    const shared = sharedHostingUnder(base);
    if (!shared.length) return [];
    return [`Sandbox domain ${domain}: anyone can publish a site under ${shared.join(" or ")}, so sandboxed commands could send data to any of them. Allow the exact hosts you need instead.`];
  });
}

/** The host's sandbox allowlist, checked, lowercased and without repeats; throws as parseSandboxDomain does, or when there are too many. */
export function parseSandboxDomains(values: readonly string[]): string[] {
  const domains = [...new Set(values.map(parseSandboxDomain))];
  if (domains.length > maxSandboxAllowedDomains) throw new Error(`Too many sandbox domains (${domains.length}); allow at most ${maxSandboxAllowedDomains}.`);
  return domains;
}
