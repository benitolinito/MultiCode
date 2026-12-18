import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  CanUseTool,
  EffortLevel,
  HookCallback,
  ModelInfo,
  McpServerConfig,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  query as sdkQuery,
  SandboxSettings,
  PreSkillShellCommandHookInput,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKControlSetPermissionModeResponse,
  SyncHookJSONOutput,
  SDKMessage,
  SDKMessageOrigin,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentAdapter,
  AgentConfig,
  AgentConversationTurn,
  AgentPermissionMode,
  AgentEvent,
  AgentInputAnswers,
  AgentModel,
  AgentPlanItem,
  AgentPrompt,
  AgentQuestion,
  AgentStartOptions,
  ApprovalDecision,
  ApprovalFileChange,
  ApprovalRequest,
  ConversationRewind,
  PromptImage,
  ResolveDecisionOptions,
} from "@multicode/protocol";
import { agentStatus, formatTokens, isGitMetadataPath, parseAgentPermissionMode, planItemStatus, truncateUtf8 } from "@multicode/protocol";
import { AsyncQueue } from "./async-queue.js";
import { type AgentDiagnosticSink, capDiagnosticLine, deliverDiagnostic, redactSecrets, terminalDiagnostics } from "./diagnostics.js";
import { AgentPolicy, type AgentPolicyOptions, claudeSandboxUnavailableWarning, parseSandboxDomains, type PolicyAccess, type PolicyVerdict } from "./policy.js";
import { mcpToolServer } from "./mcp-servers.js";
import { mcpDisplayName, planApprovalOptions, roomPath, safePreview } from "./tools.js";
import { agentVersionContracts, compareVersions } from "./versions.js";
import { type WindowsFileAccess, npmShimTarget, resolveWindowsCommand } from "./windows-spawn.js";

type JsonObject = Record<string, unknown>;

/**
 * The part of the SDK's Query the adapter uses. Parameter types come from the
 * SDK; return types are only what the adapter reads, so a test fake needs no
 * casts. The assertion below proves the real SDK still fits.
 */
export interface ClaudeQuery extends AsyncIterable<SDKMessage> {
  supportedModels(): Promise<ModelInfo[]>;
  setModel(model?: string): Promise<void>;
  applyFlagSettings(settings: Parameters<Query["applyFlagSettings"]>[0]): Promise<unknown>;
  /**
   * Resolves with the mode Claude Code reports in effect, which can differ
   * from the one asked for; older SDKs (0.3.239) resolve with nothing. See
   * claudeModeAnswer.
   */
  setPermissionMode(mode: PermissionMode): Promise<SDKControlSetPermissionModeResponse | void>;
  /** Resolves to the interrupt receipt (`{ still_queued }`) on CLIs advertising interrupt_receipt_v1. */
  interrupt(): Promise<unknown>;
  /**
   * Drops a queued user message by uuid; resolves true when it was still
   * queued. The 0.3.239 SDK has it at runtime but not in its types, so the
   * adapter feature-detects it.
   */
  cancelAsyncMessage?(uuid: string): Promise<unknown>;
  close(): void;
  /** Absent from older SDKs; the context meter then stays hidden. */
  getContextUsage?(): Promise<Pick<SDKControlGetContextUsageResponse, "totalTokens" | "maxTokens" | "rawMaxTokens">>;
  /**
   * Claude Code's answer to the SDK's initialize request. Optional so fakes
   * and recordings can leave it out; without it, or without a version in it,
   * skill and slash-command shell stays off (see claudeSkillShellHookSince).
   *
   * `current_permission_mode` is the mode Claude Code is in at connect time.
   * Claude Code 2.1.337 and 2.1.346 send it, but the SDK's types leave it out
   * (it is marked internal), so it may change or go away: the adapter uses it
   * only as an early check, and the init frame's permissionMode at the start
   * of each turn is the check it relies on.
   */
  initializationResult?(): Promise<Pick<SDKControlInitializeResponse, "claude_code_version" | "hooks_applied" | "mcp_servers_applied"> & { current_permission_mode?: unknown }>;
}

/** What the adapter reads of Claude Code's initialize answer. */
type InitializeAnswer = Awaited<ReturnType<NonNullable<ClaudeQuery["initializationResult"]>>>;

/**
 * Starts a query. `options` is the SDK's own Options type, so an SDK release
 * that renames an option MultiCode relies on (settingSources, canUseTool,
 * pathToClaudeCodeExecutable) fails to compile instead of silently falling
 * back to a default that could bypass room approvals.
 */
export type ClaudeQueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

/** Compile-time check that the real SDK `query` is a ClaudeQueryFactory. */
type SdkQueryFitsClaudeQueryFactory = typeof sdkQuery extends ClaudeQueryFactory ? true : never;
const sdkQueryFits: SdkQueryFitsClaudeQueryFactory = true;
void sdkQueryFits;

const effortLevels: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

function claudeEffort(value: string): EffortLevel {
  if ((effortLevels as readonly string[]).includes(value)) return value as EffortLevel;
  throw new Error(`Unsupported Claude effort: ${value}. Use ${effortLevels.join(", ")}.`);
}

/**
 * Every message the adapter pushes is text a room member typed: a prompt, a
 * steer, or a command such as /compact. The SDK contract (SDKMessageOrigin)
 * says a host relaying keyboard input must stamp it human, because an absent
 * origin is treated as unattributed and fails closed at strict trust gates.
 * 'channel' marks untrusted content from an MCP bridge and 'peer' another
 * agent session; neither describes an invite-only room member.
 *
 * Room trust does not rest on this: canUseTool, the PreToolUse workspace
 * guard and `settingSources` enforce it, and none of them reads origin. Any
 * future synthetic or automated text must use a separate helper that does
 * not stamp a human origin.
 */
const humanOrigin = { kind: "human" } as const satisfies SDKMessageOrigin;

/** The room command that compacts the conversation (see roomCommands in @multicode/protocol). */
const compactCommand = "/compact";

/**
 * Host-selected approval policy. `ask` requires a room decision for every
 * mutation and command, `auto-edit` lets Claude edit files inside the
 * workspace without asking, and `plan` keeps Claude read-only until a
 * reviewer approves its plan. Bypassing permissions is deliberately absent:
 * prompts come from every room participant, not only the host.
 */
export type ClaudePermissionMode = Exclude<AgentPermissionMode, "sandboxed">;

const sdkPermissionModes: Record<ClaudePermissionMode, PermissionMode> = { ask: "default", "auto-edit": "acceptEdits", plan: "plan" };

/** MultiCode's mode for each SDK mode it models; auto, dontAsk and bypassPermissions have none. */
const multicodePermissionModes = new Map<string, ClaudePermissionMode>(Object.entries(sdkPermissionModes).map(([mode, sdkMode]) => [sdkMode, mode as ClaudePermissionMode]));

/** How much each mode lets Claude do without asking the room, least first. */
const modeLatitude: Record<ClaudePermissionMode, number> = { plan: 0, ask: 1, "auto-edit": 2 };

/**
 * What Claude Code's answer to a mode change means for the room. Claude Code
 * names the mode now in effect, which can differ from the one asked for, so
 * that is the mode to record. An answer that names no mode (older SDKs and
 * Claude Code, other hosts) leaves the requested mode as the best guess, as
 * before. `unsafe` is a mode MultiCode does not model (auto, dontAsk,
 * bypassPermissions, or one newer than this code) or one that lets Claude do
 * more than the mode asked for: recording either would tell the room it is
 * asked about calls it is not.
 *
 * The adapter also reads the mode Claude Code reports without being asked
 * (its initialize answer, and the init frame at the start of each turn) this
 * way, with `requested` the mode the room is in.
 */
export function claudeModeAnswer(requested: ClaudePermissionMode, answer: unknown): { mode: ClaudePermissionMode } | { unsafe: string } {
  const reported = text(object(answer)?.mode);
  if (reported === undefined) return { mode: requested };
  const mode = multicodePermissionModes.get(reported);
  return mode !== undefined && modeLatitude[mode] <= modeLatitude[requested] ? { mode } : { unsafe: reported };
}

/**
 * What the host and room hear when Claude Code reports an unsafe mode (see
 * claudeModeAnswer). `when` says how the report came about, such as "after
 * MultiCode asked for ask".
 */
const unsafeModeNotice = (reported: string, when: string) => `Claude Code reports permission mode ${reported.slice(0, 40)} ${when}. MultiCode does not allow that mode, so it refuses every tool call Claude makes, and every shell command in a skill or slash command, until the host sets a mode again.`;

/** What the host and room hear when Claude Code reports a mode other than the one the room is in. */
interface ModeNotices {
  /** Claude Code reports `reported`, a mode MultiCode does not allow (see claudeModeAnswer). */
  unsafe(reported: string): string;
  /** Claude Code reports `mode`, which lets Claude do less than the room's mode; the room's mode becomes `mode`. */
  narrower(mode: ClaudePermissionMode): string;
}

/** Claude Code's answer to a mode change MultiCode asked for. */
const modeChangeNotices = (requested: ClaudePermissionMode): ModeNotices => ({
  unsafe: (reported) => unsafeModeNotice(reported, `after MultiCode asked for ${requested}`),
  narrower: (mode) => `Claude Code kept ${mode} mode when MultiCode asked for ${requested}; the room's mode says ${mode}.`,
});

/** What the host and room hear about a mode Claude Code reports on its own, at startup or at the start of a turn, while the room is in `roomMode`. */
interface ReportedModeNotices extends ModeNotices {
  /** For the host: MultiCode asks Claude Code for the room's mode (see restoreRoomMode); `refusing` when tool calls are refused meanwhile. */
  asking(reported: string | undefined, refusing: boolean): string;
  /** Claude Code reported `reported`, an unsafe mode, and its answer to MultiCode's request for the room's mode named no mode. */
  unconfirmed(reported: string): string;
}

const reportedModeNotices = (roomMode: ClaudePermissionMode, when: "start" | "turn"): ReportedModeNotices => {
  const how = when === "start" ? `when MultiCode started it in ${roomMode}` : `at the start of a turn while the room's mode is ${roomMode}`;
  return {
    unsafe: (reported) => unsafeModeNotice(reported, how),
    narrower: (mode) => `Claude Code reports ${mode} mode, not ${roomMode}; the room's mode says ${mode}.`,
    asking: (reported, refusing) => reported === undefined
      ? `Claude Code's initialize answer names no permission mode; MultiCode asks it for ${roomMode}.`
      : `Claude Code reports permission mode ${reported.slice(0, 40)} ${how}; MultiCode asks it for ${roomMode} again${refusing ? " and refuses tool calls until it answers" : ""}.`,
    unconfirmed: (reported) => `Claude Code reports permission mode ${reported.slice(0, 40)} ${how}, and its answer when MultiCode asked for ${roomMode} again named no mode. MultiCode does not allow that mode, so it refuses every tool call Claude makes, and every shell command in a skill or slash command, until Claude Code reports ${roomMode} at the start of a turn or the host sets a mode again.`,
  };
};

/**
 * Claude's answer to a tool call while an unsafe mode is in effect.
 * `restoring` is the mode MultiCode has asked Claude Code for and is still
 * waiting on (see restoreRoomMode).
 */
const unsafeModeRefusal = (reported: string, restoring?: ClaudePermissionMode) => `MultiCode refuses tool calls while Claude Code reports permission mode ${reported.slice(0, 40)}, which the room did not choose. ${restoring === undefined ? "The host has to set the mode again." : `MultiCode has asked Claude Code for ${restoring} mode and is waiting for its answer.`}`;

/**
 * The oldest Claude Code known to run PreSkillShellCommand hooks: the one the
 * 0.3.337 Agent SDK bundles (0.3.239's types have no such event). A Claude
 * Code older than this, or one that does not report its version or whether it
 * registered the hooks, keeps skill and slash-command shell turned off
 * (disableSkillShellExecution), since nothing would check those commands.
 */
export const claudeSkillShellHookSince = "2.1.337";

/**
 * The oldest Claude Code that honours client_composed (see pushUserMessage). An older one, or one that does not
 * report its version, would read files named with `@` and run slash commands from a room prompt, so MultiCode
 * refuses the prompts it would act on (see promptCommandRefusal).
 */
export const claudeClientComposedSince = "2.1.248";

/**
 * Why a room prompt is refused when Claude Code may not honour client_composed: one that starts with `/` (other than
 * the room's /compact) or names something with `@` after a space, as Claude Code's own `@path` mentions do.
 * Undefined when Claude Code would pass the text on as written.
 */
function promptCommandRefusal(text: string, version: string | undefined): string | undefined {
  if (!text.trimStart().startsWith("/") && !/(?:^|\s)@\S/.test(text)) return undefined;
  const which = version === undefined ? "This Claude Code does not say which version it is, so it" : `Claude Code ${version.slice(0, 40)}`;
  return `${which} may read files named with @ or run a slash command from this prompt, outside the room's file policy. Update Claude Code to ${claudeClientComposedSince} or newer, or send the prompt without them.`;
}

/**
 * How long Claude Code waits for the PreSkillShellCommand hook, in seconds
 * (the matcher's timeout). Claude Code runs a command whose hook timed out,
 * so the adapter gives up on the room a minute earlier and refuses it.
 */
const skillShellHookTimeoutSeconds = 24 * 60 * 60;
const skillShellApprovalTimeoutMs = (skillShellHookTimeoutSeconds - 60) * 1000;

/** The hook's answer: `allow` adds nothing (the command runs unless something else refuses it); `deny` keeps it from running. */
function skillShellDecision(permissionDecision: "allow" | "deny", permissionDecisionReason: string): SyncHookJSONOutput {
  return { hookSpecificOutput: { hookEventName: "PreSkillShellCommand", permissionDecision, permissionDecisionReason } };
}

/** Claude's answer to a skill or slash-command shell command while an unsafe mode is in effect (see unsafeModeRefusal). */
const unsafeModeSkillShellRefusal = (reported: string, restoring?: ClaudePermissionMode) => `MultiCode refuses shell commands in skills and slash commands while Claude Code reports permission mode ${reported.slice(0, 40)}, which the room did not choose. ${restoring === undefined ? "The host has to set the mode again." : `MultiCode has asked Claude Code for ${restoring} mode and is waiting for its answer.`}`;

/** Who started the skill or command, as the room is told. */
const skillShellStarters: Record<string, string> = { user: "a room member", claude: "Claude" };

/**
 * The room's prompt for a shell command written into a skill or custom slash
 * command (the !`command` syntax). It is shown as a command, as a Bash call
 * is, so session grants apply to it the same way; the title and reason say it
 * comes from /name and is not a tool call. Pure.
 */
export function claudeSkillShellApprovalRequest(input: Pick<PreSkillShellCommandHookInput, "tool_name" | "command_name" | "invoked_by">, command: string, policyWhy?: string): ApprovalRequest {
  const name = `/${input.command_name.replace(/^\//, "")}`;
  const starter = skillShellStarters[input.invoked_by];
  const origin = `This shell command is written into the skill or slash command ${name}${starter ? `, started by ${starter}` : ""}. It runs as ${name} loads, not as a tool call.`;
  return { kind: "command", title: `Allow ${name} to run a shell command?`, toolName: input.tool_name || "Bash", reason: policyWhy ? `${policyWhy} ${origin}` : origin, command };
}

/** The mode named by `value`, `ask` when there is none; throws on an unknown mode and on Codex's `sandboxed`. */
export function claudePermissionMode(value: string | undefined): ClaudePermissionMode {
  const mode = value === undefined ? "ask" : parseAgentPermissionMode(value);
  if (mode === "sandboxed") throw new Error("Claude has no sandboxed mode; use ask, auto-edit, or plan");
  return mode;
}

/**
 * How a collaborator's steer reaches a running Claude turn. `interrupt` (the
 * default, and the permanent path for older Claude Code) interrupts the run
 * and resends the steer. `inject` queues it with priority 'next' so Claude
 * Code folds it into the running turn; it is dogfood-only (the CLI sets it
 * from MULTICODE_CLAUDE_STEERING=inject) and still falls back to `interrupt`
 * unless the running Claude Code passes canInject().
 */
export type ClaudeSteering = "interrupt" | "inject";

/**
 * The oldest Claude Code on which the binary spike in claude.binary.test.ts
 * validated in-loop steering: a steer queued with priority 'next' during a
 * tool call folds into the running turn. Capabilities gate everything they
 * advertise; this floor covers the fold behaviour that none does. It must not
 * be lower than agentVersionContracts.claude.minimum (versions.ts).
 */
export const claudeInjectSteeringSince = "2.1.327";

/** How long a steer may wait for Claude Code's queued acknowledgement before injection is turned off. */
const injectAckTimeoutMs = 3_000;
/** How long a run's completion is held for a steer that has not started yet. */
const injectHoldTimeoutMs = 5_000;

/**
 * An in-loop steer, by uuid: `sent`, then `received` when Claude Code queues
 * it, then `folded` into the running turn (or removed when it runs as the
 * turn's continuation). `cancel-on-start` marks one that survived an
 * interrupt: if it starts, its run is interrupted and dropped.
 */
type InjectState = "sent" | "received" | "folded" | "cancel-on-start";

type TurnCompleted = Extract<AgentEvent, { type: "turn.completed" }>;

export interface ClaudeAgentAdapterOptions {
  executablePath?: string;
  environment?: NodeJS.ProcessEnv;
  queryFactory?: ClaudeQueryFactory;
  /**
   * How long startup waits for Claude Code, in milliseconds (default 15 s):
   * once for model discovery, then once for the rest (its initialize answer,
   * turning skill shell on, and the permission-mode check), so start() gives up
   * after at most twice this. It also bounds how long a tool call waits for
   * Claude Code's answer when MultiCode asks it for the room's mode.
   */
  initializationTimeoutMs?: number;
  permissionMode?: ClaudePermissionMode;
  /**
   * Load the repository's `.claude/settings.json`. Off by default because its
   * allow rules and hooks take effect before MultiCode's room approvals.
   */
  loadProjectSettings?: boolean;
  /**
   * Claude session to continue. MultiCode uses its thread ID as the Claude
   * session ID, so a previous room's thread ID resumes its conversation.
   */
  resumeSessionId?: string;
  /** The resumed session's turns as conversationTurns() gave them, so rewindConversation reaches turns of earlier runs. */
  conversationTurns?: readonly AgentConversationTurn[];
  /**
   * The host-local log for Claude Code's stderr and the full text of exit
   * errors. None of it is ever sent to the room. Without one, notices go to stderr.
   */
  onDiagnostic?: AgentDiagnosticSink;
  /** Host paths and repository facts for the agent policy. Defaults keep only `~/.multicode` off limits. */
  policy?: AgentPolicyOptions;
  /** How steers reach a running turn; see ClaudeSteering. Defaults to `interrupt`. */
  steering?: ClaudeSteering;
  /**
   * The host's MCP servers the room may use (see readClaudeMcpServers); none by default. Claude Code gets only these,
   * the room sees their names, and every call to one asks the room.
   */
  mcpServers?: Record<string, McpServerConfig>;
}

/**
 * The SDK `sandbox` option for a host that opted into --claude-sandbox.
 * autoAllowBashIfSandboxed:false keeps every command prompting the room;
 * allowUnsandboxedCommands:true lets Claude ask to run one outside the
 * sandbox, which the adapter always puts to the room; failIfUnavailable:false
 * runs commands unsandboxed where the sandbox cannot start, and the policy
 * statement then says enforcement is partial.
 *
 * Network: none, or only the host's `allowedDomains`. strictAllowlist makes
 * Claude Code refuse any other host outright rather than ask; it is honoured
 * because the SDK hands this option to Claude Code as --settings, a source
 * Claude Code trusts for it (project settings are not). No local listening
 * ports and no unix sockets, so a sandboxed command cannot reach the host's
 * other services through them. A command that needs more asks to run outside
 * the sandbox, which goes to the room.
 */
function claudeSandboxSettings(policy: AgentPolicy, allowedDomains: readonly string[] = []): SandboxSettings {
  return {
    enabled: true, failIfUnavailable: false, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true,
    network: { allowedDomains: [...allowedDomains], strictAllowlist: true, allowLocalBinding: false, allowUnixSockets: [], allowAllUnixSockets: false },
    filesystem: { denyRead: policy.sandboxDenyRead() },
  };
}

/**
 * The Claude Code the Agent SDK should start. The SDK spawns the path as given, runs a `.js` file with node, and
 * cannot run a batch file. So on Windows, where `claude` finds only `claude.exe` on PATH, it gets the resolved .exe,
 * or the script (or .exe) behind npm's `claude.cmd` shim; anything else as configured, for the SDK to report.
 */
export function claudeCodeExecutable(configured: string, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, io: WindowsFileAccess = {}): string {
  if (platform !== "win32") return configured;
  const resolved = resolveWindowsCommand(configured, environment, io.exists);
  if (!resolved || !/\.(bat|cmd)$/i.test(resolved)) return resolved ?? configured;
  const target = npmShimTarget(resolved, environment, io);
  return target?.args[0] ?? target?.file ?? configured;
}

const executableOnPath = async (name: string, environment: NodeJS.ProcessEnv): Promise<boolean> => {
  for (const directory of (environment.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    if (await access(path.join(directory, name), constants.X_OK).then(() => true, () => false)) return true;
  }
  return false;
};

/**
 * Why Claude Code's Bash sandbox cannot run on this host, or undefined when it
 * can as far as the host can tell: Seatbelt on macOS, bubblewrap and socat on
 * Linux and WSL2. Claude Code's own startup warning (seen on its stderr) is
 * the second check, for what this one misses, such as WSL1.
 */
export async function claudeSandboxUnavailableReason(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (platform === "darwin") return await access("/usr/bin/sandbox-exec", constants.X_OK).then(() => undefined, () => "macOS's sandbox-exec is missing");
  if (platform === "linux") {
    const missing = [];
    for (const tool of ["bwrap", "socat"]) if (!await executableOnPath(tool, environment)) missing.push(tool === "bwrap" ? "bubblewrap" : tool);
    return missing.length ? `it needs ${missing.join(" and ")} (for example, apt install bubblewrap socat)` : undefined;
  }
  return `it supports macOS, Linux and WSL2, not ${platform}`;
}

/** Claude Code's stderr when sandbox.enabled is set and the sandbox cannot start. */
const sandboxUnavailableOutput = /sandbox is enabled but|sandbox dependencies not available|sandbox (?:configuration|policy) unavailable/i;

/** Why the room is asked about a Bash call that sets dangerouslyDisableSandbox. */
const outsideSandboxWhy = "Claude asks to run this command outside the sandbox, where it can read MultiCode's room secrets and the host's credentials.";

/**
 * Why the room is asked about a Bash call the agent policy does not flag. Claude Code would run
 * the ones it counts as read-only without asking, and those can still print secrets
 * (`git remote -v`, `grep -r TOKEN .`, `git show HEAD:.env`).
 */
const shellCommandWhy = "MultiCode asks the room before every shell command, including read-only ones.";

/** Why the room is asked about a Monitor that opens a WebSocket rather than running a command. */
const monitorWhy = "MultiCode asks the room before every Monitor, including one that only watches a WebSocket.";
/** Why a call to a shared MCP server's tool or resources asks the room. */
const mcpWhy = (server: string) => !server
  ? "MultiCode asks the room before every read of the host's MCP servers' resources."
  : `It's a tool of the host's MCP server ${server}, which acts with the host's own access to that service. MultiCode asks the room before every call.`;

/**
 * Claude Code's tools that run a shell command: Bash, PowerShell (its shell on Windows) and Monitor, which runs a
 * command and streams its output to Claude (or, without one, watches a WebSocket). Each asks the room, in every mode.
 */
const shellTools = new Set(["Bash", "PowerShell", "Monitor"]);

/** How long a Monitor runs when its call sets no timeout_ms, and the most it runs (Claude Code's MonitorInput). */
const claudeMonitorDefaultTimeoutMs = 300_000, claudeMonitorMaxTimeoutMs = 1_800_000;

/** The shell command a shell tool call runs; undefined for other tools and for a Monitor that watches a WebSocket. */
function shellCommand(toolName: string, input: JsonObject): string | undefined {
  if (!shellTools.has(toolName)) return undefined;
  return text(input.command) ?? (toolName === "Monitor" ? undefined : "");
}

/** Claude's answer when a sandboxed command asks for a host the room does not allow. */
const sandboxNetworkRefusal = (domains: readonly string[]) => `This room's sandbox ${domains.length ? `lets commands reach only ${domains.join(", ")}` : "gives commands no network"}. To reach another host, run the command outside the sandbox (dangerouslyDisableSandbox), which asks the room.`;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How many of the room's turns rewindConversation can reach. */
const maxConversationTurns = 64;

/** A saved conversation turn as it was written, or nothing when any part of it is not. */
function validConversationTurn(turn: AgentConversationTurn): AgentConversationTurn[] {
  if (typeof turn?.turnId !== "string" || !turn.turnId || turn.turnId.length > 256) return [];
  for (const id of [turn.start, turn.end]) if (id !== undefined && (typeof id !== "string" || !uuidPattern.test(id))) return [];
  return [{ turnId: turn.turnId, ...(turn.start ? { start: turn.start } : {}), ...(turn.end ? { end: turn.end } : {}), ...(turn.steered === true ? { steered: true as const } : {}), ...(turn.first === true ? { first: true as const } : {}) }];
}

/**
 * Claude Code refused a shortened resume because the part it would drop holds entries not of the turn being dropped
 * (resumeDropsTurn). The refusal is deterministic: the conversation is resumed whole, not retried.
 */
function resumeRefused(message: string): boolean {
  return message.includes("Resume rejected by --resume-drops-turn:");
}

/** Largest CLAUDE.md MultiCode appends to the system prompt. */
const maximumProjectInstructionsBytes = 64 * 1024;

/** `cwd` is the workspace's real path; `policy` is the room's AgentPolicy for it. */
async function projectInstructions(cwd: string, policy: AgentPolicy): Promise<string | undefined> {
  try {
    // CLAUDE.md can be a link, often to AGENTS.md, but an agent in another room on this checkout can also leave a
    // FIFO, a device or a link there without asking: out of the workspace, or to a file in it that the room's policy
    // refuses or asks before reading, such as `.env`, a private key, or a credential store an environment variable
    // keeps in the repository (KUBECONFIG, say). Sandboxed Codex cannot read those, but it can link to them. Only a
    // regular file the policy lets Claude read without asking is read, opened without waiting for a writer, and no
    // further than the limit, so none of them can hold the room's start or put a file the room was never asked about
    // into the room's instructions. Files in a git directory are left out as a precaution too, though the policy
    // lets Claude, and sandboxed Codex, read most of them.
    const target = await realpath(path.join(cwd, "CLAUDE.md"));
    const relative = path.relative(cwd, target);
    if ((await policy.evaluate({ operation: "read", path: target })).decision !== "allow") return undefined;
    if (isGitMetadataPath(relative) || policy.gitDirectoryPaths().some((directory) => policy.isWithin(directory, target))) return undefined;
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let bytes: Buffer;
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(maximumProjectInstructionsBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      bytes = buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
    const truncated = bytes.length > maximumProjectInstructionsBytes;
    const body = bytes.subarray(0, maximumProjectInstructionsBytes).toString("utf8");
    if (!body.trim()) return undefined;
    return `Project instructions from CLAUDE.md in the workspace root${truncated ? " (truncated)" : ""}:\n\n${body}`;
  } catch {
    return undefined;
  }
}

/** Whether the workspace's `.claude/settings.json` turns skill and slash-command shell off; `unreadable` when it cannot be parsed. */
async function projectSkillShellSetting(cwd: string): Promise<"off" | "unset" | "unreadable"> {
  let contents: string;
  try {
    contents = await readFile(path.join(cwd, ".claude", "settings.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "unset" : "unreadable";
  }
  try {
    return object(JSON.parse(contents))?.disableSkillShellExecution === true ? "off" : "unset";
  } catch {
    return "unreadable";
  }
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function text(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
/** The actor a successful resolve stamps on its event; none when the caller named nobody. */
function actor(options: ResolveDecisionOptions | undefined): { actorName?: string } { return options?.actorName ? { actorName: options.actorName } : {}; }
function number(value: unknown): number | undefined { return typeof value === "number" ? value : undefined; }

function toolDisplayName(name: string): string {
  // `mcp__server__tool`, named as Codex's MCP steps are.
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return mcpDisplayName(mcp[1]!, mcp[2]!);
  const known: Record<string, string> = {
    Bash: "Shell command", Read: "Read file", Edit: "Edit file", Write: "Write file",
    Glob: "Find files", Grep: "Search files", AskUserQuestion: "Question", ExitPlanMode: "Plan approval",
  };
  return known[name] ?? name.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function toolSummary(name: string, input: JsonObject): string {
  if (name === "Bash") return text(input.command) ?? "Run a shell command";
  const command = shellCommand(name, input);
  if (command) return `${toolDisplayName(name)}: ${command}`;
  for (const key of ["file_path", "path", "url", "pattern", "query", "description"]) {
    const value = text(input[key]);
    if (value) return `${toolDisplayName(name)}: ${value}`;
  }
  return toolDisplayName(name);
}

/** File tools whose content now travels in the typed request, so these input keys leave `details` (no client reads them). */
const fileTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const heavyInputKeys = ["content", "old_string", "new_string", "edits", "new_source"];
/** `details.summary` is at most this many UTF-8 bytes: for Bash it is the whole command, already in the input and the request. */
const maxDetailsSummaryBytes = 1024;
/** A tool's arguments in its typed request are at most this many UTF-8 bytes (the full input stays in `details`). */
const maxApprovalArgumentsBytes = 16 * 1024;

/**
 * A tool's input as the reviewer reads it: indented JSON, cut to `maxApprovalArgumentsBytes` with a visible marker.
 * `cut`: not all of it is there (`omittedBytes` says how much is missing), or it can't be written as JSON at all.
 */
export function claudeToolArguments(input: JsonObject): { text: string; cut: boolean; omittedBytes?: number } {
  let json: string | undefined;
  try { json = JSON.stringify(input, null, 2); } catch { json = undefined; }
  if (json === undefined) return { text: "(The arguments can't be shown.)", cut: true };
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes <= maxApprovalArgumentsBytes) return { text: json, cut: false };
  const kept = truncateUtf8(json, maxApprovalArgumentsBytes);
  const omittedBytes = bytes - Buffer.byteLength(kept, "utf8");
  return { text: `${kept}\n…[${Math.max(1, Math.round(omittedBytes / 1024))} KB not shown]`, cut: true, omittedBytes };
}

/**
 * The typed request a Claude permission prompt shows the room (see ApprovalRequest). `exists` says whether a Write's
 * target is already there, so it reads as an overwrite. `outsideSandbox`: a Bash call that would leave a sandbox the
 * room has (without one, every command runs with the same rights, so none is flagged). Pure: the caller checks both.
 */
export function claudeApprovalRequest(cwd: string, toolName: string, input: JsonObject, options: { title?: string | undefined; description?: string | undefined; decisionReason?: string | undefined; outsideSandbox?: boolean }, exists: boolean): ApprovalRequest {
  const title = options.title ?? `Allow Claude to use ${toolDisplayName(toolName)}?`;
  const reason = options.decisionReason ?? options.description;
  const base = { title, toolName, ...(reason ? { reason } : {}) };
  const file = text(input.file_path) ?? text(input.notebook_path);
  // Lexically relative to the workspace when inside it (the policy already checked containment).
  const shown = file ? roomPath(cwd, file) : undefined;
  const edit = (raw: unknown) => { const item = object(raw); const oldText = text(item?.old_string), newText = text(item?.new_string); return oldText === undefined || newText === undefined ? [] : [{ oldText, newText, ...(item?.replace_all === true ? { replaceAll: true } : {}) }]; };
  const files = (changes: ApprovalFileChange[]): ApprovalRequest => ({ kind: "file-change", ...base, files: changes });
  const command = shellCommand(toolName, input);
  if (command !== undefined) {
    // For Bash, the options that change where or how the command runs (`description` only glosses it, so it isn't shown).
    // Any timeout the call sets is shown: its default differs in the background, and in the foreground it can background the command.
    // A Monitor always runs in the background, until its timeout_ms deadline (Claude Code's default when unset).
    const limit = toolName === "Bash" ? input.timeout : toolName === "Monitor" ? Math.min(typeof input.timeout_ms === "number" ? input.timeout_ms : claudeMonitorDefaultTimeoutMs, claudeMonitorMaxTimeoutMs) : undefined;
    const timeout = typeof limit === "number" && Number.isFinite(limit) ? { timeoutMs: limit } : {};
    const background = toolName === "Monitor" || (toolName === "Bash" && input.run_in_background === true);
    const run = { ...(toolName === "Bash" && options.outsideSandbox ? { outsideSandbox: true as const } : {}), ...(background ? { background: true as const } : {}), ...timeout };
    return { kind: "command", ...base, ...(command ? { command } : {}), ...run };
  }
  if (toolName === "Write" && shown) return files([{ path: shown, change: exists ? "overwrite" : "create", content: text(input.content) ?? "" }]);
  if (toolName === "Edit" && shown) return files([{ path: shown, change: "edit", edits: edit(input) }]);
  if (toolName === "MultiEdit" && shown) return files([{ path: shown, change: "edit", edits: (Array.isArray(input.edits) ? input.edits : []).flatMap(edit) }]);
  if (toolName === "NotebookEdit" && shown) {
    const mode = text(input.edit_mode), editMode = mode === "insert" || mode === "delete" ? mode : "replace";
    const cellId = text(input.cell_id), source = text(input.new_source);
    return files([{ path: shown, change: "notebook-cell", editMode, ...(cellId ? { cellId } : {}), ...(editMode !== "delete" && source !== undefined ? { source } : {}) }]);
  }
  if (toolName === "ExitPlanMode") {
    const plan = text(input.plan);
    return { kind: "plan", ...base, ...(plan ? { plan } : {}), options: planApprovalOptions() };
  }
  // No field above describes this tool's input (an MCP tool, WebFetch, Skill, ...), so the reviewer reads the input itself.
  return { kind: toolName === "WebFetch" || toolName === "WebSearch" ? "network" : fileTools.has(toolName) ? "file-change" : "tool", ...base, arguments: claudeToolArguments(input).text };
}

/** What `details` carries beside the typed request: the input without a file tool's content, and a capped summary. */
function legacyApprovalInput(toolName: string, input: JsonObject): JsonObject {
  return fileTools.has(toolName) ? Object.fromEntries(Object.entries(input).filter(([key]) => !heavyInputKeys.includes(key))) : input;
}

function cappedSummary(summary: string): string {
  return Buffer.byteLength(summary, "utf8") <= maxDetailsSummaryBytes ? summary : `${truncateUtf8(summary, maxDetailsSummaryBytes - 3)}…`;
}

/** The items of a TodoWrite call: `{ todos: [{ content, status, activeForm }] }`. */
function claudeTodoItems(input: JsonObject): AgentPlanItem[] {
  const todos = Array.isArray(input.todos) ? input.todos : [];
  return todos.flatMap((raw) => {
    const todo = object(raw);
    const content = text(todo?.content)?.trim();
    if (!todo || !content) return [];
    const activeText = text(todo.activeForm)?.trim();
    return [{ text: content, status: planItemStatus(todo.status), ...(activeText && activeText !== content ? { activeText } : {}) }];
  }).slice(0, 50);
}

interface ToolState { name: string; displayName: string; startedAt: number; }

export interface ClaudeNormalizationState {
  threadId: string;
  turnId: string | undefined;
  streamMessageId: string | undefined;
  /** The streamed message's content blocks, so finished blocks reuse the ids their deltas streamed under. */
  streamBlocks?: Array<{ index: number; type: string; claimed?: boolean }>;
  tools: Map<string, ToolState>;
  /** The session's running total_cost_usd, so each turn reports only its own share. */
  costUsd?: number;
  /** From system/init, which Claude Code re-sends each run: what the running binary is and can do. */
  claudeCodeVersion?: string;
  capabilities?: string[];
  /** The kind of the transient status on the room's working line, cleared when Claude next makes progress. */
  statusShown?: string | undefined;
  /** Rate-limit windows already warned about, so each warns once. */
  warnedLimits?: Set<string>;
  /** The Compact step of a compaction in progress. */
  compactItemId?: string | undefined;
  /** A compaction that system/status already finished, so its compact_boundary adds no second step. */
  compactFinished?: boolean;
}

export function createClaudeNormalizationState(): ClaudeNormalizationState {
  return { threadId: "", turnId: undefined, streamMessageId: undefined, tools: new Map() };
}

/** Normalizes one SDK frame without throwing on future or unknown frame types. */
export function normalizeClaudeMessage(message: SDKMessage | unknown, state: ClaudeNormalizationState, now = Date.now()): AgentEvent[] {
  const events = normalizeClaudeFrame(message, state, now);
  const frame = object(message);
  const progress = frame?.type === "stream_event" || frame?.type === "assistant" || (frame?.type === "user" && events.length > 0);
  if (!progress || !state.statusShown) return events;
  // Claude is moving again: the retry or limit on the working line is over.
  const clear = agentStatus(state.threadId, state.statusShown, "", { turnId: state.turnId, transient: true });
  state.statusShown = undefined;
  return [clear, ...events];
}

/** A transient status on the working line, remembered so the next progress clears it. */
function workingStatus(state: ClaudeNormalizationState, kind: string, statusText: string, extra: { tone?: "warning"; until?: number | undefined } = {}): AgentEvent {
  state.statusShown = kind;
  return agentStatus(state.threadId, kind, statusText, { turnId: state.turnId, transient: true, ...extra });
}

const compactStep = { toolName: "compact", displayName: "Compact" } as const;

/** Claude's compaction as the same Compact step Codex shows: started on system/status "compacting", finished by the boundary. */
function claudeCompaction(frame: JsonObject, state: ClaudeNormalizationState, now: number): AgentEvent[] {
  const threadId = state.threadId;
  const turnId = state.turnId ?? "";
  const events: AgentEvent[] = [];
  const start = (id: string) => {
    state.compactItemId = id;
    state.compactFinished = false;
    state.tools.set(id, { name: "compact", displayName: "Compact", startedAt: now });
    events.push({ type: "tool.started", threadId, turnId, itemId: id, ...compactStep, summary: "Summarizing the conversation to free context" });
  };
  const finish = (status: "completed" | "failed", output: string) => {
    const itemId = state.compactItemId;
    if (!itemId) return;
    const startedAt = state.tools.get(itemId)?.startedAt ?? now;
    state.tools.delete(itemId);
    state.compactItemId = undefined;
    events.push({ type: "tool.completed", threadId, turnId, itemId, ...compactStep, status, durationMs: Math.max(0, now - startedAt), output });
  };
  const id = `compact:${text(frame.uuid) ?? now}`;
  if (frame.subtype === "status") {
    if (frame.status === "compacting") {
      if (!state.compactItemId) start(id);
    } else if (frame.status === null || frame.status === undefined) {
      const result = text(frame.compact_result);
      if (result === "failed") finish("failed", text(frame.compact_error) ?? "Compaction failed");
      else if (result === "success" && state.compactItemId) { finish("completed", "Compacted"); state.compactFinished = true; }
    }
    return events;
  }
  // compact_boundary
  if (!state.compactItemId && state.compactFinished) { state.compactFinished = false; return events; }
  if (!state.compactItemId) start(id);
  const metadata = object(frame.compact_metadata);
  const pre = number(metadata?.pre_tokens);
  const post = number(metadata?.post_tokens);
  const tokens = pre === undefined ? "" : post === undefined ? ` · ${formatTokens(pre)} tokens` : ` · ${formatTokens(pre)} → ${formatTokens(post)} tokens`;
  finish("completed", `${metadata?.trigger === "auto" ? "Auto-compacted" : "Compacted"}${tokens}`);
  return events;
}

/** Retries, usage limits and model fallbacks: status the room sees, never part of Claude's reply. */
function claudeSystemStatus(frame: JsonObject, state: ClaudeNormalizationState, now: number): AgentEvent[] {
  const threadId = state.threadId;
  if (frame.type === "rate_limit_event") {
    const info = object(frame.rate_limit_info);
    const status = text(info?.status);
    if (status === "rejected") {
      const resetsAt = number(info?.resetsAt);
      // resetsAt is in seconds; accept milliseconds too.
      const until = resetsAt === undefined ? undefined : resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
      return [workingStatus(state, "rate-limited", "Claude usage limit reached", { tone: "warning", until })];
    }
    if (status === "allowed_warning") {
      // Never the utilization, plan or overage fields: those describe the host's account.
      const window = text(info?.rateLimitType) ?? "default";
      const warned = state.warnedLimits ??= new Set();
      if (warned.has(window)) return [];
      warned.add(window);
      return [agentStatus(threadId, "warning", "The host's Claude plan is close to its usage limit", { turnId: state.turnId, tone: "warning" })];
    }
    if (status === "allowed" && state.statusShown === "rate-limited") {
      state.statusShown = undefined;
      return [agentStatus(threadId, "rate-limited", "", { turnId: state.turnId, transient: true })];
    }
    return [];
  }
  if (frame.subtype === "api_retry") {
    const attempt = number(frame.attempt);
    const maxRetries = number(frame.max_retries);
    const delay = number(frame.retry_delay_ms);
    const attempts = attempt !== undefined && maxRetries !== undefined ? ` (attempt ${attempt} of ${maxRetries})` : "";
    return [workingStatus(state, "retrying", `Claude API ${number(frame.error_status) ?? "connection"} error${attempts}`, { until: delay === undefined ? undefined : now + delay })];
  }
  if (frame.subtype === "model_refusal_fallback") {
    // A "local" fallback answered only a subagent or side question; the session model is unchanged.
    if (frame.scope === "local") return [];
    const from = text(frame.original_model) ?? "the session model";
    const to = text(frame.fallback_model) ?? "a fallback model";
    return [agentStatus(threadId, "model-rerouted", `Switched from ${from} to ${to} after the model declined`, { turnId: state.turnId })];
  }
  if (frame.subtype === "status" || frame.subtype === "compact_boundary") return claudeCompaction(frame, state, now);
  // Deliberately unmapped: permission_denied (the room's own approvals already
  // show refusals), notification and informational (Claude Code's terminal UI
  // text, often about the host's setup), tool_progress (elapsed-time ticks the
  // room's steps already show).
  return [];
}

function normalizeClaudeFrame(message: SDKMessage | unknown, state: ClaudeNormalizationState, now: number): AgentEvent[] {
  const frame = object(message);
  if (!frame) return [];
  const type = text(frame.type);
  const sessionId = text(frame.session_id);
  if (sessionId && !state.threadId) state.threadId = sessionId;
  const threadId = state.threadId;
  const turnId = state.turnId ?? "";

  if (type === "system" && frame.subtype === "init") {
    const version = text(frame.claude_code_version);
    if (version) state.claudeCodeVersion = version;
    if (Array.isArray(frame.capabilities)) state.capabilities = frame.capabilities.filter((value): value is string => typeof value === "string");
    return threadId ? [{ type: "agent.started", threadId }] : [];
  }

  if (type === "system" || type === "rate_limit_event") return threadId ? claudeSystemStatus(frame, state, now) : [];

  if (type === "stream_event") {
    const event = object(frame.event);
    if (!event) return [];
    if (event.type === "message_start") { state.streamMessageId = text(object(event.message)?.id); state.streamBlocks = []; }
    if (event.type === "content_block_start") {
      const block = object(event.content_block);
      const index = number(event.index);
      if (block && index !== undefined) (state.streamBlocks ??= []).push({ index, type: text(block.type) ?? "" });
    }
    if (event.type !== "content_block_delta") return [];
    const delta = object(event.delta);
    const index = number(event.index) ?? 0;
    const itemId = `${state.streamMessageId ?? text(frame.uuid) ?? "claude"}:${index}`;
    if (delta?.type === "text_delta") return [{ type: "agent.message.delta", threadId, turnId, itemId, text: text(delta.text) ?? "" }];
    if (delta?.type === "thinking_delta") return [{ type: "agent.reasoning.delta", threadId, turnId, itemId, text: text(delta.thinking) ?? "" }];
    return [];
  }

  if (type === "assistant") {
    const subagent = Boolean(text(frame.parent_tool_use_id));
    const assistant = object(frame.message);
    const messageId = text(assistant?.id) ?? text(frame.uuid) ?? "claude";
    const content = Array.isArray(assistant?.content) ? assistant.content : [];
    const events: AgentEvent[] = [];
    // Claude Code sends each content block of a message as its own assistant frame, so a block's
    // position here can differ from the index it streamed under (a reply after thinking streams as
    // block 1 but arrives alone as block 0). Match it to the streamed block of the same type instead,
    // or the reply would show twice.
    const streamed = messageId === state.streamMessageId ? state.streamBlocks : undefined;
    const streamIndex = (type: string, fallback: number): number => {
      const match = streamed?.find((candidate) => !candidate.claimed && candidate.type === type);
      if (!match) return fallback;
      match.claimed = true;
      return match.index;
    };
    content.forEach((rawBlock, position) => {
      const block = object(rawBlock);
      if (!block) return;
      const index = streamIndex(text(block.type) ?? "", position);
      // Subagent text only arrives with forwardSubagentText; never mix it
      // into the main reply if a future SDK starts forwarding it by default.
      if (subagent && (block.type === "text" || block.type === "thinking")) return;
      if (block.type === "text") {
        events.push({ type: "agent.message.completed", threadId, turnId, itemId: `${messageId}:${index}`, text: text(block.text) ?? "" });
      } else if (block.type === "thinking") {
        events.push({ type: "agent.reasoning.completed", threadId, turnId, itemId: `${messageId}:${index}`, text: text(block.thinking) ?? "" });
      } else if (block.type === "tool_use") {
        const itemId = text(block.id) ?? `${messageId}:${index}`;
        const name = text(block.name) ?? "Tool";
        const input = object(block.input) ?? {};
        state.tools.set(itemId, { name, displayName: toolDisplayName(name), startedAt: now });
        if (name === "TodoWrite") {
          // The room shows the list itself as a checklist, not a "Todo Write" step. A subagent's list is its own business.
          if (!subagent) events.push({ type: "plan.updated", threadId, turnId, items: claudeTodoItems(input) });
        } else if (name === "Bash") {
          const cwd = text(input.cwd);
          events.push({ type: "command.started", threadId, turnId, itemId, command: text(input.command) ?? safePreview(input), ...(cwd ? { cwd } : {}) });
        } else {
          const summary = toolSummary(name, input);
          events.push({ type: "tool.started", threadId, turnId, itemId, toolName: name, displayName: toolDisplayName(name), summary: subagent ? `Subagent · ${summary}` : summary, preview: input });
        }
      }
    });
    return events;
  }

  if (type === "user") {
    const userMessage = object(frame.message);
    const content = Array.isArray(userMessage?.content) ? userMessage.content : [];
    const events: AgentEvent[] = [];
    for (const rawBlock of content) {
      const block = object(rawBlock);
      if (block?.type !== "tool_result") continue;
      const itemId = text(block.tool_use_id) ?? "";
      const tool = state.tools.get(itemId);
      if (!tool) continue;
      const output = safePreview(block.content ?? frame.tool_use_result);
      const failed = block.is_error === true;
      if (tool.name === "TodoWrite") {
        // Nothing to show: the checklist was updated when the call was made.
      } else if (tool.name === "Bash") {
        if (output) events.push({ type: "command.output", threadId, turnId, itemId, text: output });
        const result = object(frame.tool_use_result);
        const exitCode = number(result?.exitCode) ?? number(result?.exit_code) ?? (failed ? 1 : 0);
        events.push({ type: "command.exited", threadId, turnId, itemId, exitCode, ...(output ? { output } : {}) });
      } else {
        if (output) events.push({ type: "tool.output", threadId, turnId, itemId, text: output });
        events.push({ type: "tool.completed", threadId, turnId, itemId, toolName: tool.name, displayName: tool.displayName, status: failed ? "failed" : "completed", durationMs: Math.max(0, now - tool.startedAt), ...(output ? { output } : {}) });
      }
      state.tools.delete(itemId);
    }
    return events;
  }

  if (type === "result") {
    const status = frame.subtype === "success" && frame.is_error !== true ? "completed" : text(frame.subtype) ?? "failed";
    const events: AgentEvent[] = [];
    if (frame.is_error === true) {
      const errors = Array.isArray(frame.errors) ? frame.errors.filter((value): value is string => typeof value === "string") : [];
      const result = text(frame.result);
      events.push({ type: "agent.error", message: errors.join("\n") || result || `Claude turn failed: ${status}` });
    }
    // `usage` covers this turn only; `total_cost_usd` is a running total for the session.
    const usage = object(frame.usage);
    const tokens = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].reduce((sum, key) => sum + (number(usage?.[key]) ?? 0), 0);
    const totalCost = number(frame.total_cost_usd);
    let costUsd: number | undefined;
    if (totalCost !== undefined) {
      costUsd = Math.max(0, totalCost - (state.costUsd ?? 0));
      state.costUsd = totalCost;
    }
    if (tokens > 0 || costUsd) events.push({ type: "turn.usage", threadId, turnId, tokens, ...(costUsd !== undefined ? { costUsd } : {}) });
    events.push({ type: "turn.completed", threadId, turnId, status });
    return events;
  }

  return [];
}

export function claudeModels(models: ModelInfo[]): AgentModel[] {
  return models.map((model, index) => {
    const efforts = model.supportedEffortLevels ?? [];
    return {
      id: model.value,
      model: model.value,
      displayName: model.displayName,
      description: model.description,
      isDefault: index === 0,
      defaultReasoningEffort: efforts.includes("high") ? "high" : efforts[0] ?? "none",
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} reasoning effort` })),
    };
  });
}

function candidatePaths(toolName: string, input: JsonObject): string[] {
  if (shellTools.has(toolName)) return [];
  return ["file_path", "path", "notebook_path", "directory", "source_path", "destination_path"]
    .flatMap((key) => typeof input[key] === "string" ? [input[key] as string] : []);
}

/** One access a Claude tool call makes: a file access, or a shell command. */
type ClaudeToolAccess = PolicyAccess | { operation: "command"; command: string };

const readTools = new Set(["Read", "NotebookRead"]);
const listTools = new Set(["Glob", "LS"]);

/** The parts of a Grep `glob` filter, as Claude Code splits it: on whitespace, and on commas outside braces. */
function grepGlobs(glob: string | undefined): string[] {
  return (glob ?? "").split(/\s+/).flatMap((part) => part.includes("{") && part.includes("}") ? [part] : part.split(",")).filter(Boolean);
}

/**
 * What a tool call reads, writes, searches, lists or runs. Write, Edit,
 * MultiEdit, NotebookEdit and any tool not named here that takes a path
 * count as writes, the conservative reading for tools MultiCode does not know.
 */
export function claudeToolAccesses(toolName: string, input: JsonObject): ClaudeToolAccess[] {
  if (shellTools.has(toolName)) {
    const command = shellCommand(toolName, input);
    return command === undefined ? [] : [{ operation: "command", command }];
  }
  if (toolName === "Grep") {
    const base = text(input.path) ?? ".";
    // A filter that names one file (no wildcards) is read like that file.
    const files = grepGlobs(text(input.glob)).filter((glob) => !/[*?[\]{}!]/.test(glob));
    return [{ operation: "search", path: base }, ...files.map((file) => ({ operation: "search" as const, path: path.join(base, file) }))];
  }
  const operation = readTools.has(toolName) ? "read" : listTools.has(toolName) ? "list" : "write";
  return candidatePaths(toolName, input).map((file) => ({ operation, path: file }));
}

/** Credential-like files a Grep never searches unless its filter names them; see grepWithoutSensitiveFiles. */
const grepSensitiveExclusion = "!{**/.env,**/.env.*,**/*.pem,**/*.key,**/*.p12,**/*.pfx,**/id_rsa,**/id_dsa,**/id_ecdsa,**/id_ed25519}";
const grepSensitiveSamples = [".env", ".env.local", ".env.production", "server.pem", "server.key", "cert.p12", "cert.pfx", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const grepSensitiveWhy = "This search's file filter could match credential-like files, which can hold secrets.";

/** A glob's `{a,b}` alternatives spelled out; undefined when its braces do not balance or it has too many. */
function expandBraces(glob: string, budget = { left: 256 }): string[] | undefined {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === "{") depth += 1;
    else if (character === "," && depth === 1) { parts.push(glob.slice(start, index)); start = index + 1; }
    else if (character === "}" && (depth -= 1) === 0) {
      parts.push(glob.slice(start, index));
      const expanded: string[] = [];
      for (const part of parts) {
        if ((budget.left -= 1) < 0) return undefined;
        const alternatives = expandBraces(glob.slice(0, open) + part + glob.slice(index + 1), budget);
        if (!alternatives) return undefined;
        expanded.push(...alternatives);
      }
      return expanded;
    }
  }
  return undefined;
}

/**
 * One brace-free glob path segment as a RegExp. Case-insensitive on purpose:
 * the question is whether it could match, and some filesystems fold case.
 */
function segmentPattern(segment: string): RegExp {
  let pattern = "";
  for (let index = 0; index < segment.length; index += 1) {
    const character = segment[index] as string;
    const end = character === "[" ? segment.indexOf("]", index + 2) : -1;
    if (character === "*") pattern += ".*";
    else if (character === "?") pattern += ".";
    else if (end > 0) {
      const members = segment.slice(index + 1, end);
      pattern += `[${members.startsWith("!") ? `^${members.slice(1)}` : members}]`;
      index = end;
    } else pattern += character.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`, "i");
}

/**
 * Whether a Grep `glob` filter could include a credential-like file: whether
 * the last path segment of any of its alternatives could be such a name. A
 * filter that cannot be read could.
 */
export function grepGlobMayMatchSensitive(glob: string | undefined): boolean {
  return grepGlobs(glob).some((raw) => {
    if (raw.startsWith("!")) return false;
    const alternatives = expandBraces(raw);
    if (!alternatives) return true;
    return alternatives.some((alternative) => {
      const name = alternative.split("/").at(-1) ?? "";
      if (name === "" || name.includes("**")) return true;
      try { return grepSensitiveSamples.some((sample) => segmentPattern(name).test(sample)); }
      catch { return true; }
    });
  });
}

/**
 * A Grep whose file filter only excludes files (or that has none), given an
 * extra exclusion of credential-like files: such a filter searches everything
 * else, `.env` included. Undefined for other tools and for a Grep whose
 * filter names files to include (grepGlobMayMatchSensitive checks those).
 */
export function grepWithoutSensitiveFiles(toolName: string, input: JsonObject): JsonObject | undefined {
  if (toolName !== "Grep") return undefined;
  const globs = grepGlobs(text(input.glob));
  if (globs.some((glob) => !glob.startsWith("!")) || globs.includes(grepSensitiveExclusion)) return undefined;
  return { ...input, glob: [...globs, grepSensitiveExclusion].join(" ") };
}

/** The strictest verdict: any refusal, else the first that asks, else undefined (the provider decides). */
async function strictestVerdict(policy: AgentPolicy, toolName: string, input: JsonObject): Promise<PolicyVerdict | undefined> {
  const verdicts = await Promise.all(claudeToolAccesses(toolName, input).map((access) =>
    access.operation === "command" ? policy.evaluateCommand(access.command) : policy.evaluate(access)));
  if (toolName === "Grep" && grepGlobMayMatchSensitive(text(input.glob))) {
    verdicts.push({ decision: "ask", rule: "sensitive-read", path: text(input.glob) ?? "", why: grepSensitiveWhy, sessionGrantable: false });
  }
  return verdicts.find((verdict) => verdict.decision === "deny") ?? verdicts.find((verdict) => verdict.decision === "ask");
}

function refusal(toolName: string, verdict: PolicyVerdict): string {
  return `${toolName} ${verdict.message ?? "is not allowed"}`;
}

interface PendingPermission {
  toolName: string;
  input: JsonObject;
  suggestions?: PermissionUpdate[];
  resolve: (result: PermissionResult) => void;
  promise: Promise<PermissionResult>;
  cleanup: () => void;
  /** Set while an approved plan waits for Claude Code to leave plan mode (see approvePlan): later answers find it no longer pending. */
  answered?: true;
}

interface PendingInput {
  input: JsonObject;
  questions: AgentQuestion[];
  resolve: (result: PermissionResult) => void;
  promise: Promise<PermissionResult>;
  cleanup: () => void;
}

export class ClaudeAgentAdapter implements AgentAdapter {
  readonly provider = "claude" as const;
  private readonly eventQueue = new AsyncQueue<AgentEvent>("Claude input stream is closed");
  /** Replaced on each launch: a query closes the queue it was given. */
  private inputQueue = new AsyncQueue<SDKUserMessage>("Claude input stream is closed");
  private readonly normalizer = createClaudeNormalizationState();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingInputs = new Map<string, PendingInput>();
  private query: ClaudeQuery | undefined;
  private consumeTask: Promise<void> | undefined;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  private interruptedTurnId: string | undefined;
  /** Why a request aborted by the SDK right now was withdrawn; set while a steer or interrupt is landing. */
  private withdrawReason: string | undefined;
  /** Steering text waiting for the interrupted run to finish. */
  private readonly pendingSteers: AgentPrompt[] = [];
  /** In-loop steers (inject mode) Claude Code has not finished with. */
  private readonly injected = new Map<string, InjectState>();
  /** Set when Claude Code did not acknowledge a steer; later steers interrupt and resend. */
  private injectDisabled = false;
  /** The version Claude Code's initialize answer reported, and whether it honours client_composed; see promptCommandRefusal. */
  private composedPrompts: { version: string | undefined; honoured: boolean } = { version: undefined, honoured: false };
  /** A run's completion, held while a steer is still to run as the turn's continuation. */
  private heldCompletion: { event: TurnCompleted; timer: ReturnType<typeof setTimeout> } | undefined;
  /** True while the run of a steer cancelled by an interrupt is being interrupted again; none of it reaches the room. */
  private droppingRun = false;
  private stopped = false;
  /** What each launch of Claude Code shares: set by start(), so rewindConversation can launch it again. */
  private launchBase: { factory: ClaudeQueryFactory; options: Options; timeoutMs: number } | undefined;
  /** The room's turns in Claude's conversation, oldest first, for rewindConversation; the last maxConversationTurns. */
  private readonly conversation: AgentConversationTurn[] = [];
  /** The UUID of the newest entry of the conversation's main chain Claude Code reported: where the next prompt goes. */
  private chainEnd: string | undefined;
  /** The session has had no prompt yet, so the next turn opens it. */
  private sessionFresh = false;
  /** Set while rewindConversation launches Claude Code again; prompts wait for it. */
  private relaunching: Promise<void> | undefined;
  /** Queries whose exit the room must not see: one being replaced, or one being launched in its place. */
  private readonly quietQueries = new WeakSet<ClaudeQuery>();
  private cwd = "";
  private policy: AgentPolicy | undefined;
  /** Claude Code's Bash sandbox: `off` unless the host opted in, `unavailable` when it cannot run here. */
  private sandbox: "off" | "on" | "unavailable" = "off";
  /** The only domains sandboxed commands may reach (the host's --claude-sandbox-allow-domain); none by default. */
  private readonly sandboxDomains: readonly string[];
  /** The mode the room is told: the one Claude Code last reported in effect, or the one asked for when it named none. */
  private permissionMode: ClaudePermissionMode;
  /**
   * A mode Claude Code reported that MultiCode does not allow (see
   * claudeModeAnswer), in its answer to a mode change, in its initialize
   * answer or in the init frame at the start of a turn. While it is set, the
   * PreToolUse hook and canUseTool refuse every tool call: under auto or
   * bypassPermissions Claude Code would not call canUseTool, so the room could
   * not be asked. A mode change Claude Code accepts, naming the mode, clears
   * it: one the host makes, or the one MultiCode asks for itself after Claude
   * Code named a wider mode on its own (see restoreRoomMode). When the
   * refusal came from such a report (unsafeFromReport), an init frame naming
   * the room's mode clears it too; otherwise an init frame does not.
   * Meanwhile configuration() still shows the previous mode: that mode is not
   * claimed as granted, and the room has the warning status, but a member who
   * joins later sees only the old mode.
   */
  private unsafeMode: string | undefined;
  /** unsafeMode came from a mode Claude Code reported on its own, not from its answer to a mode change. */
  private unsafeFromReport = false;
  /**
   * MultiCode's request for the room's mode after Claude Code reported another
   * on its own, until Claude Code answers (see restoreRoomMode). The PreToolUse
   * hook, canUseTool and the skill-shell hook wait for it, within the
   * initialization timeout, before they rule (see modeSettled).
   */
  private modeRestore: { done: Promise<void>; mode: ClaudePermissionMode } | undefined;
  /** Mode changes asked of Claude Code and not yet answered; while any is, its answer decides and init frames are not checked. */
  private modeChangesPending = 0;
  /**
   * The SDK modes involved in mode changes since the last init frame: the mode
   * before, the one asked for and the one Claude Code answered with. An init
   * frame naming one of them may have been written before the change and read
   * after its answer, so it is not held against the room (see checkInitMode).
   */
  private modesSinceInit = new Set<string>();
  private config: AgentConfig = {
    provider: "claude", displayName: "Claude", models: [],
    capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true, conversationRewind: true },
  };

  constructor(private readonly options: ClaudeAgentAdapterOptions = {}) {
    this.permissionMode = options.permissionMode ?? "ask";
    if (options.resumeSessionId !== undefined && !uuidPattern.test(options.resumeSessionId)) throw new Error("Claude resume session ID must be a UUID");
    // Only for the session they came from; anything malformed is dropped, which leaves those turns out of reach.
    if (options.resumeSessionId) this.conversation.push(...(options.conversationTurns ?? []).flatMap(validConversationTurn).slice(-maxConversationTurns));
    this.chainEnd = this.conversation.at(-1)?.end;
    this.sandboxDomains = parseSandboxDomains(options.policy?.claudeSandboxAllowedDomains ?? []);
  }

  async start(options: AgentStartOptions): Promise<{ threadId: string }> {
    if (this.query) throw new Error("Claude adapter has already started");
    this.cwd = await realpath(options.cwd);
    // Claude Code runs with this environment, so a credential store it moves (such as $CARGO_HOME/credentials.toml) is denied too.
    const policy = this.policy = await AgentPolicy.create({ environment: this.options.environment ?? process.env, ...this.options.policy, workspace: this.cwd });
    if (this.options.policy?.claudeSandbox) {
      const unavailable = await claudeSandboxUnavailableReason(policy.platform, this.options.environment ?? process.env);
      this.sandbox = "on";
      if (unavailable) this.sandboxUnavailable(unavailable);
    }
    const queryFactory: ClaudeQueryFactory = this.options.queryFactory ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const canUseTool: CanUseTool = (toolName, input, permissionOptions) => this.requestToolPermission(toolName, input, permissionOptions);
    // canUseTool only runs when Claude would otherwise prompt. A PreToolUse
    // hook runs for every call, so the agent policy holds in every mode
    // (auto-edit included) and for anything a settings rule pre-approves:
    // refusals are refused, and protected writes, sensitive reads and every
    // shell command go to the room through canUseTool. Claude Code's own
    // protected-directory check depends on its version, so this one is primary.
    const workspaceGuard: HookCallback = async (hookInput) => {
      if (hookInput.hook_event_name !== "PreToolUse") return {};
      if (this.modeRestore) await this.modeSettled();
      // A hook's deny holds in every mode, including the ones that skip canUseTool.
      if (this.unsafeMode !== undefined) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: unsafeModeRefusal(this.unsafeMode, this.modeRestore?.mode) } };
      const input = object(hookInput.tool_input) ?? {};
      const verdict = await this.policyVerdict(hookInput.tool_name, input);
      if (verdict?.decision === "deny") {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal(hookInput.tool_name, verdict) } };
      }
      // Every shell command goes to the room, Monitor's and PowerShell's too, even one Claude Code counts as
      // read-only: MultiCode's command check is lexical, so it cannot tell which of those read secrets. Session
      // grants still answer it in the room.
      // A shared MCP server's tools and resources act with the host's own access to that service, so each call asks
      // the room, even one Claude Code counts as read-only or an MCP server marks so.
      const mcpServer = mcpToolServer(hookInput.tool_name);
      if (verdict?.decision === "ask" || shellTools.has(hookInput.tool_name) || mcpServer !== undefined) {
        const why = verdict?.decision === "ask" ? verdict.why ?? "MultiCode's agent policy asks the room first."
          : mcpServer !== undefined ? mcpWhy(mcpServer)
          : this.outsideSandbox(hookInput.tool_name, input) ? outsideSandboxWhy
          : shellCommand(hookInput.tool_name, input) === undefined ? monitorWhy : shellCommandWhy;
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: why } };
      }
      const updatedInput = grepWithoutSensitiveFiles(hookInput.tool_name, input);
      return updatedInput ? { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } } : {};
    };
    // Shell commands written into skills and custom slash commands (!`command`)
    // are not tool calls: neither the guard above nor canUseTool sees them.
    // This hook gives each the treatment a Bash call gets. It must never
    // throw: Claude Code runs a command whose hook failed.
    const skillShellGuard: HookCallback = async (hookInput, _toolUseID, { signal }) => {
      if (hookInput.hook_event_name !== "PreSkillShellCommand") return {};
      try {
        return await this.checkSkillShell(hookInput, signal);
      } catch (error) {
        return skillShellDecision("deny", `MultiCode could not check this command: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const loadProjectSettings = this.options.loadProjectSettings === true;
    const instructions = loadProjectSettings ? undefined : await projectInstructions(this.cwd, policy);
    // MultiCode owns its stable thread identity just as it owns turn IDs, and
    // gives the same UUID to Claude as its session ID so the conversation can
    // be resumed by a later host process.
    const resumeSessionId = this.options.resumeSessionId;
    const threadId = resumeSessionId ?? randomUUID();
    const environment = {
      ...(this.options.environment ? { ...this.options.environment } : { ...process.env }),
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      CLAUDE_AGENT_SDK_CLIENT_APP: "multicode",
      // The host's auto-memory (its MEMORY.md for this project) is the host's own notes, not the room's: Claude Code
      // would add it to the room's context. settings.autoMemoryEnabled below turns it off too; each alone does on
      // 2.1.337 and 2.1.347.
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      // The older switch for the host's claude.ai connectors, for a Claude Code that predates the
      // disableClaudeAiConnectors setting below.
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      // The SDK sets sdk-ts only when the variable is unset, so a host started from another Claude Code's shell would
      // pass that one's entrypoint on, and Claude Code changes some behaviour by entrypoint.
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
    };
    const sdkOptions: Options = {
      cwd: this.cwd,
      env: environment,
      includePartialMessages: true,
      canUseTool,
      hooks: {
        PreToolUse: [{ hooks: [workspaceGuard] }],
        // Claude Code 2.1.337 registers hooks under any event name, so an older one is expected to keep this one
        // and never call it; skill shell then stays off (see enableSkillShell). No onFailure: "block", which the
        // SDK refuses to start with on a Claude Code that predates it; the guard denies instead of throwing.
        PreSkillShellCommand: [{ hooks: [skillShellGuard], timeout: skillShellHookTimeoutSeconds }],
      },
      // Off until Claude Code shows it will run the hook above (enableSkillShell), so no version or failure can run
      // these commands unchecked. Auto-memory stays off (see CLAUDE_CODE_DISABLE_AUTO_MEMORY above). Flag settings
      // outrank project settings, so a project cannot turn either back on. The host's claude.ai connectors stay out
      // too: settingSources below does not cover them, and on a Claude.ai plan Claude Code would otherwise connect
      // them, signed in as the host, and read their resources without asking the room.
      settings: { disableSkillShellExecution: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true },
      // Without an explicit list the SDK loads user, project, and local
      // settings, whose allow rules would skip the room's approvals.
      settingSources: loadProjectSettings ? ["project"] : [],
      // Only the servers the host chose to share. Without --claude-project-settings no other MCP configuration
      // applies, the host's own user servers included; with it the project's .mcp.json applies as before.
      ...(loadProjectSettings ? {} : { strictMcpConfig: true }),
      // Sent over stdin (the SDK's default), so a server's env and headers stay off the command line. That needs
      // Claude Code 2.1.326 or newer: an older one exits at startup, and start() says why.
      ...(this.options.mcpServers && Object.keys(this.options.mcpServers).length ? { mcpServers: { ...this.options.mcpServers }, mcpServersDelivery: "initialize" as const } : {}),
      // Over stdin, off the command line other users of the machine can read, as the SDK's next default does. Needs
      // Claude Code 2.1.327 (the supported minimum); an older one exits at startup, and start() says to update.
      settingsDelivery: "initialize",
      // snapshot: false renders the system prompt fresh on every request. The workspace CLAUDE.md above is read at
      // each launch, but with the SDK's default Claude Code records the prompt at a session's first request and
      // reuses it on resume until compaction, so a resumed room would keep a CLAUDE.md the host has since edited.
      // It goes on every launch, new or resumed: a launch without it records the prompt at that point. The cost:
      // the parts Claude Code renders at launch (the appended CLAUDE.md, and its own sections such as the git
      // status) are current on resume, so when any of them changed since the room's last request, the first
      // resumed request writes the prompt cache afresh (often cold by then anyway); when nothing changed, the
      // prompt is byte-for-byte the same (checked on 2.1.337 and 2.1.346). The SDK passes it in its initialize
      // request, and a Claude Code that does not know the field ignores it.
      systemPrompt: { type: "preset", preset: "claude_code", snapshot: false, ...(instructions ? { append: instructions } : {}) },
      persistSession: true,
      // Echoes each user message as Claude Code dequeues it, so an in-loop steer can be acknowledged.
      ...(this.options.steering === "inject" ? { extraArgs: { "replay-user-messages": null } } : {}),
      // Passed even when the probe found no sandbox, in case Claude Code can start it after all; the statement stays partial.
      ...(this.sandbox !== "off" ? { sandbox: claudeSandboxSettings(policy, this.sandboxDomains) } : {}),
      ...(this.options.executablePath ? { pathToClaudeCodeExecutable: claudeCodeExecutable(this.options.executablePath, environment, policy.platform) } : {}),
      // Claude Code's stderr is for the host's log, never the room.
      stderr: (data) => this.logStderr(data),
    };
    this.launchBase = { factory: queryFactory, options: sdkOptions, timeoutMs: this.options.initializationTimeoutMs ?? 15_000 };
    this.threadId = threadId;
    this.normalizer.threadId = threadId;
    this.sessionFresh = !resumeSessionId;
    await this.launch(resumeSessionId ? { resume: resumeSessionId } : { sessionId: threadId }, { model: options.model, effort: options.effort });
    return { threadId };
  }

  /**
   * Starts Claude Code on `session` and waits until it is ready for a prompt. start() runs it once;
   * rewindConversation runs it again, `quiet`: an exit while it starts then reaches the room only if
   * rewindConversation gives up, and the room is not told the agent started again.
   */
  private async launch(session: Pick<Options, "resume" | "sessionId" | "resumeSessionAt" | "resumeDropsTurn">, selection: { model?: string | undefined; effort?: string | undefined }, quiet = false): Promise<void> {
    const base = this.launchBase;
    if (!base || this.stopped) throw new Error("Claude adapter is not started");
    const effort = selection.effort && selection.effort !== "none" ? claudeEffort(selection.effort) : undefined;
    this.inputQueue = new AsyncQueue<SDKUserMessage>("Claude input stream is closed");
    const query = base.factory({ prompt: this.inputQueue, options: {
      ...base.options,
      permissionMode: sdkPermissionModes[this.permissionMode],
      ...session,
      ...(selection.model ? { model: selection.model } : {}),
      ...(effort ? { effort } : {}),
    } });
    if (quiet) this.quietQueries.add(query);
    this.query = query;
    const threadId = this.threadId ?? "";
    // The SDK does not emit its init frame until the first user message, while
    // MultiCode must finish room startup before accepting that message.
    this.consumeTask = this.consume(query);
    // Streaming-input queries defer spawning until they receive input or a
    // control request. Model discovery is a harmless control request that
    // starts the subprocess and allows the init frame to arrive before the
    // first user turn.
    const modelsPromise = query.supportedModels();
    const timeoutMs = base.timeoutMs;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let discoveredModels: ModelInfo[];
    try {
      discoveredModels = await Promise.race([
        modelsPromise,
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("Claude Agent SDK initialization timed out during model discovery")), timeoutMs); }),
      ]);
    } catch (error) {
      this.inputQueue.close();
      query.close();
      await this.consumeTask.catch(() => undefined);
      if (this.query === query) this.query = undefined;
      const message = this.redact(error instanceof Error ? error.message : String(error));
      if (resumeRefused(message)) throw new Error(message);
      // Most often an older Claude Code refusing the settings or servers sent over stdin.
      throw new Error(`${message} (MultiCode needs Claude Code ${agentVersionContracts.claude.minimum} or newer; if yours is older, run \`claude update\`.)`);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    // Claude can answer model discovery and then exit before startup resumes;
    // consume() has already reported the exit and closed the event stream.
    if (this.query !== query) throw new Error("Claude exited during startup");
    // One deadline for the rest of startup: the initialize answer, skill shell and the mode check below.
    const deadline = Date.now() + timeoutMs;
    const initialization = await this.initializationResult(query, deadline);
    if (this.query !== query) throw new Error("Claude exited during startup");
    this.mcpServersUnapplied = false;
    if (this.sharesMcpServers() && typeof initialization === "object" && initialization.mcp_servers_applied === false) {
      this.mcpServersUnapplied = true;
      this.diagnose({ level: "notice", text: "Claude Code didn't take the shared MCP servers at launch, so the room runs without them." });
    }
    // Before start returns, so no prompt can load a skill while this is decided.
    await this.enableSkillShell(query, initialization, deadline);
    this.checkComposedPrompts(initialization);
    if (this.query !== query) throw new Error("Claude exited during startup");
    const models = claudeModels(discoveredModels);
    const selectedModel = selection.model ?? models.find((model) => model.isDefault)?.model;
    const selected = models.find((model) => model.model === selectedModel);
    const selectedEffort = selection.effort ?? selected?.defaultReasoningEffort;
    this.config = {
      provider: "claude", displayName: "Claude", models,
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedEffort && selectedEffort !== "none" ? { effort: selectedEffort } : {}),
      capabilities: { modelSelection: models.length > 0, effortSelection: models.some((model) => model.supportedReasoningEfforts.length > 0), steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true, conversationRewind: true },
    };
    if (!quiet) this.eventQueue.push({ type: "agent.started", threadId });
    // Settled before any prompt can run, so the room's first config shows the mode Claude Code is in; after
    // agent.started, so a warning has a thread to go to. The init frame at each turn's start checks it again.
    const reported = initialization === "late" ? undefined : text(initialization?.current_permission_mode);
    const settled = await this.withinDeadline(this.checkStartMode(reported), deadline);
    if (this.query !== query) throw new Error("Claude exited during startup");
    const restore = this.modeRestore;
    if (settled === "late" && restore) {
      this.modeWarning(`Claude Code did not answer MultiCode's request for ${restore.mode} mode in time${this.unsafeMode === undefined ? "" : "; MultiCode refuses Claude's tool calls until it does"}.`);
    }
    // Started: from here an exit is the room's to see.
    this.quietQueries.delete(query);
  }

  /**
   * Changes the approval policy for later tool calls, including mid-turn.
   * Records the mode Claude Code reports in effect, which may be narrower than
   * `mode`; throws when it reports one MultiCode does not allow.
   */
  async setPermissionMode(mode: AgentPermissionMode): Promise<void> {
    if (!this.query) throw new Error("Claude adapter is not started");
    const requested = claudePermissionMode(mode);
    const unsafe = await this.switchPermissionMode(requested);
    if (unsafe !== undefined) throw new Error(modeChangeNotices(requested).unsafe(unsafe));
  }

  /**
   * Asks Claude Code for `requested` and records what it reports in effect
   * (see claudeModeAnswer). Returns the reported mode when it is unsafe: the
   * recorded mode then stays as it was and unsafeMode refuses tool calls. A
   * refused mode rejects and changes nothing.
   *
   * Claude Code applies the mode before it answers, so until the answer
   * arrives the PreToolUse hook judges calls with the normal policy. Were
   * Claude Code to widen the mode, a mid-turn call in that window could skip
   * the room. Claude Code 2.1.346 answers with the mode asked for. The init
   * frame at the start of each turn is checked too (see checkInitMode).
   */
  private async switchPermissionMode(requested: ClaudePermissionMode): Promise<string | undefined> {
    const response = await this.askPermissionMode(requested);
    return this.recordReportedMode(requested, claudeModeAnswer(requested, response), modeChangeNotices(requested));
  }

  /**
   * Asks Claude Code for `requested` and returns its answer as it came, for
   * the caller to judge. Notes the modes involved for checkInitMode.
   */
  private async askPermissionMode(requested: ClaudePermissionMode): Promise<unknown> {
    if (!this.query) throw new Error("Claude adapter is not started");
    this.modesSinceInit.add(sdkPermissionModes[this.permissionMode]).add(sdkPermissionModes[requested]);
    this.modeChangesPending += 1;
    let response: unknown;
    try {
      response = await this.query.setPermissionMode(sdkPermissionModes[requested]);
    } finally {
      this.modeChangesPending -= 1;
    }
    const reported = text(object(response)?.mode);
    if (reported !== undefined) this.modesSinceInit.add(reported);
    return response;
  }

  /**
   * Records what Claude Code reports about its mode, compared with `baseline`
   * (the mode asked for, or the room's mode for a report nobody asked for).
   * An unsafe mode turns on unsafeMode, keeps the recorded mode and is
   * returned; any other clears unsafeMode and is recorded, with a warning when
   * it is not `baseline`.
   */
  private recordReportedMode(baseline: ClaudePermissionMode, answer: ReturnType<typeof claudeModeAnswer>, say: ModeNotices): string | undefined {
    this.unsafeFromReport = false;
    if ("unsafe" in answer) {
      this.unsafeMode = answer.unsafe;
      this.modeWarning(say.unsafe(answer.unsafe));
      return answer.unsafe;
    }
    this.unsafeMode = undefined;
    this.permissionMode = answer.mode;
    if (answer.mode !== baseline) this.modeWarning(say.narrower(answer.mode));
    return undefined;
  }

  /**
   * The mode Claude Code is in once start() has it running, as its initialize
   * answer names it (`reported`, an SDK mode name; undefined when it names
   * none). Any mode other than the room's means Claude Code did not take the
   * mode MultiCode passed, so MultiCode asks for the room's mode (see
   * restoreRoomMode), whether the reported mode is narrower or wider. Claude
   * Code 2.1.337 and 2.1.346 start in default whatever mode MultiCode passes,
   * because CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (their stderr says so),
   * and accept plan or acceptEdits once asked.
   *
   * When the answer names no mode (the field is internal to the SDK, and older
   * Claude Code may not send it), a room in plan or auto-edit asks for its
   * mode all the same. An ask room does not: default is where Claude Code
   * starts, and the init frame at the first turn's start catches anything
   * else before its first tool call.
   */
  private async checkStartMode(reported: string | undefined): Promise<void> {
    const roomMode = this.permissionMode;
    if (reported === sdkPermissionModes[roomMode] || (reported === undefined && roomMode === "ask")) return;
    await this.restoreRoomMode(roomMode, reported, reportedModeNotices(roomMode, "start"));
  }

  /**
   * Holds the mode an init frame reports (`reported`, an SDK mode name)
   * against the room's mode. A narrower one becomes the room's mode, with a
   * warning: Claude Code moved there itself during the session. A wider or
   * unmodelled one (see claudeModeAnswer) is not left in place: MultiCode
   * refuses tool calls and asks for the room's mode again (restoreRoomMode).
   *
   * Nothing changes when it names no mode (older Claude Code, other hosts) or
   * the room's mode. While unsafeMode is on, a frame naming the room's mode
   * ends a refusal that came from a report (Claude Code is in the room's mode
   * after all, though its answer did not say so); any other frame changes
   * nothing. Settles once Claude Code has answered; never rejects.
   */
  private async checkReportedMode(reported: string | undefined): Promise<void> {
    const roomMode = this.permissionMode;
    if (reported === undefined) return;
    if (this.unsafeMode !== undefined) {
      if (!this.unsafeFromReport || this.modeRestore || reported !== sdkPermissionModes[roomMode]) return;
      this.unsafeMode = undefined;
      this.unsafeFromReport = false;
      const ended = `Claude Code now reports ${roomMode} mode, the room's mode, at the start of a turn; MultiCode no longer refuses Claude's tool calls.`;
      this.diagnose({ level: "notice", text: ended });
      this.emit(agentStatus(this.threadId ?? "", "mode", ended, { turnId: this.activeTurnId }));
      return;
    }
    if (reported === sdkPermissionModes[roomMode]) return;
    const say = reportedModeNotices(roomMode, "turn");
    const answer = claudeModeAnswer(roomMode, { mode: reported });
    if ("unsafe" in answer) await this.restoreRoomMode(roomMode, reported, say);
    else this.recordReportedMode(roomMode, answer, say);
  }

  /**
   * Asks Claude Code for `roomMode` after it reported `reported` on its own (or,
   * at startup, named no mode). When `reported` is unsafe (see
   * claudeModeAnswer), unsafeMode refuses tool calls at once, and only an
   * answer that names a mode MultiCode allows ends that: one that names no
   * mode, refuses or keeps the unsafe mode leaves tool calls refused and warns
   * the room. Otherwise the answer is judged as any mode change's
   * (switchPermissionMode), and when Claude Code refuses, a narrower
   * `reported` becomes the room's mode, with a warning.
   *
   * Until Claude Code answers, modeRestore holds the request, so the hooks can
   * wait for it rather than refuse a call it is about to allow.
   */
  private async restoreRoomMode(roomMode: ClaudePermissionMode, reported: string | undefined, say: ReportedModeNotices): Promise<void> {
    const judged = reported === undefined ? undefined : claudeModeAnswer(roomMode, { mode: reported });
    const unsafe = judged !== undefined && "unsafe" in judged ? judged.unsafe : undefined;
    if (unsafe !== undefined) {
      this.unsafeMode = unsafe;
      this.unsafeFromReport = true;
    }
    // Host-only: if Claude Code accepts, the room's mode was true all along.
    this.diagnose({ level: "log", text: say.asking(reported, unsafe !== undefined) });
    const restore = { done: this.askForRoomMode(roomMode, reported, unsafe, say), mode: roomMode };
    this.modeRestore = restore;
    try {
      await restore.done;
    } finally {
      if (this.modeRestore === restore) this.modeRestore = undefined;
    }
  }

  /** restoreRoomMode's request and the judgment of Claude Code's answer; never rejects. */
  private async askForRoomMode(roomMode: ClaudePermissionMode, reported: string | undefined, unsafe: string | undefined, say: ReportedModeNotices): Promise<void> {
    let response: unknown;
    let failure: string | undefined;
    try {
      response = await this.askPermissionMode(roomMode);
    } catch (error) {
      failure = this.redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
    }
    if (this.stopped || !this.query) return;
    if (unsafe !== undefined) {
      // The host set a mode meanwhile, and Claude Code's answer to that decides.
      if (this.unsafeMode === undefined) return;
      if (failure !== undefined) {
        this.modeWarning(`${say.unsafe(unsafe)} Asking Claude Code for ${roomMode} again failed: ${failure}`);
        return;
      }
      // Nothing confirms the room's mode: the SDK leaves the mode out when Claude Code names one it does not know.
      if (text(object(response)?.mode) === undefined) {
        this.modeWarning(say.unconfirmed(unsafe));
        return;
      }
      this.recordReportedMode(roomMode, claudeModeAnswer(roomMode, response), modeChangeNotices(roomMode));
      return;
    }
    if (failure === undefined) {
      this.recordReportedMode(roomMode, claudeModeAnswer(roomMode, response), modeChangeNotices(roomMode));
      return;
    }
    const narrower = reported === undefined ? undefined : multicodePermissionModes.get(reported);
    if (narrower !== undefined && this.permissionMode === roomMode) {
      this.permissionMode = narrower;
      this.modeWarning(`${say.narrower(narrower)} Asking Claude Code for ${roomMode} failed: ${failure}`);
      return;
    }
    this.modeWarning(`MultiCode could not ask Claude Code for ${roomMode} mode: ${failure}`);
  }

  /**
   * Claude Code names the mode it is really in in the init frame it sends at
   * the start of every turn, including the first after a resume. That mode can
   * differ from the room's: a managed policy, a Claude Code build or a future
   * change could start or move it elsewhere. Checked before the turn's other
   * frames, so before its first tool call reaches the PreToolUse hook.
   *
   * An init frame can be stale: Claude Code may write it before a mode change
   * and the adapter read it after that change's answer. So it is not checked
   * while a change is unanswered (the answer decides), and a mode involved in a
   * change since the last init frame is not held against the room; the next
   * turn's init frame is checked afresh. A frame naming the room's mode may
   * still end a refusal (see checkReportedMode): a frame read after the one
   * that reported the unsafe mode was written after it.
   */
  private checkInitMode(message: unknown): void {
    const frame = object(message);
    if (frame?.type !== "system" || frame.subtype !== "init" || this.modeChangesPending > 0) return;
    const raced = this.modesSinceInit;
    this.modesSinceInit = new Set();
    const reported = text(frame.permissionMode);
    if (reported !== undefined && raced.has(reported) && !(this.unsafeFromReport && reported === sdkPermissionModes[this.permissionMode])) return;
    void this.checkReportedMode(reported);
  }

  /** Waits for MultiCode's request for the room's mode (modeRestore), within the initialization timeout. */
  private async modeSettled(): Promise<void> {
    const restore = this.modeRestore;
    if (restore) await this.withinDeadline(restore.done, Date.now() + (this.options.initializationTimeoutMs ?? 15_000));
  }

  /** Tells the host and the room that Claude's mode is not the one asked for. */
  private modeWarning(message: string): void {
    this.diagnose({ level: "notice", text: message });
    this.emit(agentStatus(this.threadId ?? "", "mode", message, { turnId: this.activeTurnId, tone: "warning" }));
  }

  configuration(): AgentConfig {
    // The statement follows the mode, so a mode change republishes it with the config.
    const unavailable = this.sandbox === "unavailable";
    const policy = this.policy?.summary("claude", this.permissionMode, unavailable ? "partial" : "full", unavailable ? [claudeSandboxUnavailableWarning] : [], this.sandbox === "on" ? { allowedDomains: this.sandboxDomains } : "unsandboxed");
    const mcpServers = this.mcpServersUnapplied ? [] : Object.keys(this.options.mcpServers ?? {});
    return { ...this.config, permissionMode: this.permissionMode, ...(policy ? { policy } : {}), ...(mcpServers.length ? { mcpServers } : {}), capabilities: { ...this.config.capabilities }, models: this.config.models.map((model) => ({ ...model, supportedReasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({ ...effort })) })) };
  }

  async sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (this.relaunching) await this.relaunching;
    if (!this.query || !this.threadId) throw new Error("Claude adapter is not started");
    if (this.activeTurnId) throw new Error("A Claude turn is already active; queue or interrupt it first");
    if (prompt.text.trim() !== compactCommand) this.refuseCommandPrompt(prompt.text);
    if (prompt.model && prompt.model !== this.config.model) { await this.query.setModel(prompt.model); this.config.model = prompt.model; }
    if (prompt.effort && prompt.effort !== this.config.effort) {
      await this.query.applyFlagSettings({ effortLevel: claudeEffort(prompt.effort) });
      this.config.effort = prompt.effort;
    }
    // Claude may have exited while the model or effort change was awaited.
    if (!this.query) throw new Error("Claude adapter is not started");
    const turnId = randomUUID();
    this.activeTurnId = turnId;
    this.normalizer.turnId = turnId;
    this.eventQueue.push({ type: "turn.started", threadId: this.threadId, turnId });
    if (prompt.text.trim() === compactCommand) this.pushCompact(prompt.promptId);
    else this.pushUserMessage(prompt.text, prompt.promptId, undefined, prompt.images);
    this.conversation.push({ turnId, ...(uuidPattern.test(prompt.promptId) ? { start: prompt.promptId } : {}), ...(this.sessionFresh ? { first: true as const } : {}) });
    if (this.conversation.length > maxConversationTurns) this.conversation.shift();
    this.sessionFresh = false;
    return { turnId };
  }

  /**
   * Redirects the active turn. Room participants see one uninterrupted turn,
   * as with Codex, whichever way it happens. When canInject() holds, the steer
   * is queued with priority 'next' and Claude Code folds it into the running
   * turn; pending approvals stay pending. Otherwise MultiCode interrupts the
   * current run and continues the same turn with the new instruction once the
   * interrupted run reports its result.
   */
  async steer(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.query || !this.threadId || !this.activeTurnId) throw new Error("There is no active Claude turn to steer");
    this.refuseCommandPrompt(prompt.text);
    const turnId = this.activeTurnId;
    const record = this.conversation.find((turn) => turn.turnId === turnId);
    if (record) record.steered = true;
    if (this.canInject()) {
      this.injectSteer(prompt);
      return { turnId };
    }
    const alreadyInterrupting = this.pendingSteers.length > 0;
    this.pendingSteers.push(prompt);
    if (!alreadyInterrupting) {
      this.interruptedTurnId = turnId;
      this.withdrawReason = "Turn redirected by a collaborator";
      this.cancelPending("Turn redirected by a collaborator");
      await this.query.interrupt();
    }
    return { turnId };
  }

  /**
   * Whether a steer can be folded into the running turn: inject mode, no
   * interrupt-and-resend steer already under way, and a Claude Code that
   * returns interrupt receipts, reports its command lifecycle (the queued
   * acknowledgement and the fold signal) and is at least
   * claudeInjectSteeringSince.
   */
  private canInject(): boolean {
    const { capabilities = [], claudeCodeVersion } = this.normalizer;
    return this.options.steering === "inject" && !this.injectDisabled && !this.droppingRun && this.pendingSteers.length === 0
      && this.interruptedTurnId === undefined
      && capabilities.includes("interrupt_receipt_v1") && capabilities.includes("msg_lifecycle_v1")
      && claudeCodeVersion !== undefined && compareVersions(claudeCodeVersion, claudeInjectSteeringSince) >= 0;
  }

  private injectSteer(prompt: AgentPrompt): void {
    const uuid = uuidPattern.test(prompt.promptId) && !this.injected.has(prompt.promptId) ? prompt.promptId : randomUUID();
    this.injected.set(uuid, "sent");
    this.pushUserMessage(prompt.text, uuid, "next", prompt.images);
    const timer = setTimeout(() => {
      if (this.injected.get(uuid) !== "sent") return;
      // It is already queued, so it is not resent; only later steers change path.
      this.injectDisabled = true;
      this.diagnose({ level: "notice", text: `Claude Code did not acknowledge an in-loop steer within ${injectAckTimeoutMs / 1000} s; later steers interrupt and resend instead.` });
    }, injectAckTimeoutMs);
    timer.unref?.();
  }

  /**
   * Pushes text a room member typed, as written: client_composed has Claude
   * Code skip `@path` expansion and slash-command dispatch, which would read
   * any file the host can (`@~/.ssh/...`, `@../...`) into the conversation or
   * change the session (`/model`) without a tool call the room could see.
   * MultiCode attaches `@path` mentions itself, under the room's file policy,
   * before the text gets here. Claude Code also skips its turn-start context
   * for such a message (nested CLAUDE.md files and other reminders); Claude
   * gets it after the turn's first tool call instead. See humanOrigin for why
   * it is stamped human. Attached images follow the text as image blocks.
   */
  private pushUserMessage(text: string, uuid: string = randomUUID(), priority?: "next", images: readonly PromptImage[] = []): void {
    const content = images.length
      ? [{ type: "text" as const, text }, ...images.map((image) => ({ type: "image" as const, source: { type: "base64" as const, media_type: image.mediaType, data: image.data } }))]
      : text;
    this.inputQueue.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      origin: humanOrigin,
      session_id: this.threadId ?? "",
      uuid: uuid as `${string}-${string}-${string}-${string}-${string}`,
      client_composed: true,
      ...(priority ? { priority } : {}),
    } satisfies SDKUserMessage);
  }

  /**
   * Records whether Claude Code's initialize answer names a version that honours client_composed, and tells the host
   * when it does not: room prompts that start with `/` or mention something with `@` are then refused.
   */
  private checkComposedPrompts(answer: InitializeAnswer | undefined | "late"): void {
    const version = answer === "late" ? undefined : text(answer?.claude_code_version);
    const honoured = version !== undefined && compareVersions(version, claudeClientComposedSince) >= 0;
    this.composedPrompts = { version, honoured };
    if (!honoured) this.diagnose({ level: "notice", text: `${version === undefined ? "Claude Code did not say which version it is" : `Claude Code ${version.slice(0, 40)} is older than ${claudeClientComposedSince}`}, so it may read files named with @ and run slash commands from room prompts. MultiCode refuses room prompts that start with / (other than /compact) or contain @ mentions until Claude Code is updated.` });
  }

  /** Throws when Claude Code might act on this prompt's text itself; see promptCommandRefusal. */
  private refuseCommandPrompt(text: string): void {
    if (this.composedPrompts.honoured) return;
    const refusal = promptCommandRefusal(text, this.composedPrompts.version);
    if (refusal) throw new Error(refusal);
  }

  /** The room's /compact: the one command Claude Code may run from a room, sent as MultiCode's own text rather than the member's. */
  private pushCompact(uuid: string): void {
    this.inputQueue.push({
      type: "user",
      message: { role: "user", content: compactCommand },
      parent_tool_use_id: null,
      origin: humanOrigin,
      session_id: this.threadId ?? "",
      uuid: uuid as `${string}-${string}-${string}-${string}-${string}`,
    } satisfies SDKUserMessage);
  }

  async interrupt(): Promise<void> {
    if (!this.query || !this.activeTurnId) return;
    this.pendingSteers.length = 0;
    this.interruptedTurnId = this.activeTurnId;
    // Set before awaiting: the SDK may abort a request's signal while the
    // interrupt is in flight, and its abort handler reports this reason.
    this.withdrawReason = "Turn interrupted";
    // A steer still in Claude Code's queue survives an interrupt and would run
    // as a turn of its own. Mark it before the abort lands: Claude Code starts
    // the next queued command as soon as the interrupted run ends.
    for (const [uuid, state] of this.injected) if (state === "sent" || state === "received") this.injected.set(uuid, "cancel-on-start");
    const receipt = await this.query.interrupt();
    await this.cancelQueuedSteers(receipt);
    this.cancelPending("Turn interrupted");
  }

  /**
   * Cancels the marked steers the interrupt receipt lists as still queued.
   * Without the SDK's cancel API, or when the cancel loses the race with
   * Claude Code's drain loop, they stay cancel-on-start: their run is
   * interrupted as it starts. That re-interrupt is the dogfood-phase
   * workaround; default inject mode requires the cancel API instead.
   */
  private async cancelQueuedSteers(receipt: unknown): Promise<void> {
    const marked = [...this.injected].flatMap(([uuid, state]) => state === "cancel-on-start" ? [uuid] : []);
    if (!marked.length) return;
    const listed = object(receipt)?.still_queued;
    // Without a receipt, assume every marked steer will still run.
    const stillQueued = new Set(Array.isArray(listed) ? listed.filter((value): value is string => typeof value === "string") : marked);
    for (const uuid of marked) {
      // Not listed: it was folded into the run the interrupt aborted.
      if (!stillQueued.has(uuid)) { this.injected.delete(uuid); continue; }
      const query = this.query;
      if (typeof query?.cancelAsyncMessage !== "function") continue;
      const result = await query.cancelAsyncMessage(uuid).catch(() => false);
      if ((result === true || object(result)?.cancelled === true) && this.injected.get(uuid) === "cancel-on-start") this.injected.delete(uuid);
    }
    this.releaseHeldCompletion();
  }

  /** True while a steer may still run after the current run's result. */
  private injectPending(): boolean {
    for (const state of this.injected.values()) if (state !== "folded") return true;
    return false;
  }

  /**
   * Follows in-loop steers through Claude Code's command lifecycle (the
   * msg_lifecycle_v1 capability). The spike showed that a steer `started`
   * before the run's result was folded into it, and one `started` after it
   * runs as a turn of its own; the replayed user frame only comes when the
   * steer is dequeued, so it counts as an acknowledgement at most.
   */
  private trackInjected(message: unknown): void {
    if (!this.injected.size) return;
    const frame = object(message);
    const lifecycle = frame?.type === "command_lifecycle" ? text(frame.state) : frame?.type === "user" && frame.isReplay === true ? "replayed" : undefined;
    const uuid = lifecycle === "replayed" ? text(frame?.uuid) : text(frame?.command_uuid);
    const state = uuid ? this.injected.get(uuid) : undefined;
    if (!uuid || !state || !lifecycle) return;
    if (lifecycle === "queued" || lifecycle === "replayed") {
      if (state === "sent") this.injected.set(uuid, "received");
    } else if (lifecycle === "started") {
      // A steer starting after its turn completed must not run as a turn the room never sees.
      if (state === "cancel-on-start" || !this.activeTurnId) {
        this.injected.delete(uuid);
        this.droppingRun = true;
        void this.query?.interrupt().catch(() => undefined);
      } else if (this.heldCompletion) {
        // The turn's run already reported its result: this run continues the turn.
        clearTimeout(this.heldCompletion.timer);
        this.heldCompletion = undefined;
        this.injected.delete(uuid);
      } else {
        this.injected.set(uuid, "folded");
      }
    } else if (lifecycle === "completed" || lifecycle === "cancelled") {
      this.injected.delete(uuid);
      this.releaseHeldCompletion();
    }
  }

  private holdCompletion(event: TurnCompleted): void {
    if (this.heldCompletion) clearTimeout(this.heldCompletion.timer);
    const timer = setTimeout(() => {
      // Whatever has not started by now must not run as part of a finished turn.
      for (const [uuid, state] of this.injected) if (state !== "folded") this.injected.set(uuid, "cancel-on-start");
      this.diagnose({ level: "notice", text: `A steer queued with Claude Code had not started ${injectHoldTimeoutMs / 1000} s after the run ended; completing the turn without it.` });
      this.releaseHeldCompletion(true);
    }, injectHoldTimeoutMs);
    timer.unref?.();
    this.heldCompletion = { event, timer };
  }

  /** Completes the held run once no steer can still continue it (or at once when `force`). */
  private releaseHeldCompletion(force = false): void {
    const held = this.heldCompletion;
    if (!held || (!force && (this.droppingRun || this.injectPending()))) return;
    clearTimeout(held.timer);
    this.heldCompletion = undefined;
    this.finishRun(held.event);
  }

  /** A run reported its result: continue the turn with resent steering, or complete it. */
  private finishRun(event: TurnCompleted): void {
    if (this.pendingSteers.length && event.turnId === this.activeTurnId) {
      // The interrupted run finished; continue the same turn with the
      // steering instruction instead of reporting a completion.
      const steers = this.pendingSteers.splice(0);
      const steering = steers.map((steer) => steer.text).join("\n\n");
      const images = steers.flatMap((steer) => steer.images ?? []);
      this.interruptedTurnId = undefined;
      this.withdrawReason = undefined;
      this.cancelPending("Turn redirected by a collaborator");
      this.pushUserMessage(steering, undefined, undefined, images);
      return;
    }
    if (this.interruptedTurnId === event.turnId) event = { ...event, status: "interrupted" };
    this.endConversationTurn(event.turnId);
    this.activeTurnId = undefined; this.normalizer.turnId = undefined; this.interruptedTurnId = undefined; this.withdrawReason = undefined;
    for (const [uuid, state] of this.injected) if (state === "folded") this.injected.delete(uuid);
    this.cancelPending("Turn completed before the request was answered");
    this.emit(event);
    void this.reportContextUsage(event.threadId);
  }

  async resolveApproval(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<void> {
    const id = String(requestId);
    const pending = this.pendingPermissions.get(id);
    if (!pending || pending.answered) throw new Error(`Approval request ${id} is no longer pending`);
    if (decision === "accept" && pending.toolName === "ExitPlanMode" && this.permissionMode === "plan" && this.query) { await this.approvePlan(id, pending, options); return; }
    this.pendingPermissions.delete(id); pending.cleanup();
    if (decision === "accept") pending.resolve({ behavior: "allow", updatedInput: pending.input });
    else pending.resolve({ behavior: "deny", message: decision === "cancel" ? "Turn cancelled by user" : "Tool use declined by user", ...(decision === "cancel" ? { interrupt: true } : {}) });
    // Only the call that took the pending entry above (synchronously, before any await) gets here, so the name is race-free.
    this.eventQueue.push({ type: "approval.resolved", requestId: id, decision, ...actor(options) });
    if (decision === "cancel") await this.interrupt();
  }

  /**
   * The room approved Claude's plan in plan mode. An approved plan ends plan
   * mode: it is set explicitly, so the room's reported mode matches what
   * Claude does next, and only then does ExitPlanMode go ahead. The room
   * approved the plan, so it goes ahead even when Claude Code reports an
   * unsafe mode: switchPermissionMode has said so, and later tool calls are
   * refused.
   *
   * Until Claude Code answers, the request stays open but answered: a second
   * answer finds it no longer pending, while an abort, interrupt, turn end,
   * exit or stop settles it as it would any open request (refused, and
   * withdrawn for the room). When Claude Code refuses the mode change, Claude
   * stays in plan mode (or in the mode the host set meanwhile): ExitPlanMode
   * is refused, the room sees the request withdrawn and is told why, and
   * Claude can present the plan again. In either case the plan does not go
   * ahead, and this rejects.
   */
  private async approvePlan(id: string, pending: PendingPermission, options: ResolveDecisionOptions | undefined): Promise<void> {
    pending.answered = true;
    const before = this.permissionMode;
    let failure: string | undefined;
    try {
      await this.switchPermissionMode("ask");
    } catch (error) {
      failure = this.redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
    }
    // Still ours unless an abort, interrupt, turn end, exit or stop settled it while Claude Code answered.
    if (this.pendingPermissions.get(id) !== pending) {
      // Claude's call is already refused. A mode change that went through stands, and the room's config must follow it.
      if (this.permissionMode !== before) this.emit(agentStatus(this.threadId ?? "", "mode", `Claude withdrew its plan while leaving plan mode; Claude is now in ${this.permissionMode} mode.`, { turnId: this.activeTurnId }));
      throw new Error(`Claude withdrew the plan before it could go ahead${failure === undefined ? "" : `, and MultiCode could not leave plan mode: ${failure}`}`);
    }
    this.pendingPermissions.delete(id); pending.cleanup();
    if (failure === undefined) {
      pending.resolve({ behavior: "allow", updatedInput: pending.input });
      this.emit({ type: "approval.resolved", requestId: id, decision: "accept", ...actor(options) });
      return;
    }
    const reason = `MultiCode could not leave plan mode for the approved plan: ${failure}`;
    // The host may have set another mode (/mode) while Claude Code answered: say the mode actually recorded, not plan.
    const mode = this.permissionMode;
    const stillPlan = mode === "plan";
    pending.resolve({ behavior: "deny", message: stillPlan
      ? `The plan was approved, but Claude Code could not leave plan mode (${failure}), so you are still in plan mode: do not start on the plan. Tell the user, and call ExitPlanMode again if they ask you to.`
      : `The plan was approved, but Claude Code could not leave plan mode for it (${failure}). The user has since put you in ${mode} mode, but the plan was not approved to go ahead: do not start on it. Tell the user, and start on it only if they ask you to.` });
    // No decision went through, so the request is withdrawn rather than answered by the approver.
    this.emit({ type: "approval.resolved", requestId: id, decision: "cancel", withdrawn: true, reason });
    this.modeWarning(stillPlan
      ? `${reason}. Claude is still in plan mode and has not started on the plan; approve it again when Claude presents it again.`
      : `${reason}. Claude has not started on the plan; it is in ${mode} mode, which the host set meanwhile.`);
    throw new Error(reason);
  }

  async resolveInput(requestId: string, answers: AgentInputAnswers | null, options?: ResolveDecisionOptions): Promise<void> {
    const pending = this.pendingInputs.get(requestId);
    if (!pending) throw new Error(`Input request ${requestId} is no longer pending`);
    this.pendingInputs.delete(requestId); pending.cleanup();
    if (!answers) {
      pending.resolve({ behavior: "deny", message: "Question cancelled by user" });
      this.eventQueue.push({ type: "input.cancelled", requestId, reason: "Cancelled by user", ...actor(options) });
      return;
    }
    const byQuestion: Record<string, string> = {};
    for (const question of pending.questions) {
      const answer = answers[question.id];
      if (answer !== undefined) byQuestion[question.question] = Array.isArray(answer) ? answer.join(", ") : answer;
    }
    pending.resolve({ behavior: "allow", updatedInput: { ...pending.input, answers: byQuestion } });
    this.eventQueue.push({ type: "input.answered", requestId, answers, ...actor(options) });
  }

  events(): AsyncIterable<AgentEvent> { return this.eventQueue; }

  /**
   * A session-scope refusal fallback swaps Claude Code's model for the rest of
   * the session, so the room's displayed model follows (the host republishes
   * the config when it sees the model-rerouted status).
   */
  private trackModelFallback(message: unknown): void {
    const frame = object(message);
    if (frame?.type !== "system" || frame.subtype !== "model_refusal_fallback" || frame.scope === "local") return;
    const fallback = text(frame.fallback_model);
    if (fallback) this.config.model = fallback;
  }

  /** The same measurement as Claude Code's /context, against the window that triggers auto-compaction. */
  private async reportContextUsage(threadId: string): Promise<void> {
    const query = this.query;
    if (!query || typeof query.getContextUsage !== "function") return;
    try {
      const usage = await query.getContextUsage();
      const windowTokens = usage.rawMaxTokens || usage.maxTokens;
      if (this.stopped || !(windowTokens > 0) || !(usage.totalTokens >= 0)) return;
      this.eventQueue.push({ type: "context.usage", threadId, usedTokens: usage.totalTokens, windowTokens });
    } catch {
      // Older Claude Code versions don't answer this; the meter simply stays hidden.
    }
  }

  /** The room's turns in Claude's conversation, for the host to save with the room; see rewindConversation. */
  conversationTurns(): AgentConversationTurn[] {
    return this.conversation.map((turn) => ({ ...turn }));
  }

  /**
   * Takes Claude's conversation back to before `turnId` by launching Claude Code again on the same session, resumed
   * at the last entry of the turn before it (resumeSessionAt); for the session's first turn, on a new session. When
   * one plain turn goes, Claude Code checks that everything it drops belongs to that turn (resumeDropsTurn) and
   * refuses otherwise. Whenever the truncated launch fails, Claude Code is launched again on the whole conversation
   * and the room is told the conversation was kept. Rejects only if that fails too, after telling the room Claude
   * exited.
   */
  async rewindConversation(turnId: string): Promise<ConversationRewind> {
    // Refusals, not errors: a throw means the relaunch failed and the agent is gone.
    if (this.relaunching) return { rewound: false, reason: "Claude's conversation was already being rewound" };
    if (!this.query || !this.threadId) return { rewound: false, reason: "Claude isn't running" };
    if (this.activeTurnId) return { rewound: false, reason: "a turn started before Claude's conversation could be rewound" };
    const index = this.conversation.findIndex((turn) => turn.turnId === turnId);
    if (index < 0) return { rewound: false, reason: `the host has no record of that turn in Claude's conversation (it keeps the last ${maxConversationTurns})` };
    const target = this.conversation[index] as AgentConversationTurn;
    const kept = this.conversation[index - 1];
    const dropped = this.conversation.slice(index);
    let session: Pick<Options, "resume" | "sessionId" | "resumeSessionAt" | "resumeDropsTurn">;
    if (index === 0 && target.first) session = { sessionId: randomUUID() };
    else if (kept?.end) session = { resume: this.threadId, resumeSessionAt: kept.end, ...(dropped.length === 1 && target.start && !target.steered ? { resumeDropsTurn: target.start } : {}) };
    else return { rewound: false, reason: "the host doesn't know where Claude's conversation stood before that turn" };
    const done = this.relaunch(session, dropped.map((turn) => turn.turnId));
    this.relaunching = done.then(() => undefined, () => undefined);
    try {
      return await done;
    } finally {
      this.relaunching = undefined;
    }
  }

  private async relaunch(session: Pick<Options, "resume" | "sessionId" | "resumeSessionAt" | "resumeDropsTurn">, turnIds: string[]): Promise<ConversationRewind> {
    const previous = this.query as ClaudeQuery;
    const threadId = this.threadId as string;
    const selection = { model: this.config.model, effort: this.config.effort };
    this.quietQueries.add(previous);
    this.inputQueue.close();
    previous.close();
    await this.consumeTask?.catch(() => undefined);
    this.query = undefined;
    const rewoundThreadId = session.sessionId ?? threadId;
    this.threadId = this.normalizer.threadId = rewoundThreadId;
    try {
      await this.launch(session, selection, true);
      this.conversation.splice(this.conversation.length - turnIds.length);
      this.chainEnd = session.resumeSessionAt;
      this.sessionFresh = session.sessionId !== undefined;
      return { rewound: true, threadId: rewoundThreadId, turnIds };
    } catch (error) {
      const message = this.redact(error instanceof Error ? error.message : String(error));
      this.diagnose({ level: "notice", text: `Claude Code could not resume the shortened conversation: ${message}` });
      this.threadId = this.normalizer.threadId = threadId;
      try {
        await this.launch({ resume: threadId }, selection, true);
      } catch (resumeError) {
        // Claude is gone: the room is told, as when Claude Code exits on its own.
        if (!this.stopped) {
          this.eventQueue.push({ type: "agent.exited", exitCode: null, signal: null });
          this.inputQueue.close();
          this.eventQueue.close();
        }
        throw resumeError;
      }
      return { rewound: false, reason: resumeRefused(message) ? "Claude Code found entries in that part of its conversation that the room hasn't seen" : "Claude Code could not resume the conversation at that turn" };
    }
  }

  /** Remembers where the conversation's main chain ends: the messages Claude Code writes to it, not a subagent's. */
  private noteChainEntry(message: unknown): void {
    const frame = object(message);
    const uuid = text(frame?.uuid);
    if (!frame || !uuid || !uuidPattern.test(uuid) || (frame.parent_tool_use_id !== undefined && frame.parent_tool_use_id !== null)) return;
    if (frame.type === "assistant" || frame.type === "user" || (frame.type === "system" && frame.subtype === "compact_boundary")) this.chainEnd = uuid;
  }

  private endConversationTurn(turnId: string): void {
    const record = this.conversation.find((turn) => turn.turnId === turnId);
    if (record && this.chainEnd) record.end = this.chainEnd;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.relaunching) {
      // launch() refuses to start once stopped; let the one under way finish or fail first.
      this.inputQueue.close();
      this.query?.close();
      await this.relaunching;
    }
    this.cancelPending("Claude adapter stopped");
    this.inputQueue.close();
    this.query?.close();
    await this.consumeTask?.catch(() => undefined);
    this.query = undefined;
    this.eventQueue.close();
  }

  private async consume(query: ClaudeQuery): Promise<void> {
    try {
      for await (const message of query) {
        this.noteChainEntry(message);
        this.checkInitMode(message);
        this.trackInjected(message);
        const normalized = normalizeClaudeMessage(message, this.normalizer);
        this.trackModelFallback(message);
        for (let event of normalized) {
          if (event.type === "agent.started") continue;
          if (this.droppingRun) {
            // The run of a steer the room cancelled (see interrupt()): none of it is shown.
            if (event.type === "turn.completed") { this.droppingRun = false; this.releaseHeldCompletion(); }
            continue;
          }
          // The SDK currently reports an internal diagnostic error as part of
          // some successful interrupt sequences. The requested interruption is
          // represented by the terminal turn event, not as an agent failure.
          if (event.type === "agent.error" && this.interruptedTurnId === this.normalizer.turnId) continue;
          if (event.type === "agent.error") event = { ...event, message: this.redact(event.message) };
          if (event.type === "turn.completed" && event.turnId === this.activeTurnId && this.injectPending()) {
            // A steer is still queued and will run next as this turn's continuation.
            this.holdCompletion(event);
            continue;
          }
          if (event.type === "turn.completed") { this.finishRun(event); continue; }
          this.eventQueue.push(event);
          if (event.type === "tool.completed" && event.toolName === "compact") void this.reportContextUsage(event.threadId);
        }
      }
    } catch (error) {
      // The SDK appends ". stderr: <tail>" to process-exit errors. The room
      // gets only the head; the whole message goes to the host's log.
      const message = this.redact(error instanceof Error ? error.message : String(error));
      const stderrAt = message.search(/\. stderr: /);
      // launch() reports the failure of a quiet query, which rewindConversation answers for.
      if (!this.quietQueries.has(query)) this.eventQueue.push({ type: "agent.error", message: stderrAt >= 0 ? message.slice(0, stderrAt) : message });
      this.diagnose({ level: "notice", text: message });
    } finally {
      // Claude Code's last stderr line may not end in a newline.
      if (this.stderrBuffer) this.logStderr("\n");
      // Open requests settle before the turn and process end, the order every client expects.
      this.cancelPending("Claude process exited");
      this.withdrawReason = undefined;
      if (this.heldCompletion) clearTimeout(this.heldCompletion.timer);
      this.heldCompletion = undefined;
      this.injected.clear();
      this.droppingRun = false;
      if (this.query === query && this.quietQueries.has(query)) this.query = undefined;
      const exitedThreadId = this.stopped || this.quietQueries.has(query) ? undefined : this.threadId;
      if (exitedThreadId) {
        if (this.activeTurnId) {
          this.endConversationTurn(this.activeTurnId);
          this.pendingSteers.length = 0;
          this.eventQueue.push({ type: "turn.completed", threadId: exitedThreadId, turnId: this.activeTurnId, status: "process-exited" });
          this.activeTurnId = undefined; this.normalizer.turnId = undefined; this.interruptedTurnId = undefined;
        }
        this.eventQueue.push({ type: "agent.exited", exitCode: null, signal: null });
      }
      if (exitedThreadId) {
        // Claude is gone, so later prompts must fail rather than wait on a
        // process that will never answer, and listeners see the stream end.
        this.query = undefined;
        this.inputQueue.close();
        this.eventQueue.close();
      }
    }
  }

  /** How Claude Code's Bash sandbox stands on this host: `off` unless the host opted in. Host-local apart from the policy statement. */
  sandboxStatus(): "off" | "on" | "unavailable" {
    return this.sandbox;
  }

  /**
   * A Bash call asking to skip the sandbox. Checked whenever the host opted in,
   * including after the probe found no sandbox, since Claude Code may start it anyway.
   */
  private outsideSandbox(toolName: string, input: JsonObject): boolean {
    return this.sandbox !== "off" && toolName === "Bash" && input.dangerouslyDisableSandbox === true;
  }

  /** Marks the sandbox unavailable and tells the host; the next published statement reports partial enforcement. */
  private sandboxUnavailable(reason: string): void {
    if (this.sandbox !== "on") return;
    this.sandbox = "unavailable";
    this.diagnose({ level: "notice", text: `Claude's sandbox is not available on this host (${reason}), so approved shell commands run without it and can read MultiCode's room secrets. The room's policy statement says enforcement is partial.` });
  }

  /** The agent policy's strictest verdict on a tool call; a failed check refuses (fails closed). */
  private async policyVerdict(toolName: string, input: JsonObject): Promise<PolicyVerdict | undefined> {
    try {
      if (!this.policy) throw new Error("the Claude adapter is not started");
      return await strictestVerdict(this.policy, toolName, input);
    } catch (error) {
      return { decision: "deny", message: `could not be checked: ${error instanceof Error ? error.message : String(error)}`, sessionGrantable: false };
    }
  }

  /**
   * Resolves with what `pending` resolves with, or "late" once `deadline` (a
   * Date.now() time) passes first. A rejection still rejects.
   */
  private async withinDeadline<T>(pending: Promise<T>, deadline: number): Promise<T | "late"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.max(0, deadline - Date.now())); });
    try {
      return await Promise.race([pending, late]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Claude Code's answer to the SDK's initialize request: undefined when the
   * SDK cannot give it or it failed (it then names nothing), "late" when it
   * did not come by `deadline`.
   */
  private async initializationResult(query: ClaudeQuery, deadline: number): Promise<InitializeAnswer | undefined | "late"> {
    if (typeof query.initializationResult !== "function") return undefined;
    return await this.withinDeadline(query.initializationResult().catch(() => undefined), deadline);
  }

  /**
   * Turns skill and slash-command shell back on (start() passes it off) when
   * Claude Code's initialize answer reports a version that runs the
   * PreSkillShellCommand hook and that it registered this session's hooks.
   * Otherwise, or when anything here fails or takes too long, it stays off and
   * the host is told why.
   */
  private async enableSkillShell(query: ClaudeQuery, answer: InitializeAnswer | undefined | "late", deadline: number): Promise<void> {
    const off = (why: string) => {
      this.diagnose({ level: "notice", text: `Shell commands in skills and slash commands are turned off: ${why}` });
    };
    try {
      if (answer === "late") return off("Claude Code did not answer in time.");
      const version = text(answer?.claude_code_version);
      const update = `Update Claude Code to ${claudeSkillShellHookSince} or newer to use them.`;
      if (version === undefined) return off(`this Claude Code does not say which version it is, so MultiCode cannot tell whether it checks them. ${update}`);
      if (compareVersions(version, claudeSkillShellHookSince) < 0) return off(`Claude Code ${version.slice(0, 40)} cannot ask MultiCode about them. ${update}`);
      if (answer?.hooks_applied !== true) return off("Claude Code did not confirm it registered MultiCode's hooks.");
      // false outranks the project's own settings (null would leave start()'s true in force), so a project that
      // turns them off keeps them off here.
      if (this.options.loadProjectSettings === true) {
        const project = await projectSkillShellSetting(this.cwd);
        if (project !== "unset") return off(project === "off" ? "the project's .claude/settings.json turns them off." : "MultiCode could not read the project's .claude/settings.json.");
      }
      const lifted = await this.withinDeadline(query.applyFlagSettings({ disableSkillShellExecution: false }).then(() => "done" as const), deadline);
      if (lifted === "late") return off("Claude Code did not answer in time.");
    } catch (error) {
      off(`Claude Code refused to turn them on (${this.redact(error instanceof Error ? error.message : String(error)).slice(0, 300)}).`);
    }
  }

  /**
   * The PreSkillShellCommand hook's decision: what a Bash call running the
   * same command would get. Refused while an unsafe mode is in effect or when
   * the agent policy refuses it; otherwise the room decides, through the same
   * approvals as canUseTool. Claude Code only asks the hook about a command its
   * own permission check allowed (often through the skill's allowed-tools), so
   * the room is asked even for read-only commands, as it is for every Bash
   * call: the published policy says shell commands ask the room.
   */
  private async checkSkillShell(hookInput: PreSkillShellCommandHookInput, signal: AbortSignal): Promise<SyncHookJSONOutput> {
    if (this.modeRestore) await this.modeSettled();
    if (this.unsafeMode !== undefined) return skillShellDecision("deny", unsafeModeSkillShellRefusal(this.unsafeMode, this.modeRestore?.mode));
    const command = text(object(hookInput.tool_input)?.command);
    if (command === undefined) return skillShellDecision("deny", "MultiCode could not read this command.");
    // Checked as Bash for every shell, PowerShell included: the policy's command check is lexical.
    const verdict = await this.policyVerdict("Bash", { command });
    if (verdict?.decision === "deny") return skillShellDecision("deny", `MultiCode's agent policy refuses this shell command: ${refusal("Bash", verdict)}.`);
    if (signal.aborted) return skillShellDecision("deny", "Interrupted");
    if (this.droppingRun) return skillShellDecision("deny", "Turn interrupted");
    const policy = verdict?.decision === "ask" ? verdict : undefined;
    const request = claudeSkillShellApprovalRequest(hookInput, command, policy?.why);
    const toolName = request.toolName ?? "Bash";
    const requestId = randomUUID();
    // Claude Code runs the command once the hook times out, so the room gets a little less time than the hook.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), skillShellApprovalTimeoutMs);
    timer.unref?.();
    try {
      const result = await this.roomApproval(requestId, { toolName, input: { command } }, AbortSignal.any([signal, deadline.signal]), {
        type: "approval.requested", requestId, approvalKind: "claude.skill-shell", details: {
          toolName, displayName: `Shell command from /${hookInput.command_name.replace(/^\//, "")}`, title: request.title, reason: request.reason,
          input: { command }, summary: cappedSummary(command), suggestions: [],
          ...(policy ? { policy: { rule: policy.rule, path: policy.path, why: policy.why, sessionGrantable: false } } : {}),
        }, request,
      }, () => deadline.signal.aborted ? "Nobody answered in time" : undefined);
      if (result.behavior !== "allow") return skillShellDecision("deny", result.message);
      // The mode may have changed while the room was deciding.
      if (this.unsafeMode !== undefined) return skillShellDecision("deny", unsafeModeSkillShellRefusal(this.unsafeMode, this.modeRestore?.mode));
      return skillShellDecision("allow", "Approved by the room");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Announces an approval request and waits for the room's answer (resolveApproval). An abort of `signal` withdraws
   * it, with `abortReason` when that names one; turn ends, steers, interrupts and exits settle it through cancelPending.
   */
  private roomApproval(requestId: string, pending: Pick<PendingPermission, "toolName" | "input" | "suggestions">, signal: AbortSignal, event: Extract<AgentEvent, { type: "approval.requested" }>, abortReason: () => string | undefined = () => undefined): Promise<PermissionResult> {
    let settle!: (result: PermissionResult) => void;
    const promise = new Promise<PermissionResult>((resolve) => { settle = resolve; });
    const abort = () => {
      if (!this.pendingPermissions.delete(requestId)) return;
      settle({ behavior: "deny", message: "Permission request aborted" });
      this.emit({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason: abortReason() ?? this.withdrawReason ?? "Claude withdrew the request" });
    };
    signal.addEventListener("abort", abort, { once: true });
    this.pendingPermissions.set(requestId, { ...pending, resolve: settle, promise, cleanup: () => signal.removeEventListener("abort", abort) });
    this.eventQueue.push(event);
    return promise;
  }

  private async requestToolPermission(toolName: string, input: JsonObject, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    // The hook already ruled on this call, but canUseTool must not trust that
    // it ran (older Claude Code, or a call the hook did not see).
    if (this.modeRestore) await this.modeSettled();
    if (this.unsafeMode !== undefined) return { behavior: "deny", message: unsafeModeRefusal(this.unsafeMode, this.modeRestore?.mode) };
    const verdict = await this.policyVerdict(toolName, input);
    if (verdict?.decision === "deny") return { behavior: "deny", message: refusal(toolName, verdict) };
    const policy = verdict?.decision === "ask" ? verdict : undefined;
    // Checked before the abort test below, so no await separates that test from the abort listener.
    const filePath = toolName === "Write" ? text(input.file_path) : undefined;
    const exists = filePath ? await stat(path.resolve(this.cwd, filePath)).then(() => true, () => false) : false;
    // Already withdrawn: nothing was announced, so nothing needs settling.
    if (options.signal.aborted) return { behavior: "deny", message: "Permission request aborted" };
    // The run of a cancelled steer (see trackInjected) is being interrupted; none of it may act or reach the room.
    if (this.droppingRun) return { behavior: "deny", message: "Turn interrupted" };
    // strictAllowlist has Claude Code refuse other hosts itself. One that ignores it asks with this pseudo-tool
    // instead; the room's statement says sandboxed commands never reach other hosts, so it is refused here too.
    if (toolName === "SandboxNetworkAccess" && this.sandbox !== "off") return { behavior: "deny", message: sandboxNetworkRefusal(this.sandboxDomains) };
    if (toolName === "AskUserQuestion") return this.requestStructuredInput(input, options);
    if (!policy && ["Read", "Glob", "Grep"].includes(toolName)) return { behavior: "allow", updatedInput: grepWithoutSensitiveFiles(toolName, input) ?? input };
    const requestId = options.requestId || randomUUID();
    const existing = this.pendingPermissions.get(requestId);
    if (existing) return existing.promise;
    // A policy prompt, or a command outside the sandbox, is for this one call: Claude's "always allow" suggestions are not offered with it.
    const outside = this.outsideSandbox(toolName, input);
    const suggestions = policy || outside ? undefined : options.suggestions;
    const reason = policy?.why ?? (outside ? outsideSandboxWhy : options.decisionReason);
    const request = claudeApprovalRequest(this.cwd, toolName, input, { title: options.title, description: options.description, decisionReason: reason, outsideSandbox: outside }, exists);
    // Arguments the request couldn't carry whole mark the event cut, as the host marks one it cuts, so the room's
    // acknowledge-to-allow rule applies.
    const args = request.arguments === undefined ? undefined : claudeToolArguments(input);
    const cut = args?.cut ? { truncated: true as const, ...(args.omittedBytes ? { omittedBytes: args.omittedBytes } : {}) } : {};
    // `details` is what clients that predate `request` read; the digest covers both, binding the approval to what was shown.
    return this.roomApproval(requestId, { toolName, input, ...(suggestions ? { suggestions } : {}) }, options.signal, { type: "approval.requested", requestId, approvalKind: `claude.tool.${toolName}`, details: {
      toolName, displayName: options.displayName ?? toolDisplayName(toolName), title: options.title ?? `Allow Claude to use ${toolDisplayName(toolName)}?`, description: options.description,
      reason, input: legacyApprovalInput(toolName, input), summary: cappedSummary(toolSummary(toolName, input)), suggestions: suggestions ?? [],
      // Additive: clients that predate it show the generic approval.
      ...(policy ? { policy: { rule: policy.rule, path: policy.path, why: policy.why, sessionGrantable: false } } : {}),
    }, request, ...cut });
  }

  private requestStructuredInput(input: JsonObject, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
    const requestId = options.requestId || randomUUID();
    const questions: AgentQuestion[] = rawQuestions.slice(0, 4).flatMap((raw, index) => {
      const question = object(raw); const questionText = text(question?.question); if (!questionText) return [];
      const rawOptions = Array.isArray(question?.options) ? question.options : [];
      return [{
        id: `${requestId}:${index}`,
        header: text(question?.header)?.slice(0, 12) || `Question ${index + 1}`,
        question: questionText,
        options: rawOptions.slice(0, 4).flatMap((rawOption) => { const option = object(rawOption); const label = text(option?.label); if (!label) return []; const preview = text(option?.preview); return [{ label, description: text(option?.description) ?? "", ...(preview ? { preview } : {}) }]; }),
        multiSelect: question?.multiSelect === true,
        allowFreeform: true,
      }];
    });
    if (!questions.length) return Promise.resolve({ behavior: "deny", message: "Claude produced an invalid structured question" });
    const existing = this.pendingInputs.get(requestId);
    if (existing) return existing.promise;
    let settle!: (result: PermissionResult) => void;
    const promise = new Promise<PermissionResult>((resolve) => { settle = resolve; });
    {
      const abort = () => {
        if (!this.pendingInputs.delete(requestId)) return;
        settle({ behavior: "deny", message: "Input request aborted" });
        this.emit({ type: "input.cancelled", requestId, reason: this.withdrawReason ?? "Claude withdrew the question", withdrawn: true });
      };
      options.signal.addEventListener("abort", abort, { once: true });
      const resolve = settle;
      this.pendingInputs.set(requestId, { input, questions, resolve, promise, cleanup: () => options.signal.removeEventListener("abort", abort) });
      this.eventQueue.push({ type: "input.requested", requestId, toolUseId: options.toolUseID, questions });
    }
    return promise;
  }

  /** Settles every open request that nobody answered, telling the room each was withdrawn. */
  private cancelPending(message: string): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      pending.cleanup(); pending.resolve({ behavior: "deny", message }); this.pendingPermissions.delete(requestId);
      this.emit({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason: message });
    }
    for (const [requestId, pending] of this.pendingInputs) {
      pending.cleanup(); pending.resolve({ behavior: "deny", message }); this.pendingInputs.delete(requestId);
      this.emit({ type: "input.cancelled", requestId, reason: message, withdrawn: true });
    }
  }

  /**
   * Pushes an event unless the stream already ended. Abort listeners and
   * shutdown paths call this: a throw there would be an uncaught exception.
   */
  private emit(event: AgentEvent): void {
    if (!this.eventQueue.isClosed) this.eventQueue.push(event);
  }

  /** Claude Code said it didn't take the shared servers; the room is then not told it has them. */
  private mcpServersUnapplied = false;

  private sharesMcpServers(): boolean {
    return Object.keys(this.options.mcpServers ?? {}).length > 0;
  }

  private redact(message: string): string {
    return redactSecrets(message, this.options.environment ?? process.env);
  }

  private diagnose(entry: { level: "log" | "notice"; text: string }): void {
    deliverDiagnostic(this.options.onDiagnostic ?? terminalDiagnostics("claude"), entry);
  }

  /** Partial stderr line waiting for its newline. */
  private stderrBuffer = "";

  private logStderr(data: string): void {
    const lines = (this.stderrBuffer + data).split(/\r?\n/);
    this.stderrBuffer = lines.pop() ?? "";
    // A line that never ends is still logged once it is long enough to matter.
    if (this.stderrBuffer.length > 8_192) { lines.push(this.stderrBuffer); this.stderrBuffer = ""; }
    for (const line of lines) {
      if (!line.trim()) continue;
      const logged = capDiagnosticLine(this.redact(line.trimEnd()));
      this.diagnose({ level: "log", text: logged });
      if (sandboxUnavailableOutput.test(line)) this.sandboxUnavailable(`Claude Code reported: ${logged.slice(0, 300)}`);
    }
  }
}
