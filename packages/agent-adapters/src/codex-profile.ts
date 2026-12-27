import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { isCredentialPath, isSensitiveWorkspacePath, normalizePolicySegment } from "@multicode/protocol";
import { followedTarget } from "./codex-permissions.js";
import { isVirtualEnvironment, linkTargetsToLeave } from "./codex-hidden-links.js";
import { credentialLinkFoldersWarning, credentialLinksLeftWarning, profileCollapsedWarning, profileCredentialsLeftWarning, profileCredentialsWidenedWarning, profileReadOnlyWarning } from "./codex-sandbox.js";
import type { JsonObject } from "./json.js";
import { type AgentPolicy, codexProtectedPaths, nestedGlobbedNames, presentProtectedPaths } from "./policy.js";
import { compareVersions } from "./versions.js";

/** The id of the Codex permission profile MultiCode defines for a room. */
export const codexRoomProfileId = "multicode-room";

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
 * looks for those after each command. All of this is Seatbelt's, on macOS:
 * on Linux Codex can only hide paths that exist as a command starts
 * (linuxGlobScanDepth), so there the glob stops nothing, and the adapter's
 * self-test finds that and says so.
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
 * not here: it would take `.env.example` with it. On macOS Seatbelt matches
 * them as a command opens a path; on Linux see linuxGlobScanDepth.
 */
const codexSensitiveGlobs: readonly string[] = [
  "**/.env", "**/.env.local", "**/.env.*.local", "**/.env.production", "**/.env.prod", "**/.env.development", "**/.env.dev", "**/.env.staging", "**/.env.test",
  "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/id_rsa", "**/id_dsa", "**/id_ecdsa", "**/id_ed25519",
];

const globbedNames = new Set([".env", ".env.local", ".env.production", ".env.prod", ".env.development", ".env.dev", ".env.staging", ".env.test", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);

/** Every credential-like name in any case, templates such as `.env.example` included: for a workspace with more of them than the profile can list. */
const wideSensitiveGlobs: readonly string[] = [".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]
  .map((name) => `**/${name.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)}`);

/** Whether one of wideSensitiveGlobs denies a file of this name. */
const coveredByWideGlob = (name: string) => /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|dsa|ecdsa|ed25519))$/is.test(name);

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
  /** The ones directly inside a credential-like folder: only for a folder the profile doesn't hide whole. */
  nestedInSensitive?: readonly string[];
  /** Absolute folders in the workspace git takes for a repository's own directory, which `policy` has among its git directories. */
  repositories?: readonly string[];
  /** The temporary folders commands can write in, besides `/tmp`. */
  temporary?: readonly string[];
  /** Codex's environment, which says where the host's programs are. */
  environment?: NodeJS.ProcessEnv;
}

export interface CodexRoomProfile {
  id: string;
  extends: string;
  /** Absolute path entries, in order. */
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
  /**
   * `-c` overrides for `codex app-server`; they touch only that process, never config.toml. They define the profile with
   * nothing the walk of the workspace found, whose number and length anyone in the room can grow past what an argument
   * may hold: what Codex lists and MultiCode's self-test runs under.
   */
  flags: string[];
  /** The same with MultiCode's data directories alone, for a command line Windows would still refuse. */
  shortFlags: string[];
  /** The whole profile, as a thread's `config`: Codex puts it in place of what the flags say, on this thread and its sub-agents'. */
  threadConfig: JsonObject;
  /** The profile for a Codex that refuses `threadConfig`: nothing from the workspace, which is read-only instead. */
  readOnlyThreadConfig: JsonObject;
  /** What the profile had to treat more broadly, or leave out, because of what is in the workspace. */
  warnings: string[];
  /**
   * The globs of `flags` that apply in any folder a command runs in, as the self-test's throwaway one, not in the
   * workspace alone: none when its path has characters that keep a glob from being scoped to it, and none for
   * credential-like files when there are too many for globs.
   */
  scopedGlobs: { nested: boolean; credentials: boolean };
  /**
   * The paths the profile protects that now lead elsewhere than when it was made, because a link on the way, in a folder
   * commands can write in, was made, changed or removed. Always none but on Linux, where the profile names what such a
   * link leads to and not the link (entryPaths): the file the path names now isn't protected, and Codex refuses every
   * command while an entry goes through a link. Also the credential-like links that lead to a file or folder now, and
   * led to nothing, or to something else, then.
   */
  moved: () => Promise<string[]>;
  /** Whether commands can write above a path the profile names, but for the workspace and temporary folders themselves: whether `renamed` watches any folder. */
  holdsFolders: boolean;
  /**
   * The paths the profile names, of those it had at launch, that are under a folder no longer the one it was: renamed,
   * or replaced. For a Codex that lets a command do that (letsRenameHolders), after which the path is protected in name only.
   */
  renamed: () => Promise<string[]>;
}

/**
 * Whether this Codex lets a command rename a folder that holds a path its profile makes read-only or hides, and so reach
 * the path by another name: its bubblewrap sandbox did before 0.178, which mounts those folders in place. Its Seatbelt
 * policy on macOS refuses it (from 0.157 at least). `userAgent` is initialize's, such as `multicode/0.180.0 (…)`.
 */
export function letsRenameHolders(platform: string, userAgent: string | undefined): boolean {
  const version = /^[^/]*\/(\d+\.\d+\.\d+\S*)/.exec(userAgent ?? "")?.[1];
  return platform === "linux" && version !== undefined && compareVersions(version, "0.178.0") < 0;
}

/**
 * How much of what the walk found a profile lists. Codex passes the profile to its sandbox helper in arguments with
 * each command: one of at most 128 KiB on Linux, a command line of 32,767 characters on Windows, 1 MiB in all on macOS.
 * On Linux every path is also a mount, whose cost grows with their number: 256 add 4 seconds to a command, and from
 * about 430 on every command fails.
 */
const workspaceEntryLimits = (platform: string): { credentials: number; reads: number; bytes: number } =>
  platform === "linux" ? { credentials: 96, reads: 160, bytes: 64 * 1024 } : { credentials: 512, reads: 512, bytes: platform === "win32" ? 16 * 1024 : 128 * 1024 };

/** What an entry takes of a budget's bytes: its path as JSON writes it, and what Codex writes around it. */
const entryBytes = (target: string) => Buffer.byteLength(JSON.stringify(target)) + 64;
const listBytes = (targets: readonly string[]) => targets.reduce((total, target) => total + entryBytes(target), 0);

/** Codex reads a path with one of these as a glob, which it takes only as `none`; there is no way to escape them. */
const globCharacters = /[*?[\]]/;

/** A glob that matches `target`: each character with a meaning in a glob as `?`, any one character. */
const globSpelling = (target: string, platform: string) => target.replace(platform === "win32" ? /[*?[\]{}]/g : /[*?[\]{}\\]/g, "?");

/**
 * Whether no glob can be scoped to `workspace` as a project root, since Codex joins the two as they are: braces and a
 * backslash (other than Windows' separator) have a meaning in a glob too, though they don't make a path one (globCharacters).
 */
const scopesNoGlob = (workspace: string) => path.sep === "\\" ? /[*?[\]{}]/.test(workspace) : /[*?[\]{}\\]/.test(workspace);

/** At most how many folders the profile makes project roots of their own to name what is in them (codexTable): each repeats every name. */
const maxNamedRoots = 8;

/**
 * `targets` cut to the budget by naming a folder that holds several of them instead: each time the smallest folder that
 * is enough, or the one with the most. Undefined when only the workspace itself would do.
 */
function collapseTo(targets: readonly string[], workspace: string, limit: { count: number; bytes: number }): { targets: string[]; folders: string[] } | undefined {
  let left = [...new Set(targets)];
  const folders: string[] = [];
  while (left.length > limit.count || listBytes(left) > limit.bytes) {
    const held = new Map<string, { count: number; bytes: number }>();
    for (const target of left) {
      if (!target.startsWith(workspace + path.sep)) continue;
      for (let folder = path.dirname(target); folder !== workspace && folder !== path.dirname(folder); folder = path.dirname(folder)) {
        const entry = held.get(folder) ?? { count: 0, bytes: 0 };
        held.set(folder, { count: entry.count + 1, bytes: entry.bytes + entryBytes(target) });
      }
    }
    const bytes = listBytes(left);
    const enough = (folder: string, entry: { count: number; bytes: number }) => left.length - entry.count + 1 <= limit.count && bytes - entry.bytes + entryBytes(folder) <= limit.bytes;
    const useful = [...held].filter(([folder, entry]) => !globCharacters.test(folder) && (entry.count > 1 || entry.bytes > entryBytes(folder)));
    const [chosen] = useful.sort(([a, left], [b, right]) => {
      const fits = Number(enough(b, right)) - Number(enough(a, left));
      return fits || (enough(a, left) ? left.count - right.count : right.count - left.count) || b.length - a.length;
    });
    if (!chosen) return undefined;
    const [folder] = chosen;
    left = [...left.filter((target) => !target.startsWith(folder + path.sep)), folder];
    folders.push(folder);
  }
  return { targets: left, folders: folders.filter((folder) => left.includes(folder)) };
}

/** A profile's `filesystem` table and the folders it needs as project roots, or why a path has no place in one. */
function codexTable(entries: Iterable<readonly [string, CodexFilesystemAccess]>, globs: readonly string[], policy: AgentPolicy): { table: JsonObject; roots: string[]; unnamed: string[] } {
  const { workspace, platform } = policy;
  const table: JsonObject = platform === "linux" ? { glob_scan_max_depth: linuxGlobScanDepth } : {};
  const scoped: Record<string, CodexFilesystemAccess> = {};
  const roots = new Set<string>();
  const unnamed: string[] = [];
  for (const [target, access] of entries) {
    const relative = path.relative(workspace, target);
    const inside = policy.isWithin(workspace, target);
    if (!globCharacters.test(target)) {
      table[target] = access;
    } else if (inside && !globCharacters.test(relative)) {
      // Below a project root Codex takes a path as it is, whatever is in the root's own.
      scoped[relative.split(path.sep).join("/")] = access;
    } else if (access === "none") {
      const glob = globSpelling(target, platform);
      table[glob] = "none";
      table[`${glob}/**`] = "none";
    } else if (inside) {
      const folder = path.dirname(target);
      if (!globCharacters.test(path.basename(target)) && !globCharacters.test(workspace) && (roots.has(folder) || roots.size < maxNamedRoots)) {
        roots.add(folder);
        scoped[path.basename(target)] = "read";
      } else {
        unnamed.push(target);
      }
    }
    // Any other is outside the workspace, where commands can't write anyway.
  }
  // With one of globCharacters Codex denies the project root whole once a glob is scoped to it; with a brace or a
  // backslash the glob matches nothing there.
  const absolute = roots.size > 0 || scopesNoGlob(workspace);
  for (const glob of globs) {
    if (absolute) table[`${globSpelling(workspace, platform)}/${glob}`] = "none";
    else scoped[glob] = "none";
  }
  table[":project_roots"] = scoped;
  return { table, roots: [...roots], unnamed };
}

/** `value` as an inline TOML value. */
export function tomlValue(value: unknown): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value !== "object" || value === null) return String(value);
  return `{ ${Object.entries(value).map(([key, entry]) => `${/^[a-z_]+$/.test(key) ? key : tomlString(key)} = ${tomlValue(entry)}`).join(", ")} }`;
}

/**
 * The `glob_scan_max_depth` the profile gives Codex on Linux. Bubblewrap can only hide paths that exist, so there
 * Codex (0.157 through 0.180 at least) turns each `none` glob into the regular files that match it when a command
 * starts, by walking the project root: a file added while the command runs, or a folder (such as a new `sub/.git`),
 * is not covered, which the adapter's self-test measures. Without a depth Codex walks the whole tree, as MultiCode
 * wants, but warns about every `**` glob at each start; no path a command can open by name (PATH_MAX, 4096 bytes)
 * has this many parts, so this depth walks the whole tree too and keeps Codex quiet.
 */
export const linuxGlobScanDepth = 4096;

/**
 * `target`, or the first of its parent folders that is missing or not a folder. On Linux Codex keeps a command from
 * creating a read-only path that doesn't exist by mounting a placeholder on its first missing component, made in the
 * real folder for as long as the command runs: an empty file unless it is named `.git`, `.codex` or `.agents`. Each
 * sandbox Codex builds meanwhile (another command, or one of its own file reads, such as the AGENTS.md lookup a new
 * thread makes) checks every read-only path, and a path below that file fails it with "error building bubblewrap
 * command: Not a directory": with no `.github`, `.github/workflows` did that. Naming the component instead leaves
 * the same placeholder and nothing below it. Only on Linux: Seatbelt matches the path itself, so on macOS a missing
 * `.github` named whole would keep commands from creating any `.github` folder, not just its workflows.
 */
async function linuxMountablePath(target: string): Promise<string> {
  const { root } = path.parse(target);
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    if (!await stat(current).then((entry) => entry.isDirectory(), () => false)) return current;
  }
  return target;
}

/** Where a path leads (undefined when that can't be told), and whether through a link commands could change. */
interface Led { real: string | undefined; linked: boolean }

async function leads(target: string, writable: readonly string[], policy: AgentPolicy): Promise<Led> {
  const reachable = (file: string) => writable.some((folder) => policy.isWithin(folder, file));
  try {
    const { real, links } = await followedTarget(target, target);
    return { real, linked: links.some(reachable) };
  } catch (error) {
    // Only links in a circle lead nowhere. Any other failure, such as a folder nobody may open, says nothing of a link.
    return { real: undefined, linked: (error as NodeJS.ErrnoException).code === "ELOOP" && reachable(target) };
  }
}

/** What is at a path: undefined when nothing is, or that can't be told. */
type Kind = "file" | "folder" | "other" | undefined;
const kindOf = (file: string): Promise<Kind> => stat(file).then((entry) => entry.isFile() ? "file" : entry.isDirectory() ? "folder" : "other", () => undefined);

/** What a folder is whatever it is named: undefined when nothing is there. */
const identityOf = (folder: string): Promise<string | undefined> => lstat(folder, { bigint: true }).then((entry) => `${entry.dev}:${entry.ino}`, () => undefined);

/**
 * The paths that stand for `target` in the profile: as configured, and where it really is.
 *
 * On Linux only the second, when a link in a folder commands can write in is on the way: Codex refuses to build any
 * sandbox with an entry on such a link or below one ("cannot enforce sandbox read-only path"), so a `CLAUDE.md` that
 * links to `AGENTS.md` would keep every command, and the thread itself, from starting. A mount there is on the real
 * file, whatever name a command opens it by. The link itself can be replaced, which `moved` finds.
 */
function entryPaths(target: string, { real, linked }: Led, policy: AgentPolicy): string[] {
  if (linked && policy.platform === "linux") return real === undefined ? [] : [real];
  return real === undefined || real === target ? [target] : [real, target];
}

/**
 * MultiCode's Codex permission profile for one room: reads of MultiCode's
 * data, host-control paths, credential stores and credential-like workspace
 * files are denied, and protected workspace paths are read-only, all by
 * absolute path so a write root such as /tmp cannot override them. A path
 * that contains the workspace is never denied, or the workspace would go too.
 * Protected names that do not exist below the root yet cannot be created
 * there directly (nestedProtectedGlob).
 *
 * What the walk of the workspace found has a budget (workspaceEntryLimits), so that nobody can keep commands, or the
 * room, from starting, or have the profile dropped, by adding files. Past it, protected names are covered by a folder that
 * holds them, or by a workspace that is read-only as a whole, and credential-like files by broader globs; on Linux,
 * where a glob is a mount for each file it matches, those there longest are hidden and the rest are not. `warnings` says which.
 */
export async function codexRoomProfile(input: CodexRoomProfileInput): Promise<CodexRoomProfile> {
  const { policy } = input;
  const workspace = policy.workspace;
  const limits = workspaceEntryLimits(policy.platform);
  const warnings: string[] = [];
  const fixed = new Map<string, CodexFilesystemAccess>();
  const add = (target: string, access: CodexFilesystemAccess, entries = fixed) => {
    if (access === "none" && policy.isWithin(target, workspace)) return;
    if (entries.get(target) === "none") return;
    entries.set(target, access);
  };
  const temporary = [...input.temporary ?? [], "/tmp"].map((folder) => path.resolve(folder));
  const writable = [...new Set([workspace, ...temporary, ...await Promise.all(temporary.map((folder) => followedTarget(folder, folder).then((entry) => entry.real, () => folder)))])];
  /** Where each path the profile protects leads, for `moved`. */
  const led = new Map<string, Led>();
  const lead = async (target: string): Promise<Led> => {
    const found = await leads(target, writable, policy);
    if (policy.platform === "linux" && writable.some((folder) => policy.isWithin(folder, target))) led.set(target, found);
    return found;
  };
  const denied = [...policy.hostControlPaths(), ...policy.credentialPaths(), ...(input.denied ?? [])].map((target) => path.resolve(target));
  for (const target of denied) for (const resolved of entryPaths(target, await lead(target), policy)) add(resolved, "none");
  /** The paths to make read-only for `target`. */
  const readPaths = async (file: string, nested = false): Promise<string[]> => {
    const target = path.resolve(file);
    const found = await lead(target);
    // On macOS Codex follows an entry's link itself, so one back to the workspace would make all of it read-only. In a
    // subfolder the globs, and the look after each command, still guard the name.
    if (nested && found.real !== undefined && policy.isWithin(found.real, workspace)) return [];
    return entryPaths(target, found, policy).filter((entry) => entry === target
      // What a link leads to stays hidden if it was: a `read` below a `none` would open it to commands (for one in a
      // hidden folder, see below).
      || (![...fixed].some(([hidden, access]) => access === "none" && policy.isWithin(hidden, entry))
        && !(policy.isWithin(workspace, entry) && isSensitiveWorkspacePath(path.basename(entry)))
        // Nor may a link to the workspace make all of it read-only.
        && !policy.isWithin(entry, workspace)
        // Commands can't write there anyway, and a mount on a missing path might fail.
        && (!found.linked || policy.platform !== "linux" || writable.some((folder) => policy.isWithin(folder, entry)))));
  };
  const protectedPaths = [
    ...codexProtectedPaths.map((name) => path.join(workspace, ...name.split("/"))),
    ...await presentProtectedPaths(workspace, policy.platform),
    ...policy.gitDirectoryPaths().filter((folder) => !input.repositories?.includes(folder)),
    ...policy.extraProtectedFiles().map((file) => path.resolve(workspace, file)),
  ];
  for (const target of protectedPaths) {
    for (const resolved of await readPaths(target)) {
      const mountable = policy.platform === "linux" ? await linuxMountablePath(resolved) : resolved;
      // A missing workspace would otherwise make a folder holding it read-only.
      add(policy.isWithin(mountable, workspace) ? resolved : mountable, "read");
    }
  }

  const id = codexRoomProfileId;
  const parent = input.mode === "ask" || input.mode === "plan" ? ":read-only" : ":workspace";
  const nestedGuarded: string[] = [];
  const nestedUnguarded: string[] = [];
  // The regex Codex makes of a glob starts with `^`, the project root and `/`, and ends with `$`.
  const exceptBudget = seatbeltStringLimit - codexGlobRegexLength(workspace) - 8;
  const nestedGlobs: string[] = [];
  for (const name of nestedGlobbedNames) {
    const parents = (input.nestedProtected ?? []).filter((file) => normalizePolicySegment(path.basename(file)) === name)
      .map((file) => path.relative(workspace, path.dirname(path.resolve(workspace, file))).split(path.sep).join("/"));
    const except = !parents.length ? [nestedProtectedGlob(name)] : policy.platform === "darwin" ? nestedExceptGlobs(name, parents, exceptBudget) : undefined;
    if (except) {
      nestedGuarded.push(name);
      nestedGlobs.push(...except);
    } else {
      nestedUnguarded.push(name);
    }
  }
  const found = new Map(fixed);
  const relative = (files: readonly string[]) => files.map((file) => path.relative(workspace, file));
  /** What each credential-like link led to, for `moved`: a file or folder that is there only later isn't hidden. */
  const linkedKinds = new Map<string, Kind>();
  const hiddenFolders = new Set<string>();
  /** Paths to list whatever their names: a glob hides neither what is in a folder nor what a link leads to. */
  const exact = new Set<string>();
  const leftLinks: string[] = [];
  /** The links that hide a folder whose own name says nothing of credentials. */
  const folderLinks: string[] = [];
  const staysOpen = await linkTargetsToLeave({
    policy, environment: input.environment ?? {}, writable,
    readOnly: [...[...fixed].flatMap(([target, access]) => access === "read" ? [target] : []), ...[...input.nestedProtected ?? [], ...input.repositories ?? []].map((file) => path.resolve(workspace, file))],
  });
  const sensitiveFiles = [...new Set((await Promise.all((input.sensitiveFiles ?? []).map(async (file) => {
    const target = path.resolve(workspace, file);
    const { linked, real } = await lead(target);
    if (!linked) {
      if (await kindOf(target) !== "folder") return [target];
      if (await isVirtualEnvironment(target)) return [];
      hiddenFolders.add(target);
      exact.add(target);
      return [target];
    }
    const kind = real === undefined ? undefined : await kindOf(real);
    linkedKinds.set(target, kind);
    if (real === "/dev/null" || (real !== undefined && kind === "folder" && await isVirtualEnvironment(real))) return [];
    // Elsewhere Codex follows an entry's link itself, so one that leads to nothing yet is hidden once it does.
    if (policy.platform !== "linux" && kind === undefined) {
      exact.add(target);
      return [target];
    }
    if (real === undefined || (kind !== "file" && kind !== "folder") || await staysOpen(real)) {
      leftLinks.push(target);
      return [];
    }
    if (kind === "folder") {
      hiddenFolders.add(real);
      if (!isCredentialPath(path.basename(real), policy.platform)) folderLinks.push(target);
    }
    exact.add(real);
    if (policy.platform === "linux") return [real];
    exact.add(target);
    return [real, target];
  }))).flat())];
  if (leftLinks.length) warnings.push(credentialLinksLeftWarning(relative(leftLinks.sort())));
  if (folderLinks.length) warnings.push(credentialLinkFoldersWarning(relative(folderLinks.sort())));
  const sensitive = await sensitiveEntries(sensitiveFiles, exact, policy, limits);
  warnings.push(...sensitive.warnings);
  for (const file of sensitive.listed) add(file, "none", found);

  // A `read` in a hidden folder would open that part of it to commands.
  const exposed = (input.nestedInSensitive ?? []).filter((file) => found.get(path.dirname(path.resolve(workspace, file))) !== "none");
  const nested = (await Promise.all([...input.repositories ?? [], ...input.nestedProtected ?? [], ...exposed].map((file) => readPaths(path.resolve(workspace, file), true)))).flat();
  const { unnamed } = codexTable([...[...fixed].filter(([, access]) => access === "read"), ...nested.map((target) => [target, "read"] as const)], [], policy);
  // A path Codex can't be given goes by the nearest folder it can.
  const nameable = (target: string): string => globCharacters.test(path.relative(workspace, target)) ? nameable(path.dirname(target)) : target;
  const above = [...new Set(unnamed.map(nameable))];
  const reads = above.includes(workspace) ? undefined
    : collapseTo([...above, ...nested.filter((target) => !unnamed.includes(target))], workspace, { count: limits.reads, bytes: limits.bytes - listBytes(sensitive.listed) });
  if (reads) {
    const folders = [...above, ...reads.folders].filter((folder) => reads.targets.includes(folder));
    if (folders.length) warnings.push(profileCollapsedWarning(relative(folders)));
    for (const target of reads.targets) add(target, "read", found);
  } else {
    warnings.push(profileReadOnlyWarning(relative(unnamed.length ? unnamed : nested)));
  }

  // A `read` below a folder a link hides would open that part of it to commands.
  const hidden = sensitive.listed.filter((file) => hiddenFolders.has(file));
  for (const [target, access] of found) if (access === "read" && hidden.some((folder) => policy.isWithin(folder, target))) found.delete(target);
  const filesystem = [...found];
  const globs = [...sensitive.globs, ...nestedGlobs];
  const whole = codexTable(filesystem, globs, policy);
  const threadConfig = (base: string, { table, roots }: { table: JsonObject; roots: readonly string[] }): JsonObject => ({
    [`permissions.${id}.extends`]: base,
    [`permissions.${id}.filesystem`]: table,
    ...(roots.length ? { [`permissions.${id}.workspace_roots`]: Object.fromEntries(roots.map((root) => [root, true])) } : {}),
  });
  const flags = (table: JsonObject) => [
    "-c", `default_permissions=${tomlString(id)}`,
    "-c", `permissions.${id}.extends=${tomlString(parent)}`,
    "-c", `permissions.${id}.filesystem=${tomlValue(table)}`,
  ];
  const denies = [...fixed].filter(([, access]) => access === "none");
  /** The folders commands could rename that hold a path of the profile, with what each was at launch and a path in it. */
  const holders = new Map<string, { was: string | undefined; held: string }>();
  for (const [target] of filesystem) {
    if (!writable.some((folder) => target !== folder && policy.isWithin(folder, target))) continue;
    for (let folder = path.dirname(target); !holders.has(folder) && writable.some((held) => held !== folder && policy.isWithin(held, folder)); folder = path.dirname(folder)) {
      holders.set(folder, { was: await identityOf(folder), held: target });
    }
  }
  return {
    id,
    extends: reads ? parent : ":read-only",
    filesystem,
    globs,
    nestedGuarded,
    nestedUnguarded,
    flags: flags(codexTable(fixed, globs, policy).table),
    shortFlags: flags(codexTable(denies.filter(([target]) => policy.hostControlPaths().includes(target)), [], policy).table),
    threadConfig: threadConfig(reads ? parent : ":read-only", whole),
    readOnlyThreadConfig: threadConfig(":read-only", codexTable(denies, [], policy)),
    warnings,
    scopedGlobs: { nested: !scopesNoGlob(workspace), credentials: !scopesNoGlob(workspace) && sensitive.globs.length > 0 },
    moved: async () => (await Promise.all([...led].map(async ([target, before]) => {
      const now = await leads(target, writable, policy);
      if (now.linked !== before.linked || (now.linked && now.real !== before.real)) return [target];
      // What a credential-like link leads to: hidden as it was, also once it is gone.
      const kind = now.real !== undefined && linkedKinds.has(target) ? await kindOf(now.real) : undefined;
      return kind !== undefined && kind !== linkedKinds.get(target) ? [target] : [];
    }))).flat(),
    holdsFolders: holders.size > 0,
    renamed: async () => [...new Set((await Promise.all([...holders].map(async ([folder, { was, held }]) => was !== undefined && await identityOf(folder) !== was ? [held] : []))).flat())],
  };
}

/** The credential-like files the profile lists one by one (those in `exact` whatever they are named) and the globs that hide the rest, within the budget. */
async function sensitiveEntries(files: readonly string[], exact: ReadonlySet<string>, policy: AgentPolicy, limits: { credentials: number; bytes: number }): Promise<{ listed: string[]; globs: string[]; warnings: string[] }> {
  // Half the bytes, so that they never crowd out the protected names.
  const bytes = limits.bytes / 2;
  // Where a glob has to name the workspace's own characters as `?`, an older Codex (0.157) on Linux finds nothing with it.
  const byPath = (file: string) => exact.has(file) || !policy.isWithin(policy.workspace, file);
  const unusual = scopesNoGlob(policy.workspace) ? [...files] : files.filter((file) => byPath(file) || !coveredBySensitiveGlob(path.basename(file)));
  if (policy.platform !== "linux" || files.length <= limits.credentials) {
    if (listBytes(unusual) <= bytes) return { listed: unusual, globs: [...codexSensitiveGlobs], warnings: [] };
    const listed = unusual.filter((file) => byPath(file) || !coveredByWideGlob(path.basename(file)));
    const widened = profileCredentialsWidenedWarning(unusual.length);
    if (listBytes(listed) <= bytes) return { listed, globs: [...wideSensitiveGlobs], warnings: [widened] };
    const oldest = await oldestWithin(listed, listed.length, bytes);
    return { listed: oldest, globs: [...wideSensitiveGlobs], warnings: [widened, profileCredentialsLeftWarning(files.length, listed.length - oldest.length, false)] };
  }
  const oldest = await oldestWithin(files, limits.credentials, bytes);
  return { listed: oldest, globs: [], warnings: [profileCredentialsLeftWarning(files.length, files.length - oldest.length, true)] };
}

/** Those of `files` that have been there longest, as many as fit: files a command added to crowd out the host's are the newest. */
async function oldestWithin(files: readonly string[], count: number, bytes: number): Promise<string[]> {
  const dated = await Promise.all(files.map(async (file) => [file, await lstat(file).then((entry) => entry.birthtimeMs || entry.ctimeMs, () => Infinity)] as const));
  const kept: string[] = [];
  let left = bytes;
  for (const [file] of dated.sort(([, a], [, b]) => a < b ? -1 : a > b ? 1 : 0)) {
    left -= entryBytes(file);
    if (kept.length >= count || left < 0) break;
    kept.push(file);
  }
  return kept;
}
