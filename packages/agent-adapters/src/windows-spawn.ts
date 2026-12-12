import { statSync } from "node:fs";
import path from "node:path";

/**
 * How to start an agent CLI on Windows, where `spawn("codex")` finds only
 * `codex.exe` or `codex.com` on PATH. npm installs Codex as a `codex.cmd`
 * shim, and Node refuses to spawn a .cmd or .bat file without a shell
 * (CVE-2024-27980), so a batch file runs through cmd.exe with every argument
 * quoted and escaped for it. Pure apart from the file checks, which are
 * injectable, so the rules are tested on any OS.
 */

/** The extensions Windows runs from PATH that this launcher handles, in their usual PATHEXT order. */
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

/** One argument as the Microsoft C runtime (and so Node, Codex and most programs) parses a command line. See https://qntm.org/cmd. */
export function quoteWindowsArgument(argument: string): string {
  let quoted = "\"";
  let backslashes = 0;
  for (const character of argument) {
    if (character === "\\") { backslashes += 1; continue; }
    // Backslashes before a quote are doubled and the quote escaped; elsewhere they are literal.
    quoted += character === "\"" ? `${"\\".repeat(backslashes * 2 + 1)}"` : `${"\\".repeat(backslashes)}${character}`;
    backslashes = 0;
  }
  // Backslashes before the closing quote are doubled.
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

/** cmd.exe's metacharacters, each escaped with `^`, including `"`, so cmd never enters a quoted run where `^` is literal. */
const cmdMetacharacters = /([()\][%!^"`<>&|;, *?])/g;
const escapeForCmd = (text: string) => text.replace(cmdMetacharacters, "^$1");

export interface WindowsLaunch {
  file: string;
  args: string[];
  /** Pass the arguments as built: they are already quoted for cmd.exe. */
  windowsVerbatimArguments: boolean;
}

/**
 * The process to start for `command args` on Windows. An .exe or .com runs
 * directly. A .bat or .cmd runs as `cmd.exe /d /s /c "<line>"`, each argument
 * quoted for the C runtime and then caret-escaped twice: once for cmd parsing
 * the line, and once more for the batch file passing `%*` on (as npm's shims
 * do), which cmd parses again. A command not found is returned unchanged, so
 * spawn reports it missing as before.
 */
export function windowsLaunch(command: string, args: readonly string[], environment: NodeJS.ProcessEnv, exists?: (candidate: string) => boolean): WindowsLaunch {
  const resolved = resolveWindowsCommand(command, environment, exists);
  if (!resolved || ![".bat", ".cmd"].includes(path.win32.extname(resolved).toLowerCase())) return { file: resolved ?? command, args: [...args], windowsVerbatimArguments: false };
  const line = [escapeForCmd(resolved), ...args.map((argument) => escapeForCmd(escapeForCmd(quoteWindowsArgument(argument))))].join(" ");
  const shell = windowsEnvironmentValue(environment, "ComSpec") ?? "cmd.exe";
  return { file: shell, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}
