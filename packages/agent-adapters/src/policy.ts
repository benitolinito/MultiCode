import { type FileHandle, lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type AgentPolicySummary,
  type AgentProvider,
  type PolicyVerdict,
  agentInstructionFiles,
  foldPolicyCase,
  isGitMetadataPath,
  isGitSecretFile,
  isSensitiveReadPath,
  isSensitiveWorkspacePath,
  normalizePolicyPath,
  normalizePolicySegment,
  protectedWorkspaceRule,
  protectedWorkspaceRules,
  sensitiveSearchGlobs,
} from "@multicode/protocol";

export type { AgentPolicySummary, PolicyRule, PolicyVerdict } from "@multicode/protocol";
export { maxSandboxAllowedDomains, parseSandboxDomain, parseSandboxDomains, sandboxDomainWarnings } from "./sandbox-domains.js";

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
  /** The absolute paths of the config files git reads for the repository. Reading one asks, as reading `.git/config` does. */
  gitConfigFiles?: string[];
  /**
   * Whether a workspace-relative file is exactly what the repository has committed, so everyone in the room has it
   * already. An ordinary tracked `.npmrc` or `.envrc` is then read without asking, and one the host added a token to
   * asks. Without it, every such file asks.
   */
  isCommittedFile?: (file: string) => Promise<boolean>;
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

export type PolicyOperation = "read" | "write" | "search" | "list";

export interface PolicyAccess {
  operation: PolicyOperation;
  /** Absolute, or relative to `cwd`. A leading `~` is the home directory. */
  path: string;
  /** Where the agent would resolve a relative path: the directory it is in. The workspace by default. */
  cwd?: string | undefined;
}

/**
 * Credential stores under the home directory that agents may never use: the
 * Codex profile's read denies, Claude's sandbox denyRead and evaluateCommand's
 * host-control check all come from this list, and the README names each one.
 * `.npmrc` is here although npm reads it at startup: npm still runs when it is
 * unreadable, and it can hold registry publish tokens. Only an install from a
 * private registry that needs those tokens fails in the sandbox. Claude Code's
 * and Codex's own settings can hold an API key or the tokens of MCP servers,
 * `.claude/backups` holds copies of `.claude.json`, and Codex keeps its logins
 * to MCP servers in `.codex/.credentials.json`. The agents read them outside
 * the sandbox. presentCredentialPaths adds more, for files that are there.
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
  ".codex/config.toml",
  ".codex/.credentials.json",
  ".claude/.credentials.json",
  ".claude/settings.json",
  ".claude/backups",
  ".claude.json",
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
  CODEX_HOME: ["auth.json", "config.toml", ".credentials.json"],
  CLAUDE_CONFIG_DIR: [".credentials.json", ".claude.json", "settings.json", "backups"],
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

/**
 * More credential files, of those that are there: Codex's named profiles (`<name>.config.toml`), which hold what its
 * `config.toml` can, the copies older versions of Claude Code left of `.claude.json`, and Yarn's settings when they
 * hold a token, since Yarn doesn't run at all where it can't read them.
 */
async function presentCredentialPaths(home: string, environment: NodeJS.ProcessEnv): Promise<string[]> {
  const moved = (variable: string) => { const folder = environment[variable]?.trim(); return folder && path.isAbsolute(folder) ? [folder] : []; };
  const named = async (folder: string, name: RegExp) => (await readdir(folder).catch(() => [])).filter((entry) => name.test(entry)).map((entry) => path.join(folder, entry));
  const yarn = path.join(home, ".yarnrc.yml");
  const yarnToken = await readFile(yarn, "utf8").then((settings) => /npmAuth(?:Token|Ident)/.test(settings), () => false);
  return [
    ...await Promise.all([
      ...[path.join(home, ".codex"), ...moved("CODEX_HOME")].map((folder) => named(folder, /\.config\.toml$/i)),
      ...[home, ...moved("CLAUDE_CONFIG_DIR")].map((folder) => named(folder, /^\.claude\.json\.backup/i)),
    ]),
    yarnToken ? [yarn] : [],
  ].flat();
}

/** Whether a `path.relative` result leaves its base; a name like `..foo` does not. */
const escapes = (relative: string): boolean =>
  relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

/** As many links as the kernel follows before ELOOP. */
export const maximumSymlinkHops = 40;
const tooManyLinks = () => Object.assign(new Error("it goes through too many links"), { code: "ELOOP" });

/**
 * Whether a path names another machine or a device to Windows: a UNC path (`\\\\server\\share`, with either slash) or a
 * `\\\\?\\` or `\\\\.\\` one. Windows signs in to a server with the host's account as soon as such a path is touched, so one
 * that an agent chose must be refused by its text, before any file-system call.
 */
export const isNetworkPath = (file: string, platform: NodeJS.Platform = process.platform): boolean => platform === "win32" && /^[\\/]{2}/.test(file);

/** Throws, on Windows, when `target` or a link on the way to it is on another machine than `trusted` (see isNetworkPath). Follows links one at a time, so none is opened to find out. */
async function refuseNetworkTarget(target: string, trusted: string | undefined, hops = 0): Promise<void> {
  if (process.platform !== "win32") return;
  const { root } = path.win32.parse(path.win32.resolve(target));
  if (isNetworkPath(root) && (trusted === undefined || root.toLowerCase() !== path.win32.parse(path.win32.resolve(trusted)).root.toLowerCase())) throw new Error("it leads to another machine");
  const parts = path.win32.resolve(target).slice(root.length).split("\\").filter(Boolean);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.win32.join(current, part);
    let entry: Awaited<ReturnType<typeof lstat>>;
    try { entry = await lstat(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return;
      throw error;
    }
    if (!entry.isSymbolicLink()) continue;
    if (hops >= maximumSymlinkHops) throw tooManyLinks();
    const destination = path.win32.resolve(path.win32.dirname(current), await readlink(current));
    return refuseNetworkTarget(path.win32.join(destination, ...parts.slice(index + 1)), trusted, hops + 1);
  }
}

/**
 * Where an access to `target` lands: the real path of its nearest existing
 * ancestor with the missing part of the path appended. A dangling symlink is
 * followed to where a write through it would land, so a link to a missing
 * file outside the workspace still escapes.
 *
 * On Windows a path on another machine, or one that a link leads to, is
 * refused before it is touched, unless it is on the network share that
 * `trusted` is on: a folder of the host's own choosing, such as the workspace.
 */
export async function resolveRealTarget(target: string, options: { trusted?: string } = {}): Promise<string> {
  await refuseNetworkTarget(target, options.trusted);
  return realTarget(target, 0);
}

async function realTarget(target: string, hops: number): Promise<string> {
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
      if (!entry.isSymbolicLink()) throw error;
      // realpath itself can give a loop, or a long chain to nothing, another code.
      if (hops >= maximumSymlinkHops) throw tooManyLinks();
      const destination = path.resolve(await realpath(path.dirname(current)), await readlink(current));
      return realTarget(path.join(destination, ...missing), hops + 1);
    }
  }
}

/**
 * Whether `handle` is the file at `target`, a path already resolved and allowed. A sandboxed command can swap a folder on
 * the way for a link to one outside the workspace between the check and the open, and back again.
 */
export async function openedTarget(handle: FileHandle, target: string): Promise<boolean> {
  try {
    // Linux says which file is open, whatever has happened to the path since.
    if (process.platform === "linux" && await realpath(`/proc/self/fd/${handle.fd}`) !== target) return false;
    // macOS keeps an accent as it was written, and git may name the file with the other spelling of it.
    const [opened, named] = await Promise.all([handle.stat({ bigint: true }), stat(target, { bigint: true })]);
    return opened.dev === named.dev && opened.ino === named.ino && (await resolveRealTarget(target, { trusted: target })).normalize() === target.normalize();
  } catch { return false; }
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
  const real = await resolveRealTarget(configured, { trusted: configured }).catch(() => configured);
  const id = await identity(real);
  return { configured, real, ...(id ? { identity: id } : {}) };
}

/**
 * Whether git takes a folder with these entries (lower case) for a git directory, as its is_git_directory decides it: a
 * `HEAD` beside `objects` and `refs`, or beside a `commondir` file naming where those are, as a linked worktree's
 * has. Lower-cased because a case-insensitive volume opens `head` as `HEAD`; types are not checked, since git only
 * asks whether it can open each one.
 */
export const isGitDirectory = (entries: ReadonlySet<string>): boolean => entries.has("head") && (entries.has("commondir") || (entries.has("objects") && entries.has("refs")));

const verdict = (fields: Omit<PolicyVerdict, "sessionGrantable">): PolicyVerdict => ({ ...fields, sessionGrantable: false });

/** A program's own environment variables, which a command names as code more often than as a file (`*.env`). */
const environmentInCode = /\b(?:process|import\.meta|Deno|Bun)\.env$/;

/** What makes a folder a git directory (isGitDirectory). */
const gitDirectoryParts = ["HEAD", "commondir", "objects", "refs"];

/** Git Bash, whose spelling of paths Claude Code's file tools take too on Windows, writes C:\ as /c/. */
const fromGitBash = (file: string, platform: NodeJS.Platform): string => platform === "win32" ? file.replace(/^\/([A-Za-z])(?=\/|$)/, "$1:/") : file;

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
const gitSearchWhy = "A search in a git directory can reach its config, which can hold secrets.";
const instructionsTargetWhy = "The agent instructions in this workspace are read from this file.";

/**
 * MultiCode's provider-neutral agent policy for one workspace: which file
 * accesses are refused, which need a room decision, and which are fine.
 * Pure name rules come from `@multicode/protocol`; this class adds file
 * identity, symlinks and the host's own paths.
 */
export class AgentPolicy {
  /** Where protected names that are links lead in the workspace, normalized, and why that place is protected. */
  private readonly linkTargets: Array<{ segments: readonly string[]; why: string }> = [];
  /** The parts of a git directory that agents have asked to write: one allowed may not be on disk yet when the next is judged. */
  private readonly gitPartsWritten = new Set<string>();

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
    private readonly gitConfigFiles: readonly Anchor[],
    private readonly isCommittedFile: (file: string) => Promise<boolean>,
  ) {}

  static async create(options: AgentPolicyOptions & { workspace: string }): Promise<AgentPolicy> {
    const platform = options.platform ?? process.platform;
    const home = path.resolve(options.home ?? homedir());
    const workspace = await realpath(options.workspace);
    const environment = options.environment ?? process.env;
    const dataDirectory = options.dataDirectory ?? path.join(home, ".multicode");
    const [hostControl, credentials, gitDirectories] = await Promise.all([
      Promise.all([dataDirectory, ...(options.hostControlPaths ?? [])].filter(Boolean).map(anchor)),
      Promise.all([
        ...credentialPathNames.map((name) => path.join(home, name)),
        ...relocatedCredentialPaths(environment, platform, home),
        ...await presentCredentialPaths(home, environment),
      ].map(anchor)),
      Promise.all([path.join(workspace, ".git"), ...(options.gitDirectories ?? [])].map(anchor)),
    ]);
    const sources = (options.extraProtected ?? []).filter((file) => normalizePolicyPath(file, platform).length > 0);
    const extraProtected = sources.map((file) => normalizePolicyPath(file, platform));
    const configFiles = await Promise.all((options.gitConfigFiles ?? []).map((file) => anchor(path.resolve(workspace, file))));
    const policy = new AgentPolicy(workspace, platform, home, hostControl, credentials, gitDirectories, extraProtected, sources, configFiles, options.isCommittedFile ?? (async () => false));
    await policy.protectLinks([...await protectedRootPaths(workspace, platform), ...sources.map((file) => path.resolve(workspace, file))]);
    return policy;
  }

  /**
   * Protects what each of `files` (absolute) leads to when it is a protected name that is a link, or is below one: the
   * place in the workspace, and everything in it, is changed through either name. The root's own names are done by
   * create(); a scan of the workspace finds the ones in subfolders.
   */
  async protectLinks(files: readonly string[]): Promise<void> {
    await Promise.all(files.map(async (file) => {
      const name = this.workspaceRelative(file);
      const real = await resolveRealTarget(file, { trusted: this.workspace }).catch(() => undefined);
      const target = real === undefined ? undefined : this.workspaceRelative(real);
      if (!name || !target || target === name) return;
      const segments = normalizePolicyPath(target, this.platform);
      const why = agentInstructionFiles.includes(path.basename(name)) ? instructionsTargetWhy : this.protectedWhy(name);
      if (why && this.protectedWhy(target) === undefined) this.linkTargets.push({ segments, why });
    }));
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

  private expand(file: string, base: string = this.workspace): string {
    if (file === "~" || file.startsWith("~/") || (this.platform === "win32" && file.startsWith("~\\"))) return path.join(this.home, file.slice(1));
    return path.resolve(base, file);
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
    return protectedWorkspaceRule(relative, this.platform)?.why ?? (this.isExtraProtected(relative) ? extraProtectedWhy : undefined)
      ?? this.linkTargetWhy(relative);
  }

  private linkTargetWhy(relative: string): string | undefined {
    if (!this.linkTargets.length) return undefined;
    const file = normalizePolicyPath(relative, this.platform);
    return this.linkTargets.find(({ segments }) => segments.every((segment, index) => file[index] === segment))?.why;
  }

  /**
   * Whether writing `target`, a real path in the workspace, changes a folder git takes for a repository, or makes a
   * folder one: such a folder needs no `.git` name, and its config runs programs all the same.
   */
  private async writesGitDirectory(target: string): Promise<boolean> {
    for (let entry = target, folder = path.dirname(entry); this.within(this.workspace, folder); entry = folder, folder = path.dirname(entry)) {
      const written = normalizePolicySegment(path.basename(entry), this.platform);
      const key = (name: string) => `${this.comparable(folder)}\0${name.toLowerCase()}`;
      if (gitDirectoryParts.some((name) => name.toLowerCase() === written)) this.gitPartsWritten.add(key(written));
      const found = await Promise.all(gitDirectoryParts.map(async (name) =>
        this.gitPartsWritten.has(key(name)) || await lstat(path.join(folder, name)).then(() => true, () => false) ? [name.toLowerCase()] : []));
      if (isGitDirectory(new Set(found.flat()))) return true;
      if (path.dirname(folder) === folder) break;
    }
    return false;
  }

  /** Whether `real` is a config file git reads for the repository, other than one that is only what is committed. */
  private async isGitConfigRead(real: string, relative: string, ancestors: ReadonlyArray<{ path: string; identity: string }>): Promise<boolean> {
    const own = ancestors.find((entry) => entry.path === real)?.identity;
    const isConfig = this.gitConfigFiles.some((file) => (own !== undefined && file.identity === own) || this.comparable(file.real) === this.comparable(real));
    return isConfig && (isGitMetadataPath(relative, this.platform) || !await this.isCommittedFile(relative).catch(() => false));
  }

  /** Whether a name asks before it is read; a tool's credential file (isCredentialPath) that is only the committed one doesn't. */
  private async isSensitiveRead(real: string, names: readonly string[]): Promise<boolean> {
    if (!names.some((name) => isSensitiveReadPath(name, this.platform))) return false;
    if (names.some((name) => isSensitiveWorkspacePath(name) || isGitMetadataPath(name, this.platform))) return true;
    return !await this.isCommittedFile(real).catch(() => false);
  }

  /**
   * What a search leaves out unless the room approves it: the files a read would ask about (sensitiveSearchGlobs), every
   * git directory, and the host-control paths, credential stores, git directories and git config files kept in the workspace. As globs for
   * ripgrep run in `cwd`, where the last one that matches a file wins, so they go after the search's own.
   */
  searchExclusions(cwd: string = this.workspace): string[] {
    const inside = [...this.hostControl, ...this.credentials, ...this.gitDirectories, ...this.gitConfigFiles].flatMap((entry) => [entry.real, entry.configured])
      .filter((target) => target !== this.workspace && this.within(this.workspace, target) && path.basename(target) !== ".git");
    // A pattern is matched against the path from `cwd`, and against the whole path for files outside it. Characters with a
    // meaning in a glob, and the spaces and commas filters are split at, match as any one character.
    const pattern = (relative: string) => relative.split(path.sep).join("/").replace(/[*?[\]{}\\,\s!]/g, "?");
    const anchored = [...new Set(inside)].flatMap((target) => {
      const fromCwd = path.relative(cwd, target);
      return [...(escapes(fromCwd) || !fromCwd ? [] : [`!/${pattern(fromCwd)}`]), `!**/${pattern(path.relative(this.workspace, target))}`];
    });
    return [...anchored, `!{${sensitiveSearchGlobs.join(",")}}`];
  }

  /**
   * The verdict for one file-tool access. In order: MultiCode's data, other
   * host-control paths and credential paths are refused; paths outside the
   * workspace are refused; writes to protected paths (including the git
   * directory by identity, and folders git would take for a repository) ask;
   * reads of credential-like files and git config, and searches in a git
   * directory, ask; everything else is allowed. A search of a folder is
   * allowed for the files a read wouldn't ask about: the caller must leave
   * the others out of it (searchExclusions).
   *
   * A path that a tool may read in more than one way (readings) is judged in each, and the strictest verdict wins.
   */
  async evaluate(access: PolicyAccess): Promise<PolicyVerdict> {
    const verdicts = await Promise.all(this.readings(access.path).map((file) => this.evaluatePath({ ...access, path: file })));
    return verdicts.find((entry) => entry.decision === "deny") ?? verdicts.find((entry) => entry.decision === "ask") ?? verdicts[0] as PolicyVerdict;
  }

  /**
   * The paths that a tool may open for `file`, as written first. Claude Code trims a tool's path, so ` /etc/passwd` names
   * the host's file and not one in the workspace; on Windows it takes `/c/x` for `C:\x`; and it may compose accents,
   * which on Linux makes another name of a decomposed one. The workspace's own path is as the host has it.
   */
  private readings(file: string): string[] {
    const trimmed = file.trim();
    const inside = path.isAbsolute(trimmed) ? this.workspaceRelative(path.resolve(trimmed)) : undefined;
    const composed = inside === undefined ? trimmed.normalize("NFC") : inside === inside.normalize("NFC") ? trimmed : path.join(this.workspace, inside.normalize("NFC"));
    return [...new Set([file, trimmed, fromGitBash(trimmed, this.platform), composed])];
  }

  /** The absolute paths that a tool working in `cwd` may open for `file`. */
  openedPaths(file: string, cwd: string = this.workspace): string[] {
    return this.readings(file).map((reading) => this.expand(reading, cwd));
  }

  private async evaluatePath(access: PolicyAccess): Promise<PolicyVerdict> {
    const requested = this.expand(access.path, access.cwd);
    // By its text alone: another machine must not be contacted to find out that it is refused.
    if (isNetworkPath(requested, this.platform) && !this.within(this.workspace, requested)) {
      return this.hostControlHit(requested, [], false)
        ? verdict({ decision: "deny", rule: "host-control", path: access.path, message: hostControlMessage, why: hostControlWhy })
        : verdict({ decision: "deny", rule: "outside-workspace", path: access.path, message: outsideMessage });
    }
    let real: string;
    try { real = await resolveRealTarget(requested, { trusted: this.workspace }); }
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
    if (access.operation === "write") {
      const protectedWhy = names.map((name) => this.protectedWhy(name)).find(Boolean)
        ?? (gitHit.length > 0 || await this.writesGitDirectory(real) ? gitDirectoryWhy : undefined);
      if (protectedWhy) return verdict({ decision: "ask", rule: "protected-write", path: access.path, why: protectedWhy });
    }
    if (access.operation === "read" || access.operation === "search") {
      if (gitHit.some((inner) => isGitSecretFile(inner, this.platform)) || await this.isSensitiveRead(realRelative, names) || await this.isGitConfigRead(real, realRelative, ancestors)) {
        return verdict({ decision: "ask", rule: "sensitive-read", path: access.path, why: sensitiveReadWhy });
      }
    }
    if (access.operation === "search" && (gitHit.length > 0 || names.some((name) => isGitMetadataPath(name, this.platform)))) {
      return verdict({ decision: "ask", rule: "sensitive-read", path: access.path, why: gitSearchWhy });
    }
    return verdict({ decision: "allow", path: access.path });
  }

  /**
   * A lexical, best-effort check of a shell command: naming MultiCode's data,
   * a host-control path or a credential path is refused, naming a protected
   * or credential-like workspace path asks, and anything else is left to the
   * provider (`default`). A command can always hide a path from this check.
   * `cwd` is the directory it runs in, for its relative paths.
   */
  evaluateCommand(command: string, cwd: string = this.workspace): PolicyVerdict {
    let ask: PolicyVerdict | undefined;
    for (const raw of command.split(/[\s'"`<>;|&=()]+/)) {
      if (!raw) continue;
      for (const token of new Set([raw, raw.replace(/[*?[\]{}]/g, "")])) {
        if (!token) continue;
        const target = this.expandCommandToken(token, cwd);
        const relative = this.workspaceRelative(target);
        if (this.hostControlHit(target, [], relative !== undefined)) {
          return verdict({ decision: "deny", rule: "host-control", path: token, message: `command names a path in ${hostControlPlace}`, why: hostControlWhy, bestEffort: true });
        }
        if (ask) continue;
        const inGitDirectory = this.gitDirectories.some((directory) => this.within(directory.real, target) || this.within(directory.configured, target));
        // The name as written counts too: after `cd sub`, `../.env` is not where `cwd` puts it.
        const sensitive = !environmentInCode.test(token) && [relative ?? "", token].some((name) => name !== "" && isSensitiveReadPath(name, this.platform));
        const flagged = sensitive || (relative !== undefined && relative !== "" && this.protectedWhy(relative) !== undefined);
        if (flagged || inGitDirectory) {
          const why = (relative ? this.protectedWhy(relative) : undefined) ?? (inGitDirectory ? gitDirectoryWhy : sensitiveReadWhy);
          ask = verdict({ decision: "ask", rule: "protected-command", path: token, why, bestEffort: true });
        }
      }
    }
    return ask ?? verdict({ decision: "default", bestEffort: true });
  }

  private expandCommandToken(token: string, cwd: string): string {
    const expanded = expandHome(token, this.home);
    return path.resolve(cwd, fromGitBash(expanded, this.platform));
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
 * `codexCause`, why it is partial. `codexNestedUnblocked` names the protected
 * names Codex's sandbox can't keep sandboxed commands from creating in
 * subfolders on this host (CodexSandboxStatus.nestedUnblocked), which
 * Sandboxed mode then runs without asking.
 */
export function agentPolicySummary(provider: AgentProvider, mode: string | undefined, enforcement: "full" | "partial" = "full", extraWarnings: readonly string[] = [], claudeShell: ClaudeShell = "unsandboxed", codexCause?: CodexSandboxCause, codexNestedUnblocked: readonly string[] = []): AgentPolicySummary {
  if (provider === "codex") {
    const partial = enforcement === "partial";
    const partialWarning = codexCause ? codexPartialWarnings[codexCause] : `${readsHostFiles}; Codex runs without MultiCode's read sandbox`;
    const warnings = [...(partial ? [partialWarning] : []), ...extraWarnings];
    if (mode === "ask" || mode === "auto-edit" || mode === "plan") return codexModeSummary(mode, enforcement, warnings);
    // Partial enforcement already says that commands can change protected paths.
    const unblocked = partial ? [] : codexNestedUnblocked;
    return {
      version: 1,
      enforcement,
      withoutApproval: partial
        ? [
            "File edits inside the workspace, including tool settings such as .vscode and .claude",
            "Commands inside the sandbox: no network; they can read any file this user can, including MultiCode's room secrets",
          ]
        : [
            workspaceEdits,
            "Commands inside the sandbox: no network; can read files outside the workspace except credentials and room secrets",
            ...(unblocked.length ? [`Sandboxed commands creating new ${unblocked.join(", ")} in subfolders (Codex's sandbox can't block that on this host)`] : []),
          ],
      alwaysAsks: partial ? [outsideSandbox] : [outsideSandbox, protectedEdits(codexProtectedPaths, unblocked, codexProtectedIfPresent)],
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
    withoutApproval: autoEdit ? [reading, workspaceEdits] : mode === "plan" ? [reading, "Writing, reading and changing this conversation's plan file in Claude Code's plans folder (the room sees the plan when it is asked to approve it)"] : [reading],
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
      protectedEdits(protectedNames),
      "Reading credential-like files, and searching a git directory",
    ],
    neverAllowed: [mode === "plan" ? "File tools outside the workspace, except on this conversation's plan file" : "File tools outside the workspace", "File tools on MultiCode's room secrets", "Reaching the host's other Claude sessions, scheduling later runs or using the host's Claude account", ...(sandboxed ? ["Sandboxed commands reading MultiCode's room secrets or the host's credentials", domains ? `Sandboxed commands reaching domains other than ${domains}` : "Sandboxed commands reaching the network"] : [])],
    ...(extraWarnings.length ? { warnings: [...extraWarnings] } : {}),
  };
}

/**
 * Codex under ask, auto-edit or plan: its `untrusted` approval policy asks
 * before everything but the read-only commands it treats as known-safe
 * (Codex 0.157 asks for those too). A command the room approves runs in
 * Codex's sandbox first unless Codex asked to skip it, and again outside the
 * sandbox, as the host user, when the sandbox blocks it (Codex 0.179 asks
 * again for that; the adapter answers as the room did). Plan declines every
 * change and command that asks, so nothing is left to approve.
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
    alwaysAsks: mode === "plan" ? [] : [mode === "ask" ? "File edits" : protectedEdits(codexProtectedPaths, [], codexProtectedIfPresent), "Other commands (approved ones can run as the host user without a sandbox: Codex tries most in its sandbox first, and runs one the sandbox blocks again outside it)"],
    neverAllowed: [...(mode === "plan" ? ["File edits (plan mode is read-only)", "Commands other than known-safe reads"] : []), ...secrets],
    ...(warnings.length ? { warnings: [...warnings] } : {}),
  };
}

/**
 * The protected paths: what Claude's hook asks about, or `names`, what the Codex profile keeps sandboxed commands from
 * changing, with those it protects only when they exist, less new copies of `unblocked` in subfolders, which those can make.
 */
const protectedEdits = (names: readonly string[], unblocked: readonly string[] = [], ifPresent: readonly string[] = []) =>
  `Edits to ${names.join(", ")}${ifPresent.length ? ` and an existing ${ifPresent.slice(0, -1).join(", ")} or ${ifPresent.at(-1)}` : ""}${unblocked.length ? ` (but not new ${unblocked.join(", ")} that sandboxed commands make in subfolders)` : ""}`;

/** The rows of the README's policy table: each provider and mode a room can run. */
const readmePolicyRows: ReadonlyArray<{ label: string; provider: AgentProvider; mode?: string; enforcement?: "partial"; claudeShell?: ClaudeShell; nestedUnblocked?: true }> = [
  { label: "Claude, Ask before changes", provider: "claude", mode: "ask" },
  { label: "Claude, Ask before changes, with the shell sandbox (opt-in)", provider: "claude", mode: "ask", claudeShell: "sandboxed" },
  { label: "Claude, Ask before changes, with the shell sandbox allowing registry.npmjs.org (opt-in, an example allowlist)", provider: "claude", mode: "ask", claudeShell: { allowedDomains: ["registry.npmjs.org"] } },
  { label: "Claude, Auto-edit", provider: "claude", mode: "auto-edit" },
  { label: "Claude, Plan only", provider: "claude", mode: "plan" },
  { label: "Codex, Sandboxed (default)", provider: "codex", mode: "sandboxed" },
  { label: "Codex, Ask before changes", provider: "codex", mode: "ask" },
  { label: "Codex, Auto-edit", provider: "codex", mode: "auto-edit" },
  { label: "Codex, Plan only", provider: "codex", mode: "plan" },
  { label: "Codex, Sandboxed, on Linux", provider: "codex", mode: "sandboxed", nestedUnblocked: true },
  { label: "Codex, Sandboxed, without MultiCode's sandbox profile or with it unverified (older Codex, Windows)", provider: "codex", mode: "sandboxed", enforcement: "partial" },
];

/**
 * The "What the agent may do without approval" table in
 * docs/agents-and-approvals.md, generated from
 * agentPolicySummary so the documentation cannot drift from what hosts
 * publish; policy-docs.test.ts keeps the page in step with it.
 */
export function agentPolicyMarkdown(): string {
  const cell = (items: readonly string[]) => items.length ? items.join("; ").replace(/[|*]/g, "\\$&") : "Nothing";
  const rows = readmePolicyRows.map(({ label, provider, mode, enforcement, claudeShell, nestedUnblocked }) => {
    const summary = agentPolicySummary(provider, mode, enforcement, [], claudeShell, undefined, nestedUnblocked ? nestedGlobbedNames : []);
    return `| ${label} | ${cell(summary.withoutApproval)} | ${cell(summary.alwaysAsks)} | ${cell(summary.neverAllowed)} |`;
  });
  return ["| Room | Runs without approval | Asks the room first | Never allowed |", "|---|---|---|---|", ...rows].join("\n");
}

const protectedNames: readonly string[] = protectedWorkspaceRules.flatMap((rule) => rule.names);

/**
 * Names the Codex profile protects only where they exist, at the workspace root (`*` for any run of characters). On Linux
 * a missing one would get an empty placeholder for as long as Codex reads or runs something (linuxMountablePath), and
 * Codex reads an empty AGENTS.override.md in place of the repository's AGENTS.md; other tools take an empty file of these
 * names for a broken one, and a name with a `*` can't be made in advance.
 */
export const codexProtectedIfPresent: readonly string[] = [
  "CLAUDE.local.md", "AGENTS.override.md", "*.code-workspace",
  ".pre-commit-config.yaml", "*lefthook*.yml", "*lefthook*.yaml", "*lefthook*.toml", "*lefthook*.json*",
  ".yarnrc.yml", ".yarnrc",
  ".github/actions", ".gitlab-ci.yml", ".circleci", "azure-pipelines.yml", "bitbucket-pipelines.yml", "Jenkinsfile",
];

/** The absolute paths of the protected names that `workspace` holds at its root, as they are spelled there. */
async function protectedRootPaths(workspace: string, platform: NodeJS.Platform): Promise<string[]> {
  const entries = await readdir(workspace).catch(() => []);
  const below = await Promise.all(protectedNames.filter((name) => name.includes("/")).map(async (name) =>
    await lstat(path.join(workspace, name)).then(() => true, () => false) ? [name] : []));
  return [...entries.filter((name) => protectedWorkspaceRule(name, platform)), ...below.flat()].map((name) => path.join(workspace, name));
}

/** The absolute paths in `workspace` that codexProtectedIfPresent names. */
export async function presentProtectedPaths(workspace: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const always = new Set(codexProtectedPaths.map((name) => normalizePolicyPath(name, platform).join("/")));
  return (await protectedRootPaths(workspace, platform)).filter((file) => !always.has(normalizePolicyPath(path.relative(workspace, file), platform).join("/")));
}

/**
 * Workspace paths the Codex profile makes read-only, by absolute path: a
 * project-relative entry loses to the write grant `:workspace` gives /tmp.
 * The names Claude's hook asks about (protectedWorkspaceRules), but for codexProtectedIfPresent.
 */
export const codexProtectedPaths: readonly string[] = protectedNames.filter((name) => !codexProtectedIfPresent.includes(name));

/**
 * The names protected at any depth, not only at the workspace root: existing copies below it are read-only. Not the
 * instruction files: many repositories hold one in every package, and a profile entry each would outgrow a command
 * line. The approval screens ask about those (AgentPolicy.evaluate).
 */
export const nestedProtectedNames: readonly string[] = codexProtectedPaths.filter((name) => !name.includes("/") && !agentInstructionFiles.includes(name));

/**
 * Protected names that matter only at a project's root, and that packages often ship: a glob refusing them in
 * subfolders would break offline installs and archive extraction.
 */
const readAtRootOnly: ReadonlySet<string> = new Set([".lfsconfig", ".husky", ".idea", ".cursor", ".windsurf", ".devcontainer", ".devcontainer.json", ".mcp.json", ".multicode"]);

/**
 * The nested names a sandboxed command also cannot create directly (the Codex profile's nestedProtectedGlob): the
 * ones a copy in a subfolder changes something for the host through. A nested `.git` is a repository the host's git
 * and VS Code open, with its own config and hooks; git applies a nested `.gitattributes` to the files below it;
 * direnv loads a nested `.envrc`; VS Code, Claude Code and Codex read `.vscode`, `.claude`, `.codex` and `.agents`
 * when started in that subfolder. A name protocol adds later is globbed unless it is listed in readAtRootOnly.
 */
export const nestedGlobbedNames: readonly string[] = nestedProtectedNames.filter((name) => !readAtRootOnly.has(name));

