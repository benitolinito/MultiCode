import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { normalizePolicySegment } from "@multicode/protocol";
import { type AgentPolicy, codexProtectedIfPresent, codexProtectedPaths, nestedGlobbedNames, resolveRealTarget } from "./policy.js";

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

async function realAndConfigured(target: string): Promise<string[]> {
  const configured = path.resolve(target);
  const real = await resolveRealTarget(configured, { trusted: configured }).catch(() => configured);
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
  const present = await Promise.all(codexProtectedIfPresent.map((name) => path.join(workspace, name)).map(async (file) => await lstat(file).then(() => true, () => false) ? [file] : []));
  const protectedPaths = [
    ...codexProtectedPaths.map((name) => path.join(workspace, ...name.split("/"))),
    ...present.flat(),
    ...policy.gitDirectoryPaths(),
    ...policy.extraProtectedFiles().map((file) => path.resolve(workspace, file)),
    ...(input.nestedProtected ?? []).map((file) => path.resolve(workspace, file)),
  ];
  for (const target of protectedPaths) {
    for (const resolved of await realAndConfigured(target)) {
      const mountable = policy.platform === "linux" ? await linuxMountablePath(resolved) : resolved;
      // A missing workspace would otherwise make a folder holding it read-only.
      add(policy.isWithin(mountable, workspace) ? resolved : mountable, "read");
    }
  }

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
    ...policy.platform === "linux" ? [`glob_scan_max_depth = ${linuxGlobScanDepth}`] : [],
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
