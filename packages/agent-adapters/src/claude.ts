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
  AgentPrompt,
  AgentQuestion,
  AgentStartOptions,
  ApprovalDecision,
  ConversationRewind,
  PromptImage,
  ResolveDecisionOptions,
} from "@multicode/protocol";
import { agentStatus, isGitMetadataPath, PromptStoppedError } from "@multicode/protocol";
import { AsyncQueue } from "./async-queue.js";
import { type AgentDiagnosticSink, deliverDiagnostic, diagnosticOutputLine, redactRequestSecrets, stripAnsi, terminalDiagnostics } from "./diagnostics.js";
import { AgentPolicy, type AgentPolicyOptions, claudeSandboxUnavailableWarning, openedTarget, type PolicyVerdict, resolveRealTarget } from "./policy.js";
import { type LinuxSandboxProblem, executableOnPath, linuxSandboxBlocks, linuxSandboxFix, linuxSandboxProblem, linuxSandboxRoomWarning, systemLinuxSandboxProbe } from "./linux-sandbox.js";
import { parseSandboxDomains } from "./sandbox-domains.js";
import { mcpToolServer } from "./mcp-servers.js";
import { agentVersionContracts, compareVersions } from "./versions.js";
import { type WindowsFileAccess, npmShimTarget, resolveWindowsCommand } from "./windows-spawn.js";
import { cappedSummary, claudeApprovalRequest, claudeModels, claudeToolArguments, createClaudeNormalizationState, legacyApprovalInput, normalizeClaudeMessage, toolDisplayName, toolSummary } from "./claude-normalize.js";
import { commandInvocation, expandProjectCommand, projectCommandSummaries, type ProjectCommandDefinition } from "./project-commands.js";
import { type ClaudePermissionMode, type ModeNotices, type ReportedModeNotices, claudeClientComposedSince, claudeModeAnswer, claudePermissionMode, claudeSkillShellApprovalRequest, claudeSkillShellHookSince, modeChangeNotices, multicodePermissionModes, promptCommandRefusal, reportedModeNotices, sdkPermissionModes, skillShellApprovalTimeoutMs, skillShellDecision, skillShellHookTimeoutSeconds, unsafeModeRefusal, unsafeModeSkillShellRefusal } from "./claude-permissions.js";
import { actsBeyondRoom, beyondRoomRefusal, beyondRoomTools, claudeToolAccesses, grepWithoutSensitiveFiles, planFileTarget, refusal, shellCommand, shellTools, strictestVerdict, unknownTool } from "./claude-tool-access.js";
import { claudeConfigDirectory, claudeSessionPlanSlug } from "./claude-transcript.js";
import { type JsonObject, object, string as text } from "./json.js";
import { scanWorkspaceSensitivePaths } from "./workspace-scan.js";

export { claudeApprovalRequest, claudeModels, claudeToolArguments, type ClaudeNormalizationState, createClaudeNormalizationState, normalizeClaudeMessage } from "./claude-normalize.js";
export { claudeClientComposedSince, claudeModeAnswer, claudePermissionMode, type ClaudePermissionMode, claudeSkillShellApprovalRequest, claudeSkillShellHookSince } from "./claude-permissions.js";
export { claudeToolAccesses, grepGlobNamesSensitive, grepWithoutSensitiveFiles } from "./claude-tool-access.js";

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
  /** Stops one background task by the id Claude Code's `background_tasks_changed` gives it. */
  stopTask?(taskId: string): Promise<void>;
  /**
   * Drops a queued user message by uuid; resolves true when it was still
   * queued. The 0.3.239 SDK has it at runtime but not in its types, so the
   * adapter feature-detects it.
   */
  cancelAsyncMessage?(uuid: string): Promise<unknown>;
  close(): void;
  /** Absent from older SDKs; the context meter then stays hidden. */
  getContextUsage?(): Promise<Pick<SDKControlGetContextUsageResponse, "totalTokens" | "maxTokens" | "rawMaxTokens">>;
  /** What the session has cost so far. The SDK may rename or drop it; without it, a resumed room's first turn is charged as if the session were new. */
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(options?: { skipBehaviors?: boolean }): Promise<{ session: { total_cost_usd: number } }>;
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
   * Whether bubblewrap runs on a Linux host (linux-sandbox.ts): Claude Code needs it there for every shell
   * command. Checked by default unless `queryFactory` replaces Claude Code; `false` skips it.
   */
  linuxSandboxCheck?: (() => Promise<LinuxSandboxProblem | undefined>) | false;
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
  /**
   * The project's commands and skills the room may run with `/name args` (see readProjectCommands); none by default.
   * MultiCode expands each itself and sends it as an ordinary room prompt (see expandCommand), and the room sees their
   * names.
   */
  projectCommands?: readonly ProjectCommandDefinition[];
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
function claudeSandboxSettings(policy: AgentPolicy, environment: NodeJS.ProcessEnv, allowedDomains: readonly string[] = []): SandboxSettings {
  return {
    enabled: true, failIfUnavailable: false, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true,
    network: { allowedDomains: [...allowedDomains], strictAllowlist: true, allowLocalBinding: false, allowUnixSockets: [], allowAllUnixSockets: false },
    filesystem: { denyRead: policy.sandboxDenyRead() },
    credentials: { envVars: secretVariables(environment).map((name) => ({ name, mode: "deny" as const })) },
  };
}

const secretVariableName = new RegExp([
  "(?:token|secret|password|passwd|passphrase|credential|connection_?string|(?:api|access|private|secret|auth|account)_?key)s?(?=_|$)",
  "(?:^|_)(?:pat|auth|dsn|auth_config|webhook(?:_ur[il])?)$",
  "_(?:pass|pwd|keys?|sk)$",
  "^sshpass$",
].join("|"), "i");
/** Named like the ones above, but meant to be known. */
const publicVariableName = /(?:public|publishable)_keys?$/i;

/**
 * The variables of `environment` that hold a secret by their name, or a password in a URL. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
 * removes only the ones Claude Code knows, so `GITHUB_TOKEN` and the like would reach every command. Not the proxy
 * settings, which the sandbox replaces with its own.
 */
export function secretVariables(environment: NodeJS.ProcessEnv): string[] {
  return Object.entries(environment).flatMap(([name, value]) =>
    value && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/_proxy$/i.test(name) && ((secretVariableName.test(name) && !publicVariableName.test(name)) || /:\/\/[^/\s:@]*:[^/\s@]+@/.test(value)) ? [name] : []);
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

/** Why the room is asked about a shell command that sets dangerouslyDisableSandbox. */
const outsideSandboxWhy = "Claude asks to run this command outside the sandbox, where it can read MultiCode's room secrets and the host's credentials.";

/**
 * Why the room is asked about a Bash call the agent policy does not flag. Claude Code would run
 * the ones it counts as read-only without asking, and those can still print secrets
 * (`git remote -v`, `grep -r TOKEN .`, `git show HEAD:.env`).
 */
const shellCommandWhy = "MultiCode asks the room before every shell command, including read-only ones.";

/** Why the room is asked about a change that Claude Code would make without asking in the mode it has for the call. */
const otherModeWhy = "This change comes from an agent that runs in a mode of its own, and the room approves file edits.";

/** Why the room is asked about a Monitor that opens a WebSocket rather than running a command. */
const monitorWhy = "MultiCode asks the room before every Monitor, including one that only watches a WebSocket.";
/** Host only: a folder that Claude can change is protected by its name, and a link to it only once it is found. */
const linksUncheckedWarning = "MultiCode could not look through the whole workspace (too many files, too slow, or an error), so when a protected name in a subfolder, such as pkg/.vscode, is a link, Claude's changes where it leads may not ask the room";
/** Why the room is asked about a tool Claude Code has and MultiCode doesn't know. */
const unknownToolWhy = "MultiCode doesn't know this tool, so it asks the room first.";
/** Why a call to a shared MCP server's tool or resources asks the room. */
const mcpWhy = (server: string) => !server
  ? "MultiCode asks the room before every read of the host's MCP servers' resources."
  : `It's a tool of the host's MCP server ${server}, which acts with the host's own access to that service. MultiCode asks the room before every call.`;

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
    const target = await resolveRealTarget(path.join(cwd, "CLAUDE.md"), { trusted: cwd });
    const relative = path.relative(cwd, target);
    if ((await policy.evaluate({ operation: "read", path: target })).decision !== "allow") return undefined;
    if (isGitMetadataPath(relative) || policy.gitDirectoryPaths().some((directory) => policy.isWithin(directory, target))) return undefined;
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let bytes: Buffer;
    try {
      if (!await openedTarget(handle, target) || !(await handle.stat()).isFile()) return undefined;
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

/** The actor a successful resolve stamps on its event; none when the caller named nobody. */
function actor(options: ResolveDecisionOptions | undefined): { actorName?: string } { return options?.actorName ? { actorName: options.actorName } : {}; }

/**
 * What Claude's ExitPlanMode is told when the room sends its plan back with `feedback`: the call is refused without
 * stopping the turn, so Claude reads this as the tool's result and revises the plan, still in plan mode, in the same turn.
 * The feedback is a reviewer's instructions, at a prompt's trust.
 */
export function claudePlanFeedbackMessage(feedback: string, inPlanMode: boolean): string {
  const revise = inPlanMode ? "Stay in plan mode: revise the plan as they ask" : "Revise the plan as they ask, without starting on it";
  return `The user wants changes to this plan before it goes ahead, so it was not approved. ${revise}, then call ExitPlanMode again to present the revised plan. The changes they asked for:\n\n${feedback}`;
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

/** How long a resumed session may take to say what it has cost so far, on which nothing else waits. */
const sessionCostTimeoutMs = 5_000;

/** How long ownPlanFile waits for the transcript to name the plan file: up to 2 s. */
const planSlugAttempts = 21;
const planSlugRetryMs = 100;

export class ClaudeAgentAdapter implements AgentAdapter {
  readonly provider = "claude" as const;
  private readonly eventQueue = new AsyncQueue<AgentEvent>();
  /** Replaced on each launch: a query closes the queue it was given. */
  private inputQueue = new AsyncQueue<SDKUserMessage>("Claude input stream is closed");
  private readonly normalizer = createClaudeNormalizationState();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingInputs = new Map<string, PendingInput>();
  private query: ClaudeQuery | undefined;
  private consumeTask: Promise<void> | undefined;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  /** The prompt sendPrompt is preparing, and whether it was stopped meanwhile. */
  private starting: { interrupt: boolean } | undefined;
  private interruptedTurnId: string | undefined;
  /**
   * The active turn's prompt, or the steering resent in its place, and whether Claude Code has started on it: it may still
   * be replying about a finished background command. `redirect`: steering is waiting, and the interrupt for it hit that reply.
   */
  private activePrompt: { uuid: string; started: boolean; redirect?: true } | undefined;
  /** What Claude Code keeps running between turns (commands, subagents, monitors), by task id. */
  private backgroundTasks: string[] = [];
  /** A run Claude Code started by itself while no turn was active, to reply about one of those; see `stopBackground`. */
  private ownRun: "running" | "stopped" | undefined;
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
  /** This session's plan file name, once its transcript has one; see ownPlanFile. */
  private planSlug: string | undefined;
  /** The directory each recent tool call was made from (see rememberToolCwd), by tool use ID. */
  private readonly toolCwds = new Map<string, string>();
  /** Claude Code's Bash sandbox: `off` unless the host opted in, `unavailable` when it cannot run here. */
  private sandbox: "off" | "on" | "unavailable" = "off";
  /** start() has returned, so the room has a configuration that a later change must replace. */
  private started = false;
  /** Bubblewrap can't nest user namespaces here: Claude Code would start its sandbox, and every sandboxed command would fail. */
  private sandboxCantNest = false;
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
  /** The host's latest mode change until Claude Code answers it, then whether it did. */
  private modeChange: Promise<boolean> | undefined;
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
    const environmentForChecks = this.options.environment ?? process.env;
    const linuxCheck = this.options.linuxSandboxCheck ?? (this.options.queryFactory ? false : () => linuxSandboxProblem(policy.platform, systemLinuxSandboxProbe(environmentForChecks)));
    const linuxProblem = linuxCheck ? await linuxCheck().catch(() => undefined) : undefined;
    // Claude Code won't start without bubblewrap (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, set below): say how to fix it.
    if (linuxProblem?.kind === "missing") throw new Error(linuxSandboxFix(linuxProblem, "claude"));
    // A nested problem stops only the shell sandbox: with it off, commands run as usual.
    const shellBlocked = linuxSandboxBlocks(linuxProblem, "claude");
    if (linuxProblem && (shellBlocked || this.options.policy?.claudeSandbox)) this.diagnose({ level: "notice", text: linuxSandboxFix(linuxProblem, "claude") });
    if (this.options.policy?.claudeSandbox) {
      const unavailable = !linuxProblem ? await claudeSandboxUnavailableReason(policy.platform, environmentForChecks)
        : linuxProblem.kind === "nested" ? `bubblewrap can't give the commands it runs a user namespace of their own here ("${linuxProblem.detail}")`
        : `bubblewrap can't create user namespaces here ("${linuxProblem.detail}")`;
      this.sandbox = "on";
      this.sandboxCantNest = linuxProblem?.kind === "nested";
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
      // disallowedTools below already removes these; a deny here holds should Claude Code still offer one.
      const input = object(hookInput.tool_input) ?? {};
      if (actsBeyondRoom(hookInput.tool_name, input)) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: beyondRoomRefusal(hookInput.tool_name) } };
      this.rememberToolCwd(hookInput.tool_use_id, hookInput.cwd);
      const verdict = await this.policyVerdict(hookInput.tool_name, input, hookInput.cwd);
      if (verdict?.decision === "deny") {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal(hookInput.tool_name, verdict) } };
      }
      // Every shell command goes to the room, Monitor's and PowerShell's too, even one Claude Code counts as
      // read-only: MultiCode's command check is lexical, so it cannot tell which of those read secrets. Session
      // grants still answer it in the room.
      // A shared MCP server's tools and resources act with the host's own access to that service, so each call asks
      // the room, even one Claude Code counts as read-only or an MCP server marks so.
      const mcpServer = mcpToolServer(hookInput.tool_name);
      const unknown = mcpServer === undefined && unknownTool(hookInput.tool_name);
      // Claude Code goes by its own mode to ask about edits, and a subagent can have another than the room's: one
      // that the project defines with `permissionMode: acceptEdits` would edit unasked in any room.
      const otherMode = verdict === undefined && this.permissionMode !== "auto-edit" && hookInput.permission_mode !== sdkPermissionModes[this.permissionMode]
        && claudeToolAccesses(hookInput.tool_name, input).some((access) => access.operation === "write");
      if (verdict?.decision === "ask" || shellTools.has(hookInput.tool_name) || mcpServer !== undefined || unknown || otherMode) {
        const why = verdict?.decision === "ask" ? verdict.why ?? "MultiCode's agent policy asks the room first."
          : mcpServer !== undefined ? mcpWhy(mcpServer)
          : unknown ? unknownToolWhy
          : otherMode ? otherModeWhy
          : this.outsideSandbox(hookInput.tool_name, input) ? outsideSandboxWhy
          : shellCommand(hookInput.tool_name, input) === undefined ? monitorWhy : shellCommandWhy;
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: why } };
      }
      const updatedInput = grepWithoutSensitiveFiles(policy, hookInput.tool_name, input, hookInput.cwd);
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
    // Beside the launch, which takes longer. In a workspace too large to walk whole, only the links found are protected.
    const linksProtected = scanWorkspaceSensitivePaths(this.cwd, { maxResults: Infinity, linkTimeMs: 0 })
      .then(async (scan) => { await policy.protectLinks(scan.protectedLinks); return !scan.truncated; }).catch(() => false)
      .then((complete) => { if (!complete) this.diagnose({ level: "notice", text: linksUncheckedWarning }); });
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
      // A sandbox that lets commands reach the host's allowed domains does it through Claude Code's proxy, which
      // node's fetch ignores unless told: without this, node tools in the room can't reach those domains at all.
      // Commands outside the sandbox get no proxy from Claude Code, so it changes nothing for them.
      ...(this.sandbox !== "off" && !this.sandboxCantNest && this.sandboxDomains.length ? { NODE_USE_ENV_PROXY: "1" } : {}),
    };
    const sdkOptions: Options = {
      cwd: this.cwd,
      env: environment,
      includePartialMessages: true,
      canUseTool,
      disallowedTools: [...beyondRoomTools],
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
      // Without disableAutoMode, plan mode takes auto mode's rules, and so does a subagent that a project gives that mode:
      // a check of Claude Code's own then decides on a WebFetch and the like, and the room never hears of it.
      settings: { disableSkillShellExecution: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true, permissions: { disableAutoMode: "disable" } },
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
      // Not where bubblewrap can't nest: Claude Code would start the sandbox and every command in it would fail, so
      // approved commands run without it, as the host and the statement are told.
      ...(this.sandbox !== "off" && !this.sandboxCantNest ? { sandbox: claudeSandboxSettings(policy, environment, this.sandboxDomains) } : {}),
      ...(this.options.executablePath ? { pathToClaudeCodeExecutable: claudeCodeExecutable(this.options.executablePath, environment, policy.platform) } : {}),
      // Claude Code's stderr is for the host's log, never the room.
      stderr: (data) => this.logStderr(data),
    };
    this.launchBase = { factory: queryFactory, options: sdkOptions, timeoutMs: this.options.initializationTimeoutMs ?? 15_000 };
    this.threadId = threadId;
    this.normalizer.threadId = threadId;
    this.sessionFresh = !resumeSessionId;
    await this.launch(resumeSessionId ? { resume: resumeSessionId } : { sessionId: threadId }, { model: options.model, effort: options.effort });
    await linksProtected;
    this.started = true;
    // Claude starts, and can read and edit files, but every shell command will fail: the room should know why.
    if (shellBlocked) this.eventQueue.push(agentStatus(threadId, "sandbox-unavailable", linuxSandboxRoomWarning("claude"), { tone: "warning" }));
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
      // Claude Code's own refusal when bubblewrap is missing, should the check above not have caught it.
      if (/bubblewrap is required/i.test(message)) throw new Error(`${linuxSandboxFix({ kind: "missing", apparmor: false }, "claude")} (${message})`);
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
    // Claude Code reports a session's running total, which a new session starts at zero and a resumed one goes on from.
    if (session.resume) this.normalizer.costUsd = await this.sessionCost(query, deadline) ?? this.normalizer.costUsd;
    else this.normalizer.costUsd = undefined;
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
    const change = this.askPermissionMode(requested).then((response) => this.recordReportedMode(requested, claudeModeAnswer(requested, response), modeChangeNotices(requested)));
    const settled = change.then(() => true, () => false);
    this.modeChange = settled;
    try {
      return await change;
    } finally {
      if (this.modeChange === settled) this.modeChange = undefined;
    }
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
   *
   * A mode the host set meanwhile, while Claude Code was launched again, decides instead: asking for the mode it had
   * at launch would undo it.
   */
  private async checkStartMode(reported: string | undefined): Promise<void> {
    while (this.modeChange) if (await this.modeChange) return;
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
      this.eventQueue.push(agentStatus(this.threadId ?? "", "mode", ended, { turnId: this.activeTurnId }));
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
    this.eventQueue.push(agentStatus(this.threadId ?? "", "mode", message, { turnId: this.activeTurnId, tone: "warning" }));
  }

  configuration(): AgentConfig {
    // The statement follows the mode, so a mode change republishes it with the config.
    const unavailable = this.sandbox === "unavailable";
    const policy = this.policy?.summary("claude", this.permissionMode, unavailable ? "partial" : "full", unavailable ? [claudeSandboxUnavailableWarning] : [], this.sandbox === "on" ? { allowedDomains: this.sandboxDomains } : "unsandboxed");
    const mcpServers = this.mcpServersUnapplied ? [] : Object.keys(this.options.mcpServers ?? {});
    const projectCommands = projectCommandSummaries(this.options.projectCommands ?? []);
    return { ...this.config, permissionMode: this.permissionMode, ...(policy ? { policy } : {}), ...(mcpServers.length ? { mcpServers } : {}), ...(projectCommands.length ? { projectCommands } : {}), capabilities: { ...this.config.capabilities }, models: this.config.models.map((model) => ({ ...model, supportedReasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({ ...effort })) })) };
  }

  /**
   * The text to send for a room prompt (see AgentAdapter.expandCommand). `/name args` for one of the project commands
   * the host allowed becomes that command's instructions, expanded here rather than by Claude Code: Claude Code runs a
   * slash command only from a prompt sent without client_composed, and then it would also read any file named with
   * `@` in it, outside the room's file policy. Any other `/name` but /compact is refused; other text is unchanged.
   * The expansion starts with MultiCode's own words, never a `/`, so expanding it again changes nothing.
   */
  expandCommand(text: string): string {
    const invocation = commandInvocation(text, this.options.projectCommands ?? []);
    if (invocation.kind === "refused") throw new Error(invocation.reason);
    if (invocation.kind !== "run") return text;
    return expandProjectCommand(invocation.command, invocation.args, { sessionId: this.threadId ?? "", projectDir: this.cwd });
  }

  async sendPrompt(given: AgentPrompt): Promise<{ turnId: string }> {
    if (this.starting) throw new Error("A Claude turn is already starting; queue or interrupt it first");
    const starting = this.starting = { interrupt: false };
    try {
      const prompt = await this.preparePrompt(given);
      // Claude Code has nothing to interrupt yet, so the prompt must not reach it.
      if (starting.interrupt) throw new PromptStoppedError("The prompt was stopped before Claude got it");
      return this.startTurn(prompt);
    } finally {
      this.starting = undefined;
    }
  }

  /** The prompt as Claude gets it, once Claude Code is ready for it and has taken its model and effort. */
  private async preparePrompt(given: AgentPrompt): Promise<AgentPrompt> {
    if (this.relaunching) await this.relaunching;
    if (!this.query || !this.threadId) throw new Error("Claude adapter is not started");
    if (this.activeTurnId) throw new Error("A Claude turn is already active; queue or interrupt it first");
    const prompt = { ...given, text: this.expandCommand(given.text) };
    if (prompt.text.trim() !== compactCommand) this.refuseCommandPrompt(prompt.text);
    // The room sees why a prompt could not start, so the reason is redacted like every other agent error.
    const redacted = (error: unknown): never => { throw new Error(this.redact(error instanceof Error ? error.message : String(error))); };
    if (prompt.model && prompt.model !== this.config.model) { await this.query.setModel(prompt.model).catch(redacted); this.config.model = prompt.model; }
    if (prompt.effort && prompt.effort !== this.config.effort) {
      await this.query.applyFlagSettings({ effortLevel: claudeEffort(prompt.effort) }).catch(redacted);
      this.config.effort = prompt.effort;
    }
    return prompt;
  }

  private startTurn(prompt: AgentPrompt): { turnId: string } {
    // Claude may have exited while the model or effort change was awaited.
    if (!this.query || !this.threadId) throw new Error("Claude adapter is not started");
    const turnId = randomUUID();
    this.activeTurnId = turnId;
    this.normalizer.turnId = turnId;
    this.activePrompt = { uuid: prompt.promptId, started: false };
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
  async steer(given: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.query || !this.threadId || !this.activeTurnId) throw new Error("There is no active Claude turn to steer");
    const prompt = { ...given, text: this.expandCommand(given.text) };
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
    // sendPrompt has not handed the prompt over yet, and doesn't once it sees this.
    if (this.starting) { this.starting.interrupt = true; return; }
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

  /** Such a run costs like a turn but answers no prompt, so neither the queue nor `interrupt` holds it. */
  stopBackground(): boolean {
    const { query } = this, tasks = this.backgroundTasks, running = this.ownRun === "running";
    if (!query || this.activeTurnId || (!running && !tasks.length)) return false;
    this.backgroundTasks = [];
    for (const taskId of tasks) void query.stopTask?.(taskId).catch(() => undefined);
    if (running) { this.ownRun = "stopped"; void query.interrupt().catch(() => undefined); }
    return true;
  }

  private trackBackground(message: unknown): void {
    const frame = object(message);
    if (frame?.type === "system" && frame.subtype === "background_tasks_changed") {
      // Each one names every task still running.
      this.backgroundTasks = Array.isArray(frame.tasks) ? frame.tasks.flatMap((task: unknown) => { const id = object(task)?.task_id; return typeof id === "string" ? [id] : []; }) : [];
    } else if (frame?.type === "result") this.ownRun = undefined;
    // A background subagent's own messages name the call that started it.
    else if (!this.activeTurnId && !this.ownRun && !frame?.parent_tool_use_id && (frame?.type === "assistant" || frame?.type === "stream_event" || (frame?.type === "system" && frame.subtype === "init"))) this.ownRun = "running";
  }

  private trackPromptStart(message: unknown): void {
    const frame = object(message);
    const prompt = this.activePrompt;
    if (!prompt || prompt.started || frame?.type !== "command_lifecycle" || frame.state !== "started" || frame.command_uuid !== prompt.uuid) return;
    prompt.started = true;
    // The steering is sent when this run ends, as it would have been had the prompt been running when it came.
    if (prompt.redirect && this.interruptedTurnId === this.activeTurnId) void this.query?.interrupt().catch(() => undefined);
  }

  /**
   * Whether `message` ends a run Claude Code started by itself while the active turn's prompt waited: when a background
   * command finishes, Claude replies about it unasked, and a prompt sent meanwhile runs after that. Such a result is not
   * the turn's: ending the turn on it would show the reply as the prompt's answer and leave the real one in no turn.
   */
  private endsBackgroundRun(message: unknown): boolean {
    const frame = object(message);
    return frame?.type === "result" && object(frame.origin)?.kind === "task-notification" && this.activeTurnId !== undefined && this.activePrompt?.started === false;
  }

  /** The room stopped the turn before its prompt ran: take the prompt out of Claude Code's queue, or stop it as it starts. */
  private async cancelWaitingPrompt(uuid: string): Promise<void> {
    this.injected.set(uuid, "cancel-on-start");
    const cancelled = await this.query?.cancelAsyncMessage?.(uuid).catch(() => false);
    if ((cancelled === true || object(cancelled)?.cancelled === true) && this.injected.get(uuid) === "cancel-on-start") this.injected.delete(uuid);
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
      // A background command that finished meanwhile can have Claude reply about it first, as before a prompt.
      const uuid = randomUUID();
      this.activePrompt = { uuid, started: false };
      this.pushUserMessage(steering, uuid, undefined, images);
      return;
    }
    if (this.interruptedTurnId === event.turnId) event = { ...event, status: "interrupted" };
    this.endConversationTurn(event.turnId);
    this.activeTurnId = undefined; this.activePrompt = undefined; this.normalizer.turnId = undefined; this.interruptedTurnId = undefined; this.withdrawReason = undefined;
    for (const [uuid, state] of this.injected) if (state === "folded") this.injected.delete(uuid);
    this.cancelPending("Turn completed before the request was answered");
    this.eventQueue.push(event);
    void this.reportContextUsage(event.threadId);
  }

  async resolveApproval(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<void> {
    const id = String(requestId);
    const pending = this.pendingPermissions.get(id);
    if (!pending || pending.answered) throw new Error(`Approval request ${id} is no longer pending`);
    // Feedback sends a plan back to be revised: refused on anything else, leaving the request open.
    const feedback = options?.feedback?.trim() || undefined;
    if (feedback !== undefined && (decision !== "decline" || pending.toolName !== "ExitPlanMode")) throw new Error("Only a plan that is declined can be sent back with changes");
    if (decision === "accept" && pending.toolName === "ExitPlanMode" && this.permissionMode === "plan" && this.query) { await this.approvePlan(id, pending, options); return; }
    this.pendingPermissions.delete(id); pending.cleanup();
    if (decision === "accept") pending.resolve({ behavior: "allow", updatedInput: pending.input });
    // A plan sent back is refused without an interrupt, so Claude goes on in the same turn with the feedback as the tool's result.
    else if (feedback !== undefined) pending.resolve({ behavior: "deny", message: claudePlanFeedbackMessage(feedback, this.permissionMode === "plan") });
    else pending.resolve({ behavior: "deny", message: decision === "cancel" ? "Turn cancelled by user" : "Tool use declined by user", ...(decision === "cancel" ? { interrupt: true } : {}) });
    // Only the call that took the pending entry above (synchronously, before any await) gets here, so the name is race-free.
    this.eventQueue.push({ type: "approval.resolved", requestId: id, decision, ...actor(options), ...(feedback !== undefined ? { feedback } : {}) });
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
      if (this.permissionMode !== before) this.eventQueue.push(agentStatus(this.threadId ?? "", "mode", `Claude withdrew its plan while leaving plan mode; Claude is now in ${this.permissionMode} mode.`, { turnId: this.activeTurnId }));
      throw new Error(`Claude withdrew the plan before it could go ahead${failure === undefined ? "" : `, and MultiCode could not leave plan mode: ${failure}`}`);
    }
    this.pendingPermissions.delete(id); pending.cleanup();
    if (failure === undefined) {
      pending.resolve({ behavior: "allow", updatedInput: pending.input });
      this.eventQueue.push({ type: "approval.resolved", requestId: id, decision: "accept", ...actor(options) });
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
    this.eventQueue.push({ type: "approval.resolved", requestId: id, decision: "cancel", withdrawn: true, reason });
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
    if (this.activeTurnId || this.starting) return { rewound: false, reason: "a turn started before Claude's conversation could be rewound" };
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
    const costUsd = this.normalizer.costUsd;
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
      this.normalizer.costUsd = costUsd;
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
    this.backgroundTasks = [];
    this.ownRun = undefined;
    try {
      for await (const message of query) {
        this.noteChainEntry(message);
        this.trackBackground(message);
        this.checkInitMode(message);
        this.trackPromptStart(message);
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
          if (event.type === "turn.completed" && this.endsBackgroundRun(message)) {
            const waiting = this.activePrompt as NonNullable<typeof this.activePrompt>;
            if (this.pendingSteers.length) waiting.redirect = true;
            if (this.interruptedTurnId !== this.activeTurnId || this.pendingSteers.length) continue;
            void this.cancelWaitingPrompt(waiting.uuid);
            this.finishRun(event);
            continue;
          }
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
          this.activeTurnId = undefined; this.activePrompt = undefined; this.normalizer.turnId = undefined; this.interruptedTurnId = undefined;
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

  /** Keeps the directory the hook saw a tool call made from, for the permission request that may follow it. */
  private rememberToolCwd(toolUseId: string, cwd: string): void {
    // Most calls ask nobody, so nothing takes theirs away: only the latest are kept.
    if (this.toolCwds.size >= 256) this.toolCwds.delete(this.toolCwds.keys().next().value as string);
    this.toolCwds.set(toolUseId, cwd);
  }

  /**
   * A shell command asking to skip the sandbox. Checked whenever the host opted in,
   * including after the probe found no sandbox, since Claude Code may start it anyway.
   */
  private outsideSandbox(toolName: string, input: JsonObject): boolean {
    return this.sandbox !== "off" && (toolName === "Bash" || toolName === "PowerShell") && input.dangerouslyDisableSandbox === true;
  }

  /** Marks the sandbox unavailable and tells the host, and a room that has started: its statement says so again at a status event. */
  private sandboxUnavailable(reason: string): void {
    if (this.sandbox !== "on") return;
    this.sandbox = "unavailable";
    this.diagnose({ level: "notice", text: `Claude's sandbox is not available on this host (${reason}), so approved shell commands run without it and can read MultiCode's room secrets. The room's policy statement says enforcement is partial.` });
    if (this.started) this.eventQueue.push(agentStatus(this.threadId ?? "", "sandbox-unavailable", `${claudeSandboxUnavailableWarning}. Commands approved from now on run that way`, { turnId: this.activeTurnId, tone: "warning" }));
  }

  /** The agent policy's strictest verdict on a tool call made from `cwd`; a failed check refuses (fails closed). */
  private async policyVerdict(toolName: string, input: JsonObject, cwd: string | undefined): Promise<PolicyVerdict | undefined> {
    try {
      if (!this.policy) throw new Error("the Claude adapter is not started");
      const verdict = await strictestVerdict(this.policy, toolName, input, cwd);
      // Only "outside the workspace" gives way: MultiCode's data and credential paths stay refused.
      if (verdict?.decision === "deny" && verdict.rule === "outside-workspace" && await this.ownPlanFile(toolName, input)) return { decision: "allow", sessionGrantable: false };
      return verdict;
    } catch (error) {
      return { decision: "deny", message: `could not be checked: ${error instanceof Error ? error.message : String(error)}`, sessionGrantable: false };
    }
  }

  /**
   * Whether this call is on the agent's own plan file. In plan mode Claude Code has the agent write its plan to
   * `<plans folder>/<slug>.md`, outside the workspace, and ExitPlanMode shows the room that file (2.1.353 and later
   * refuse a plan given only in ExitPlanMode's input). So in plan mode, and only then, the agent may write, read and
   * edit that one file, named by the slug in this session's own transcript (the same after a resume), and nothing
   * else in that folder: the host's other plans are neither read nor overwritten. A plans folder moved by Claude
   * Code's `plansDirectory` setting is not followed, so its writes stay refused.
   */
  private async ownPlanFile(toolName: string, input: JsonObject): Promise<boolean> {
    if (this.permissionMode !== "plan" || !this.threadId) return false;
    const environment = this.options.environment ?? process.env;
    const plans = path.join(claudeConfigDirectory(environment), "plans");
    const target = await planFileTarget(toolName, input, plans);
    if (!target) return false;
    // Claude Code writes its transcript in batches, so on a conversation's first plan the entry naming the file may
    // land just after the Write that the hook is judging: wait briefly for it.
    for (let attempt = 0; this.planSlug === undefined && attempt < planSlugAttempts; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, planSlugRetryMs));
      this.planSlug = await claudeSessionPlanSlug(this.threadId, this.cwd, environment);
    }
    return this.planSlug !== undefined && path.basename(target) === `${this.planSlug}.md`;
  }

  /** What Claude Code says the session has cost so far; undefined when it can't say, or not in time. */
  private async sessionCost(query: ClaudeQuery, deadline: number): Promise<number | undefined> {
    const asked = query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true }).then((usage) => usage.session.total_cost_usd).catch(() => undefined);
    const cost = asked && await this.withinDeadline(asked, Math.min(deadline, Date.now() + sessionCostTimeoutMs));
    return typeof cost === "number" && Number.isFinite(cost) ? cost : undefined;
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
    const verdict = await this.policyVerdict("Bash", { command }, hookInput.cwd);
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
    // Nobody is left to answer once the stream ended.
    if (this.eventQueue.isClosed) return Promise.resolve({ behavior: "deny", message: "The room has closed" });
    let settle!: (result: PermissionResult) => void;
    const promise = new Promise<PermissionResult>((resolve) => { settle = resolve; });
    const abort = () => {
      if (!this.pendingPermissions.delete(requestId)) return;
      settle({ behavior: "deny", message: "Permission request aborted" });
      this.eventQueue.push({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason: abortReason() ?? this.withdrawReason ?? "Claude withdrew the request" });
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
    if (actsBeyondRoom(toolName, input)) return { behavior: "deny", message: beyondRoomRefusal(toolName) };
    const cwd = this.toolCwds.get(options.toolUseID);
    this.toolCwds.delete(options.toolUseID);
    const verdict = await this.policyVerdict(toolName, input, cwd);
    if (verdict?.decision === "deny") return { behavior: "deny", message: refusal(toolName, verdict) };
    const policy = verdict?.decision === "ask" ? verdict : undefined;
    // Checked before the abort test below, so no await separates that test from the abort listener.
    const filePath = toolName === "Write" ? text(input.file_path) : undefined;
    const targets = filePath ? this.policy?.openedPaths(filePath, cwd ?? this.cwd) ?? [] : [];
    const exists = (await Promise.all(targets.map((file) => stat(file).then(() => true, () => false)))).includes(true);
    // Already withdrawn: nothing was announced, so nothing needs settling.
    if (options.signal.aborted) return { behavior: "deny", message: "Permission request aborted" };
    // The run of a cancelled steer (see trackInjected) is being interrupted; none of it may act or reach the room.
    if (this.droppingRun) return { behavior: "deny", message: "Turn interrupted" };
    // strictAllowlist has Claude Code refuse other hosts itself. One that ignores it asks with this pseudo-tool
    // instead; the room's statement says sandboxed commands never reach other hosts, so it is refused here too.
    if (toolName === "SandboxNetworkAccess" && this.sandbox !== "off") return { behavior: "deny", message: sandboxNetworkRefusal(this.sandboxDomains) };
    if (toolName === "AskUserQuestion") return this.requestStructuredInput(input, options);
    if (!policy && ["Read", "Glob", "Grep"].includes(toolName)) return { behavior: "allow", updatedInput: (this.policy && grepWithoutSensitiveFiles(this.policy, toolName, input, cwd)) ?? input };
    const requestId = options.requestId || randomUUID();
    const existing = this.pendingPermissions.get(requestId);
    if (existing) return existing.promise;
    // A policy prompt, or a command outside the sandbox, is for this one call: Claude's "always allow" suggestions are not offered with it.
    const outside = this.outsideSandbox(toolName, input);
    const suggestions = policy || outside ? undefined : options.suggestions;
    const reason = policy?.why ?? (outside ? outsideSandboxWhy : options.decisionReason);
    const request = claudeApprovalRequest(this.cwd, toolName, input, { title: options.title, description: options.description, decisionReason: reason, outsideSandbox: outside, runsIn: cwd }, exists);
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
    if (this.eventQueue.isClosed) return Promise.resolve({ behavior: "deny", message: "The room has closed" });
    let settle!: (result: PermissionResult) => void;
    const promise = new Promise<PermissionResult>((resolve) => { settle = resolve; });
    {
      const abort = () => {
        if (!this.pendingInputs.delete(requestId)) return;
        settle({ behavior: "deny", message: "Input request aborted" });
        this.eventQueue.push({ type: "input.cancelled", requestId, reason: this.withdrawReason ?? "Claude withdrew the question", withdrawn: true });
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
      this.eventQueue.push({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason: message });
    }
    for (const [requestId, pending] of this.pendingInputs) {
      pending.cleanup(); pending.resolve({ behavior: "deny", message }); this.pendingInputs.delete(requestId);
      this.eventQueue.push({ type: "input.cancelled", requestId, reason: message, withdrawn: true });
    }
  }

  /** Claude Code said it didn't take the shared servers; the room is then not told it has them. */
  private mcpServersUnapplied = false;

  private sharesMcpServers(): boolean {
    return Object.keys(this.options.mcpServers ?? {}).length > 0;
  }

  private redact(message: string): string {
    return redactRequestSecrets(message, this.options.environment ?? process.env);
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
    for (const raw of lines) {
      // Colour codes would hide a sandbox warning from the check below and clutter the host log.
      const line = stripAnsi(raw);
      if (!line.trim()) continue;
      const logged = diagnosticOutputLine(line, this.options.environment ?? process.env);
      if (!logged.trim()) continue;
      this.diagnose({ level: "log", text: logged });
      if (sandboxUnavailableOutput.test(line)) this.sandboxUnavailable(`Claude Code reported: ${logged.slice(0, 300)}`);
    }
  }
}
