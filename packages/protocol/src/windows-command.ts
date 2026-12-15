import { statSync } from "node:fs";
import path from "node:path";

/**
 * Finding a program on Windows without looking in the current directory.
 * Windows, and libuv for Node's spawn and execFile, looks for a program named
 * without a path (`git`, `gh`, `node`) in the child's working directory before
 * PATH. MultiCode runs those in folders other people write: a room's mirror,
 * a cloned repository opened in Restricted Mode, a workspace an agent edits.
 * A `git.exe` committed there would run in place of the user's git. Exported
 * only as `@multicode/protocol/windows-command`, so the package root stays
 * free of file system access.
 */

/** The extensions Windows runs from PATH that MultiCode's launchers handle, in their usual PATHEXT order. */
const launchable = [".com", ".exe", ".bat", ".cmd"];

/** An environment variable by name, ignoring case, as Windows does (a copied process.env has `Path`, not `PATH`). */
export function windowsEnvironmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(environment)) if (key.toLowerCase() === wanted && value !== undefined) return value;
  return undefined;
}

const isFile = (candidate: string): boolean => {
  try { return statSync(candidate).isFile(); } catch { return false; }
};

/**
 * The file Windows would run for `command`: as given when it names a file
 * with an extension, else with each runnable PATHEXT extension, in the
 * named directory or each PATH directory in turn. Never the current
 * directory, which is the workspace: a `codex.cmd` committed there must not
 * run in place of the host's Codex. Undefined when nothing matches.
 */
export function resolveWindowsCommand(command: string, environment: NodeJS.ProcessEnv, exists: (candidate: string) => boolean = isFile): string | undefined {
  const win = path.win32;
  const pathExtensions = (windowsEnvironmentValue(environment, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").map((extension) => extension.trim().toLowerCase());
  const extensions = [...pathExtensions.filter((extension) => launchable.includes(extension)), ...launchable.filter((extension) => !pathExtensions.includes(extension))];
  const hasExtension = launchable.includes(win.extname(command).toLowerCase());
  const candidates = (base: string) => [...(hasExtension ? [base] : []), ...extensions.map((extension) => `${base}${extension}`)];
  if (/[\\/]/.test(command) || win.isAbsolute(command)) return candidates(command).find(exists);
  for (const directory of (windowsEnvironmentValue(environment, "PATH") ?? "").split(";").map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean)) {
    if (!win.isAbsolute(directory)) continue;
    const found = candidates(win.join(directory, command)).find(exists);
    if (found) return found;
  }
  return undefined;
}

/**
 * Tells Windows not to look in the current directory for a program named
 * without a path, for every spawn this process makes and every child it
 * starts, including ones MultiCode does not resolve itself. libuv asks
 * Windows (NeedCurrentDirectoryForExePathW), which reads this process's own
 * environment, so it must be set in process.env, not only in a child's env.
 * Nothing changes elsewhere, where spawn never searches the current directory.
 */
export function skipCurrentDirectoryForPrograms(platform: NodeJS.Platform = process.platform, environment: NodeJS.ProcessEnv = process.env): void {
  if (platform === "win32") environment.NoDefaultCurrentDirectoryInExePath = "1";
}

/** The error spawn gives for a program it cannot find, so callers that check `code` (gh missing, an agent not installed) handle it as before. */
export function programNotFound(command: string, args: readonly string[] = []): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT", errno: -4058, syscall: `spawn ${command}`, path: command, spawnargs: [...args] });
}

/** Where a program was found, by name and the PATH and PATHEXT it was looked up in. */
const found = new Map<string, string>();

export interface ProgramLookup {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  /** For tests on other platforms. */
  exists?: (candidate: string) => boolean;
}

/**
 * What to spawn for a program MultiCode runs by name, such as git, gh or
 * node. Elsewhere the name, unchanged. On Windows its .exe or .com on PATH,
 * as an absolute path, so a file of that name in the working directory is
 * never the one that runs, whatever the environment says. Only .exe and
 * .com, as spawn finds by name: a .cmd or .bat would need a shell. Throws
 * programNotFound when PATH has none, as spawn would report it.
 */
export function programPath(name: string, lookup: ProgramLookup = {}): string {
  if ((lookup.platform ?? process.platform) !== "win32") return name;
  const environment = lookup.environment ?? process.env;
  const key = [name, windowsEnvironmentValue(environment, "PATH"), windowsEnvironmentValue(environment, "PATHEXT")].join("\0");
  const cached = lookup.exists ? undefined : found.get(key);
  if (cached) return cached;
  const exists = lookup.exists ?? isFile;
  const resolved = resolveWindowsCommand(name, environment, (candidate) => /\.(exe|com)$/i.test(candidate) && exists(candidate));
  if (!resolved) throw programNotFound(name);
  // Each git call looks git up again; most of a room's are made with the same PATH.
  if (!lookup.exists) found.set(key, resolved);
  return resolved;
}
