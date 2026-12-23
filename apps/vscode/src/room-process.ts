import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { claudeCommandsOptionalEnv, hostUiEnv, parseSessionStatusEvent, sessionStatusFdEnv, type SessionStatusEvent } from "@multicode/protocol";
import type { AgentCredentials, CliCommand, MultiCodeCli } from "./cli.js";

/** Commander's refusal of a flag this CLI predates, such as --claude-sandbox from multicode.claudeSandbox. */
const unknownOption = /unknown option '(--[a-z0-9-]+)'/;

/**
 * `multicode host` flags for multicode.codexMode: none for the default mode
 * (`defaultMode`, the setting's package.json default), so a custom
 * multicode.executable from before Codex had modes still starts a room.
 */
export function codexModeArguments(mode: string | undefined, defaultMode: string | undefined): string[] {
  return mode && mode !== defaultMode ? ["--agent-mode", mode] : [];
}

/**
 * `multicode host` flags for multicode.claudeSandbox and
 * multicode.claudeSandboxAllowedDomains: the allowlist only with the sandbox
 * on, and nothing at all with it off. The CLI checks each domain and refuses
 * a bad one with the reason, which the room's output shows.
 *
 * Never --no-claude-sandbox: a resumed room keeps the sandbox it was saved
 * with (a terminal-started sandbox survives a window reload), and older
 * bundled CLIs refuse flags they don't know.
 */
export function claudeSandboxArguments(sandbox: boolean | undefined, allowedDomains: unknown): string[] {
  if (!sandbox) return [];
  const domains = Array.isArray(allowedDomains) ? allowedDomains.filter((domain): domain is string => typeof domain === "string" && domain.trim() !== "") : [];
  return ["--claude-sandbox", ...domains.flatMap((domain) => ["--claude-sandbox-allow-domain", domain.trim()])];
}

/**
 * `multicode host` flags for multicode.claudeMcpServers or multicode.codexMcpServers; the CLI checks each name against
 * the host's Claude Code or Codex configuration.
 */
export function mcpServerArguments(servers: unknown): string[] {
  const names = Array.isArray(servers) ? servers.filter((name): name is string => typeof name === "string" && name.trim() !== "") : [];
  return [...new Set(names.map((name) => name.trim()))].flatMap((name) => ["--mcp-server", name]);
}

/**
 * `multicode host` flags for multicode.claudeCommands. The setting is the machine's, for every project, so a name is
 * passed only when this workspace has that command or skill (`missing` lists the rest); one that isn't a plain name
 * is passed for the CLI to refuse, so the host learns of the typo. The CLI reads and checks each file itself.
 */
export function claudeCommandArguments(commands: unknown, workspace: string, exists: (file: string) => boolean = existsSync): { args: string[]; missing: string[] } {
  const names = [...new Set((Array.isArray(commands) ? commands : []).filter((name): name is string => typeof name === "string" && name.trim() !== "").map((name) => name.trim().replace(/^\//, "")))];
  const present = (name: string) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)
    || exists(path.join(workspace, ".claude", "skills", name, "SKILL.md")) || exists(path.join(workspace, ".claude", "commands", `${name}.md`));
  return { args: names.filter(present).flatMap((name) => ["--claude-command", name]), missing: names.filter((name) => !present(name)) };
}

export interface RoomProcessExit { code: number | null; signal: NodeJS.Signals | null; stopping: boolean }

/** How long a host asked on its stdin to end the room may take before it is stopped. */
const endGraceMs = 5_000;

/**
 * Ends the room of a `multicode host` child: SIGINT, not SIGTERM, which pauses a room for a restart. On Windows Node
 * kills the process outright for any signal, so the room isn't ended and its participants wait out the host's away
 * window; there the host is told to end it on its stdin, and killed only if it hasn't by the time the grace runs out.
 */
function endRoom(child: ChildProcess): void {
  if (process.platform !== "win32" || !child.stdin?.writable) { child.kill("SIGINT"); return; }
  child.stdin.end("/end\n");
  const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT"); }, endGraceMs);
  child.once("exit", () => clearTimeout(timer));
}

/** The `multicode host` child of the current room (a window joins rooms itself). Imports nothing from vscode. */
export class RoomProcess {
  private child: ChildProcess | undefined;
  private stopping = false;

  constructor(
    private readonly cli: Pick<MultiCodeCli, "command" | "environment">,
    private readonly output: { append(text: string): void },
    private readonly events: { onStatus(event: SessionStatusEvent): void; onExit(exit: RoomProcessExit): void; onError(error: Error): void },
  ) {}

  get running(): boolean { return this.child !== undefined; }

  /**
   * `env` is added to the CLI environment, for the caller's own switches. A
   * host is asked for a loopback listener for this window's own room view
   * (`hostUiEnv`); a CLI that predates it ignores the variable.
   */
  start(mode: "host", args: readonly string[], cwd: string, options: { credentials?: AgentCredentials | undefined; env?: NodeJS.ProcessEnv } = {}): void {
    let command: CliCommand;
    try {
      command = this.cli.command();
    } catch (caught) {
      // No Node.js on PATH (Windows): reported as a failed spawn is, an error and then an exit, both after start
      // returns, so the caller's exit handling clears the room it has just set up.
      const error: NodeJS.ErrnoException = caught instanceof Error ? caught : new Error(String(caught));
      const code = typeof error.errno === "number" ? error.errno : null;
      process.nextTick(() => {
        this.events.onError(error);
        this.output.append(`\nMultiCode ${mode} session ended (code ${code ?? "unknown"}).\n`);
        this.events.onExit({ code, signal: null, stopping: false });
      });
      return;
    }
    this.stopping = false;
    // The CLI reports the room's state as JSON lines on fd 3 (see `sessionStatusFdEnv`); stdout and stderr are its text log.
    const child = spawn(command.executable, [...command.prefixArgs, ...args], {
      cwd,
      env: { ...this.cli.environment(options.credentials), [hostUiEnv]: "loopback", [claudeCommandsOptionalEnv]: "1", ...options.env, [sessionStatusFdEnv]: "3" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    this.child = child;
    // A host that exits as it is written to breaks the pipe; its exit is what gets reported.
    child.stdin?.on("error", () => undefined);
    const log = (data: Buffer) => this.output.append(data.toString());
    let refusedOption: string | undefined;
    child.stdout?.on("data", log);
    child.stderr?.on("data", (data: Buffer) => {
      log(data);
      refusedOption ??= unknownOption.exec(data.toString())?.[1];
    });
    createInterface({ input: child.stdio[3] as Readable }).on("line", (line) => {
      const event = parseSessionStatusEvent(line);
      if (event && this.child === child) this.events.onStatus(event);
    });
    child.once("error", (error) => this.events.onError(error));
    child.once("close", (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.output.append(`\nMultiCode ${mode} session ended (${signal ?? `code ${code ?? "unknown"}`}).\n`);
      if (refusedOption) this.output.append(`This MultiCode CLI does not support ${refusedOption}, which a MultiCode setting turned on. Update the CLI that multicode.executable names, or turn the setting off.\n`);
      this.events.onExit({ code, signal, stopping: this.stopping });
    });
  }

  /** Ends the room, then SIGKILL after 10 s if the same child is still running. */
  stop(): void {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    endRoom(child);
    setTimeout(() => { if (this.child === child) child.kill("SIGKILL"); }, 10_000);
  }

  /**
   * Lets go of the child first, so its exit reports nothing, then signals it.
   * SIGTERM pauses a hosted room, which the next window resumes; a fatal room error passes SIGINT to end it.
   */
  pause(signal: NodeJS.Signals = "SIGTERM"): void {
    const child = this.child;
    this.child = undefined;
    if (signal === "SIGINT" && child) endRoom(child);
    else child?.kill(signal);
  }
}
