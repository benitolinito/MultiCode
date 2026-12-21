import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { programNotFound, resolveWindowsCommand, windowsEnvironmentValue } from "@multicode/protocol/windows-command";

/**
 * How to start and stop an agent CLI on Windows, where `spawn("codex")`
 * finds only `codex.exe` or `codex.com` on PATH. npm installs Codex and
 * Claude Code as `.cmd` shims, and Node refuses to spawn a .cmd or .bat file
 * without a shell (CVE-2024-27980). An npm shim's target is started directly
 * (`node <script>`, or the .exe it names), which also avoids cmd.exe's
 * 8191-character command line; any other batch file runs through cmd.exe
 * with every argument quoted and escaped for it. Used by the Codex adapter
 * and the CLI's probes. Pure apart from the file reads, which are
 * injectable, so the rules are tested on any OS.
 */

// The PATH lookup lives in the protocol package so that the workspace package and the extension, which run git and node, share it.
export { resolveWindowsCommand, windowsEnvironmentValue };

const isFile = (candidate: string): boolean => {
  try { return statSync(candidate).isFile(); } catch { return false; }
};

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

/** The file reads windowsLaunch makes; injectable for tests. */
export interface WindowsFileAccess {
  exists?: (candidate: string) => boolean;
  /** A shim's text; undefined when it cannot be read. */
  readText?: (file: string) => string | undefined;
}

/** npm's shims are under 1 KiB; anything much larger is not one. */
const shimSizeLimit = 64 * 1024;

const readShim = (file: string): string | undefined => {
  try { return statSync(file).size <= shimSizeLimit ? readFileSync(file, "utf8") : undefined; } catch { return undefined; }
};

const isBatchFile = (file: string) => /\.(bat|cmd)$/i.test(file);

/**
 * What an npm (cmd-shim), pnpm or yarn `.cmd` shim runs with the arguments it passes on (`%*`): `node "<script>"`
 * or `"<program>.exe"`, with `%~dp0` and `%dp0%` (the shim's directory) expanded. Node is the one beside the shim,
 * else the first on PATH, as the shim picks it. Undefined for any other batch file, or when a file is missing.
 * Environment changes a shim makes (pnpm sets NODE_PATH) are not repeated; the agent CLIs do not depend on them.
 */
export function npmShimTarget(shim: string, environment: NodeJS.ProcessEnv, io: WindowsFileAccess = {}): { file: string; args: string[] } | undefined {
  const exists = io.exists ?? isFile;
  const text = (io.readText ?? readShim)(shim);
  if (text === undefined) return undefined;
  const directory = `${path.win32.dirname(shim)}\\`;
  const expand = (token: string): string | undefined => {
    const expanded = token.replace(/^@/, "").replace(/^"(.*)"$/, "$1").replace(/%~dp0|%dp0%/gi, () => directory);
    return /[%!]/.test(expanded) || !path.win32.isAbsolute(expanded) ? undefined : path.win32.normalize(expanded);
  };
  // The last line that passes %* on: in npm's older shims, the branch that runs `node` from PATH.
  for (const line of text.split(/\r?\n/).reverse()) {
    // Node named as npm, pnpm and the fakes name it; a shim passing node flags (`"%_prog%" --flag "x.js"`) is not matched, so they are not dropped.
    const script = /(?:^|[\s&@(])("%_prog%"|"[^"]*\.exe"|node(?:\.exe)?)\s+"([^"]+\.[cm]?js)"\s+%\*\s*$/i.exec(line);
    if (script) {
      const target = expand(`"${script[2]}"`);
      if (!target || !exists(target)) return undefined;
      const named = expand(script[1] ?? "");
      const node = [named && /\.exe$/i.test(named) ? named : undefined, path.win32.join(path.win32.dirname(shim), "node.exe")].find((candidate) => candidate !== undefined && exists(candidate))
        ?? resolveWindowsCommand("node", environment, exists);
      return node && /\.(exe|com)$/i.test(node) ? { file: node, args: [target] } : undefined;
    }
    const program = /(?:^|&)\s*@?\s*"([^"]+\.(?:exe|com))"\s+%\*\s*$/i.exec(line);
    if (program) {
      const target = expand(`"${program[1]}"`);
      return target && exists(target) ? { file: target, args: [] } : undefined;
    }
  }
  return undefined;
}

/** The longest command line CreateProcess takes, and the longest cmd.exe runs. */
const windowsCommandLineLimit = 32_766;
const cmdLineLimit = 8_191;

/** A launch whose command line is longer than Windows (or cmd.exe) allows: it would fail before the program ran. */
export class WindowsCommandLineTooLong extends Error {
  readonly code = "E2BIG";
  constructor(readonly file: string, readonly length: number, readonly limit: number, readonly throughCmd: boolean) {
    super(throughCmd
      ? `The command line to start ${file} through cmd.exe is ${length} characters, and cmd.exe allows ${limit}. MultiCode starts npm's shims without cmd.exe; this one is not an npm shim, or its Node.js or script was not found. Set the agent executable to the program's .exe to avoid cmd.exe`
      : `The command line to start ${file} is ${length} characters, and Windows allows ${limit}`);
    this.name = "WindowsCommandLineTooLong";
  }
}

/** An argument as libuv quotes it on the command line: bare unless it is empty or holds a space, tab or quote. */
const spawnedLength = (argument: string) => argument && !/[\s"]/.test(argument) ? argument.length : quoteWindowsArgument(argument).length;

function direct(file: string, args: readonly string[]): WindowsLaunch {
  const length = [file, ...args].reduce((total, argument) => total + spawnedLength(argument) + 1, -1);
  if (length > windowsCommandLineLimit) throw new WindowsCommandLineTooLong(file, length, windowsCommandLineLimit, false);
  return { file, args: [...args], windowsVerbatimArguments: false };
}

/**
 * The process to start for `command args` on Windows. An .exe or .com runs
 * directly, and so does an npm shim's target (npmShimTarget). Any other .bat
 * or .cmd runs as `cmd.exe /d /s /c "<line>"`, each argument quoted for the C
 * runtime and then caret-escaped twice: once for cmd parsing the line, and
 * once more for the batch file passing `%*` on, which cmd parses again. A
 * path not found is returned unchanged, so spawn reports it missing. A name
 * not found on PATH throws spawn's ENOENT error instead: spawning the bare
 * name would let Windows look in the working directory, the workspace, which
 * this lookup skips. Throws WindowsCommandLineTooLong rather than start a
 * process that could only fail.
 */
export function windowsLaunch(command: string, args: readonly string[], environment: NodeJS.ProcessEnv, io: WindowsFileAccess = {}): WindowsLaunch {
  const resolved = resolveWindowsCommand(command, environment, io.exists);
  if (!resolved) {
    if (/[\\/]/.test(command) || path.win32.isAbsolute(command)) return direct(command, args);
    throw programNotFound(command, args);
  }
  if (!isBatchFile(resolved)) return direct(resolved, args);
  const target = npmShimTarget(resolved, environment, io);
  if (target) return direct(target.file, [...target.args, ...args]);
  const line = [escapeForCmd(resolved), ...args.map((argument) => escapeForCmd(escapeForCmd(quoteWindowsArgument(argument))))].join(" ");
  if (line.length > cmdLineLimit) throw new WindowsCommandLineTooLong(resolved, line.length, cmdLineLimit, true);
  const shell = windowsEnvironmentValue(environment, "ComSpec") ?? "cmd.exe";
  return { file: shell, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/** What killProcessTree needs of a child process. */
export interface KillableProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
}

/** Starts taskkill in `cwd`; injectable for tests. */
export type TaskkillSpawn = (file: string, args: string[], cwd: string) => { on(event: "error", listener: (error: Error) => void): unknown; on(event: "exit", listener: (code: number | null) => void): unknown };

const spawnTaskkill: TaskkillSpawn = (file, args, cwd) => spawn(file, args, { cwd, stdio: "ignore", windowsHide: true });

/**
 * Stops `child` and, on Windows, everything it started (`taskkill /T /F`): there a child outlives its parent, so
 * killing only cmd.exe, a shim's node or Codex's node wrapper would leave the agent running. Falls back to killing
 * the child alone when taskkill cannot run or fails. Elsewhere, and for a child that has exited, `child.kill`.
 *
 * taskkill runs in System32 (or the drive's root), never in the caller's folder: nobody waits for it, so it can
 * outlive the agent it stopped and the host that started it, and on Windows a folder that is a running process's
 * working folder can't be removed. Started in the workspace, it left a checkout busy for a moment after its room
 * ended or was handed off.
 */
export function killProcessTree(child: KillableProcess, signal?: NodeJS.Signals, context: { platform?: NodeJS.Platform; environment?: NodeJS.ProcessEnv; spawnTaskkill?: TaskkillSpawn } = {}): void {
  if ((context.platform ?? process.platform) !== "win32" || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) { child.kill(signal); return; }
  const systemRoot = windowsEnvironmentValue(context.environment ?? process.env, "SystemRoot");
  const system32 = systemRoot ? path.win32.join(systemRoot, "System32") : undefined;
  const file = system32 ? path.win32.join(system32, "taskkill.exe") : "taskkill.exe";
  const taskkill = (context.spawnTaskkill ?? spawnTaskkill)(file, ["/pid", String(child.pid), "/T", "/F"], system32 ?? path.win32.parse(process.execPath).root);
  taskkill.on("error", () => { child.kill(signal); });
  taskkill.on("exit", (code) => { if (code !== 0) child.kill(signal); });
}
