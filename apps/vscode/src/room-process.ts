import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { hostUiEnv, joinInviteEnv, parseSessionStatusEvent, sessionStatusFdEnv, type SessionStatusEvent } from "@multicode/protocol";
import type { AgentCredentials, CliCommand, MultiCodeCli } from "./cli.js";

/** Commander's refusal of a flag this CLI predates, such as --claude-sandbox from multicode.claudeSandbox. */
const unknownOption = /unknown option '(--[a-z0-9-]+)'/;
/** What a CLI that predates `joinInviteEnv` says when join gets its invite that way. */
const missingInvite = /missing required argument 'full-token'/;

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
 * `multicode join` for the bootstrap that checks the room and hands the connection to this window.
 * The invite goes in `env`, not `args`: a command line can be read by other users of the machine,
 * and the output channel shows it. With multicode.creditInPullRequests off it passes --no-credit,
 * so a CLI named by multicode.executable never sends the git name and email either.
 */
export function bootstrapJoin(invite: string, name: string, options: { relay?: string | undefined; credit: boolean }): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: ["join", "--name", name, "--bootstrap-only", ...(options.relay ? ["--relay", options.relay] : []), ...(options.credit ? [] : ["--no-credit"])],
    env: { [joinInviteEnv]: invite },
  };
}

export interface RoomProcessExit { code: number | null; signal: NodeJS.Signals | null; stopping: boolean }

/** The `multicode host`/`join` child of the current room. Imports nothing from vscode. */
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
  start(mode: "host" | "join", args: readonly string[], cwd: string, options: { credentials?: AgentCredentials | undefined; env?: NodeJS.ProcessEnv } = {}): void {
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
      env: { ...this.cli.environment(options.credentials), ...(mode === "host" ? { [hostUiEnv]: "loopback" } : {}), ...options.env, [sessionStatusFdEnv]: "3" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    this.child = child;
    const log = (data: Buffer) => this.output.append(data.toString());
    let refusedOption: string | undefined;
    let refusedInvite = false;
    child.stdout?.on("data", log);
    child.stderr?.on("data", (data: Buffer) => {
      log(data);
      refusedOption ??= unknownOption.exec(data.toString())?.[1];
      refusedInvite ||= mode === "join" && missingInvite.test(data.toString());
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
      if (refusedInvite) this.output.append("This MultiCode CLI is too old to take the room token privately. Update the CLI that multicode.executable names, or clear that setting to use the bundled one.\n");
      this.events.onExit({ code, signal, stopping: this.stopping });
    });
  }

  /** Ends the room: SIGINT, then SIGKILL after 10 s if the same child is still running. */
  stop(): void {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    // Not SIGTERM: that pauses a room for a restart, and Stop means end it.
    child.kill("SIGINT");
    setTimeout(() => { if (this.child === child) child.kill("SIGKILL"); }, 10_000);
  }

  /**
   * Lets go of the child first, so its exit reports nothing, then signals it.
   * SIGTERM pauses a hosted room, which the next window resumes; a fatal room error passes SIGINT to end it.
   */
  pause(signal: NodeJS.Signals = "SIGTERM"): void {
    const child = this.child;
    this.child = undefined;
    child?.kill(signal);
  }
}
