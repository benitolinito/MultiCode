import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { hostControlPathsVariable, type AgentProvider } from "@multicode/protocol";
import { leaveWorkspaceOutOfPath } from "@multicode/protocol/search-path";
import { type ProgramLookup, programPath, resolveWindowsCommand, skipCurrentDirectoryForPrograms } from "@multicode/protocol/windows-command";
import { notify } from "./notify.js";
import { setting } from "./settings.js";

/** How to start the MultiCode CLI: the bundled copy, a development build, or `multicode.executable`. */
export interface CliCommand {
  executable: string;
  prefixArgs: string[];
}

/**
 * Agent credentials for one process launch. They are passed in, used for that
 * process's environment, and not kept anywhere else.
 */
export interface AgentCredentials {
  /** Becomes ANTHROPIC_API_KEY for this process only. */
  claudeApiKey?: string;
  /** Hand Claude the environment unchanged: cloud providers, gateways, and the CLI's own sign-in need it. */
  passThrough?: boolean;
}

/**
 * Settings that name a program to run. They are machine-scoped in package.json
 * and read from User settings only: a shared mirror's .vscode/settings.json,
 * which a prompter can get the agent to write, must not choose a program.
 */
export const executableSettings = ["executable", "codexExecutable", "claudeExecutable"] as const;
export type ExecutableSetting = (typeof executableSettings)[number];

/** An executable setting's value, never the workspace's (see `setting`). */
export function executableSetting(key: ExecutableSetting): string {
  return setting(key, "").trim();
}

/** `multicode.codexExecutable` or `multicode.claudeExecutable`; empty means detect it. */
export function agentExecutable(provider: AgentProvider): string {
  return executableSetting(provider === "claude" ? "claudeExecutable" : "codexExecutable");
}

const workspaceExecutableNoticeKey = "multicode.workspaceExecutableNoticeShown";

/**
 * Once per machine, tell users whose workspace settings name an executable
 * that MultiCode no longer reads it there and it belongs in User settings.
 */
export async function noticeWorkspaceExecutables(state: vscode.Memento): Promise<boolean> {
  if (state.get<boolean>(workspaceExecutableNoticeKey)) return false;
  const settingsText = (await workspaceSettingsFiles()).join("\n");
  const ignored = executableSettings.filter((key) => new RegExp(`"multicode\\.${key}"\\s*:`).test(settingsText));
  if (!ignored.length) return false;
  await state.update(workspaceExecutableNoticeKey, true);
  const names = ignored.map((key) => `multicode.${key}`).join(", ");
  void notify.warn(
    `MultiCode now ignores executable paths in workspace settings (${names}). Set them in your User settings instead.`,
    "Open User Settings",
  ).then((choice) => {
    if (choice) void vscode.commands.executeCommand("workbench.action.openGlobalSettings", { query: names.split(", ")[0] });
  });
  return true;
}

/** JSON with comments, without them. In one pass over the text, however it is made up: the folder's author chose it. */
const withoutComments = (text: string): string => text.replace(/"(?:[^"\\\n]|\\.)*"?|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/g, (part) => part.startsWith("/") ? "" : part);

/**
 * The text of each folder's .vscode/settings.json and of the .code-workspace
 * file, without comments. VS Code drops machine-scoped
 * keys from workspace settings, so inspect() never reports a workspace value
 * for them and the files must be read directly.
 */
async function workspaceSettingsFiles(): Promise<string[]> {
  const files = (vscode.workspace.workspaceFolders ?? []).map((folder) => vscode.Uri.joinPath(folder.uri, ".vscode", "settings.json"));
  const workspaceFile = vscode.workspace.workspaceFile;
  if (workspaceFile && workspaceFile.scheme !== "untitled") files.push(workspaceFile);
  return Promise.all(files.map(async (uri) => {
    try {
      const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
      return withoutComments(text);
    } catch {
      return "";
    }
  }));
}

/** A CLI command that did not finish in time. It has been stopped. */
export class CliTimeoutError extends Error {
  override name = "CliTimeoutError";
}

export interface RunOptions {
  /** What goes to the MultiCode channel: all output (the default), stderr only, or nothing. */
  echo?: "all" | "stderr" | "none";
  /** The credentials for the command's environment, as environment() takes them. */
  credentials?: AgentCredentials;
  /** Stop the command, rejecting with CliTimeoutError, when it has not finished by then. No limit when unset. */
  timeoutMs?: number;
  /** The most of each stream kept, in bytes; more stdout stops the command. No limit when unset. */
  maxBytes?: number;
}

export class MultiCodeCli {
  /**
   * `hostControlPaths` are directories no agent may use, such as the
   * extension's global storage, which holds other rooms' mirrors. Older CLIs
   * ignore them.
   */
  constructor(
    private readonly extensionPath: string,
    private readonly output: vscode.OutputChannel,
    private readonly hostControlPaths: readonly string[] = [],
    /** How a program named without a path is found; tests set the platform and files. */
    private readonly programLookup: ProgramLookup = {},
  ) {}

  /**
   * The CLI's process. It starts in the workspace, which on Windows is searched for a program named without a path
   * before PATH, so a bare `node` or `multicode` is found on PATH here (programPath): a node.exe committed to a cloned
   * repository, or written into a room's mirror, must not run when the person clicks Join. Throws spawn's ENOENT
   * error when Windows has no such program on PATH.
   */
  command(): CliCommand {
    const { program, prefixArgs } = this.launch();
    return { executable: /[\\/]/.test(program) ? program : programPath(program, { environment: this.environment(), ...this.programLookup }), prefixArgs };
  }

  /**
   * Whether the CLI runs on the `node` found on PATH (the bundled or development CLI), so a launch that finds no
   * program means Node.js is missing. Never throws, unlike command(): it is asked while reporting command()'s error.
   */
  runsNode(): boolean {
    return this.launch().program === "node";
  }

  /** The program to start, as configured or `node`, before it is looked up on PATH, and the arguments that come first. */
  private launch(): { program: string; prefixArgs: string[] } {
    const configured = executableSetting("executable") || "multicode";
    if (configured !== "multicode") return { program: configured, prefixArgs: [] };

    const bundledCli = path.join(this.extensionPath, "dist/multicode-cli.mjs");
    if (existsSync(bundledCli)) return { program: "node", prefixArgs: [bundledCli] };
    const developmentCli = path.resolve(this.extensionPath, "../../packages/cli/dist/index.js");
    if (existsSync(developmentCli)) return { program: "node", prefixArgs: [developmentCli] };
    return { program: configured, prefixArgs: [] };
  }

  /**
   * Run a short CLI command. Resolves with stdout; rejects with the error text, or with CliTimeoutError once
   * `timeoutMs` has passed and the command has been stopped. Output is echoed to the MultiCode channel: all of it by
   * default, stderr only, or none. Only the first `maxBytes` of each stream are kept, and more stdout than that
   * stops the command, since its answer would be cut short.
   */
  run(args: string[], cwd: string, { echo = "all", credentials, timeoutMs, maxBytes = Infinity }: RunOptions = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const command = this.command();
      const child = spawn(command.executable, [...command.prefixArgs, ...args], { cwd, env: this.environment(credentials) });
      let stdout = ""; let stderr = "";
      let stdoutBytes = 0; let stderrBytes = 0;
      let settled = false;
      const finish = (callback: () => void): void => { if (settled) return; settled = true; clearTimeout(timer); callback(); };
      const stop = (error: Error): void => finish(() => {
        // Close the pipes too, so nothing the CLI started can keep them open, and make sure it stops.
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill("SIGTERM");
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2_000).unref();
        reject(error);
      });
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop(new CliTimeoutError(`MultiCode did not answer within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (text: string) => {
        if (echo === "all") this.output.append(text);
        stdoutBytes += Buffer.byteLength(text);
        if (stdoutBytes > maxBytes) { stop(new Error(`MultiCode printed more than ${maxBytes} bytes`)); return; }
        stdout += text;
      });
      child.stderr.on("data", (text: string) => {
        if (echo !== "none") this.output.append(text);
        if (stderrBytes >= maxBytes) return;
        const kept = Buffer.byteLength(text) <= maxBytes - stderrBytes ? text : Buffer.from(text).subarray(0, maxBytes - stderrBytes).toString();
        stderr += kept; stderrBytes += Buffer.byteLength(kept);
      });
      child.once("error", (error) => finish(() => reject(error)));
      child.once("close", (code) => finish(() => code === 0 ? resolve(stdout) : reject(new Error((stderr || stdout || `MultiCode exited with code ${code ?? "unknown"}`).trim()))));
    });
  }

  /**
   * The environment for a CLI or agent process. Anthropic credentials from
   * VS Code's own environment are removed unless `passThrough` is set, so a
   * room bills only what the host chose; Codex's directory is put on PATH when
   * it can be found, and folders of the open project are taken off it.
   */
  environment(credentials: AgentCredentials = {}): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (!credentials.passThrough) {
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    if (credentials.claudeApiKey) env.ANTHROPIC_API_KEY = credentials.claudeApiKey;
    const hostControl = [...(env[hostControlPathsVariable] ?? "").split(path.delimiter), ...this.hostControlPaths].filter(Boolean);
    if (hostControl.length) env[hostControlPathsVariable] = [...new Set(hostControl)].join(path.delimiter);
    const codexDirectory = this.codexDirectory();
    if (codexDirectory) {
      const pathKey = Object.keys(env).find((key) => key.toLocaleLowerCase() === "path") ?? "PATH";
      env[pathKey] = [codexDirectory, env[pathKey]].filter(Boolean).join(path.delimiter);
    }
    // On Windows, so that an older CLI set as multicode.executable, which does not set this itself, never runs a
    // program from the workspace it starts in. Only in the CLI's environment: process.env here is the extension host
    // every extension shares, and their language servers and scripts may rely on finding programs in their folder.
    skipCurrentDirectoryForPrograms(this.programLookup.platform, env);
    // The CLI does this for the PATH it is given, but the `node` that runs the CLI is found on PATH first.
    for (const folder of vscode.workspace.workspaceFolders ?? []) if (folder.uri.scheme === "file") leaveWorkspaceOutOfPath(folder.uri.fsPath, env);
    return env;
  }

  /** Whether the agent's program is there to host with. Only for what the picker says; the CLI still decides when hosting. */
  agentInstalled(provider: AgentProvider): boolean {
    return this.agentProgram(provider) !== undefined;
  }

  /**
   * The agent's program, as the CLI would look it up: the one set in User settings or the environment (`configured`),
   * else its name on PATH, never in the workspace. Undefined when it isn't there.
   */
  agentProgram(provider: AgentProvider, configured = agentExecutable(provider)): string | undefined {
    const env = this.environment({ passThrough: true });
    const program = configured || env[provider === "claude" ? "MULTICODE_CLAUDE_EXECUTABLE" : "MULTICODE_CODEX_EXECUTABLE"]?.trim() || provider;
    if ((this.programLookup.platform ?? process.platform) === "win32") return resolveWindowsCommand(program, this.programLookup.environment ?? env, this.programLookup.exists);
    const runs = this.programLookup.exists ?? ((candidate: string) => { try { accessSync(candidate, constants.X_OK); return statSync(candidate).isFile(); } catch { return false; } });
    if (program.includes("/")) return runs(program) ? program : undefined;
    return ((this.programLookup.environment ?? env).PATH ?? "").split(":").filter((directory) => path.posix.isAbsolute(directory)).map((directory) => path.posix.join(directory, program)).find(runs);
  }

  /** `multicode.codexExecutable`'s directory, or the Codex binary bundled with OpenAI's VS Code extension. */
  private codexDirectory(): string | undefined {
    const configured = agentExecutable("codex");
    if (configured && path.isAbsolute(configured) && existsSync(configured)) return path.dirname(configured);
    const codexExtension = vscode.extensions.getExtension("openai.chatgpt");
    if (!codexExtension) return undefined;
    const binRoot = path.join(codexExtension.extensionPath, "bin");
    try {
      for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = path.join(binRoot, entry.name);
        if (existsSync(path.join(directory, process.platform === "win32" ? "codex.exe" : "codex"))) return directory;
      }
    } catch { /* The Codex extension may use a different installation layout. */ }
    return undefined;
  }
}
