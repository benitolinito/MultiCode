import { type ChildProcess, type ExecFileOptionsWithStringEncoding, execFile } from "node:child_process";
import { type TaskkillSpawn, type WindowsFileAccess, type WindowsLaunch, killProcessTree, windowsLaunch } from "@multicode/agent-adapters";

/**
 * Runs the agent CLI's short probes (`--version`, `auth status`, `login
 * status`) on every platform. On Windows, npm installs `claude` and `codex` as
 * `.cmd` shims beside an extensionless POSIX shell script, and execFile can
 * run neither, so the command goes through the Codex adapter's launcher
 * (windowsLaunch: PATHEXT lookup that never searches the workspace, the
 * shim's target started directly, cmd.exe only for other batch files), and a
 * probe that times out stops its whole process tree. Elsewhere it runs as given.
 */

interface AgentExecContext {
  platform?: NodeJS.Platform;
  /** For tests on other platforms. */
  files?: WindowsFileAccess;
  spawnTaskkill?: TaskkillSpawn;
}

/** What execFile should run for `executable args` with `environment` (whose PATH and PATHEXT are searched). */
export function agentCommand(executable: string, args: readonly string[], environment: NodeJS.ProcessEnv = process.env, context: AgentExecContext = {}): WindowsLaunch {
  if ((context.platform ?? process.platform) !== "win32") return { file: executable, args: [...args], windowsVerbatimArguments: false };
  return windowsLaunch(executable, args, environment, context.files);
}

type ExecFileCallback = (error: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string, stderr: string) => void;

/**
 * execFile for an agent CLI, through agentCommand. `options.timeout` stops
 * the process tree (killProcessTree) and reports `killed`, as execFile's own
 * timeout does for the direct child only. A command that cannot be prepared
 * fails through `callback`, as a spawn failure would.
 */
export function execAgentFile(executable: string, args: readonly string[], options: ExecFileOptionsWithStringEncoding, callback: ExecFileCallback, context: AgentExecContext = {}): void {
  const { timeout, ...rest } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let child: ChildProcess;
  try {
    const command = agentCommand(executable, args, options.env ?? process.env, context);
    child = execFile(command.file, command.args, { ...rest, windowsHide: true, ...(command.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) }, (error, stdout, stderr) => {
      clearTimeout(timer);
      callback(timedOut ? Object.assign(error ?? new Error(`${executable} timed out`), { killed: true }) : error, stdout, stderr);
    });
  } catch (error) {
    // execFile throws, rather than calling back, for some spawn failures (EINVAL among them).
    callback(error instanceof Error ? error : new Error(String(error)), "", "");
    return;
  }
  if (timeout) {
    timer = setTimeout(() => {
      timedOut = true;
      // As execFile's timeout does, so a grandchild holding the pipes open cannot keep the probe waiting.
      child.stdout?.destroy();
      child.stderr?.destroy();
      killProcessTree(child, "SIGTERM", context);
    }, timeout);
  }
}

/**
 * Runs a short agent CLI probe (`auth status`, `login status`) and resolves
 * with what it printed and its exit code, whatever that code is. Rejects only
 * when the CLI cannot be run or does not answer within `timeoutMs`, with words
 * fit to show the host.
 */
export function runAgentProbe(executable: string, args: readonly string[], environment: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    execAgentFile(executable, args, { encoding: "utf8", env: environment, timeout: timeoutMs, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException).code === "string" ? (error as NodeJS.ErrnoException).code : undefined;
      // EINVAL: Windows refused to start the file.
      if (code === "ENOENT" || code === "EACCES" || code === "EINVAL") { reject(new Error(`Could not run ${executable} (${code}). Install it or pass --agent-executable.`)); return; }
      if (error?.killed) { reject(new Error(`${executable} did not answer within ${Math.round(timeoutMs / 1000)}s`)); return; }
      resolve({ stdout, stderr, exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0 });
    });
  });
}
