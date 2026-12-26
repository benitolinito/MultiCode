import { type AgentPolicyOptions, type AgentVersionCheck, checkAgentVersion, createAgentAdapter, parseMcpServerNames, parseProjectCommandNames, readProjectCommands, startedBy, parseSandboxDomains, readClaudeMcpServers, resolveWindowsCommand, sandboxDomainWarnings } from "@multicode/agent-adapters";
import {
  type AgentAdapter,
  type AgentEvent,
  type AgentConversationTurn,
  type AgentInputAnswers,
  type AgentPermissionMode,
  type AgentLogin,
  type AgentProvider,
  type RoomParticipant,
  type SessionStatusEvent,
  agentModesOf,
  agentStatus,
  claudeCommandsOptionalEnv,
  hostControlPathsVariable,
  parseAgentPermissionMode,
} from "@multicode/protocol";
import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { committedFileCheck, repositoryConfigFiles, repositoryControlFiles, repositoryGitDirectories } from "@multicode/workspace";
import { execAgentFile } from "./agent-exec.js";
import { agentDiagnostics } from "./agent-log.js";
import { agentRunError, detectAgentLogin, hasPlanConsent, loginFolder, onlyInProject, planConsentText, rememberPlanConsent } from "./agent-login.js";
import {
  claudeAuthDetail,
  claudeAuthMode,
  claudeEnvironment,
  claudeSubscriptionNotice,
  explicitClaudeAuthMode,
  preflightClaudeAuthentication,
  type ClaudeAuthMode,
} from "./claude-auth.js";
import { emitSessionStatus, uiEventsEnabled } from "./ui-events.js";
import { type LastAgentSession, readAgentConversation, readLastAgentConversation, recordAgentSession } from "./agent-session.js";
import { err, out } from "./output.js";

export function agentProvider(value: string): AgentProvider {
  if (value === "codex" || value === "claude") return value;
  throw new Error(`Unsupported agent provider: ${value}. Use codex or claude.`);
}

export function agentExecutable(provider: AgentProvider, configured?: string): string {
  return configured?.trim() || (provider === "claude" ? process.env.MULTICODE_CLAUDE_EXECUTABLE?.trim() : process.env.MULTICODE_CODEX_EXECUTABLE?.trim()) || provider;
}

/** The last line a `--version` style command prints, or null when it cannot run or takes longer than `timeoutMs`. */
export function versionOf(command: string, args: string[], timeoutMs = 5_000): Promise<string | null> {
  return new Promise((resolve) => {
    execAgentFile(command, args, { encoding: "utf8", timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve(error ? null : (stdout || stderr).trim().split("\n").at(-1) ?? null);
    });
  });
}

/** The file `command` runs: itself when it names a path, else the first match on PATH (unchanged when there is none). */
export async function resolveExecutable(command: string, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  // On Windows, as Windows looks it up: through PATHEXT, never npm's extensionless shell script beside `claude.cmd`.
  if (command.includes("/") || command.includes("\\")) {
    const resolved = path.resolve(command);
    return process.platform === "win32" ? resolveWindowsCommand(resolved, environment) ?? resolved : resolved;
  }
  if (process.platform === "win32") return resolveWindowsCommand(command, environment) ?? command;
  for (const directory of (environment.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return command;
}

/** Whether an agent's executable is there to run: the file it names, or one of that name on PATH. */
async function executableExists(executable: string, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const resolved = await resolveExecutable(executable, environment);
  return path.isAbsolute(resolved) && await access(resolved).then(() => true, () => false);
}

/** The agents installed here, Codex first: those whose executable is on PATH or named in the environment. */
export async function installedAgents(environment: NodeJS.ProcessEnv = process.env): Promise<AgentProvider[]> {
  const found = await Promise.all((["codex", "claude"] as const).map(async (provider) => await executableExists(agentExecutable(provider), environment) ? [provider] : []));
  return found.flat();
}

/**
 * The agent a new room runs: the one asked for, or else the one installed, Codex if both are. An `agentExecutable` alone means
 * Codex. Neither being installed is an error here, before a room is opened for an agent that can't start.
 */
export async function chooseHostAgent(requested: { agent?: string | undefined; agentExecutable?: string | undefined }, environment: NodeJS.ProcessEnv = process.env): Promise<AgentProvider> {
  if (requested.agent !== undefined) return agentProvider(requested.agent);
  if (requested.agentExecutable?.trim()) return "codex";
  const [installed] = await installedAgents(environment);
  if (installed) return installed;
  const project = onlyInProject(agentExecutable("codex"), environment) ?? onlyInProject(agentExecutable("claude"), environment);
  throw new Error(`Neither Codex nor Claude Code is installed. ${project ? `${project} ` : ""}Install one and sign in, or pass --agent and --agent-executable <path>.`);
}

/** The agent binary's version against the contract; undefined when it cannot be run. */
export async function agentVersionCheck(provider: AgentProvider, executable: string): Promise<(AgentVersionCheck & { output: string; executablePath: string }) | undefined> {
  const [output, executablePath] = await Promise.all([versionOf(executable, ["--version"]), resolveExecutable(executable)]);
  return output === null ? undefined : { ...checkAgentVersion(provider, output, executablePath), output, executablePath };
}

/**
 * Starts the agent version check at host start, alongside the sign-in
 * preflight. Call the returned function once the room is up: it waits at most
 * `capMs` more, so a slow check never delays the room, and warns only about a
 * binary older than the contract minimum (one stderr line and one
 * 'agent-version' status event). Newer, unreadable and missing binaries say
 * nothing here; `multicode doctor` reports them, and adapter.start reports a
 * missing binary.
 */
export function startAgentVersionWarning(
  provider: AgentProvider,
  executablePath: string | undefined,
  report: { warn: (line: string) => void; emit: (event: SessionStatusEvent) => void } = { warn: (line) => console.error(line), emit: emitSessionStatus },
  capMs = 1_500,
): () => Promise<void> {
  const check = agentVersionCheck(provider, agentExecutable(provider, executablePath)).catch(() => undefined);
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([check, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), capMs); })]);
    clearTimeout(timer);
    if (result?.status !== "older" || !result.version || !result.message) return;
    report.warn(err.warning(result.message));
    report.emit({ kind: "agent-version", provider, version: result.version, status: "older", message: result.message });
  };
}

export interface AgentLaunchOptions {
  agent: string;
  agentExecutable?: string;
  claudeAuth?: string;
  /** The starting approval mode: ask, auto-edit, or plan, or (Codex) sandboxed; defaultAgentMode otherwise. */
  agentMode?: string;
  /** The older, Claude-only spelling of `agentMode`, still passed by the VS Code extension. */
  claudeMode?: string;
  claudeProjectSettings?: boolean;
  /**
   * Run Claude's Bash commands in Claude Code's sandbox, which cannot read
   * `~/.multicode` or credentials (--claude-sandbox). False is
   * --no-claude-sandbox, which turns off a resumed room's saved sandbox;
   * undefined (neither flag) keeps it.
   */
  claudeSandbox?: boolean;
  /** The only domains sandboxed commands may reach (--claude-sandbox-allow-domain, repeatable); none by default. Needs claudeSandbox. */
  claudeSandboxAllowDomain?: string[];
  /** The host's MCP servers the room may use (--mcp-server, repeatable), from the agent's own configuration. */
  mcpServer?: string[];
  /** The project's commands and skills the room may run with `/name` (--claude-command, repeatable): Claude only. */
  claudeCommand?: string[];
  /** Continue the agent's previous conversation in this workspace. */
  resume?: boolean;
  /** The older spelling of `resume`, from when only Claude could. */
  resumeClaude?: boolean;
  /** Continue this earlier conversation from the workspace (--resume-conversation), as `multicode conversations` lists it. Takes precedence over `resume`. */
  resumeConversation?: string;
  /** Continue this conversation, as saved with a paused room. Takes precedence over `resume`. */
  resumeSessionId?: string;
  /** The saved room's turns in that conversation (SavedRoom.agent.conversation), for rewinding it. */
  conversationTurns?: AgentConversationTurn[];
  /** Tell the room which mode the agent started in: a resumed room saved before its agent had modes (see legacyModeNotice). */
  announceMode?: boolean;
}

/**
 * The approval mode an agent starts in when none is chosen. Codex keeps the
 * policy its rooms always had (`sandboxed`); the extension's
 * multicode.codexMode default and the Codex adapter's are tested against it.
 */
export function defaultAgentMode(provider: AgentProvider): AgentPermissionMode {
  return provider === "codex" ? "sandboxed" : "ask";
}

/** The room notice for a resumed room saved before its agent had approval modes, once it runs in `mode`. */
export function legacyModeNotice(threadId: string, displayName: string, mode: string): Extract<AgentEvent, { type: "agent.status" }> {
  return agentStatus(threadId, "mode", `${displayName} now uses ${mode} mode; the host can change it with /mode`);
}

/**
 * The agent policy's host inputs, built once per agent: host-control paths
 * from the environment, and the repository's git directories, the config
 * files git reads and the workspace files its git config pulls in. A workspace git cannot read keeps
 * the built-in rules only.
 */
export async function agentPolicyOptions(cwd: string = process.cwd(), environment: NodeJS.ProcessEnv = process.env): Promise<AgentPolicyOptions> {
  const hostControlPaths = (environment[hostControlPathsVariable] ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry && path.isAbsolute(entry));
  const [gitDirectories, extraProtected, gitConfigFiles, isCommittedFile] = await Promise.all([
    repositoryGitDirectories(cwd).catch(() => []),
    repositoryControlFiles(cwd).catch(() => []),
    repositoryConfigFiles(cwd).catch(() => []),
    committedFileCheck(cwd).catch(() => undefined),
  ]);
  return {
    ...(hostControlPaths.length ? { hostControlPaths } : {}),
    ...(gitDirectories.length ? { gitDirectories } : {}),
    ...(extraProtected.length ? { extraProtected } : {}),
    ...(gitConfigFiles.length ? { gitConfigFiles } : {}),
    ...(isCommittedFile ? { isCommittedFile } : {}),
  };
}

/**
 * The approval mode to start the agent in, from --agent-mode or its Claude
 * alias --claude-mode; undefined leaves the agent's default (defaultAgentMode).
 * Throws when the two disagree, or when the agent cannot take the flags or
 * the mode it was given.
 */
export function resolveAgentMode(options: Pick<AgentLaunchOptions, "agent" | "agentMode" | "claudeMode" | "claudeProjectSettings" | "claudeSandbox" | "claudeSandboxAllowDomain" | "mcpServer" | "claudeCommand">): AgentPermissionMode | undefined {
  const provider = agentProvider(options.agent);
  if (provider !== "claude" && options.claudeCommand?.length) throw new Error("--claude-command requires --agent claude: Codex has no project commands MultiCode can run for the room");
  parseProjectCommandNames(options.claudeCommand ?? []);
  parseMcpServerNames(options.mcpServer ?? []);
  const allowDomains = options.claudeSandboxAllowDomain?.length;
  if (provider !== "claude" && (options.claudeMode || options.claudeProjectSettings || options.claudeSandbox || allowDomains)) throw new Error("--claude-mode, --claude-project-settings, --claude-sandbox and --claude-sandbox-allow-domain require --agent claude");
  // claudeSandbox false is --no-claude-sandbox: not asking for the sandbox, so Codex may take it.
  if (allowDomains && options.claudeSandbox === false) throw new Error("--no-claude-sandbox turns the sandbox off, so it can't take --claude-sandbox-allow-domain; pass one or the other");
  if (allowDomains && !options.claudeSandbox) throw new Error("--claude-sandbox-allow-domain requires --claude-sandbox");
  if (allowDomains) parseSandboxDomains(options.claudeSandboxAllowDomain ?? []);
  const agentMode = options.agentMode === undefined ? undefined : parseAgentPermissionMode(options.agentMode);
  const claudeMode = options.claudeMode === undefined ? undefined : parseAgentPermissionMode(options.claudeMode);
  if (agentMode && claudeMode && agentMode !== claudeMode) throw new Error(`--agent-mode ${agentMode} and --claude-mode ${claudeMode} disagree; pass one of them`);
  const mode = agentMode ?? claudeMode;
  if (mode === "sandboxed" && provider !== "codex") throw new Error("Only Codex rooms have a sandboxed mode; use ask, auto-edit, or plan");
  return mode;
}

/**
 * How an agent starts a shared MCP server: this CLI's hidden `mcp-filter` command for Codex (behind MultiCode's resource
 * filter) or `mcp-start` for Claude, as built JavaScript run by the same Node.js, followed by the server's own command. None of this process's Node flags
 * are passed on: Claude Code starts it in the room's workspace, where a loader named by a flag (`--import tsx` when
 * the CLI runs from source) would resolve from a `node_modules` the agent can write. Run from source, it is
 * the package's build next to it, which must exist.
 */
export function mcpServerCommand(run: "mcp-filter" | "mcp-start", execPath = process.execPath, entry = process.argv[1], exists: (file: string) => boolean = existsSync): { command: string; args: string[] } {
  if (!entry || !path.isAbsolute(entry)) throw new Error("MultiCode can't share MCP servers with a room: it can't tell where its own CLI is");
  let cli = entry;
  if (/\.[cm]?tsx?$/.test(entry)) {
    cli = path.resolve(path.dirname(entry), "..", "dist", "index.js");
    if (!exists(cli)) throw new Error(`MultiCode can't share MCP servers with a room from its source: build the CLI first (npm run build), so the room's MCP servers start behind ${cli}`);
  }
  return { command: execPath, args: [cli, run, "--"] };
}

/** Where the launch reports a Claude sandbox it carried on or dropped: the host's terminal (stderr) by default. */
export interface LaunchNotices { info(line: string): void; warn(line: string): void }

export const terminalNotices: LaunchNotices = {
  info: (line) => console.error(err.info("◆", line)),
  warn: (line) => console.error(err.warning(line)),
};

/** How the notices of keptClaudeSandbox name where the sandbox came from, and how to start without it. */
const sandboxSources = {
  room: { from: "the paused room", restart: "start a new room" },
  conversation: { from: "the previous conversation", restart: "start a new conversation (without --resume)" },
} as const;

/**
 * The Claude sandbox an agent that carries on earlier work runs in, as launch
 * options to add: a resumed paused room's saved sandbox, or the one recorded
 * with the conversation --resume continues in a new room. Like the model and
 * mode, the flags choose otherwise: --claude-sandbox replaces it and its
 * domains (already in `requested`), and --no-claude-sandbox turns it off.
 * With neither, it carries on, so a host who resumes without retyping the
 * flag never gets Claude unsandboxed by accident. A damaged one (`damaged`)
 * carries on with no allowed domains.
 */
export function keptClaudeSandbox(requested: Pick<AgentLaunchOptions, "claudeSandbox">, kept: { allowedDomains: readonly string[]; damaged?: boolean } | undefined, source: keyof typeof sandboxSources, notices: LaunchNotices): Pick<AgentLaunchOptions, "claudeSandbox" | "claudeSandboxAllowDomain"> {
  const { from, restart } = sandboxSources[source];
  if (!kept || requested.claudeSandbox === true) return {};
  if (requested.claudeSandbox === false) {
    notices.warn(`Turned off the Claude sandbox ${from} was started with (--no-claude-sandbox): approved shell commands run without it.`);
    return {};
  }
  const turnOff = `To turn it off, ${restart} or pass --no-claude-sandbox.`;
  if (kept.damaged) notices.warn(`Kept the Claude sandbox from ${from} with no allowed domains: its recorded settings were damaged. ${turnOff}`);
  else notices.info(`Kept the Claude sandbox from ${from}${kept.allowedDomains.length ? ` (allowed domains: ${kept.allowedDomains.join(", ")})` : ""}. ${turnOff}`);
  return { claudeSandbox: true, claudeSandboxAllowDomain: [...kept.allowedDomains] };
}

/** The allowed domains of the Claude sandbox each adapter adapterFor built runs in (none: no sandbox), as rememberAgentSession records it. */
const adapterSandboxes = new WeakMap<AgentAdapter, readonly string[] | null>();

/**
 * The Claude sandbox `adapter` runs in, as launch options: what adapterFor
 * decided, a sandbox kept from the conversation --resume continued included.
 * An adapter adapterFor did not build (a test's stand-in) has `launch`'s.
 */
export function launchedClaudeSandbox(adapter: AgentAdapter, launch: Pick<AgentLaunchOptions, "claudeSandbox" | "claudeSandboxAllowDomain">): Pick<AgentLaunchOptions, "claudeSandbox" | "claudeSandboxAllowDomain"> {
  if (!adapterSandboxes.has(adapter)) return launch;
  const domains = adapterSandboxes.get(adapter);
  return domains ? { claudeSandbox: true, claudeSandboxAllowDomain: [...domains] } : {};
}

/**
 * Starts the room's agent. `diagnostics.roomId` labels its lines in the
 * host's agent log, where its stderr goes instead of the room.
 *
 * --resume continues the workspace's recorded conversation, and
 * --resume-conversation one of its earlier ones (a paused room passes its own
 * as `resumeSessionId` instead); for Claude it also keeps the
 * sandbox recorded with it (see keptClaudeSandbox), decided here with the
 * conversation so the adapter and the room's policy statement both have it.
 */
export async function adapterFor(options: AgentLaunchOptions, diagnostics: { roomId?: string } = {}, notices: LaunchNotices = terminalNotices): Promise<AgentAdapter> {
  const provider = agentProvider(options.agent);
  const executable = agentExecutable(provider, options.agentExecutable);
  const onDiagnostic = agentDiagnostics(provider, diagnostics.roomId ? { roomId: diagnostics.roomId } : {}).sink;
  const name = provider === "claude" ? "Claude" : "Codex";
  let resumeSessionId = options.resumeSessionId;
  let recorded: LastAgentSession | undefined;
  if (resumeSessionId) console.log(out.success(`${out.label(`Resuming ${name} conversation`)} ${out.muted(resumeSessionId)}`));
  else if (options.resumeConversation) {
    recorded = await readAgentConversation(provider, process.cwd(), options.resumeConversation);
    // Only a recorded one: its sandbox is kept with it, and an unrecorded conversation's is unknown.
    if (!recorded) throw new Error(`This workspace hosted no ${name} conversation ${options.resumeConversation}; \`multicode conversations --agent ${provider}\` lists the ones it did`);
    resumeSessionId = recorded.sessionId;
    console.log(out.success(`${out.label(`Resuming ${name} conversation`)} ${out.muted(resumeSessionId)}`));
  } else if (options.resume || options.resumeClaude) {
    recorded = await readLastAgentConversation(provider, process.cwd());
    resumeSessionId = recorded?.sessionId;
    if (resumeSessionId) console.log(out.success(`${out.label(`Resuming ${name} conversation`)} ${out.muted(resumeSessionId)}`));
    else console.log(out.muted(`No previous ${name} conversation for this workspace; starting a new one.`));
  }
  const launch: AgentLaunchOptions = provider === "claude" ? { ...options, ...keptClaudeSandbox(options, recorded?.claudeSandbox, "conversation", notices) } : options;
  const permissionMode = resolveAgentMode(launch);
  const policy = await agentPolicyOptions();
  if (provider !== "claude") {
    // Codex checks the names against its own configuration as the room's thread opens.
    const mcpServers = parseMcpServerNames(launch.mcpServer ?? []);
    if (mcpServers.length) console.log(out.muted(`MCP servers shared with the room: ${mcpServers.join(", ")}. Every call to one asks the room unless a PermissionRequest hook you trusted in Codex allows it, it acts with your access to that service, and the room can't read its resources.`));
    const codexOptions = {
      ...(resumeSessionId ? { resumeThreadId: resumeSessionId } : {}),
      ...(mcpServers.length ? { mcpServers, mcpFilter: mcpServerCommand("mcp-filter") } : {}),
    };
    const codex = hostAgent = createAgentAdapter({ provider, executablePath: executable, environment: { ...process.env }, onDiagnostic, policy, ...(permissionMode ? { permissionMode } : {}), ...(Object.keys(codexOptions).length ? { codex: codexOptions } : {}) });
    adapterSandboxes.set(codex, null);
    return codex;
  }
  const steering = claudeSteering();
  const mcpServers = await readClaudeMcpServers(parseMcpServerNames(launch.mcpServer ?? []), process.cwd());
  const shared = Object.keys(mcpServers);
  if (shared.length) console.log(out.muted(`MCP servers shared with the room: ${shared.join(", ")}. Every call to one asks the room, and it acts with your access to that service.`));
  // From VS Code's machine-wide list, a command this workspace can't offer is left out; typed by hand, it stops the start.
  const optionalCommands = process.env[claudeCommandsOptionalEnv] === "1";
  const projectCommands = await readProjectCommands(parseProjectCommandNames(launch.claudeCommand ?? []), process.cwd(),
    optionalCommands ? { onSkipped: (name, why) => console.error(err.warning(`The room can't run /${name}: ${why}.`)) } : {});
  if (projectCommands.length) console.log(out.muted(`Project commands the room can run: ${projectCommands.map((command) => `/${command.name}`).join(", ")}. Everyone sees their names, and their tool calls ask the room like any prompt's.`));
  const allowedDomains = launch.claudeSandbox ? parseSandboxDomains(launch.claudeSandboxAllowDomain ?? []) : [];
  if (launch.claudeSandbox) console.log(out.muted(`Claude sandbox: approved shell commands run in Claude Code's sandbox, which cannot read MultiCode's room secrets or your credentials and ${allowedDomains.length ? `can reach only ${allowedDomains.join(", ")}` : "has no network"}`));
  for (const warning of sandboxDomainWarnings(allowedDomains)) console.error(err.warning(warning));
  if (steering === "inject") console.log(out.muted(`Claude steering: in-loop when the Claude Code version supports it (${claudeSteeringVariable}=inject)`));
  const adapter = hostAgent = createAgentAdapter({
    provider,
    executablePath: executable,
    environment: claudeEnvironment(claudeAuthMode(launch.claudeAuth), process.env),
    onDiagnostic,
    // The sandbox rides in the policy options, which the adapter factory passes through whole.
    policy: { ...policy, ...(launch.claudeSandbox ? { claudeSandbox: true, ...(allowedDomains.length ? { claudeSandboxAllowedDomains: allowedDomains } : {}) } : {}) },
    ...(permissionMode ? { permissionMode } : {}),
    claude: {
      ...(launch.claudeProjectSettings ? { loadProjectSettings: true } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      // Only with the conversation they were saved with, never one --resume found.
      ...(resumeSessionId && resumeSessionId === options.resumeSessionId && options.conversationTurns?.length ? { conversationTurns: options.conversationTurns } : {}),
      ...(shared.length ? { mcpServers: startedBy(mcpServerCommand("mcp-start"), mcpServers) } : {}),
      ...(projectCommands.length ? { projectCommands } : {}),
      steering,
    },
  });
  adapterSandboxes.set(adapter, launch.claudeSandbox ? allowedDomains : null);
  return adapter;
}

/** Opts the host into Claude in-loop steering while it is dogfooded. There is no UI for it. */
export const claudeSteeringVariable = "MULTICODE_CLAUDE_STEERING";

/**
 * How Claude steers reach a running turn: `inject` (priority 'next', folded
 * into the turn when the running Claude Code passes the adapter's capability
 * and version gate) only when the variable says so; otherwise the default
 * interrupt-and-resend.
 */
export function claudeSteering(environment: NodeJS.ProcessEnv = process.env): "inject" | "interrupt" {
  return environment[claudeSteeringVariable]?.trim().toLowerCase() === "inject" ? "inject" : "interrupt";
}

/**
 * Records a started conversation, with the Claude sandbox its adapter runs in,
 * so `--resume` can continue it in that sandbox; `title`, a prompt it ran,
 * names it in `multicode conversations` until it has a name.
 */
export async function rememberAgentSession(adapter: AgentAdapter, threadId: string, title?: string): Promise<void> {
  const domains = adapterSandboxes.get(adapter);
  await recordAgentSession(adapter.provider, process.cwd(), threadId, { ...(domains ? { claudeSandbox: { allowedDomains: domains } } : {}), ...(title ? { title } : {}) }).catch((error: unknown) => {
    console.error(err.warning(`Could not record the conversation for --resume: ${error instanceof Error ? error.message : String(error)}`));
  });
}

/** The mode, model and policy enforcement each adapter's room last heard about. */
const publishedAgentConfigs = new WeakMap<AgentAdapter, string>();

const publishedKey = (adapter: AgentAdapter) => {
  const { permissionMode, model, policy } = adapter.configuration();
  // Enforcement too: Claude's sandbox can turn out unavailable after the room started.
  return JSON.stringify([permissionMode ?? null, model ?? null, policy?.enforcement ?? null]);
};

/** Records that the room now has the adapter's current mode and model. */
export function markAgentConfigPublished(adapter: AgentAdapter): void {
  publishedAgentConfigs.set(adapter, publishedKey(adapter));
}

/**
 * True once per change when the agent changes its mode or model on its own,
 * such as leaving plan mode after an approved plan, or Claude switching to a
 * fallback model after a refusal.
 */
export function agentConfigChanged(adapter: AgentAdapter): boolean {
  const key = publishedKey(adapter);
  if (publishedAgentConfigs.get(adapter) === key) return false;
  publishedAgentConfigs.set(adapter, key);
  return true;
}

/** Changes the host's agent approval policy and republishes the room configuration. */
export async function changeAgentMode(adapter: AgentAdapter, value: unknown, publish: () => void): Promise<{ mode: string }> {
  const config = adapter.configuration();
  if (!adapter.setPermissionMode || !config.permissionMode) throw new Error(`${config.displayName} does not support approval modes`);
  const mode = parseAgentPermissionMode(value);
  const modes = agentModesOf(config);
  if (!modes.includes(mode)) throw new Error(`${config.displayName} has no ${mode} mode; use ${modes.join(", ")}`);
  await adapter.setPermissionMode(mode);
  // The agent can keep a narrower mode than the one asked for (Claude Code names the mode in effect); report that one.
  const applied = adapter.configuration().permissionMode ?? mode;
  markAgentConfigPublished(adapter);
  publish();
  console.error(err.info("◆", `Agent mode: ${applied}`));
  return { mode: applied };
}

/** Asks a yes/no question on the terminal; undefined when there is no one to ask. */
type ConsentPrompt = (question: { title: string; detail: string }) => Promise<boolean | undefined>;

const terminalConsent: ConsentPrompt = async ({ title, detail }) => {
  if (!process.stdin.isTTY || !process.stdout.isTTY || uiEventsEnabled()) return undefined;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\n${err.warning(title)}\n${out.muted(detail)}`);
    const answer = await terminal.question(`${out.label("Host with it?")} ${out.muted("[y/N]")} `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
};

/** What the host is told when a room it starts bills an API key per token: easy to miss when a key sits in the environment. */
export function apiKeyBillingNotice(provider: AgentProvider, label: string): string {
  const instead = provider === "claude" ? "To use your Claude.ai plan instead, unset ANTHROPIC_API_KEY or pass --claude-auth subscription." : "To use your ChatGPT plan instead, run `codex login`.";
  return `This room is billed per token to your ${label}: every prompt, yours and your teammates', costs money. ${instead}`;
}

/**
 * Works out how the agent is billed before a room starts. Without an explicit
 * --claude-auth, MultiCode asks the agent CLI how it is signed in: API keys,
 * cloud providers, and company gateways start right away; a Claude.ai or
 * ChatGPT plan needs the host's consent once, because teammates' prompts will
 * count against it. Returns the Claude auth mode the room should use.
 */
export async function preflightAgentAuthentication(
  provider: AgentProvider,
  executablePath: string | undefined,
  authModeValue: string | undefined,
  consent: ConsentPrompt = terminalConsent,
  dataDirectory?: string,
  projectSettings = false,
): Promise<ClaudeAuthMode | undefined> {
  const executable = agentExecutable(provider, executablePath);
  const explicit = provider === "claude" ? explicitClaudeAuthMode(authModeValue) : undefined;
  if (explicit) {
    // An API key in the environment, and "auto", are taken without running Claude: a missing one would only show once the room is open.
    if (!await executableExists(executable)) throw agentRunError(executable, "ENOENT");
    const status = await preflightClaudeAuthentication(executable, explicit, process.env, loginFolder(projectSettings));
    if (status) console.log(out.success(`${out.label("Claude sign-in")} ${out.muted(claudeAuthDetail(status.source, status.source === "api-key" ? status.authMethod : status.subscriptionType))}`));
    if (explicit === "subscription" && !await hasPlanConsent("claude", dataDirectory)) console.error(err.warning(claudeSubscriptionNotice));
    return explicit;
  }

  const name = provider === "claude" ? "Claude" : "Codex";
  let login: AgentLogin;
  try {
    login = await detectAgentLogin(provider, executable, process.env, undefined, loginFolder(projectSettings));
  } catch (error) {
    // Codex may use a custom model provider that `codex login status` knows nothing about. One that can't be run at all has a system error's code.
    if (provider === "codex" && (error as NodeJS.ErrnoException).code === undefined) { console.error(err.warning(`Could not check how Codex is signed in: ${error instanceof Error ? error.message : String(error)}`)); return undefined; }
    throw error;
  }

  if (login.kind === "signed-out") {
    if (provider === "claude") throw new Error("Claude isn't signed in. Run `claude auth login`, or set ANTHROPIC_API_KEY, then try again.");
    console.error(err.warning("Codex isn't signed in (run `codex login`). Continuing in case Codex uses another model provider."));
    return undefined;
  }

  if (login.kind === "plan" && !await hasPlanConsent(provider, dataDirectory)) {
    const text = planConsentText(login);
    const accepted = await consent(text);
    if (accepted === undefined) {
      if (provider === "claude") throw new Error(`Claude is signed in with your ${login.label}. ${text.detail} To host with the plan anyway, pass --claude-auth subscription.`);
      console.error(err.warning(`Hosting on your ${login.label}. ${text.detail}`));
    } else if (!accepted) {
      throw new Error(provider === "claude" ? "Hosting cancelled. Set ANTHROPIC_API_KEY to host with an Anthropic API key instead." : "Hosting cancelled. Run `codex login --with-api-key` to host with an OpenAI API key instead.");
    } else {
      await rememberPlanConsent(provider, dataDirectory);
    }
  }

  if (login.kind === "api-key") console.error(err.warning(apiKeyBillingNotice(provider, login.label)));
  else console.log(out.success(`${out.label(`${name} sign-in`)} ${out.muted(login.label)}`));
  return login.claudeAuth;
}

export function structuredAnswerCommand(value: string): { requestId: string; answers: AgentInputAnswers | null } | undefined {
  const match = /^\/answer\s+(\S+)\s+([\s\S]+)$/.exec(value);
  if (!match) return undefined;
  const requestId = match[1] as string;
  const raw = (match[2] as string).trim();
  if (raw === "cancel") return { requestId, answers: null };
  return { requestId, answers: parseAgentInputAnswers(JSON.parse(raw) as unknown) };
}

function parseAgentInputAnswers(parsed: unknown): AgentInputAnswers | null {
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Structured answers must be a JSON object or 'cancel'");
  for (const [questionId, answer] of Object.entries(parsed as Record<string, unknown>)) {
    if (!questionId || questionId.length > 512) throw new Error("Structured answer question IDs must be 1–512 characters");
    if (typeof answer === "string") { if (answer.length > 10_000) throw new Error("Structured answers must be at most 10,000 characters"); continue; }
    if (!Array.isArray(answer) || answer.length > 20 || !answer.every((item) => typeof item === "string" && item.length <= 1_000)) throw new Error("Each structured answer must be a string or string array");
  }
  return parsed as AgentInputAnswers;
}

/** The agent adapterFor last created, which names the agent in host messages. */
let hostAgent: AgentAdapter | undefined;

/**
 * Cancels an agent's question after 1.5 s when no one in the room can answer
 * it. `participants` is read again then, so a reviewer who joins (or whose
 * window reconnects) meanwhile keeps the question. `agentName` defaults to the
 * agent adapterFor started.
 */
export function denyUnsupportedStructuredInput(
  event: Extract<AgentEvent, { type: "input.requested" }>,
  participants: () => Iterable<RoomParticipant>,
  resolve: (requestId: string, answers: AgentInputAnswers | null) => Promise<void>,
  agentName: string = hostAgent?.configuration().displayName ?? "The agent",
): void {
  const answerable = () => [...participants()].some((participant) => participant.capabilities.includes("reviewer") && participant.protocolCapabilities?.includes("structured-input-v1"));
  if (process.stdin.isTTY || process.env.MULTICODE_TUI_CHILD === "1" || answerable()) return;
  const timer = setTimeout(() => {
    if (answerable()) return;
    void resolve(event.requestId, null).catch(() => undefined);
    console.error(err.warning(`${agentName}'s question was cancelled because no connected reviewer supports structured input.`));
  }, 1_500);
  timer.unref();
}
