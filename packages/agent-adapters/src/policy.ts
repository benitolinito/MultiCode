import type { Dirent } from "node:fs";
import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type AgentPolicySummary,
  type AgentProvider,
  type PolicyVerdict,
  foldPolicyCase,
  isSensitiveReadPath,
  isSensitiveWorkspacePath,
  normalizePolicyPath,
  normalizePolicySegment,
  protectedWorkspaceRule,
} from "@multicode/protocol";

export type { AgentPolicySummary, PolicyRule, PolicyVerdict } from "@multicode/protocol";

/** Host facts the CLI knows and the adapters do not. Every field is optional. */
export interface AgentPolicyOptions {
  /** MultiCode's data directory, which holds room secrets. Defaults to `~/.multicode`. */
  dataDirectory?: string;
  /** The host user's home directory, for credential paths. Defaults to `os.homedir()`. */
  home?: string;
  /**
   * More workspace-relative files and directories treated like `.vscode`,
   * such as files the repository's git config includes or a hooks path.
   */
  extraProtected?: string[];
  /** More directories file tools must never touch, such as VS Code's storage of other rooms' mirrors. */
  hostControlPaths?: string[];
  /** The repository's absolute git directory and common directory, which a linked worktree keeps outside the workspace. */
  gitDirectories?: string[];
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /**
   * The environment the agent runs with, for credential stores a variable
   * moves out of the home directory (credentialPathVariables). Defaults to
   * `process.env`.
   */
  environment?: NodeJS.ProcessEnv;
  /**
   * Claude only (codex ignores it): run Claude's Bash commands in Claude
   * Code's sandbox, which cannot read the data directory, the host-control
   * paths or the credential paths. The host's --claude-sandbox; off by default.
   */
  claudeSandbox?: boolean;
  /**
   * With `claudeSandbox`: the only domains sandboxed commands may reach
   * (--claude-sandbox-allow-domain), in parseSandboxDomain's syntax. None by
   * default, so sandboxed commands have no network.
   */
  claudeSandboxAllowedDomains?: readonly string[];
}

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

export type PolicyOperation = "read" | "write" | "search" | "list";

export interface PolicyAccess {
  operation: PolicyOperation;
  /** Absolute, or relative to the workspace. A leading `~` is the home directory. */
  path: string;
}

/**
 * Credential stores under the home directory that agents may never use: the
 * Codex profile's read denies, Claude's sandbox denyRead and evaluateCommand's
 * host-control check all come from this list, and the README names each one.
 * `.npmrc` is here although npm reads it at startup: npm still runs when it is
 * unreadable, and it can hold registry publish tokens. Only an install from a
 * private registry that needs those tokens fails in the sandbox.
 */
export const credentialPathNames: readonly string[] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".netrc",
  ".git-credentials",
  ".config/git/credentials",
  ".codex/auth.json",
  ".claude/.credentials.json",
  ".npmrc",
  ".docker/config.json",
  ".kube",
  ".config/gcloud",
  ".azure",
  ".pypirc",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".terraform.d/credentials.tfrc.json",
];

/**
 * Variables that move a credential store out of the home directory, with
 * where the credentials sit under the path each names ("" for the path
 * itself). Agents may not use these either when the variable holds an
 * absolute path, since commands can read the variable to find them.
 * `KUBECONFIG` may list several files. Names match case-insensitively, as
 * npm's `npm_config_userconfig` is usually written in lower case.
 */
export const credentialPathVariables: Readonly<Record<string, readonly string[]>> = {
  CARGO_HOME: ["credentials", "credentials.toml"],
  XDG_CONFIG_HOME: ["gh", "gcloud", "git/credentials"],
  GH_CONFIG_DIR: [""],
  CLOUDSDK_CONFIG: [""],
  DOCKER_CONFIG: ["config.json"],
  NPM_CONFIG_USERCONFIG: [""],
  CODEX_HOME: ["auth.json"],
  CLAUDE_CONFIG_DIR: [".credentials.json"],
  GNUPGHOME: [""],
  AWS_SHARED_CREDENTIALS_FILE: [""],
  AWS_CONFIG_FILE: [""],
  AZURE_CONFIG_DIR: [""],
  KUBECONFIG: [""],
  TF_CLI_CONFIG_FILE: [""],
};

/**
 * The absolute credential paths `environment` moves out of the home directory (credentialPathVariables).
 * A path that is a filesystem root or holds `home`, such as `GNUPGHOME=$HOME`, is left out: denying it
 * would hide the whole home directory, toolchains and often the workspace included.
 */
export function relocatedCredentialPaths(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home: string = homedir()): string[] {
  const comparable = (target: string) => {
    const resolved = path.resolve(target).normalize("NFC");
    return platform === "darwin" || platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const tooBroad = (target: string) => path.parse(target).root === target || !escapes(path.relative(comparable(target), comparable(home)));
  const found: string[] = [];
  for (const [variable, value] of Object.entries(environment)) {
    const names = credentialPathVariables[variable.toUpperCase()];
    if (!names || !value) continue;
    const places = variable.toUpperCase() === "KUBECONFIG" ? value.split(platform === "win32" ? ";" : ":") : [value];
    for (const place of places.map((entry) => entry.trim())) {
      if (!place || !path.isAbsolute(place)) continue;
      for (const name of names) {
        const target = name ? path.join(place, name) : path.resolve(place);
        if (!tooBroad(target)) found.push(target);
      }
    }
  }
  return [...new Set(found)];
}

/** Whether a `path.relative` result leaves its base; a name like `..foo` does not. */
const escapes = (relative: string): boolean =>
  relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

/** As many links as the kernel follows before ELOOP. */
const maximumSymlinkHops = 40;

/**
 * Where an access to `target` lands: the real path of its nearest existing
 * ancestor with the missing part of the path appended. A dangling symlink is
 * followed to where a write through it would land, so a link to a missing
 * file outside the workspace still escapes. (This replaces claude.ts's
 * nearestExistingRealpath, which returned only the ancestor.)
 */
export async function resolveRealTarget(target: string, hops = 0): Promise<string> {
  const missing: string[] = [];
  let current = target;
  while (true) {
    let entry: Awaited<ReturnType<typeof lstat>>;
    try { entry = await lstat(current); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw new Error(`No existing parent for ${target}`);
      missing.unshift(path.basename(current));
      current = parent;
      continue;
    }
    try { return path.join(await realpath(current), ...missing); }
    catch (error) {
      if (!entry.isSymbolicLink() || hops >= maximumSymlinkHops) throw error;
      const destination = path.resolve(await realpath(path.dirname(current)), await readlink(current));
      return resolveRealTarget(path.join(destination, ...missing), hops + 1);
    }
  }
}

async function identity(target: string): Promise<string | undefined> {
  try {
    const entry = await stat(target, { bigint: true });
    return `${entry.dev}:${entry.ino}`;
  } catch { return undefined; }
}

/**
 * `dev:ino` of `target` and of each existing ancestor, nearest first. File
 * identity sees through case, Unicode and 8.3 aliases and through symlinks,
 * which name matching alone cannot.
 */
export async function ancestorIdentities(target: string): Promise<string[]> {
  return (await ancestorEntries(target)).map((entry) => entry.identity);
}

async function ancestorEntries(target: string): Promise<Array<{ path: string; identity: string }>> {
  const entries: Array<{ path: string; identity: string }> = [];
  let current = path.resolve(target);
  while (true) {
    const id = await identity(current);
    if (id) entries.push({ path: current, identity: id });
    const parent = path.dirname(current);
    if (parent === current) return entries;
    current = parent;
  }
}

interface Anchor {
  /** The absolute path as configured. */
  configured: string;
  /** Its real path, as far as it exists. */
  real: string;
  identity?: string;
}

async function anchor(target: string): Promise<Anchor> {
  const configured = path.resolve(target);
  const real = await resolveRealTarget(configured).catch(() => configured);
  const id = await identity(real);
  return { configured, real, ...(id ? { identity: id } : {}) };
}

const verdict = (fields: Omit<PolicyVerdict, "sessionGrantable">): PolicyVerdict => ({ ...fields, sessionGrantable: false });

/** `file` with a leading `~`, `$HOME` or `${HOME}` as `home`, as a shell would read it; anything else unchanged. */
export function expandHome(file: string, home: string): string {
  return file.replace(/^(~(?=$|[\\/])|\$\{HOME\}|\$HOME(?![A-Za-z0-9_]))/, () => home);
}

const hostControlPlace = "MultiCode's data directory or a credential store, which agents may not use";
const hostControlMessage = `path is in ${hostControlPlace}`;
const hostControlWhy = "MultiCode's room secrets and the host's credentials never go to an agent.";
const outsideMessage = "path escapes the agent worktree";
const gitDirectoryWhy = "Git's own data: hooks and config here run code on the host's next git command.";
const extraProtectedWhy = "The repository's git config reads this file, so changing it changes what git runs.";
const sensitiveReadWhy = "Credential-like files and git config can hold secrets.";

/**
 * MultiCode's provider-neutral agent policy for one workspace: which file
 * accesses are refused, which need a room decision, and which are fine.
 * Pure name rules come from `@multicode/protocol`; this class adds file
 * identity, symlinks and the host's own paths.
 */
export class AgentPolicy {
  private constructor(
    /** The workspace's real path. */
    readonly workspace: string,
    readonly platform: NodeJS.Platform,
    readonly home: string,
    private readonly hostControl: readonly Anchor[],
    private readonly credentials: readonly Anchor[],
    private readonly gitDirectories: readonly Anchor[],
    private readonly extraProtected: readonly string[][],
    private readonly extraProtectedSources: readonly string[],
  ) {}

  static async create(options: AgentPolicyOptions & { workspace: string }): Promise<AgentPolicy> {
    const platform = options.platform ?? process.platform;
    const home = path.resolve(options.home ?? homedir());
    const workspace = await realpath(options.workspace);
    const dataDirectory = options.dataDirectory ?? path.join(home, ".multicode");
    const [hostControl, credentials, gitDirectories] = await Promise.all([
      Promise.all([dataDirectory, ...(options.hostControlPaths ?? [])].filter(Boolean).map(anchor)),
      Promise.all([
        ...credentialPathNames.map((name) => path.join(home, name)),
        ...relocatedCredentialPaths(options.environment ?? process.env, platform, home),
      ].map(anchor)),
      Promise.all([path.join(workspace, ".git"), ...(options.gitDirectories ?? [])].map(anchor)),
    ]);
    const sources = (options.extraProtected ?? []).filter((file) => normalizePolicyPath(file, platform).length > 0);
    const extraProtected = sources.map((file) => normalizePolicyPath(file, platform));
    return new AgentPolicy(workspace, platform, home, hostControl, credentials, gitDirectories, extraProtected, sources);
  }

  /** MultiCode's data directory and the other host-control directories, as real paths. */
  hostControlPaths(): string[] { return this.hostControl.map((entry) => entry.real); }

  /** The credential paths agents may never use, as real paths. */
  credentialPaths(): string[] { return this.credentials.map((entry) => entry.real); }

  /**
   * What Claude's Bash sandbox must not read: MultiCode's data directory, the
   * other host-control paths and the credential paths, each as configured and
   * as its real path, since the sandbox may match either spelling. A path that
   * holds the workspace is left out, as in codexRoomProfile, so commands can
   * still use the workspace kept under such a directory.
   */
  sandboxDenyRead(): string[] {
    return [...new Set([...this.hostControl, ...this.credentials].flatMap((entry) => [entry.configured, entry.real]))]
      .filter((target) => !this.within(target, this.workspace));
  }

  /** The repository's git directories, as real paths. */
  gitDirectoryPaths(): string[] { return this.gitDirectories.map((entry) => entry.real); }

  /** The workspace-relative paths protected beyond the built-in rules, normalized. */
  extraProtectedPaths(): string[] { return this.extraProtected.map((segments) => segments.join("/")); }

  /** The extra protected paths as configured (case kept), relative to the workspace. */
  extraProtectedFiles(): string[] { return [...this.extraProtectedSources]; }

  /** Whether `target` is `parent` or lies under it, compared as this platform's filesystem would. */
  isWithin(parent: string, target: string): boolean { return this.within(parent, target); }

  private comparable(target: string): string {
    const normalized = path.resolve(target).normalize("NFC");
    return this.platform === "darwin" || this.platform === "win32" ? foldPolicyCase(normalized) : normalized;
  }

  private within(parent: string, target: string): boolean {
    const relative = path.relative(this.comparable(parent), this.comparable(target));
    return !escapes(relative);
  }

  private workspaceRelative(target: string): string | undefined {
    const relative = path.relative(this.workspace, target);
    if (escapes(relative)) return undefined;
    return relative.split(path.sep).join("/");
  }

  private expand(file: string): string {
    if (file === "~" || file.startsWith("~/") || (this.platform === "win32" && file.startsWith("~\\"))) return path.join(this.home, file.slice(1));
    return path.resolve(this.workspace, file);
  }

  /**
   * A host-control or credential anchor that `target` lies under, by name or
   * by file identity. An anchor that contains the workspace only applies
   * outside it, so a workspace kept under such a directory still works.
   */
  private hostControlHit(target: string, identities: ReadonlyArray<{ identity: string }>, insideWorkspace: boolean): boolean {
    return [...this.hostControl, ...this.credentials].some((entry) => {
      if (insideWorkspace && (this.within(entry.real, this.workspace) || this.within(entry.configured, this.workspace))) return false;
      if (this.within(entry.real, target) || this.within(entry.configured, target)) return true;
      return entry.identity !== undefined && identities.some((ancestor) => ancestor.identity === entry.identity);
    });
  }

  private isExtraProtected(relative: string): boolean {
    const segments = normalizePolicyPath(relative, this.platform);
    return this.extraProtected.some((protectedPath) => protectedPath.length <= segments.length
      && protectedPath.every((segment, index) => segments[index] === segment));
  }

  /** Why a workspace-relative path is protected, or undefined when it is not. */
  private protectedWhy(relative: string): string | undefined {
    return protectedWorkspaceRule(relative, this.platform)?.why ?? (this.isExtraProtected(relative) ? extraProtectedWhy : undefined);
  }

  /**
   * The verdict for one file-tool access. In order: MultiCode's data, other
   * host-control paths and credential paths are refused; paths outside the
   * workspace are refused; writes to protected paths (including the git
   * directory by identity) ask; reads of credential-like files and git
   * config ask; everything else is allowed.
   */
  async evaluate(access: PolicyAccess): Promise<PolicyVerdict> {
    const requested = this.expand(access.path);
    let real: string;
    try { real = await resolveRealTarget(requested); }
    catch (error) {
      return verdict({ decision: "deny", rule: "outside-workspace", path: access.path, message: `path could not be resolved: ${error instanceof Error ? error.message : String(error)}` });
    }
    const ancestors = await ancestorEntries(real);
    const realRelative = this.workspaceRelative(real);
    if (this.hostControlHit(real, ancestors, realRelative !== undefined)) {
      return verdict({ decision: "deny", rule: "host-control", path: access.path, message: hostControlMessage, why: hostControlWhy });
    }
    if (realRelative === undefined) return verdict({ decision: "deny", rule: "outside-workspace", path: access.path, message: outsideMessage });

    // The name the agent used counts too: a link named .vscode is read as .vscode.
    const requestedRelative = this.workspaceRelative(requested);
    const names = requestedRelative === undefined || requestedRelative === realRelative ? [realRelative] : [realRelative, requestedRelative];
    const gitHit = this.gitDirectories.flatMap((directory) => {
      const ancestor = directory.identity === undefined ? undefined : ancestors.find((entry) => entry.identity === directory.identity);
      return ancestor ? [path.relative(ancestor.path, real).split(path.sep).join("/")] : [];
    });
    const sensitiveRead = names.some((name) => isSensitiveReadPath(name, this.platform))
      || gitHit.some((inner) => inner === "config" || inner === "credentials");
    const protectedWhy = names.map((name) => this.protectedWhy(name)).find(Boolean) ?? (gitHit.length > 0 ? gitDirectoryWhy : undefined);

    if (access.operation === "write" && protectedWhy) {
      return verdict({ decision: "ask", rule: "protected-write", path: access.path, why: protectedWhy });
    }
    if ((access.operation === "read" || access.operation === "search") && sensitiveRead) {
      return verdict({ decision: "ask", rule: "sensitive-read", path: access.path, why: sensitiveReadWhy });
    }
    return verdict({ decision: "allow", path: access.path });
  }

  /**
   * A lexical, best-effort check of a shell command: naming MultiCode's data,
   * a host-control path or a credential path is refused, naming a protected
   * or credential-like workspace path asks, and anything else is left to the
   * provider (`default`). A command can always hide a path from this check.
   */
  evaluateCommand(command: string): PolicyVerdict {
    let ask: PolicyVerdict | undefined;
    for (const raw of command.split(/[\s'"`<>;|&=()]+/)) {
      if (!raw) continue;
      for (const token of new Set([raw, raw.replace(/[*?[\]{}]/g, "")])) {
        if (!token) continue;
        const target = this.expandCommandToken(token);
        const relative = this.workspaceRelative(target);
        if (this.hostControlHit(target, [], relative !== undefined)) {
          return verdict({ decision: "deny", rule: "host-control", path: token, message: `command names a path in ${hostControlPlace}`, why: hostControlWhy, bestEffort: true });
        }
        if (ask) continue;
        const inGitDirectory = this.gitDirectories.some((directory) => this.within(directory.real, target) || this.within(directory.configured, target));
        const flagged = relative !== undefined && relative !== "" && (this.protectedWhy(relative) !== undefined || isSensitiveReadPath(relative, this.platform));
        if (flagged || inGitDirectory) {
          const why = (relative ? this.protectedWhy(relative) : undefined) ?? (inGitDirectory ? gitDirectoryWhy : sensitiveReadWhy);
          ask = verdict({ decision: "ask", rule: "protected-command", path: token, why, bestEffort: true });
        }
      }
    }
    return ask ?? verdict({ decision: "default", bestEffort: true });
  }

  private expandCommandToken(token: string): string {
    const expanded = expandHome(token, this.home);
    return path.resolve(this.workspace, expanded);
  }

  /**
   * A lexical, synchronous check of a path a provider asks the room to open
   * up, such as a Codex permissions request. Refused when it lies in, or
   * contains, MultiCode's data, a host-control path or a credential path;
   * asks for writes to protected paths; anything else is `default`.
   * `base` resolves a relative path (the request's cwd; the workspace by default).
   */
  screenPath(file: string, operation: "read" | "write", base: string = this.workspace): PolicyVerdict {
    const expanded = expandHome(file, this.home);
    const target = path.resolve(base, expanded);
    const relative = this.workspaceRelative(target);
    const touches = [...this.hostControl, ...this.credentials].some((entry) => {
      if (relative !== undefined && (this.within(entry.real, this.workspace) || this.within(entry.configured, this.workspace))) return false;
      return this.within(entry.real, target) || this.within(entry.configured, target)
        || this.within(target, entry.real) || this.within(target, entry.configured);
    });
    if (touches) return verdict({ decision: "deny", rule: "host-control", path: file, message: hostControlMessage, why: hostControlWhy, bestEffort: true });
    if (operation !== "write") return verdict({ decision: "default", bestEffort: true });
    const inGitDirectory = this.gitDirectories.some((directory) => this.within(directory.real, target) || this.within(directory.configured, target));
    const why = (relative ? this.protectedWhy(relative) : undefined) ?? (inGitDirectory ? gitDirectoryWhy : undefined);
    return why
      ? verdict({ decision: "ask", rule: "protected-write", path: file, why, bestEffort: true })
      : verdict({ decision: "default", bestEffort: true });
  }

  summary(provider: AgentProvider, mode: string | undefined, enforcement: "full" | "partial" = "full", warnings: readonly string[] = [], claudeShell: ClaudeShell = "unsandboxed"): AgentPolicySummary {
    return agentPolicySummary(provider, mode, enforcement, warnings, claudeShell);
  }
}

/**
 * Where Claude's approved shell commands run: `sandboxed` once the host opted
 * into Claude Code's Bash sandbox (--claude-sandbox) and it is available, with
 * no network; `{ allowedDomains }` when the host also allowed some domains
 * (--claude-sandbox-allow-domain), which the statement lists for the room.
 */
type ClaudeShell = "unsandboxed" | "sandboxed" | { allowedDomains: readonly string[] };

/** The policy-statement warning for a host that asked for Claude's sandbox and cannot have it. */
export const claudeSandboxUnavailableWarning = "Claude's sandbox is not available on the host, so approved shell commands run without it and can read MultiCode's room secrets";

const workspaceEdits = "File edits inside the workspace (not protected paths)";
const outsideSandbox = "Commands that need network or files outside the sandbox (approved ones get that access)";
// Screened from the paths and command a request names, so it is best effort: an approved command
// that reaches a secret some other way is not stopped.
const secretApprovals = "Approval requests that name MultiCode's room secrets or the host's credentials (declined without asking)";

/** Why Codex runs without the full MultiCode profile. Host-local: the room sees only codexPartialWarnings' text. */
export type CodexSandboxCause = "not-configured" | "unsupported" | "rejected" | "command-line-too-long" | "thread-mismatch" | "self-test" | "unverified";

const readsHostFiles = "Anyone who can prompt can read the host's files";

/**
 * The room's warning for partial Codex enforcement, by cause: what the room
 * can rely on and why, without the host's paths or Codex's output (the
 * host's log and `multicode doctor` have those). Only an older Codex is
 * fixed by updating it.
 */
const codexPartialWarnings: Record<CodexSandboxCause, string> = {
  "not-configured": `${readsHostFiles}; MultiCode's read sandbox is not set up for this Codex`,
  unsupported: `${readsHostFiles}; the host's Codex does not offer MultiCode's read sandbox (an older Codex needs an update)`,
  rejected: `${readsHostFiles}; the host's Codex would not start with MultiCode's read sandbox (the host's agent log says why)`,
  "command-line-too-long": `${readsHostFiles}; the command line that starts Codex with MultiCode's read sandbox is longer than Windows allows, so Codex runs without it`,
  "thread-mismatch": `${readsHostFiles}; Codex did not apply MultiCode's read sandbox to this conversation`,
  "self-test": `${readsHostFiles}; MultiCode's read sandbox failed its check on the host's system`,
  unverified: "Anyone who can prompt may be able to read the host's files; MultiCode can't verify Codex's read sandbox on Windows",
};

/**
 * What runs without approval for a provider and mode, as host-rendered
 * strings: the statement the room shows and the README's "What the agent may
 * do" table. Each claim must hold on the host that sends it, so Claude never
 * promises that room secrets are unreachable (an approved shell command runs
 * unsandboxed) unless its Bash sandbox is on (`claudeShell`), and partial
 * Codex enforcement says what the older sandbox lets through and, given
 * `codexCause`, why it is partial.
 */
export function agentPolicySummary(provider: AgentProvider, mode: string | undefined, enforcement: "full" | "partial" = "full", extraWarnings: readonly string[] = [], claudeShell: ClaudeShell = "unsandboxed", codexCause?: CodexSandboxCause): AgentPolicySummary {
  if (provider === "codex") {
    const partial = enforcement === "partial";
    const partialWarning = codexCause ? codexPartialWarnings[codexCause] : `${readsHostFiles}; Codex runs without MultiCode's read sandbox`;
    const warnings = [...(partial ? [partialWarning] : []), ...extraWarnings];
    if (mode === "ask" || mode === "auto-edit" || mode === "plan") return codexModeSummary(mode, enforcement, warnings);
    return {
      version: 1,
      enforcement,
      withoutApproval: partial
        ? [
            "File edits inside the workspace, including tool settings such as .vscode and .claude",
            "Commands inside the sandbox: no network; they can read any file this user can, including MultiCode's room secrets",
          ]
        : [workspaceEdits, "Commands inside the sandbox: no network; can read files outside the workspace except credentials and room secrets"],
      alwaysAsks: partial ? [outsideSandbox] : [outsideSandbox, protectedEdits()],
      neverAllowed: partial ? [secretApprovals] : ["Sandboxed commands reading MultiCode's room secrets or the host's credentials", secretApprovals],
      ...(warnings.length ? { warnings } : {}),
    };
  }
  const reading = "Reading and searching workspace files (not credential-like files or .git/config)";
  const autoEdit = mode === "auto-edit";
  const sandboxed = claudeShell !== "unsandboxed";
  const domains = typeof claudeShell === "object" && claudeShell.allowedDomains.length ? claudeShell.allowedDomains.join(", ") : undefined;
  return {
    version: 1,
    enforcement,
    withoutApproval: autoEdit ? [reading, workspaceEdits] : [reading],
    alwaysAsks: [
      ...(mode === "plan" ? ["Leaving plan mode"] : []),
      ...(autoEdit ? [] : ["File edits"]),
      ...(sandboxed
        ? [
          domains
            ? `Shell commands (approved ones run in a sandbox that cannot read MultiCode's room secrets or the host's credentials and can reach only ${domains})`
            : "Shell commands (approved ones run in a sandbox with no network that cannot read MultiCode's room secrets or the host's credentials)",
          `Shell commands outside the sandbox, such as ones that need ${domains ? "other " : ""}network access (approved ones run as the host user)`,
        ]
        : ["Shell commands (approved ones run as the host user without a sandbox)"]),
      protectedEdits(),
      "Reading credential-like files",
    ],
    neverAllowed: ["File tools outside the workspace", "File tools on MultiCode's room secrets", ...(sandboxed ? ["Sandboxed commands reading MultiCode's room secrets or the host's credentials", domains ? `Sandboxed commands reaching domains other than ${domains}` : "Sandboxed commands reaching the network"] : [])],
    ...(extraWarnings.length ? { warnings: [...extraWarnings] } : {}),
  };
}

/**
 * Codex under ask, auto-edit or plan: its `untrusted` approval policy asks
 * before everything but the read-only commands it treats as known-safe
 * (Codex 0.157 asks for those too), and runs a command the room approves
 * outside its sandbox, as the host user. Plan declines every change and
 * command that asks, so nothing is left to approve.
 */
function codexModeSummary(mode: "ask" | "auto-edit" | "plan", enforcement: "full" | "partial", warnings: readonly string[]): AgentPolicySummary {
  const partial = enforcement === "partial";
  const reads = partial ? "they can read any file this user can, including MultiCode's room secrets" : "they can read files outside the workspace except credentials and room secrets";
  const safeReads = `Read-only commands Codex treats as known-safe, such as ls, cat or git status, when it runs them without asking (${reads})`;
  const secrets = partial ? [secretApprovals] : ["Sandboxed commands reading MultiCode's room secrets or the host's credentials", secretApprovals];
  return {
    version: 1,
    enforcement,
    withoutApproval: mode === "auto-edit" ? [workspaceEdits, safeReads] : [safeReads],
    alwaysAsks: mode === "plan" ? [] : [mode === "ask" ? "File edits" : protectedEdits(), "Other commands (approved ones run as the host user without a sandbox)"],
    neverAllowed: [...(mode === "plan" ? ["File edits (plan mode is read-only)", "Commands other than known-safe reads"] : []), ...secrets],
    ...(warnings.length ? { warnings: [...warnings] } : {}),
  };
}

/** The protected paths: the same set for Claude's hook (protectedWorkspaceRules) and the Codex profile. */
const protectedEdits = () => `Edits to ${codexProtectedPaths.join(", ")}`;

/** The rows of the README's policy table: each provider and mode a room can run. */
const readmePolicyRows: ReadonlyArray<{ label: string; provider: AgentProvider; mode?: string; enforcement?: "partial"; claudeShell?: ClaudeShell }> = [
  { label: "Claude, Ask before changes", provider: "claude", mode: "ask" },
  { label: "Claude, Ask before changes, with the shell sandbox (opt-in)", provider: "claude", mode: "ask", claudeShell: "sandboxed" },
  { label: "Claude, Ask before changes, with the shell sandbox allowing registry.npmjs.org (opt-in, an example allowlist)", provider: "claude", mode: "ask", claudeShell: { allowedDomains: ["registry.npmjs.org"] } },
  { label: "Claude, Auto-edit", provider: "claude", mode: "auto-edit" },
  { label: "Claude, Plan only", provider: "claude", mode: "plan" },
  { label: "Codex, Sandboxed (default)", provider: "codex", mode: "sandboxed" },
  { label: "Codex, Ask before changes", provider: "codex", mode: "ask" },
  { label: "Codex, Auto-edit", provider: "codex", mode: "auto-edit" },
  { label: "Codex, Plan only", provider: "codex", mode: "plan" },
  { label: "Codex, Sandboxed, without MultiCode's sandbox profile or with it unverified (older Codex, Windows)", provider: "codex", mode: "sandboxed", enforcement: "partial" },
];

/**
 * The "What the agent may do without approval" table in
 * docs/agents-and-approvals.md, generated from
 * agentPolicySummary so the documentation cannot drift from what hosts
 * publish; policy-docs.test.ts keeps the page in step with it.
 */
export function agentPolicyMarkdown(): string {
  const cell = (items: readonly string[]) => items.length ? items.join("; ").replaceAll("|", "\\|") : "Nothing";
  const rows = readmePolicyRows.map(({ label, provider, mode, enforcement, claudeShell }) => {
    const summary = agentPolicySummary(provider, mode, enforcement, [], claudeShell);
    return `| ${label} | ${cell(summary.withoutApproval)} | ${cell(summary.alwaysAsks)} | ${cell(summary.neverAllowed)} |`;
  });
  return ["| Room | Runs without approval | Asks the room first | Never allowed |", "|---|---|---|---|", ...rows].join("\n");
}

/** The id of the Codex permission profile MultiCode defines for a room. */
export const codexRoomProfileId = "multicode-room";

/**
 * Workspace paths the Codex profile makes read-only, by absolute path: a
 * project-relative entry loses to the write grant `:workspace` gives /tmp.
 */
const codexProtectedPaths: readonly string[] = [
  ".git", ".codex", ".agents", ".claude", ".vscode", ".idea", ".husky", ".devcontainer", ".multicode", ".envrc", ".mcp.json", ".gitattributes", ".lfsconfig", ".github/workflows",
];

/** The names protected at any depth, not only at the workspace root: existing copies below it are read-only. */
const nestedProtectedNames: readonly string[] = codexProtectedPaths.filter((name) => !name.includes("/"));

/**
 * The nested names a sandboxed command also cannot create directly (nestedProtectedGlob): the ones a copy in a subfolder
 * changes something for the host through. A nested `.git` is a repository the host's git and VS Code open, with its
 * own config and hooks; git applies a nested `.gitattributes` to the files below it; direnv loads a nested `.envrc`;
 * VS Code, Claude Code and Codex read `.vscode`, `.claude`, `.codex` and `.agents` when started in that subfolder.
 * The others are read only at a project's root (`.lfsconfig`, `.husky`, `.idea`, `.devcontainer`, `.mcp.json`,
 * `.multicode`), and packages often ship them, so a glob would refuse offline installs and archive extraction.
 */
const nestedGlobbedNames: readonly string[] = [".git", ".codex", ".agents", ".claude", ".vscode", ".envrc", ".gitattributes"];

/**
 * The `:project_roots` glob that keeps a sandboxed command from creating a
 * protected name in a subfolder. Codex accepts globs only as `none`, and a
 * glob that names a path denies that path alone, not what is inside it: so
 * a new `sub/.git` cannot be made (by mkdir, rename or symlink), while an
 * existing one would become unreadable to commands (git then refuses the
 * repository, and `git status` at the root fails), and an exact `read` entry
 * does not win over the glob. So a name with copies below the root at launch
 * gets nestedExceptGlobs instead. A folder moved in whole can still bring
 * one, since only the rename's own paths are checked; the Codex adapter
 * looks for those after each command.
 */
const nestedProtectedGlob = (name: string) => `*/**/${name}`;

/** The characters a folder holding an existing copy may have for nestedExceptGlobs to spell it without escaping. */
const exceptableFolder = /^[a-z0-9 ._/-]+$/;

/**
 * A glob class (after `[!`) that leaves out `next`, or undefined when Seatbelt can't read it. Codex turns globs into
 * Seatbelt regexes on macOS, which match regardless of case, and Seatbelt gets a negated class wrong when two members
 * are neighbouring characters (`[!ab]` and `[!aB]` match everything, so they would hide the existing copies too):
 * so letters go in both cases, and neighbours as a range (`[!A-Ba-b]`). A `-` reads as itself only first and
 * before single characters, and nothing can put it beside `.`.
 */
function negatedClass(next: ReadonlySet<string>): string | undefined {
  const codes = new Set<number>();
  for (const character of next) {
    codes.add(character.charCodeAt(0));
    if (/[a-z]/.test(character)) codes.add(character.toUpperCase().charCodeAt(0));
  }
  const hyphen = codes.delete(0x2d);
  const sorted = [...codes].sort((a, b) => a - b);
  const items: string[] = [];
  for (let start = 0; start < sorted.length;) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1] === (sorted[end] as number) + 1) end += 1;
    const first = String.fromCharCode(sorted[start] as number);
    items.push(end === start ? first : `${first}-${String.fromCharCode(sorted[end] as number)}`);
    start = end + 1;
  }
  if (!hyphen) return items.join("");
  if (codes.has(0x2e) || items.some((item) => item.length > 1)) return undefined;
  return `-${items.join("")}`;
}

/**
 * Seatbelt can't read a string in a policy longer than about this (measured with Codex 0.177), and Codex makes each
 * glob a regex string that starts with the project root.
 */
const seatbeltStringLimit = 1024;

/**
 * At most how many globs nestedExceptGlobs makes for one name. Each is a regex near seatbeltStringLimit, which adds
 * tens of milliseconds to every command (16 cover about 80 nested repositories); past that, a name is left to the
 * Codex adapter's look after each command, as one moved in is.
 */
const maxExceptGlobs = 16;

/** At most how long Codex's Seatbelt regex for `glob` is: each character escaped, `?` as `[^/]`, `*` as `[^/]*`. */
const codexGlobRegexLength = (glob: string) => [...glob].reduce((total, character) => total + (character === "?" ? 4 : character === "*" ? 5 : 2), 0);

/**
 * The `:project_roots` globs that deny `name` in every subfolder but `parents`, the workspace-relative folders
 * (`/`-separated) that held one at launch, so those stay readable while new copies elsewhere still cannot be made.
 * A trie of the parents: below each prefix, a folder that is the prefix itself, or that leaves it with a character
 * no parent goes on with, is denied. Only for macOS, where it was checked against Codex: its globs match there
 * regardless of case, so the parents are compared in lower case. Each glob is a `{a,b}` list as long as `budget`
 * (codexGlobRegexLength) allows: Codex makes every glob a Seatbelt regex of its own, or, without wildcards, an exact
 * path under each readable root, and a few hundred of either add seconds to every command; the class in `[.]git`
 * keeps the first kind a regex. Undefined when a parent can't be spelled (exceptableFolder, negatedClass), is too
 * long for `budget`, or there are too many (maxExceptGlobs).
 */
export function nestedExceptGlobs(name: string, parents: readonly string[], budget: number): string[] | undefined {
  const folders = [...new Set(parents.map((parent) => parent.toLowerCase()))];
  if (!folders.length || folders.some((folder) => !exceptableFolder.test(folder) || folder.startsWith("/") || folder.endsWith("/") || folder.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))) return undefined;
  /** Folders that are a prefix of a parent but not one. */
  const exact: string[] = [];
  /** What a folder starts with when it leaves every parent's path, each followed by `*` and the rest of the path. */
  const leaving: string[] = [];
  const visit = (prefix: string, below: string[]): boolean => {
    const next = new Set(below.flatMap((folder) => folder.length > prefix.length ? [folder.charAt(prefix.length)] : []));
    if (prefix && !below.includes(prefix) && !prefix.endsWith("/")) exact.push(prefix);
    if (!next.size) {
      // `?` is any character but `/`.
      leaving.push(`${prefix}?`, `${prefix}/`);
      return true;
    }
    const excluded = negatedClass(next);
    if (excluded === undefined) return false;
    leaving.push(`${prefix}[!${excluded}]`);
    return [...next].every((character) => visit(prefix + character, below.filter((folder) => folder.startsWith(prefix + character))));
  };
  if (!visit("", folders)) return undefined;
  const globs: string[] = [];
  const lists = (items: string[], suffix: string): boolean => {
    let chunk: string[] = [];
    const glob = (list: string[]) => `${list.length === 1 ? list[0] as string : `{${list.join(",")}}`}${suffix}`;
    for (const item of items) {
      if (codexGlobRegexLength(glob([item])) > budget) return false;
      if (chunk.length && codexGlobRegexLength(glob([...chunk, item])) > budget) {
        globs.push(glob(chunk));
        chunk = [];
      }
      chunk.push(item);
    }
    if (chunk.length) globs.push(glob(chunk));
    return true;
  };
  return lists(exact, `/[${name.charAt(0)}]${name.slice(1)}`) && lists(leaving, `*/**/${name}`) && globs.length <= maxExceptGlobs ? globs : undefined;
}

/**
 * Credential-like names that are never templates, denied under every project
 * root. Codex cannot carve an exact file out of a glob deny, so `.env.*` is
 * not here: it would take `.env.example` with it.
 */
const codexSensitiveGlobs: readonly string[] = [
  "**/.env", "**/.env.local", "**/.env.*.local", "**/.env.production", "**/.env.prod", "**/.env.development", "**/.env.dev", "**/.env.staging", "**/.env.test",
  "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/id_rsa", "**/id_dsa", "**/id_ecdsa", "**/id_ed25519",
];

const globbedNames = new Set([".env", ".env.local", ".env.production", ".env.prod", ".env.development", ".env.dev", ".env.staging", ".env.test", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);

/** Whether one of codexSensitiveGlobs already denies a file of this name (globs match case-sensitively). */
function coveredBySensitiveGlob(name: string): boolean {
  return globbedNames.has(name) || /^\.env\..+\.local$/.test(name) || /\.(pem|key|p12|pfx)$/.test(name);
}

/** A TOML basic string: quotes, backslashes and control characters escaped; other Unicode kept. */
export function tomlString(value: string): string {
  let quoted = "\"";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === "\"") quoted += "\\\"";
    else if (character === "\\") quoted += "\\\\";
    else if (character === "\n") quoted += "\\n";
    else if (character === "\t") quoted += "\\t";
    else if (character === "\r") quoted += "\\r";
    else if (code < 0x20 || code === 0x7f) quoted += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    else quoted += character;
  }
  return `${quoted}"`;
}

export type CodexFilesystemAccess = "none" | "read";

interface CodexRoomProfileInput {
  /** The room's approval mode. `ask` and `plan` extend `:read-only`; anything else `:workspace`. */
  mode?: string | undefined;
  policy: AgentPolicy;
  /** More absolute paths commands may never read, such as `$CODEX_HOME/auth.json`. */
  denied?: readonly string[];
  /** Absolute credential-like files found in the workspace (scanWorkspaceSensitivePaths). */
  sensitiveFiles?: readonly string[];
  /** Absolute nested protected directories and files found in the workspace. */
  nestedProtected?: readonly string[];
}

export interface CodexRoomProfile {
  id: string;
  extends: string;
  /** Absolute path entries, in flag order. */
  filesystem: Array<[path: string, access: CodexFilesystemAccess]>;
  /** `:project_roots` globs, all `none`. */
  globs: string[];
  /** Protected names a command cannot create in a subfolder, through the profile's globs (from nestedGlobbedNames). */
  nestedGuarded: string[];
  /**
   * Protected names that already exist below the workspace root where the
   * profile can't except them from a glob (nestedExceptGlobs), so it has none
   * for them: commands cannot change the existing ones, but could create
   * another copy elsewhere.
   */
  nestedUnguarded: string[];
  /** `-c` overrides for `codex app-server`; they touch only that process, never config.toml. */
  flags: string[];
}

async function realAndConfigured(target: string): Promise<string[]> {
  const configured = path.resolve(target);
  const real = await resolveRealTarget(configured).catch(() => configured);
  return real === configured ? [configured] : [real, configured];
}

/**
 * MultiCode's Codex permission profile for one room: reads of MultiCode's
 * data, host-control paths, credential stores and credential-like workspace
 * files are denied, and protected workspace paths are read-only, all by
 * absolute path so a write root such as /tmp cannot override them. A path
 * that contains the workspace is never denied, or the workspace would go too.
 * Protected names that do not exist below the root yet cannot be created
 * there directly (nestedProtectedGlob).
 */
export async function codexRoomProfile(input: CodexRoomProfileInput): Promise<CodexRoomProfile> {
  const { policy } = input;
  const workspace = policy.workspace;
  const entries = new Map<string, CodexFilesystemAccess>();
  const add = (target: string, access: CodexFilesystemAccess) => {
    if (access === "none" && policy.isWithin(target, workspace)) return;
    if (entries.get(target) === "none") return;
    entries.set(target, access);
  };
  const denied = [...policy.hostControlPaths(), ...policy.credentialPaths(), ...(input.denied ?? [])];
  for (const target of denied) for (const resolved of await realAndConfigured(target)) add(resolved, "none");
  for (const file of input.sensitiveFiles ?? []) {
    if (!coveredBySensitiveGlob(path.basename(file))) add(path.resolve(workspace, file), "none");
  }
  const protectedPaths = [
    ...codexProtectedPaths.map((name) => path.join(workspace, ...name.split("/"))),
    ...policy.gitDirectoryPaths(),
    ...policy.extraProtectedFiles().map((file) => path.resolve(workspace, file)),
    ...(input.nestedProtected ?? []).map((file) => path.resolve(workspace, file)),
  ];
  for (const target of protectedPaths) for (const resolved of await realAndConfigured(target)) add(resolved, "read");

  const id = codexRoomProfileId;
  const parent = input.mode === "ask" || input.mode === "plan" ? ":read-only" : ":workspace";
  const filesystem = [...entries];
  const nestedGuarded: string[] = [];
  const nestedUnguarded: string[] = [];
  // The regex Codex makes of a glob starts with `^`, the project root and `/`, and ends with `$`.
  const exceptBudget = seatbeltStringLimit - codexGlobRegexLength(workspace) - 8;
  const globs = [...codexSensitiveGlobs];
  for (const name of nestedGlobbedNames) {
    const parents = (input.nestedProtected ?? []).filter((file) => normalizePolicySegment(path.basename(file)) === name)
      .map((file) => path.relative(workspace, path.dirname(path.resolve(workspace, file))).split(path.sep).join("/"));
    const except = !parents.length ? [nestedProtectedGlob(name)] : policy.platform === "darwin" ? nestedExceptGlobs(name, parents, exceptBudget) : undefined;
    if (except) {
      nestedGuarded.push(name);
      globs.push(...except);
    } else {
      nestedUnguarded.push(name);
    }
  }
  const table = [
    ...filesystem.map(([target, access]) => `${tomlString(target)} = ${tomlString(access)}`),
    `${tomlString(":project_roots")} = { ${globs.map((glob) => `${tomlString(glob)} = "none"`).join(", ")} }`,
  ].join(", ");
  return {
    id,
    extends: parent,
    filesystem,
    globs,
    nestedGuarded,
    nestedUnguarded,
    flags: [
      "-c", `default_permissions=${tomlString(id)}`,
      "-c", `permissions.${id}.extends=${tomlString(parent)}`,
      "-c", `permissions.${id}.filesystem={ ${table} }`,
    ],
  };
}

interface WorkspaceSensitiveScan {
  /** Absolute credential-like files and directories (templates excluded). */
  sensitiveFiles: string[];
  /** Absolute protected directories and files below the workspace root, such as a nested `.git` or `.vscode`. */
  nestedProtected: string[];
  /**
   * Absolute protected names directly inside a credential-like folder (`.env.backup/.git`). The Codex profile
   * denies that folder whole, so these are not for codexRoomProfile: only for comparing later walks with.
   */
  nestedInSensitive: string[];
  /**
   * Absolute folders, the root included, that git takes for a repository's own directory though they are not named
   * `.git` (isGitDirectory), such as one `git init --bare` made. With `core.worktree` set in its config such a
   * folder is a working repository too, which VS Code's Git extension opens as it does a nested `.git`.
   */
  gitDirectories: string[];
  /** True when the walk stopped at a cap, so some files may be missing. */
  truncated: boolean;
}

export interface WorkspaceScanLimits {
  maxEntries?: number;
  timeMs?: number;
  maxResults?: number;
  now?: () => number;
}

/** Directories the walk does not descend into; for the ones other than `.git` it still lists their own entries, as it does for credential-like names. */
const unscannedDirectories = new Set([".git", "node_modules", "dist"]);

/**
 * Whether a folder holding these entries (lower-cased) is a git directory as git's is_git_directory decides it: a
 * `HEAD` beside `objects` and `refs`, or beside a `commondir` file naming where those are, as a linked worktree's
 * has. Lower-cased because a case-insensitive volume opens `head` as `HEAD`; types are not checked, since git only
 * asks whether it can open each one.
 */
const isGitDirectory = (entries: ReadonlySet<string>) => entries.has("head") && (entries.has("commondir") || (entries.has("objects") && entries.has("refs")));

/**
 * A bounded walk of the workspace for credential-like files, nested
 * protected paths and folders git takes for a repository. A filesystem walk, not `git ls-files`, which collapses
 * ignored directories and so misses `config/.env.production` inside one.
 * Symlinks are reported by name and never followed. Stops at 50k entries,
 * 2 s or 512 results, and says so.
 */
export async function scanWorkspaceSensitivePaths(workspace: string, limits: WorkspaceScanLimits = {}): Promise<WorkspaceSensitiveScan> {
  const maxEntries = limits.maxEntries ?? 50_000;
  const maxResults = limits.maxResults ?? 512;
  const now = limits.now ?? Date.now;
  const deadline = now() + (limits.timeMs ?? 2_000);
  const root = await realpath(workspace);
  const sensitiveFiles: string[] = [];
  const nestedProtected: string[] = [];
  const nestedInSensitive: string[] = [];
  const gitDirectories: string[] = [];
  const queue: string[] = [root];
  /** Unscanned directories, whose entries are only checked for nested protected names, such as a worktree's `dist/.git`. */
  const shallow = new Set<string>();
  /** The unscanned directories with credential-like names. */
  const sensitiveDirectories = new Set<string>();
  let seen = 0;
  let truncated = false;
  const full = () => sensitiveFiles.length + nestedProtected.length + nestedInSensitive.length + gitDirectories.length >= maxResults;
  while (queue.length && !truncated) {
    if (now() > deadline) { truncated = true; break; }
    const directory = queue.shift() as string;
    let children: Dirent[];
    try { children = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    if (isGitDirectory(new Set(children.map((child) => child.name.toLowerCase())))) gitDirectories.push(directory);
    for (const child of children) {
      seen += 1;
      if (seen > maxEntries || full()) { truncated = true; break; }
      const name = child.name;
      const absolute = path.join(directory, name);
      const nested = directory !== root;
      if (nested && nestedProtectedNames.includes(normalizePolicySegment(name))) (sensitiveDirectories.has(directory) ? nestedInSensitive : nestedProtected).push(absolute);
      if (shallow.has(directory)) continue;
      if (isSensitiveWorkspacePath(name)) {
        sensitiveFiles.push(absolute);
        // A folder named like a credential (`.env.backup/`) can still hold a moved-in `.git`.
        if (child.isDirectory()) { shallow.add(absolute); sensitiveDirectories.add(absolute); queue.push(absolute); }
        continue;
      }
      if (!child.isDirectory() || name.toLowerCase() === ".git") continue;
      if (unscannedDirectories.has(name.toLowerCase())) shallow.add(absolute);
      queue.push(absolute);
    }
  }
  return { sensitiveFiles, nestedProtected, nestedInSensitive, gitDirectories, truncated };
}
