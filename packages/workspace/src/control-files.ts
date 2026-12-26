import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { gitRaw } from "./git.js";

/*
 * Inputs for the agent policy that only git knows. All of them are plain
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

/** The files that git's config is read from, those it includes and are missing too, and the folders `core.hooksPath` names, as absolute paths. */
async function configPaths(top: string): Promise<{ files: string[]; hooks: string[] }> {
  const output = await gitRaw(top, ["config", "--list", "--show-origin", "--includes", "-z"]);
  const fields = output.split("\0");
  const files = new Set<string>();
  const hooks = new Set<string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const origin = fields[index] as string;
    const entry = fields[index + 1] as string;
    if (!origin.startsWith("file:")) continue;
    const originPath = path.resolve(top, origin.slice("file:".length));
    files.add(originPath);
    const newline = entry.indexOf("\n");
    if (newline < 0) continue;
    const key = entry.slice(0, newline).toLowerCase();
    const value = entry.slice(newline + 1);
    if (!value) continue;
    if (key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"))) files.add(expandHome(value, path.dirname(originPath)));
    else if (key === "core.hookspath") hooks.add(expandHome(value, top));
  }
  return { files: [...files], hooks: [...hooks] };
}

/**
 * Workspace files that git's config pulls in, the host's own global and system
 * config as well as the repository's (a dotfiles repository, or a global
 * `core.hooksPath` of `.githooks`, which names a folder in every repository): files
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
  const { files, hooks } = await configPaths(top);
  const found = [...files, ...hooks].flatMap((target) => within(top, target) ?? []).filter((relative) => relative !== ".git" && !relative.startsWith(".git/"));
  return [...new Set(found)].sort();
}

/** The absolute paths of the config files git reads for the repository, wherever they are: each can hold a token, as `.git/config` can. */
export async function repositoryConfigFiles(root: string): Promise<string[]> {
  return (await configPaths(await toplevel(root))).files.sort();
}

/**
 * A check for whether a file, relative to `root`, holds just what the commit checked out now has for it, whatever is
 * committed later. Reads the file itself, so no filter of the repository's runs; line endings git changed as it
 * checked the file out don't count. False when in doubt.
 */
export async function committedFileCheck(root: string): Promise<(file: string) => Promise<boolean>> {
  const cwd = await realpath(root);
  const commit = (await gitRaw(cwd, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"])).trim();
  return async (file) => {
    try {
      const blob = (await gitRaw(cwd, ["rev-parse", "--verify", "--end-of-options", `${commit}:./${file}`])).trim();
      const content = await readFile(path.join(cwd, file));
      const id = (bytes: Buffer) => createHash(blob.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return id(content) === blob || id(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === blob;
    } catch { return false; }
  };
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
