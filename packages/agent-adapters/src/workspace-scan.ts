import type { Dirent } from "node:fs";
import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isSensitiveWorkspacePath, normalizePolicySegment, protectedWorkspaceRule } from "@multicode/protocol";
import { isGitDirectory, nestedProtectedNames, resolveRealTarget } from "./policy.js";

interface WorkspaceSensitiveScan {
  /** Absolute credential-like files and directories (templates excluded). */
  sensitiveFiles: string[];
  /** Absolute protected directories and files below the workspace root, such as a nested `.git` or `.vscode`. */
  nestedProtected: string[];
  /**
   * Absolute protected names directly inside a credential-like folder (`.env.backup/.git`), which the Codex profile
   * denies whole where it lists it: apart, since making one of these read-only would open that part of the folder.
   */
  nestedInSensitive: string[];
  /**
   * Absolute folders, the root included, that git takes for a repository's own directory though they are not named
   * `.git` (isGitDirectory), such as one `git init --bare` made. With `core.worktree` set in its config such a
   * folder is a working repository too, which VS Code's Git extension opens as it does a nested `.git`.
   */
  gitDirectories: string[];
  /** Absolute links that are, or are in, a protected name: what they lead to is protected with them (AgentPolicy.protectLinks). */
  protectedLinks: string[];
  /** Absolute links to a repository outside the workspace, which git and VS Code open through the link. */
  outsideRepositories: string[];
  /** Absolute links there was no time to follow for outsideRepositories. Nothing else depends on where a link leads. */
  uncheckedLinks: string[];
  /** Absolute folders that are there and could not be listed, so what they hold is unknown. */
  unreadable: string[];
  /** True when the walk stopped at a cap, so some files may be missing. */
  truncated: boolean;
}

export interface WorkspaceScanLimits {
  maxEntries?: number;
  timeMs?: number;
  /** For following links once the walk is done; 0 follows none. */
  linkTimeMs?: number;
  maxResults?: number;
  now?: () => number;
}

/** Directories the walk does not descend into; for the ones other than `.git` it still checks their own entries, as it does for credential-like names. */
const unscannedDirectories = new Set([".git", "node_modules", "dist"]);

/** A folder's entries; none when it is gone, and undefined when it is there and can't be listed. */
async function entriesOf(directory: string): Promise<Dirent[] | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      // Windows refuses a folder that is being deleted for as long as a program has it open.
      if (attempt > 0) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Whether `target` is, or leads to, a repository outside `root`: a folder that holds a `.git`, or that is a git directory. */
async function leadsToRepository(target: string, root: string): Promise<boolean> {
  const real = await resolveRealTarget(target, { trusted: root }).catch(() => undefined);
  if (real === undefined || real === root || real.startsWith(`${root}${path.sep}`)) return false;
  const held = await Promise.all([".git", "HEAD", "commondir", "objects", "refs"].map((name) => lstat(path.join(real, name)).then(() => [name.toLowerCase()], () => [])));
  const names = new Set(held.flat());
  return names.has(".git") || isGitDirectory(names);
}

/** How many links are followed at once. */
const linksAtOnce = 64;

/**
 * The `links` (absolute, in real folders) that lead to a repository outside `root`, and the ones left when the time or
 * `maxResults` ran out. A package manager can make thousands that lead to a few places, so each place is looked at once.
 */
async function followLinks(links: readonly string[], root: string, maxResults: number, expired: () => boolean): Promise<{ outside: string[]; unchecked: string[] }> {
  const places = new Map<string, Promise<boolean>>();
  const follow = async (link: string): Promise<boolean> => {
    const target = await readlink(link).catch(() => undefined);
    if (target === undefined) return false;
    const place = path.resolve(path.dirname(link), target);
    let found = places.get(place);
    if (!found) places.set(place, found = leadsToRepository(place, root));
    return found;
  };
  const outside: string[] = [];
  for (let next = 0; next < links.length; next += linksAtOnce) {
    if (expired() || outside.length >= maxResults) return { outside, unchecked: links.slice(next) };
    const batch = links.slice(next, next + linksAtOnce);
    const found = await Promise.all(batch.map(follow));
    outside.push(...batch.filter((_, index) => found[index]));
  }
  return { outside, unchecked: [] };
}

/** Whether two paths are one entry of the file system. */
async function sameEntry(one: string, other: string): Promise<boolean> {
  const [a, b] = await Promise.all([one, other].map((file) => stat(file, { bigint: true }).catch(() => undefined)));
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

/**
 * A bounded walk of the workspace for credential-like files, nested
 * protected paths and folders git takes for a repository. A filesystem walk, not `git ls-files`, which collapses
 * ignored directories and so misses `config/.env.production` inside one.
 * It never goes through a symlink. Stops at 50k entries, 2 s or 512 results, and says so.
 *
 * Where links lead is looked at only after the walk, in time of its own (1 s), so that however many there are they can't
 * keep it from finding a file: it serves a warning alone. Those in `node_modules` come last: they are most of them by
 * far, but a command can put one there too, so they aren't left out.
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
  const protectedLinks: string[] = [];
  /** Links to follow after the walk. */
  const links: string[] = [];
  const packageLinks: string[] = [];
  const unreadable: string[] = [];
  const queue: string[] = [root];
  /** Unscanned directories, whose entries are checked, such as a worktree's `dist/.git` and `dist/.env.backup`, but not walked. */
  const shallow = new Set<string>();
  /** The unscanned directories with credential-like names. */
  const sensitiveDirectories = new Set<string>();
  let seen = 0;
  let truncated = false;
  const full = () => sensitiveFiles.length + nestedProtected.length + nestedInSensitive.length + gitDirectories.length >= maxResults;
  while (queue.length && !truncated) {
    if (now() > deadline) { truncated = true; break; }
    const directory = queue.shift() as string;
    const children = await entriesOf(directory);
    if (!children) { unreadable.push(directory); continue; }
    // As a volume that ignores case would open the names: `refſ` is `refs` on APFS.
    const packages = path.basename(directory).toLowerCase() === "node_modules";
    if (isGitDirectory(new Set(children.map((child) => normalizePolicySegment(child.name))))) gitDirectories.push(directory);
    for (const child of children) {
      seen += 1;
      // Also here: one folder can hold everything.
      if (seen > maxEntries || full() || now() > deadline) { truncated = true; break; }
      const name = child.name;
      const absolute = path.join(directory, name);
      const nested = directory !== root;
      if (nested && nestedProtectedNames.includes(normalizePolicySegment(name))) (sensitiveDirectories.has(directory) ? nestedInSensitive : nestedProtected).push(absolute);
      if (child.isSymbolicLink()) {
        if (protectedWorkspaceRule(path.relative(root, absolute))) protectedLinks.push(absolute);
        if (normalizePolicySegment(name) !== ".git") (packages ? packageLinks : links).push(absolute);
      }
      // What a credential-like folder holds is denied with it.
      if (sensitiveDirectories.has(directory)) continue;
      if (isSensitiveWorkspacePath(name)) {
        sensitiveFiles.push(absolute);
        // A folder named like a credential (`.env.backup/`) can still hold a moved-in `.git`.
        if (child.isDirectory()) { shallow.add(absolute); sensitiveDirectories.add(absolute); queue.push(absolute); }
        continue;
      }
      if (shallow.has(directory) || !child.isDirectory()) continue;
      // The root's own `.git`; on a volume that tells case apart, a `.GIT` beside it is a folder like any other.
      if (name.toLowerCase() === ".git" && (nested || name === ".git" || await sameEntry(absolute, path.join(root, ".git")))) continue;
      if (unscannedDirectories.has(name.toLowerCase())) shallow.add(absolute);
      queue.push(absolute);
    }
  }
  const linkDeadline = now() + (limits.linkTimeMs ?? 1_000);
  const { outside, unchecked } = await followLinks([...links, ...packageLinks], root, maxResults, () => now() >= linkDeadline);
  return { sensitiveFiles, nestedProtected, nestedInSensitive, gitDirectories, protectedLinks, outsideRepositories: outside, uncheckedLinks: unchecked, unreadable, truncated };
}
