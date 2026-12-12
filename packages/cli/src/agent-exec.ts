import { type ExecFileOptionsWithStringEncoding, execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

/**
 * Runs the agent CLI's short probes (`--version`, `auth status`, `login
 * status`) on every platform. On Windows, npm installs `claude` and `codex` as
 * `.cmd` shims beside an extensionless POSIX shell script; execFile cannot run
 * either: a bare name finds only `.exe` and `.com` files, and Node refuses to
 * spawn a `.cmd` or `.bat` file without a shell (CVE-2024-27980). So on Windows
 * the command is looked up through PATHEXT as cmd.exe would, and a shim runs
 * through cmd.exe. Elsewhere it runs as given.
 */

export interface AgentCommand {
  file: string;
  args: string[];
  /** Set when cmd.exe runs a shim: the command line is already quoted for it. */
  windowsVerbatimArguments?: boolean;
}

interface CommandContext {
  platform?: NodeJS.Platform;
  /** The environment the command runs with: its PATH and PATHEXT are searched. */
  environment?: NodeJS.ProcessEnv;
  /** For tests on other platforms. */
  isFile?: (file: string) => Promise<boolean>;
  /** cmd.exe; process.env.ComSpec by default. */
  comspec?: string;
}

const isFile = (file: string) => stat(file).then((entry) => entry.isFile(), () => false);

/** A variable by name, ignoring case as Windows does (a copied process.env spells it `Path`). */
function windowsVariable(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) if (key.toUpperCase() === upper && value !== undefined) return value;
  return undefined;
}

/**
 * The file Windows runs for `command`: a name or path with an extension as
 * given, else with each PATHEXT extension in turn; a bare name is looked up on
 * PATH, never in the current directory as cmd.exe would (it is the workspace,
 * and a `claude.cmd` committed there must not run). Undefined when there is none.
 */
export async function findWindowsExecutable(command: string, context: Omit<CommandContext, "platform" | "comspec"> = {}): Promise<string | undefined> {
  const environment = context.environment ?? process.env;
  const exists = context.isFile ?? isFile;
  const extensions = path.win32.extname(command)
    ? [""]
    // Only what execFile or cmd.exe can start: PATHEXT also lists .JS, .VBS and so on.
    : (windowsVariable(environment, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").map((extension) => extension.trim()).filter((extension) => /^\.(com|exe|bat|cmd)$/i.test(extension));
  // Only absolute PATH entries: a relative one would be looked up in the current directory, the workspace.
  const directories = /[\\/]/.test(command) ? [""] : (windowsVariable(environment, "PATH") ?? "").split(";").map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")).filter((entry) => path.win32.isAbsolute(entry));
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = directory ? path.win32.join(directory, `${command}${extension}`) : `${command}${extension}`;
      if (await exists(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Only arguments cmd.exe passes through unchanged; the probes' are fixed words. */
const plainArgument = /^[\w.:=/@-]+$/;

/** What execFile should run for `executable args` on `platform`. */
export async function agentCommand(executable: string, args: readonly string[], context: CommandContext = {}): Promise<AgentCommand> {
  if ((context.platform ?? process.platform) !== "win32") return { file: executable, args: [...args] };
  const found = await findWindowsExecutable(executable, context);
  if (!found) return { file: executable, args: [...args] };
  if (!/\.(cmd|bat)$/i.test(found)) return { file: found, args: [...args] };
  // `"` cannot be in a Windows path; `%` would be expanded by cmd.exe even inside quotes.
  if (/["%]/.test(found) || !args.every((argument) => plainArgument.test(argument))) {
    throw Object.assign(new Error(`Cannot run ${found} through cmd.exe safely`), { code: "EINVAL" });
  }
  // As Node's own `shell: true` does: /d skips AutoRun commands, /s keeps the quoted line as it is.
  return {
    file: context.comspec ?? process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `""${found}"${args.map((argument) => ` ${argument}`).join("")}"`],
    windowsVerbatimArguments: true,
  };
}

type ExecFileCallback = (error: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string, stderr: string) => void;

/**
 * execFile for an agent CLI, through agentCommand. A command that cannot be
 * prepared fails through `callback`, as a spawn failure would.
 */
export function execAgentFile(executable: string, args: readonly string[], options: ExecFileOptionsWithStringEncoding, callback: ExecFileCallback): void {
  const fail = (error: unknown) => { callback(error instanceof Error ? error : new Error(String(error)), "", ""); };
  agentCommand(executable, args, { ...(options.env ? { environment: options.env } : {}) }).then((command) => {
    // execFile throws, rather than calling back, for some spawn failures (EINVAL among them).
    try {
      execFile(command.file, command.args, { ...options, ...(command.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) }, callback);
    } catch (error) {
      fail(error);
    }
  }, fail);
}
