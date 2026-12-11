import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import type { AgentProvider } from "@multicode/protocol";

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

/** Directories agents must never touch beyond `~/.multicode`; the CLI reads it into its agent policy. */
export const hostControlPathsVariable = "MULTICODE_HOST_CONTROL_PATHS";

/**
 * Settings that name a program to run. They are machine-scoped in package.json
 * and read from User settings only: a shared mirror's .vscode/settings.json,
 * which a prompter can get the agent to write, must not choose a program.
 */
export const executableSettings = ["executable", "codexExecutable", "claudeExecutable"] as const;
export type ExecutableSetting = (typeof executableSettings)[number];

/**
 * An executable setting's User (or remote machine) value, else its default.
 * Workspace values are skipped here too, not only by VS Code's scope check.
 */
export function executableSetting(key: ExecutableSetting): string {
  const values = vscode.workspace.getConfiguration("multicode").inspect<string>(key);
  return (values?.globalValue ?? values?.defaultValue ?? "").trim();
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
  void vscode.window.showWarningMessage(
    `MultiCode now ignores executable paths in workspace settings (${names}). Set them in your User settings instead.`,
    "Open User Settings",
  ).then((choice) => {
    if (choice) void vscode.commands.executeCommand("workbench.action.openGlobalSettings", { query: names.split(", ")[0] });
  });
  return true;
}

/**
 * The text of each folder's .vscode/settings.json and of the .code-workspace
 * file, without block or whole-line comments. VS Code drops machine-scoped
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
      return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    } catch {
      return "";
    }
  }));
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
  ) {}

  command(): CliCommand {
    const configured = executableSetting("executable") || "multicode";
    if (configured !== "multicode") return { executable: configured, prefixArgs: [] };

    const bundledCli = path.join(this.extensionPath, "dist/multicode-cli.mjs");
    if (existsSync(bundledCli)) return { executable: "node", prefixArgs: [bundledCli] };
    const developmentCli = path.resolve(this.extensionPath, "../../packages/cli/dist/index.js");
    if (existsSync(developmentCli)) return { executable: "node", prefixArgs: [developmentCli] };
    return { executable: configured, prefixArgs: [] };
  }

  /** Run a short CLI command, echoing its output to the MultiCode channel. Resolves with stdout; rejects with the error text. */
  run(args: string[], cwd: string): Promise<string> {
    const command = this.command();
    return new Promise((resolve, reject) => {
      const child = spawn(command.executable, [...command.prefixArgs, ...args], { cwd, env: this.environment() });
      let stdout = ""; let stderr = "";
      child.stdout.on("data", (data: Buffer) => { const text = data.toString(); stdout += text; this.output.append(text); });
      child.stderr.on("data", (data: Buffer) => { const text = data.toString(); stderr += text; this.output.append(text); });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve(stdout) : reject(new Error((stderr || stdout || `MultiCode exited with code ${code ?? "unknown"}`).trim())));
    });
  }

  /**
   * The environment for a CLI or agent process. Anthropic credentials from
   * VS Code's own environment are removed unless `passThrough` is set, so a
   * room bills only what the host chose; Codex's directory is put on PATH when
   * it can be found.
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
    return env;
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
