import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { gitRaw } from "./git.js";

/*
 * Inputs for the agent policy that only git knows. Both functions are plain
 * reads: `git config` and `git rev-parse` run no hooks and no fsmonitor.
 */

function within(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join("/");
}

function expandHome(value: string, base: string): string {
  if (value === "~" || value.startsWith("~/")) return path.join(homedir(), value.slice(1));
  return path.resolve(base, value);
}

async function toplevel(root: string): Promise<string> {
  return realpath((await gitRaw(root, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
}

/**
 * Workspace files that the repository's local git config pulls in: files
 * named by `include.path` or `includeIf.*.path` (and any file git reports as
 * the origin of an included setting), and a `core.hooksPath` directory. An
 * agent that changes them changes what the host's next git command runs.
 * Paths are relative to the repository's top level, with `/` separators;
 * anything outside it, and anything under the top-level `.git` (protected by
 * that exact path already), is left out. Other spellings, such as `.GIT/hooks`
 * on a case-sensitive volume or `vendor/.git/hooks`, are kept: git runs hooks
 * from whatever directory core.hooksPath names.
 */
export async function repositoryControlFiles(root: string): Promise<string[]> {
  const top = await toplevel(root);
  const output = await gitRaw(top, ["config", "--local", "--list", "--show-origin", "--includes", "-z"]);
  const fields = output.split("\0");
  const found = new Set<string>();
  const consider = (target: string) => {
    const relative = within(top, target);
    if (relative && relative !== ".git" && !relative.startsWith(".git/")) found.add(relative);
  };
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const origin = fields[index] as string;
    const entry = fields[index + 1] as string;
    if (!origin.startsWith("file:")) continue;
    const originPath = path.resolve(top, origin.slice("file:".length));
    consider(originPath);
    const newline = entry.indexOf("\n");
    if (newline < 0) continue;
    const key = entry.slice(0, newline).toLowerCase();
    const value = entry.slice(newline + 1);
    if (!value) continue;
    if (key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"))) consider(expandHome(value, path.dirname(originPath)));
    else if (key === "core.hookspath") consider(expandHome(value, top));
  }
  return [...found].sort();
}

/**
 * The repository's git directory and common directory as absolute real
 * paths. They differ in a linked worktree, whose git directory lies outside
 * the workspace.
 */
export async function repositoryGitDirectories(root: string): Promise<string[]> {
  const cwd = await realpath(root);
  const lines = (await gitRaw(cwd, ["rev-parse", "--absolute-git-dir", "--git-common-dir"])).split(/\r?\n/).filter(Boolean);
  const directories = await Promise.all(lines.map((line) => realpath(path.resolve(cwd, line))));
  return [...new Set(directories)];
}
