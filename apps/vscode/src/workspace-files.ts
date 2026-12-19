import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveChangedFile, workspaceRelativePath } from "./file-link.js";

/** Folders the composer's @ picker leaves out: dependencies, git's own files and build output. */
export const fileSearchExclude = "{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/out/**,**/coverage/**,**/.next/**}";
/** The most files the @ picker lists from a workspace. */
export const fileSearchLimit = 20_000;
/** How long a listing of the workspace is reused before the next search lists it again. */
const fileIndexMaxAge = 30_000;

/**
 * How well a repository-relative path matches what was typed into the @ picker, lower first:
 * the file name exactly, then its start, anywhere in the name, anywhere in the path, and last
 * the typed characters in order. Infinity when it does not match. Nothing typed ranks
 * shallow files first.
 */
function fileRank(file: string, needle: string): number {
  if (!needle) return file.split("/").length;
  const lower = file.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle)) return 2;
  if (lower.includes(needle)) return 3;
  let position = 0;
  for (const character of needle) { position = lower.indexOf(character, position); if (position < 0) return Infinity; position += 1; }
  return 4;
}

/** The best matches for an @ picker query, shorter paths first among equals. */
export function rankWorkspaceFiles(files: readonly string[], query: string, limit = 12): string[] {
  const needle = query.trim().toLowerCase();
  const ranked = files.map((file) => ({ file, rank: fileRank(file, needle) })).filter((entry) => Number.isFinite(entry.rank));
  return ranked.sort((a, b) => a.rank - b.rank || a.file.length - b.file.length).slice(0, limit).map((entry) => entry.file);
}

/** Found files as sorted repository-relative paths with forward slashes, leaving out any outside the workspace. */
export function workspaceFileList(root: string, found: readonly string[], paths: typeof path = path): string[] {
  return found.flatMap((file) => workspaceRelativePath(root, file, paths) ?? []).sort();
}

/**
 * The @ picker's listing of the room workspace, kept for a short while so each keystroke
 * does not search the disk again. `list` returns the absolute paths of the workspace's files.
 */
export class WorkspaceFileIndex {
  private cached: { root: string; files: string[]; at: number } | undefined;

  constructor(private readonly list: (root: string) => Promise<readonly string[]>, private readonly now: () => number = Date.now) {}

  async search(root: string, query: string): Promise<string[]> {
    if (!this.cached || this.cached.root !== root || this.now() - this.cached.at > fileIndexMaxAge) {
      const files = workspaceFileList(root, await this.list(root));
      this.cached = { root, files, at: this.now() };
    }
    return rankWorkspaceFiles(this.cached.files, query);
  }
}

/** The composer mention for a file, `src/app.ts` or `src/app.ts#L10-20`, or undefined when it lies outside the room workspace. */
export function fileMention(root: string, target: string, lines?: string, paths: typeof path = path): string | undefined {
  const relative = workspaceRelativePath(root, target, paths);
  if (!relative) return undefined;
  return lines ? `${relative}#${lines}` : relative;
}

/**
 * A changed file the room names, as a path to open, or undefined when it lies outside the
 * room workspace on disk. The host names the file, and a symlink in the mirror could point
 * anywhere; a dangling link is refused too.
 */
export function changedFileToOpen(root: string, file: string): string | undefined {
  const exists = (candidate: string) => { try { lstatSync(candidate); return true; } catch { return false; } };
  try { return resolveChangedFile(root, file, realpathSync.native, exists); }
  catch { return undefined; }
}

/** The 0-based editor position for a 1-based link location, kept inside the document. */
export function editorPosition(location: { line?: number | undefined; column?: number | undefined }, lineCount: number, lineLength: (line: number) => number): { line: number; character: number } {
  const line = Math.min(Math.max(0, (location.line ?? 1) - 1), Math.max(0, lineCount - 1));
  const character = Math.min(Math.max(0, (location.column ?? 1) - 1), lineLength(line));
  return { line, character };
}
