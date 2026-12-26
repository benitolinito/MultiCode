import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Keeps programs in the workspace from running in place of the host's own. npx and npm scripts put the project's
 * node_modules/.bin first on PATH, and a shell may add a virtual environment's folder or a relative one. Everyone whose
 * prompts the agent follows can have files written there, so a `git` or `bwrap` in one must never be what MultiCode, or
 * an agent it starts, finds by name. Exported only as `@multicode/protocol/search-path`, so the package root stays free
 * of file system access.
 */

/**
 * The folders `leaveWorkspaceOutOfPath` took out, in the environment, so that the processes started with the cleaned
 * PATH can still say why a program isn't found (`programLeftOut`).
 */
export const pathLeftOutVariable = "MULTICODE_PATH_LEFT_OUT";

/** `target` with every link resolved in the part of it that exists. */
export function realLocation(target: string): string {
  const missing: string[] = [];
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    try { return path.join(realpathSync.native(current), ...missing); } catch { /* not there: resolve the folder above it */ }
    if (path.dirname(current) === current) return path.resolve(target);
    missing.unshift(path.basename(current));
  }
}

function contains(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const isFile = (candidate: string): boolean => { try { return statSync(candidate).isFile(); } catch { return false; } };

/** The nearest folder at or above `directory` that git takes for a checkout: one with a `.git` directory, or the `.git` file of a worktree or submodule. */
function checkoutAt(directory: string): string | undefined {
  for (let current = directory; ; current = path.dirname(current)) {
    const git = path.join(current, ".git");
    if (existsSync(path.join(git, "HEAD")) || isFile(git)) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

const inNodeModules = (folder: string): boolean => path.basename(folder).toLowerCase() === ".bin" && path.basename(path.dirname(folder)).toLowerCase() === "node_modules";

/**
 * Takes the PATH folders that are relative, or in the checkout around `directory`, out of `environment`. Returns them.
 * Where the home folder itself is in the checkout (dotfiles), the person's own programs are too, so there only the
 * node_modules/.bin folders are taken out.
 */
export function leaveWorkspaceOutOfPath(directory: string = process.cwd(), environment: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  // As written and as it really is: PATH may name the checkout either way.
  const checkouts = [...new Set([path.resolve(directory), realLocation(directory)].flatMap((folder) => checkoutAt(folder) ?? []))];
  const holdsHome = checkouts.some((checkout) => contains(realLocation(checkout), realLocation(home)));
  const writable = (folder: string) => !path.isAbsolute(folder)
    // As written too: a link in the checkout to a folder outside it can be pointed elsewhere later.
    || [path.resolve(folder), realLocation(folder)].some((location) => (!holdsHome || inNodeModules(location)) && checkouts.some((checkout) => contains(checkout, location)));
  const leftOut: string[] = [];
  for (const key of Object.keys(environment).filter((name) => process.platform === "win32" ? name.toUpperCase() === "PATH" : name === "PATH")) {
    const kept = (environment[key] ?? "").split(path.delimiter).filter((entry) => {
      const folder = process.platform === "win32" ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
      // An empty entry, like a relative one, is looked up in whatever folder the program starts in.
      if (!writable(folder)) return true;
      if (folder && !leftOut.includes(folder)) leftOut.push(folder);
      return false;
    });
    // Elsewhere than on Windows an empty PATH means the current folder; these are where a system without one is searched.
    environment[key] = kept.length || process.platform === "win32" ? kept.join(path.delimiter) : "/usr/bin:/bin";
  }
  if (leftOut.length) environment[pathLeftOutVariable] = [...new Set([...foldersLeftOut(environment), ...leftOut.map((folder) => path.resolve(directory, folder))])].join(path.delimiter);
  return leftOut;
}

/** The folders taken out of `environment`'s PATH, by this process or the one that started it. */
export function foldersLeftOut(environment: NodeJS.ProcessEnv = process.env): string[] {
  return (environment[pathLeftOutVariable] ?? "").split(path.delimiter).filter(Boolean);
}

/** The program `name` would have run had the workspace stayed on PATH, if one is there: for saying why it wasn't found. */
export function programLeftOut(name: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (/[\\/]/.test(name)) return undefined;
  const names = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".com"].map((extension) => `${name}${extension}`) : [name];
  return foldersLeftOut(environment).flatMap((folder) => names.map((file) => path.join(folder, file))).find(isFile);
}
