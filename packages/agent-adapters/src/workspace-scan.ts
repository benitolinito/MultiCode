import type { Dirent } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { isSensitiveWorkspacePath, normalizePolicySegment } from "@multicode/protocol";
import { nestedProtectedNames } from "./codex-profile.js";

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
