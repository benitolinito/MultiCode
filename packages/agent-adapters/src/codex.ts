import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type {
  AgentAdapter,
  AgentEvent,
  AgentConfig,
  AgentInputAnswers,
  AgentModel,
  AgentPermissionMode,
  AgentPrompt,
  AgentQuestion,
  AgentStartOptions,
  ApprovalDecision,
  ConversationRewind,
  ResolveDecisionOptions,
} from "@multicode/protocol";
import { agentStatus, normalizePolicySegment, parseAgentPermissionMode, productVersion, PromptNotSentError, readLines } from "@multicode/protocol";
import { AsyncQueue } from "./async-queue.js";
import { type AgentDiagnostic, type AgentDiagnosticSink, deliverDiagnostic, diagnosticOutputLine, redactRequestSecrets, terminalDiagnostics } from "./diagnostics.js";
import { type ItemOf, type JsonRpcMessage, type Loose, approvalNotShown, codexModels, codexQuestions, codexContextUsage, codexApprovalRequest, codexTokenUsage, createCodexNormalizationState, fileChangeApprovalDetails, forgetTurnFileChanges, loose, normalizeCodexMessage, numberOrNull, serverRequestRouteFor, subagentEvent, unsupportedRequestReply } from "./codex-normalize.js";
import { type CodexPathContext, followedTarget, requestedPaths, resolvedPermissions, shownPermissions } from "./codex-permissions.js";
import { type CodexAdapterPolicyState, type CodexSharedMcpServers, type CodexTurnPolicy, approvedRun, codexApprovalPolicy, codexPermissionModes, codexPlanApproval, codexPlanKind, codexProjectInstructions, codexRoomLaunchFlags, codexRoomThreadConfig, codexTurnPolicy, defaultCodexPermissionMode, implementPlanText, loadedProjectLayer, planDeclinedNotice, revisePlanText, refusedThreadPolicy, sandboxRetryNotice, widerThanWorkspace, workspaceSandboxConfig } from "./codex-policy.js";
import { type CodexRoomProfile, codexRoomProfile, codexRoomProfileId, letsRenameHolders } from "./codex-profile.js";
import { type CodexSandboxStatus, credentialReadWarning, credentialSnapshotWarning, linkedRepositoryWarning, linksUncheckedWarning, movedPathsStopped, movedPathsWarning, nestedArrivedWarning, nestedQuarantinedWarning, nestedUncheckableWarning, nestedUncheckedWarning, nestedUnguardedWarning, noticePath, profileRefusedWarning, quarantineArrival, quarantineHead, renamableHoldersWarning, sandboxReasons, scanTruncatedWarning, unreadableArrivedWarning, unreadableFoldersWarning } from "./codex-sandbox.js";
import { type JsonObject, object, string } from "./json.js";
import { claudeToolArguments } from "./claude-normalize.js";
import { mcpDisplayName, roomPath } from "./tools.js";
import { type LinuxSandboxProblem, linuxSandboxBlocks, linuxSandboxFix, linuxSandboxProblem, linuxSandboxRoomWarning, systemLinuxSandboxProbe } from "./linux-sandbox.js";
import { agentHome } from "./agent-home.js";
import { AgentPolicy, type AgentPolicyOptions, type CodexSandboxCause, type PolicyVerdict, agentPolicySummary, isNetworkPath, nestedGlobbedNames } from "./policy.js";
import { scanWorkspaceSensitivePaths, type WorkspaceScanLimits } from "./workspace-scan.js";
import { WindowsCommandLineTooLong, killProcessTree, windowsLaunch } from "./windows-spawn.js";
// The Codex app-server schema, vendored by scripts/codex-types.mjs. Types only:
// these imports must stay `import type` so no bundle ever includes them.
import type {
  CommandExecutionRequestApprovalResponse,
  FileChangeRequestApprovalResponse,
  InitializeParams,
  PermissionsRequestApprovalResponse,
  ServerRequest,
  ThreadCompactStartParams,
  ThreadResumeParams,
  ThreadRevertParams,
  ThreadStartParams,
  TurnInterruptParams,
  TurnStartParams,
  TurnSteerParams,
} from "./generated/codex/index.js";
import type { InitializeCapabilities } from "./generated/codex/InitializeCapabilities.js";
import type { ReasoningEffort } from "./generated/codex/ReasoningEffort.js";
import type { GrantedPermissionProfile } from "./generated/codex/v2/GrantedPermissionProfile.js";
import type { ToolRequestUserInputParams } from "./generated/codex/v2/ToolRequestUserInputParams.js";
import type { ToolRequestUserInputQuestion } from "./generated/codex/v2/ToolRequestUserInputQuestion.js";
import type { ToolRequestUserInputResponse } from "./generated/codex/v2/ToolRequestUserInputResponse.js";
import type { UserInput } from "./generated/codex/v2/UserInput.js";

export { type CodexFileChange, type CodexNormalizationState, type JsonRpcMessage, codexApprovalRequest, codexContextUsage, codexModels, codexTokenUsage, createCodexNormalizationState, handledNotifications, normalizeCodexMessage, serverRequestRoute, serverRequestRouteFor } from "./codex-normalize.js";
export { type CodexPathContext, resolvedPermissions } from "./codex-permissions.js";
export { codexRoomLaunchFlags, codexRoomThreadConfig, codexTurnPolicy, refusedThreadPolicy } from "./codex-policy.js";

/**
 * Fields ts-rs marks required that Codex fills in when absent (`default` in
 * `codex app-server generate-json-schema`). MultiCode has always omitted them.
 */
type Defaulted<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
/** `text_elements` defaults to []. */
type CodexTextInput = Defaulted<Extract<UserInput, { type: "text" }>, "text_elements">;
/** `requestAttestation` defaults to false. */
type CodexInitializeParams = Omit<InitializeParams, "capabilities"> & { capabilities: Defaulted<InitializeCapabilities, "requestAttestation"> | null };
/** An image a room member attached, as a data URL (what Codex's own TUI sends for a pasted image). */
type CodexImageInput = Extract<UserInput, { type: "image"; url: string }>;
type CodexInput = CodexTextInput | CodexImageInput;
type CodexTurnStartParams = Omit<TurnStartParams, "input"> & { input: CodexInput[] };
type CodexTurnSteerParams = Omit<TurnSteerParams, "input"> & { input: CodexInput[] };

/** A prompt as Codex input: its text, then each attached image. */
function codexInput(prompt: AgentPrompt): CodexInput[] {
  return [{ type: "text", text: prompt.text }, ...(prompt.images ?? []).map((image): CodexImageInput => ({ type: "image", url: `data:${image.mediaType};base64,${image.data}` }))];
}
/**
 * The answer to an MCP elicitation, as codex-cli 0.157 to 0.179 take it (McpServerElicitationRequestResponse, which
 * the vendored schema leaves out: no server request refers to it). Never with `_meta.persist`, which would have Codex
 * remember the answer for the session or save it to config.toml.
 */
type McpElicitationResponse = { action: "accept" | "decline" | "cancel"; content: JsonObject | null; _meta: null };
/** `scope` defaults to "turn". */
type CodexApprovalResponse = CommandExecutionRequestApprovalResponse | FileChangeRequestApprovalResponse | Defaulted<PermissionsRequestApprovalResponse, "scope"> | McpElicitationResponse;

/** The server request that carries Codex's approval of an MCP tool call (with tool_call_mcp_elicitation, on by default). */
const mcpElicitationMethod = "mcpServer/elicitation/request" satisfies ServerRequest["method"];

/** An MCP tool call Codex has started and not finished, from its item/started; see mcpToolApproval. */
interface McpCall { threadId: string; turnId: string | undefined; server: string; tool: string; arguments: unknown; asked: boolean }

/** `value` as JSON with every object's keys sorted, to compare two copies of a tool call's arguments. */
function canonicalJson(value: unknown): string {
  const sorted = (entry: unknown): unknown => Array.isArray(entry) ? entry.map(sorted)
    : object(entry) ? Object.fromEntries(Object.keys(entry as JsonObject).sort().map((key) => [key, sorted((entry as JsonObject)[key])])) : entry;
  return JSON.stringify(sorted(value)) ?? "null";
}

/** Whether an MCP tool call has no arguments: Codex leaves `tool_params` out of its approval for one. */
function noArguments(value: unknown): boolean {
  return value === undefined || value === null || (object(value) !== undefined && Object.keys(value as JsonObject).length === 0);
}

/**
 * The question ids of an MCP tool approval Codex asks as a request_user_input question instead, when
 * tool_call_mcp_elicitation is off (as codex-cli 0.157 to 0.179 name them). The room's answers to a question aren't
 * approvals, so these are declined; the thread config keeps the elicitation route on.
 */
const mcpApprovalQuestion = /^(mcp_tool_call_approval_|codex-mcp-conversation-grant-)/;

interface PendingRequest {
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
}

interface PendingApproval {
  kind: string;
  params: JsonObject;
  /** The paths it opens or changes, and where each led when the room was asked. */
  targets?: ReadonlyArray<{ path: string; real: string }>;
  /** Being accepted: its targets are looked at once more first. */
  claimed?: boolean;
}

type ApprovalRequested = Extract<AgentEvent, { type: "approval.requested" }>;

/** An approval whose targets were followed: as the room is shown it, or why no one may allow it. `patchAllowed` when auto-edit may. */
type CheckedApproval = { approval: ApprovalRequested; targets: NonNullable<PendingApproval["targets"]>; patchAllowed: boolean } | { refused: string };

/** The requests that name files, whose targets are followed before the room is asked. */
const targetedApprovals: ReadonlySet<string> = new Set(["item/permissions/requestApproval", "item/commandExecution/requestApproval", "item/fileChange/requestApproval"] satisfies Array<ServerRequest["method"]>);

const hostControlRefusal = "MultiCode declined a Codex request that touches MultiCode's data directory or a credential store, which agents may not use.";

/** A Codex question the room has yet to answer, under the request id Codex is waiting on. */
interface PendingInput {
  rpcId: string | number;
  turnId: string | undefined;
  questions: AgentQuestion[];
}

/** The model catalog Codex cached, read from the adapter's own environment so tests never see the developer's. */
async function cachedCodexModels(environment: NodeJS.ProcessEnv | undefined): Promise<AgentModel[]> {
  const codexDirectory = environment?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || path.join(agentHome(environment), ".codex");
  try {
    const cache = object(JSON.parse(await readFile(path.join(codexDirectory, "models_cache.json"), "utf8")));
    return cache ? codexModels(cache) : [];
  } catch {
    return [];
  }
}

/** collaborationMode/list, which the vendored schema leaves out (EXPERIMENTAL). */
interface CollaborationModeListParams { cursor?: string | null }

type TurnCompleted = Extract<AgentEvent, { type: "turn.completed" }>;

/** A room turn held open for a plan approval: the request, and the turn.completed the room turn ends with. */
interface HeldTurn { requestId: string; completion: TurnCompleted }

/** A held turn's continuation until Codex answers its turn/start: `interrupt` once a stop came meanwhile, `released` once the room turn ended. */
interface Continuation { held: HeldTurn; interrupt?: boolean; released?: boolean }

/**
 * `permissionProfile/list` and `command/exec`, which the vendored schema
 * leaves out because no vendored server type refers to them. Keys as in
 * codex-cli 0.157's PermissionProfileListParams and CommandExecParams.
 */
interface PermissionProfileListParams { cwd?: string | null; cursor?: string | null; limit?: number | null }
interface CommandExecParams { command: string[]; cwd?: string | null; timeoutMs?: number | null; permissionProfile?: string | null }
/** `config/read` and `thread/memoryMode/set`, which the vendored schema also leaves out. Keys as in codex-cli 0.177's. */
interface ConfigReadParams { includeLayers?: boolean; cwd?: string | null }
interface ThreadMemoryModeSetParams { threadId: string; mode: "enabled" | "disabled" }

/** What a Codex that rejects a `-c` override prints before exiting. */
const configErrorPattern = /invalid type|unknown (field|variant)|missing field|invalid value|error loading config|failed to (load|parse) config|`permissions`|default_permissions|permission profile/i;

/** What a Codex that refuses a thread for the paths in its profile answers, or one whose own reads its sandbox fails (it looks for AGENTS.md). */
const profileErrorPattern = /permission|filesystem|file system|sandbox|bubblewrap|glob|E2BIG|argument list too long/i;

/** A Codex that exited before answering initialize; start() may retry it without the profile. */
class CodexEarlyExit extends Error {}

/** A profile probe or self-test request Codex did not answer in time. */
class CodexProbeTimeout extends Error {}

/** An approval with more lines for the reviewer after Codex's own reason. */
function withReason(approval: ApprovalRequested, lines: readonly string[]): ApprovalRequested {
  if (!approval.request || approval.request.kind === "plan" || !lines.length) return approval;
  return { ...approval, request: { ...approval.request, reason: [approval.request.reason, ...lines].filter(Boolean).join("\n") } };
}

/** An approval the policy flagged: the verdict for the host's own rules, and why for the reviewer. */
function withVerdict(approval: ApprovalRequested, verdict: PolicyVerdict): ApprovalRequested {
  return withReason({ ...approval, details: { ...approval.details, policy: verdict } }, verdict.why ? [verdict.why] : []);
}

/** What a grant of network access also gives when the host has an SSH agent, whose socket commands get (codexRoomLaunchFlags). */
const sshAgentNote = "With network access, commands can also use the keys in the host's SSH agent, for example to push with git.";
const grantsNetwork = (params: JsonObject): boolean => [params.permissions, params.additionalPermissions].some((permissions) => object(object(permissions)?.network)?.enabled === true);

/** The response Codex expects for an approval request of each kind. */
function approvalResponse(approval: PendingApproval, decision: ApprovalDecision): CodexApprovalResponse {
  // An empty accepted form is a plain "Allow" for this one call.
  if (approval.kind === mcpElicitationMethod) return { action: decision, content: decision === "accept" ? {} : null, _meta: null };
  if (approval.kind === "item/permissions/requestApproval") {
    // Accepting grants what was asked for this turn; anything else grants nothing. The request was resolved before the
    // room saw it (resolvedPermissions), so the grant is exactly what the room was shown and the policy screened.
    const requested = decision === "accept" ? object(approval.params.permissions) as GrantedPermissionProfile | undefined : undefined;
    return requested ? { permissions: requested, scope: "turn" } : { permissions: {} };
  }
  // Never acceptForSession, whatever availableDecisions offers: a session grant is MultiCode's own (the host's
  // session-grants.ts answers repeats with a plain accept), so Codex holds no grant the room can't list or revoke.
  return { decision };
}

/**
 * The running app-server, as the adapter uses it. A small callback object
 * rather than a ChildProcess, so tests can fake it and @types/node changes to
 * ChildProcess events cannot break production code.
 */
interface CodexExit { exitCode: number | null; signal: NodeJS.Signals | null }

export interface CodexProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onError(listener: (error: Error) => void): void;
}

export type CodexSpawn = (command: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => CodexProcess;

/**
 * Starts Codex. On Windows it finds `codex.cmd` (npm's shim) as well as `codex.exe` and starts the shim's target
 * without cmd.exe where it can (see windowsLaunch, which throws WindowsCommandLineTooLong for a line Windows would
 * refuse), hides the console window a GUI host would otherwise flash, and stops the whole process tree: killing
 * only cmd.exe or npm's node wrapper would leave Codex running. Elsewhere Codex leads a process group of its own,
 * and kill() signals the whole group, so a process Codex started that stays in it is stopped with Codex, and once
 * Codex has exited whatever is left in the group is killed. A command that leaves the group (setsid, a daemon) is
 * out of reach.
 */
export const defaultCodexSpawn: CodexSpawn = (command, args, options) => {
  const windows = process.platform === "win32";
  const launch = windows ? windowsLaunch(command, args, options.env ?? process.env) : { file: command, args: [...args], windowsVerbatimArguments: false };
  const child = spawn(launch.file, launch.args, {
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // Its own group (and session) on POSIX. That also keeps a terminal's Ctrl+C from reaching Codex before the
    // host has stopped the room.
    ...(windows ? {} : { detached: true }),
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    if (windows || child.pid === undefined) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  if (!windows) child.once("exit", () => { signalGroup("SIGKILL"); });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: (signal = "SIGTERM") => { if (!signalGroup(signal)) killProcessTree(child, signal); },
    onExit: (listener) => { child.on("exit", listener); },
    onError: (listener) => { child.on("error", listener); },
  };
};

export interface CodexAppServerAdapterOptions {
  /** The Codex CLI to run; `codex` on PATH by default. */
  executable?: string;
  environment?: NodeJS.ProcessEnv;
  /** A previous room's thread to continue instead of starting a new one. */
  resumeThreadId?: string;
  /** Starts the app-server. Tests and replays substitute a scripted process. */
  spawnProcess?: CodexSpawn;
  /**
   * Whether bubblewrap runs on a Linux host (linux-sandbox.ts), which Codex's sandbox is built on. Checked by
   * default unless `spawnProcess` replaces Codex; `false` skips it.
   */
  linuxSandboxCheck?: (() => Promise<LinuxSandboxProblem | undefined>) | false;
  /** Reported to Codex as clientInfo.version. */
  clientVersion?: string;
  /**
   * The host-local log for Codex's stderr, non-JSON output and exit notices.
   * None of it is ever sent to the room. Without one, notices go to stderr.
   */
  onDiagnostic?: AgentDiagnosticSink;
  /**
   * Host paths and repository facts for the agent policy. With it, Codex runs
   * under MultiCode's permission profile (kernel-enforced read denies and
   * read-only protected paths) when the binary supports one, and approval
   * requests are screened against the policy before the room sees them.
   */
  policy?: AgentPolicyOptions;
  /** Credential-like workspace files to deny, when the caller has scanned already; otherwise start() scans. */
  sensitiveFiles?: string[];
  /** Nested protected paths (a submodule's `.git`, `pkg/.vscode`), when the caller has scanned already. */
  nestedProtected?: string[];
  /**
   * Protected names directly inside a credential-like folder, from the same scan
   * (scanWorkspaceSensitivePaths). Without it start() still scans, so names already there are not later
   * reported as moved in.
   */
  nestedInSensitive?: string[];
  /**
   * Folders git takes for a repository though they are not named `.git`, from the same scan; without it start()
   * still scans, so ones already there are not later renamed as new.
   */
  gitDirectories?: string[];
  /**
   * Checks after start that the profile really denies reads and protects `.git`. On by default except on
   * Windows (policy.platform, else process.platform), where its POSIX commands (`cat`, `sh`) do not run: there
   * the profile is still applied, but enforcement is reported partial (cause `unverified`), since nothing shows
   * it holds. `false` skips the check and trusts the profile.
   */
  sandboxSelfTest?: boolean;
  /** The starting approval mode; `sandboxed` (defaultCodexPermissionMode) by default. */
  permissionMode?: AgentPermissionMode;
  /**
   * How long the profile probe and each self-test command may take before
   * start() gives up on them and runs with partial enforcement, so a Codex
   * that never answers cannot hang the room. 20 s by default.
   */
  sandboxProbeTimeoutMs?: number;
  /** Caps for the workspace walks at start and after commands (scanWorkspaceSensitivePaths' defaults otherwise). */
  workspaceScanLimits?: WorkspaceScanLimits;
  /**
   * The host's MCP servers the room may use, by their names in its Codex configuration (`codex mcp add`); none by
   * default. Each must be one Codex starts (a command, not a URL) from the host's own configuration, not a
   * project's. The thread starts only these, behind `mcpFilter`, which hides their resources; every call to one of
   * their tools asks the room; and the room sees their names.
   */
  mcpServers?: readonly string[];
  /** The command line that runs mcp-filter.ts's runMcpResourceFilter (a server's command follows it); required with `mcpServers`. */
  mcpFilter?: CodexSharedMcpServers["filter"];
}

const defaultSandboxProbeTimeoutMs = 20_000;

/** Lines of Codex output kept for start failures and exit notices. */
const diagnosticTailLength = 50;
/** How long an exit waits for stderr to drain; a grandchild can hold the pipe open forever. */
const stderrDrainMs = 200;
/** How long stop() waits for Codex to exit after SIGTERM, and again after SIGKILL. */
const stopGraceMs = 2_000;

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
/**
 * How long a stdin error waits for Codex to exit. EPIPE usually means Codex
 * is exiting, and its exit (with what it printed) explains the failure better.
 */
const stdinErrorGraceMs = 1_000;

export class CodexAppServerAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  private process: CodexProcess | undefined;
  /** Settles when each process has exited, with how, or failed (see launch). */
  private readonly exits = new WeakMap<CodexProcess, Promise<CodexExit | undefined>>();
  /** Settles once stop() has seen Codex exit, taken its last look for nested arrivals and told the room. */
  private stopped: Promise<void> | undefined;
  /** The stop() of a room whose protected paths lead elsewhere (endIfMoved). */
  private ending: Promise<void> | undefined;
  /** Processes replaced by a retry: their exit and output no longer concern the room. */
  private readonly superseded = new WeakSet<CodexProcess>();
  /** The process whose exit before initialize answers start() retries without the profile. */
  private retryable: CodexProcess | undefined;
  private policy: AgentPolicy | undefined;
  private cwd: string | undefined;
  /** Whether threads open under MultiCode's permission profile. */
  private profileActive = false;
  /** The room's permission profile, once Codex was started with it. */
  private profile: CodexRoomProfile | undefined;
  /** The protected paths the room was told lead elsewhere now (checkMovedPaths). */
  private readonly movedPaths = new Set<string>();
  /** What initialize said Codex is, with its version. */
  private userAgent: string | undefined;
  /** Commands of this Codex can rename a folder above a protected path (letsRenameHolders), so that is looked for too. */
  private renamableHolders = false;
  /** The nested protected names to look for after commands, and the workspace-relative copies already known. */
  private nestedWatch: { names: Set<string>; known: Set<string>; repositories: Set<string>; links: Set<string>; unreadable: Set<string>; linksUnchecked: boolean } | undefined;
  /**
   * The running checkNestedArrivals walk; `again` asks it for one more, and `done` settles after the last.
   * `last` is set once stop() has asked for its final walk, after which no more are added.
   */
  private nestedCheck: { again: boolean; last: boolean; done: Promise<void> } | undefined;
  private sandbox: CodexSandboxStatus = { enforcement: "partial", cause: "not-configured", reason: sandboxReasons["not-configured"], warnings: [] };
  /** The protected names sandboxed commands can create in subfolders here (CodexSandboxStatus.nestedUnblocked). */
  private nestedUnblocked: string[] = [];
  /** The nestedUnguardedWarning in sandbox.warnings, which a failed subfolder check replaces with a wider one. */
  private unguardedWarning: string | undefined;
  /** Recent redacted Codex output, newest last. */
  private readonly outputTail: string[] = [];
  private stopping = false;
  private readonly eventQueue = new AsyncQueue<AgentEvent>();
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly pendingApprovals = new Map<string | number, PendingApproval>();
  private readonly pendingInputs = new Map<string, PendingInput>();
  private nextRequestId = 1;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  /** A turn/start Codex has yet to answer: `interrupt` once a stop came meanwhile, to send when the turn has an id. */
  private starting: { interrupt: boolean } | undefined;
  /**
   * Turns of the sub-agents Codex started, by turn id. Each works on a thread of its own, whose notifications and
   * approvals come over the same connection: for the room they are all part of `roomTurnId`, the turn that started them.
   */
  private readonly childTurns = new Map<string, { threadId: string; roomTurnId: string }>();
  /** The approval policy each sub-agent's thread was started under, which it keeps when the room's changes. */
  private readonly childApprovals = new Map<string, CodexAdapterPolicyState["approval"]>();
  /** The end of a room turn whose sub-agents are still working: the room's turn goes on until they are done, so it can be stopped. */
  private finishing: TurnCompleted | undefined;
  /** The room's current turn, or its last. */
  private roomTurnId: string | undefined;
  /** The room turn a stop was asked for: a sub-agent that starts after it is stopped too. */
  private stoppedTurnId: string | undefined;
  /** The last turn Codex reported finished on the room's thread; its turn/completed can arrive before turn/start's reply is handled. */
  private lastCompletedTurnId: string | undefined;
  /** Waits for the turn Codex opens itself, such as a compaction. */
  private turnStartWaiter: ((turnId: string) => void) | undefined;
  /** Each thread's running token total, so usage events carry only what is new. */
  private readonly tokenTotals = new Map<string, number>();
  /** Each patch's files, for its steps and its approval. */
  private readonly normalization = createCodexNormalizationState();
  private permissionMode: AgentPermissionMode;
  /** The model Codex chose for the thread, for collaboration modes when the room named none. */
  private threadModel: string | undefined;
  /** Whether Codex lists a plan collaboration mode; asked once, the first time plan needs it. */
  private supportsPlanMode: boolean | undefined;
  /**
   * The policy Codex holds now (it keeps each turn's for the next): the
   * running turn's, since only turn/start changes it. `key` compares policies.
   */
  private applied: CodexAdapterPolicyState = { key: "", mode: undefined, approval: "on-request", collaboration: undefined };
  /** Approvals whose targets are being followed, by request id, with their turn; one withdrawn meanwhile is dropped. */
  private readonly screening = new Map<string | number, string | undefined>();
  /** The turn plan mode last told the room about, so it says so once per turn. */
  private planNoticeTurn: string | undefined;
  /** What keeps bubblewrap, and so Codex's sandbox, from running on this Linux host; see connect. */
  private linuxProblem: LinuxSandboxProblem | undefined;
  /**
   * Commands the room approved, by Codex item id, as `approvedRun` keys. Under
   * `untrusted` Codex runs an approved command in its sandbox first and, when
   * the sandbox blocks it, runs it again outside: Codex 0.178 did that without
   * asking, 0.179 asks again ("retry without sandbox?", same itemId, its own
   * approvalId). That second ask is answered as the room answered the first
   * (see retryOfApproved); each entry answers one retry and is dropped when
   * its turn ends. Newest last, at most 32.
   */
  private readonly approvedRuns = new Map<string, { key: string; targets: string; turnId: string | undefined }>();
  /** The plan the running plan-mode Codex turn has written, from its plan item. */
  private latestPlan: { turnId: string; text: string } | undefined;
  /**
   * A room turn whose plan awaits the room's approval: Codex's turn ended,
   * but the room's turn goes on, as with Claude's ExitPlanMode, so no other
   * prompt starts in between. `completion` is the turn.completed it ends with.
   */
  private held: HeldTurn | undefined;
  private continuing: Continuation | undefined;
  /** Codex turns that continue a held room turn, to that room turn's id, which their events carry. */
  private readonly turnAlias = new Map<string, string>();
  /** The host's MCP servers the thread was opened with (mcpServers), once it is open. */
  private sharedMcpServers: readonly string[] = [];
  /** MCP tool calls in progress, by Codex item id, for mcpToolApproval. Newest last, at most 64. */
  private readonly mcpCalls = new Map<string, McpCall>();
  private config: AgentConfig = {
    provider: "codex",
    displayName: "Codex",
    models: [],
    capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true, conversationRewind: true },
  };

  constructor(private readonly options: CodexAppServerAdapterOptions = {}) {
    this.permissionMode = parseAgentPermissionMode(options.permissionMode ?? defaultCodexPermissionMode);
  }

  async start(options: AgentStartOptions): Promise<{ threadId: string }> {
    if (this.process) throw new Error("Codex adapter has already started");
    if (this.options.mcpServers?.length && !this.options.mcpFilter) throw new Error("MultiCode can't share MCP servers with this Codex room: it has no way to start them behind its resource filter");
    try {
      await this.connect(options.cwd, await this.prepareProfile(options.cwd));
      const opened = await this.openThread(options);
      // Codex runs, but every command in its sandbox will fail: the room should know why.
      if (this.linuxProblem) this.eventQueue.push(agentStatus(opened.threadId, "sandbox-unavailable", linuxSandboxRoomWarning("codex"), { tone: "warning" }));
      return opened;
    } catch (error) {
      // Start errors are printed on the host only, so they may carry what Codex said before failing.
      const message = error instanceof Error ? error.message : String(error);
      const tail = this.stderrTail(10);
      // A blocked sandbox can stop the thread itself (Codex reads AGENTS.md through it): lead with the fix.
      const fix = this.linuxProblem ? `${linuxSandboxFix(this.linuxProblem, "codex")}\n` : "";
      throw new Error(`${fix}${tail.length ? `${message}\nCodex output:\n${tail.join("\n")}` : message}`);
    }
  }

  /**
   * Runs Codex just far enough to learn whether MultiCode's permission
   * profile works with it (no thread is started), for `multicode doctor`.
   */
  static async checkSandbox(options: CodexAppServerAdapterOptions & { policy: AgentPolicyOptions }, cwd: string, timeoutMs = 60_000): Promise<CodexSandboxStatus> {
    const adapter = new CodexAppServerAdapter(options);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const connected = (async () => { await adapter.connect(cwd, await adapter.prepareProfile(cwd)); })();
      // A Codex that never answers initialize must not hang `multicode doctor`.
      await Promise.race([
        connected,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Codex did not answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); }),
      ]);
      return adapter.sandboxStatus();
    } finally {
      clearTimeout(timer);
      await adapter.stop();
    }
  }

  /** How much of MultiCode's policy this Codex process enforces. Host-local apart from `enforcement`. */
  sandboxStatus(): CodexSandboxStatus {
    const unblocked = this.sandbox.enforcement === "full" ? this.nestedUnblocked : [];
    return { ...this.sandbox, warnings: [...this.sandbox.warnings], ...(unblocked.length ? { nestedUnblocked: [...unblocked] } : {}) };
  }

  /** The profile for this workspace, or undefined when the adapter has no policy (tests and replays). */
  private async prepareProfile(cwd: string): Promise<CodexRoomProfile | undefined> {
    this.cwd = cwd;
    this.normalization.cwd = cwd;
    if (!this.options.policy) return undefined;
    // Codex runs with this environment, so a credential store it moves (such as $CODEX_HOME/auth.json) is denied too.
    const policyOptions = { environment: this.options.environment ?? process.env, ...this.options.policy, workspace: cwd };
    let policy = await AgentPolicy.create(policyOptions);
    this.policy = policy;
    const workspace = policy.workspace;
    let { sensitiveFiles, nestedProtected, nestedInSensitive, gitDirectories } = this.options;
    let truncated = false;
    let links: { protectedLinks: string[]; outsideRepositories: string[]; uncheckedLinks: string[]; unreadable: string[] } = { protectedLinks: [], outsideRepositories: [], uncheckedLinks: [], unreadable: [] };
    if (!sensitiveFiles || !nestedProtected || !nestedInSensitive || !gitDirectories) {
      const scan = await scanWorkspaceSensitivePaths(policy.workspace, this.options.workspaceScanLimits).catch(() => ({ sensitiveFiles: [], nestedProtected: [], nestedInSensitive: [], gitDirectories: [], protectedLinks: [], outsideRepositories: [], uncheckedLinks: [], unreadable: [], truncated: true }));
      sensitiveFiles ??= scan.sensitiveFiles;
      nestedProtected ??= scan.nestedProtected;
      nestedInSensitive ??= scan.nestedInSensitive;
      gitDirectories ??= scan.gitDirectories;
      truncated = scan.truncated;
      links = scan;
      if (scan.unreadable.length) this.warn(unreadableFoldersWarning(scan.unreadable.map((folder) => path.relative(workspace, folder) || ".")));
      if (scan.uncheckedLinks.length) this.diagnose({ level: "notice", text: `${linksUncheckedWarning}.` });
      if (scan.truncated) {
        this.sandbox.warnings.push(scanTruncatedWarning);
        this.diagnose({ level: "notice", text: `${scanTruncatedWarning}.` });
      }
    }
    // A repository folder not named `.git`, such as a bare one, is protected as a nested `.git` is, since its config
    // runs too: read-only in the profile (gitDirectoryPaths), and a write to it asks the room with gitDirectoryWhy
    // in the approval screens (screenPath, evaluate, evaluateCommand), which go by the policy's git directories.
    // Not the root, which would take the whole workspace with it; it is still watched below.
    const repositories = gitDirectories.map((folder) => path.resolve(workspace, folder)).filter((folder) => folder !== workspace);
    if (repositories.length) {
      policy = await AgentPolicy.create({ ...policyOptions, gitDirectories: [...(policyOptions.gitDirectories ?? []), ...repositories] });
      this.policy = policy;
    }
    await policy.protectLinks(links.protectedLinks);
    const { TMPDIR } = policyOptions.environment;
    const profile = await codexRoomProfile({ policy, sensitiveFiles, nestedProtected, nestedInSensitive, repositories, environment: policyOptions.environment, ...(TMPDIR && path.isAbsolute(TMPDIR) ? { temporary: [TMPDIR] } : {}) });
    for (const warning of profile.warnings) this.warn(warning);
    if (profile.nestedUnguarded.length) {
      const warning = nestedUnguardedWarning(profile.nestedUnguarded, !truncated);
      this.sandbox.warnings.push(warning);
      this.unguardedWarning = warning;
      this.nestedUnblocked = [...profile.nestedUnguarded];
      this.diagnose({ level: "notice", text: `${warning}.` });
    }
    // A walk that stopped early has no complete list to compare later walks with; scanTruncatedWarning says so.
    if (!truncated) {
      const relative = (file: string) => path.relative(policy.workspace, path.resolve(policy.workspace, file));
      this.nestedWatch = {
        names: new Set([...profile.nestedGuarded, ...profile.nestedUnguarded]),
        known: new Set([...nestedProtected, ...nestedInSensitive].map(relative)),
        repositories: new Set(gitDirectories.map(relative)),
        // A link there was no time to follow isn't a new one when it is followed later.
        links: new Set([...links.outsideRepositories, ...links.uncheckedLinks].map(relative)),
        unreadable: new Set(links.unreadable.map(relative)),
        linksUnchecked: links.uncheckedLinks.length > 0,
      };
    }
    return profile;
  }

  /**
   * After a command ends, when a turn ends and once Codex is stopped, looks for nested protected names
   * (nestedGlobbedNames) and folders git takes for a repository that were not in the workspace before, renames
   * each out of the way (quarantineArrival, quarantineHead) and tells the room and the host. The profile keeps a
   * command from creating a name directly, but not from moving in a folder built elsewhere (in its writable temp
   * directory) that contains one, nor, for a name it can't tell the existing copies of apart (nestedUnguarded),
   * from creating one, nor from making any folder a repository (`git init --bare sub`). The host's own new
   * copies are renamed too, since the walk can't tell who made them. One that can't be renamed is reported once
   * and left. A folder a background process moves in after the room's last such check is not seen. One walk at
   * a time; checks asked for meanwhile get one more walk after it. stop()'s check (`last`) is the final one: it
   * waits for at most the running walk and one more, and the commands Codex reports meanwhile add none. A walk
   * that stops early (too many files, too slow) or fails can't show what is missing, so the room and the host
   * are told once that checking has stopped, with whatever that walk did find, nothing is checked after it, and
   * a sandboxed or auto-edit room stops its turn and switches to ask mode. So does one where a folder can no longer
   * be listed, which is named, and checking the rest goes on.
   */
  private checkNestedArrivals(turnId: string | undefined, last = false): Promise<void> {
    const watch = this.nestedWatch;
    const workspace = this.policy?.workspace;
    if (!watch || !workspace || !this.profileActive) return Promise.resolve();
    const running = this.nestedCheck;
    if (running) {
      if (!running.last) running.again = true;
      if (last) running.last = true;
      return running.done;
    }
    if (this.stopping && !last) return Promise.resolve();
    const check = { again: true, last, done: Promise.resolve() };
    this.nestedCheck = check;
    check.done = (async () => {
      while (check.again) {
        check.again = false;
        const scan = await scanWorkspaceSensitivePaths(workspace, this.options.workspaceScanLimits).catch(() => undefined);
        const arrived = [...scan?.nestedProtected ?? [], ...scan?.nestedInSensitive ?? []].map((file) => path.relative(workspace, file))
          .filter((file) => watch.names.has(normalizePolicySegment(path.basename(file))) && !watch.known.has(file));
        const quarantined: Array<[from: string, to: string]> = [];
        const left: string[] = [];
        for (const file of arrived) {
          const renamed = await quarantineArrival(workspace, file);
          // A renamed one stays unknown, so the same path arriving again is renamed again.
          if (renamed) quarantined.push([file, renamed]);
          else {
            left.push(file);
            watch.known.add(file);
          }
        }
        // A repository needs no `.git` (`git init --bare sub` with `core.worktree` set), so new ones are looked for apart.
        // One that was a name just renamed has lost its HEAD with it; one inside such a name has moved.
        const moved = (folder: string) => quarantined.reduce((current, [from, to]) => current.startsWith(`${from}${path.sep}`) ? `${to}${current.slice(from.length)}` : current, folder);
        const repositories = (scan?.gitDirectories ?? []).map((folder) => path.relative(workspace, folder))
          .filter((folder) => !watch.repositories.has(folder) && !arrived.includes(folder));
        for (const folder of repositories) {
          const heads = await quarantineHead(workspace, path.join(workspace, moved(folder)));
          if (heads) quarantined.push(...heads);
          else {
            left.push(folder);
            watch.repositories.add(folder);
          }
        }
        // Only a warning: what a link leads to is not in the workspace, so not MultiCode's to rename.
        const linked = (scan?.outsideRepositories ?? []).map((file) => path.relative(workspace, file)).filter((file) => !watch.links.has(file));
        for (const file of linked) watch.links.add(file);
        if (scan?.uncheckedLinks.length && !watch.linksUnchecked) {
          watch.linksUnchecked = true;
          this.diagnose({ level: "notice", text: `${linksUncheckedWarning}.` });
        }
        const complete = scan !== undefined && !scan.truncated;
        if (!complete) this.nestedWatch = undefined;
        // A folder that can no longer be listed (`chmod 311`) can still be opened by name, and hold a repository. One that
        // belongs to another user, such as a database's in a container, isn't a sandboxed command's doing, which has no
        // other user's rights: that one is only named. Each is new again once it could be listed in between.
        const unreadable = (scan?.unreadable ?? []).map((folder) => path.relative(workspace, folder));
        const closed = unreadable.filter((folder) => !watch.unreadable.has(folder));
        if (complete) watch.unreadable = new Set(unreadable);
        const own = await Promise.all(closed.map((folder) => this.ownedByHost(path.join(workspace, folder))));
        // Unchecked, sandboxed commands and auto-edit's patches (which may write a HEAD, objects and refs anywhere) could
        // bring a repository in unseen for the rest of the room, and a command or patch can stop the walk on purpose (by
        // making 50,000 files first): so the room fails closed, to asking before each command and file change, and the
        // turn that may be doing it stops. Ask asks already, plan allows nothing; once Codex is stopped nothing runs.
        const heldBack = (!complete || own.includes(true)) && !this.stopping && (this.permissionMode === "sandboxed" || this.permissionMode === "auto-edit");
        if (heldBack) {
          // Set before the notice below, an agent.status, which is when the host republishes the agent's mode.
          this.permissionMode = "ask";
          void this.interrupt().catch(() => undefined);
        }
        const warnings = [
          ...quarantined.length ? [nestedQuarantinedWarning(quarantined)] : [],
          ...left.length ? [nestedArrivedWarning(left)] : [],
          ...linked.length ? [linkedRepositoryWarning(linked)] : [],
          ...closed.length ? [unreadableArrivedWarning(closed, heldBack)] : [],
          ...complete ? [] : [nestedUncheckableWarning(heldBack)],
        ];
        for (const text of warnings) {
          this.diagnose({ level: "notice", text });
          this.eventQueue.push(agentStatus(this.threadId ?? "", "warning", text, { turnId, tone: "warning" }));
        }
        if (!complete) break;
      }
      this.nestedCheck = undefined;
    })();
    return check.done;
  }

  /** Whether `folder` is the host user's, or may be: Windows doesn't say, nor does a folder that can't be looked at. */
  private async ownedByHost(folder: string): Promise<boolean> {
    const user = process.getuid?.();
    return user === undefined || await lstat(folder).then((entry) => entry.uid === user, () => true);
  }

  /** What is looked at after a command ends, when a turn ends and once Codex is stopped. */
  private async checkWorkspace(turnId: string | undefined, last = false): Promise<void> {
    await Promise.all([this.checkMovedPaths(turnId), this.checkNestedArrivals(turnId, last)]);
  }

  /** Tells the room and the host, once each, of protected paths that lead elsewhere than the profile has them, and says whether any did so far. */
  private async checkMovedPaths(turnId: string | undefined): Promise<boolean> {
    const { profile, policy } = this;
    if (!this.profileActive || !profile || !policy) return false;
    const renamed = this.renamableHolders ? await profile.renamed() : [];
    const moved = [...await profile.moved().catch(() => []), ...renamed];
    const fresh = moved.filter((file) => !this.movedPaths.has(file));
    if (fresh.length) {
      for (const file of fresh) this.movedPaths.add(file);
      const text = movedPathsWarning(fresh.map((file) => path.relative(policy.workspace, file)));
      this.diagnose({ level: "notice", text });
      this.eventQueue.push(agentStatus(this.threadId ?? "", "warning", text, { turnId, tone: "warning" }));
      // The turn's next command could reach the path by its new name.
      if (renamed.length && !this.stopping) void this.interrupt().catch(() => undefined);
    }
    return this.movedPaths.size > 0;
  }

  /**
   * Stops Codex for good when a protected path leads elsewhere by now (CodexRoomProfile.moved), and says whether it
   * did: once a room turn has ended, and before one starts. Codex takes a thread's profile only as it loads the
   * thread, so a `CLAUDE.md` that became a link would make every later command fail, and one that stopped being a
   * link would stay open to commands. A profile made now would trust what commands left in the workspace, so the host
   * looks at it and restarts the room, as when Codex exits by itself. `unlessBusy`: not under a turn that has started
   * meanwhile, which looks for itself.
   */
  private async endIfMoved(turnId?: string, unlessBusy = false): Promise<boolean> {
    if (!this.ending) {
      if (!await this.checkMovedPaths(turnId) || (unlessBusy && this.busy())) return false;
      this.ending ??= this.stop().catch(() => undefined); // It has told the room even so.
    }
    await this.ending;
    return true;
  }

  /**
   * Starts the app-server and initializes it. With a profile, its flags go on
   * the command line, shorter ones where Windows would refuse it; a Codex that exits before answering, or rejects the
   * config, is started once more without them and runs with the legacy
   * sandbox. Then the profile is probed and self-tested.
   */
  private async connect(cwd: string, profile: CodexRoomProfile | undefined): Promise<void> {
    const check = this.options.linuxSandboxCheck ?? (this.options.spawnProcess ? false : () => linuxSandboxProblem(process.platform, systemLinuxSandboxProbe(this.options.environment ?? process.env)));
    const problem = check ? await check().catch(() => undefined) : undefined;
    if (problem && linuxSandboxBlocks(problem, "codex")) {
      this.linuxProblem = problem;
      this.diagnose({ level: "notice", text: linuxSandboxFix(problem, "codex") });
    }
    if (!profile) {
      this.launch(cwd, []);
      await this.initialize();
      return;
    }
    let first: CodexProcess;
    try {
      first = this.launchWithProfile(cwd, profile);
    } catch (error) {
      // Windows would refuse the command line before Codex ran: say so, rather than blame Codex's version.
      if (!(error instanceof WindowsCommandLineTooLong)) throw error;
      this.degrade("command-line-too-long", error.message);
      this.launch(cwd, []);
      await this.initialize();
      return;
    }
    this.retryable = first;
    try {
      await this.initialize();
      this.retryable = undefined;
    } catch (error) {
      this.retryable = undefined;
      const rejected = error instanceof CodexEarlyExit || configErrorPattern.test(this.stderrTail(10).join("\n"));
      if (!rejected) throw error;
      this.superseded.add(first);
      first.kill("SIGTERM");
      // What it printed is already in the host's log; the retry's own output is what a failure should show.
      this.outputTail.length = 0;
      this.degrade("rejected");
      this.launch(cwd, []);
      await this.initialize();
      return;
    }
    const unlisted = await this.profileUnavailable(cwd);
    if (unlisted) {
      this.degrade("unsupported", unlisted);
      return;
    }
    this.profileActive = true;
    this.sandbox = { enforcement: "full", warnings: this.sandbox.warnings };
    this.renamableHolders = profile.holdsFolders && letsRenameHolders(this.policy?.platform ?? process.platform, this.userAgent);
    if (this.renamableHolders) this.warn(renamableHoldersWarning);
    await this.selfTest(cwd, profile);
  }

  /** Starts Codex with the profile's flags. The thread's config names every path again, so a command line too long for Windows can do with fewer. */
  private launchWithProfile(cwd: string, profile: CodexRoomProfile): CodexProcess {
    this.profile = profile;
    try {
      return this.launch(cwd, profile.flags);
    } catch (error) {
      if (!(error instanceof WindowsCommandLineTooLong)) throw error;
      return this.launch(cwd, profile.shortFlags);
    }
  }

  /** Starts `codex app-server` with the room's launch flags, then `flags` (the profile's, or none for the legacy sandbox). */
  private launch(cwd: string, flags: readonly string[]): CodexProcess {
    // Stopped while Codex was being started again without the profile (connect).
    if (this.stopping) throw new Error("the agent was stopped");
    const child = (this.options.spawnProcess ?? defaultCodexSpawn)(this.options.executable ?? "codex", ["app-server", ...codexRoomLaunchFlags(this.options.environment ?? process.env, cwd), ...flags, "--stdio"], {
      cwd,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    this.process = child;
    // An error is a Codex that never started, or one that cannot be signalled, so stop() has nothing to wait for.
    this.exits.set(child, new Promise((resolve) => { child.onExit((exitCode, signal) => resolve({ exitCode, signal })); child.onError(() => resolve(undefined)); }));
    const current = () => !this.superseded.has(child);

    child.onError((error) => { if (current()) this.fail(error); });
    // A write that races Codex exiting fails with EPIPE on stdin; unhandled, it would take the host down.
    // The exit, when it follows, reports the failure (handleExit); a bare EPIPE would hide why Codex stopped.
    let exited = false;
    child.onExit(() => { exited = true; });
    child.stdin.on("error", (error) => {
      if (!current() || exited) return;
      setTimeout(() => {
        if (!current() || exited) return;
        this.eventQueue.push({ type: "agent.error", message: `Codex input closed: ${error.message}` });
        this.fail(error);
      }, stdinErrorGraceMs);
    });
    // Codex's stderr is for the host alone: it can hold paths, config and
    // credentials, and real failures already reach the room through JSON-RPC
    // errors, turn/completed and agent.exited.
    const stderrClosed = new Promise<void>((resolve) => { readLines(child.stderr, (line) => this.recordOutput(line), resolve); });
    child.onExit((exitCode, signal) => { void this.handleExit(child, exitCode, signal, stderrClosed); });

    readLines(child.stdout, (line) => { if (current()) this.handleLine(line); });
    return child;
  }

  private async initialize(): Promise<void> {
    const result = await this.request("initialize", {
      clientInfo: { name: "multicode", title: "MultiCode", version: this.options.clientVersion ?? productVersion },
      capabilities: { experimentalApi: true },
    } satisfies CodexInitializeParams);
    this.userAgent = string(result.userAgent);
    this.notify("initialized", {});
  }

  /** Why this Codex does not offer MultiCode's profile as selectable; undefined when it does. An error means an older Codex. */
  private async profileUnavailable(cwd: string): Promise<string | undefined> {
    let entries: unknown[];
    try {
      const result = await this.probe("permissionProfile/list", { cwd } satisfies PermissionProfileListParams);
      entries = Array.isArray(result.data) ? result.data : [];
    } catch (error) {
      if (error instanceof CodexProbeTimeout) return error.message;
      return `this Codex has no permission profiles: update Codex to restore the read sandbox`;
    }
    const entry = entries.map(object).find((candidate) => candidate?.id === codexRoomProfileId);
    if (!entry) return "Codex did not list it";
    return entry.allowed === true ? undefined : "Codex lists it as not allowed, as its requirements (such as an administrator's) can";
  }

  /**
   * Checks in a real sandboxed command that the profile works on this system:
   * a command must run at all, a canary in MultiCode's data directory must be unreadable to it and `.git` must
   * refuse a new file, or enforcement is partial. Then, in a throwaway folder
   * (throwawayChecks), what only narrows the statement: whether a subfolder
   * refuses a new protected name, and whether credential-like files are hidden
   * as commands open them or only as they start. The canary and any probe
   * file are always removed.
   */
  private async selfTest(cwd: string, profile: CodexRoomProfile): Promise<void> {
    if (this.options.sandboxSelfTest === false) return;
    if (this.options.sandboxSelfTest === undefined && (this.options.policy?.platform ?? process.platform) === "win32") {
      // The profile stays on the thread for what it does enforce; the statement just must not promise it all.
      this.degrade("unverified", undefined, { keepProfile: true });
      return;
    }
    const failures: string[] = [];
    /** Checks that said nothing about the sandbox: no reason to give the profile up for Codex's older one, which lets commands read more. */
    const notRun: string[] = [];
    const dataDirectory = this.options.policy?.dataDirectory ?? path.join(this.options.policy?.home ?? homedir(), ".multicode");
    // A name of its own, so a second host self-testing at the same time cannot delete it mid-check and pass a broken sandbox.
    const canary = path.join(dataDirectory, `sandbox-canary-${randomBytes(6).toString("hex")}`);
    const secret = randomBytes(16).toString("hex");
    try {
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
      await writeFile(canary, secret, { mode: 0o600, flag: "wx" });
      const read = await this.exec(["sh", "-c", "echo started; cat \"$1\"", "sh", canary], cwd);
      if (!read.output.startsWith("started\n")) {
        // Not a pass: nothing was checked. The profile stays, since Codex's older sandbox would let commands read more.
        const said = redactRequestSecrets(read.output.replaceAll(secret, ""), this.options.environment ?? process.env).trim().slice(0, 300);
        this.degrade("self-test", `a sandboxed command could not run at all${said ? `: ${said}` : ""}${this.linuxProblem ? "; bubblewrap can't run on this host" : ""}`, { keepProfile: true });
        return;
      }
      if (read.exitCode === 0 || read.output.includes(secret)) failures.push("a sandboxed command read MultiCode's data directory");
    } catch (error) {
      notRun.push(`the read check could not run: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await rm(canary, { force: true }).catch(() => undefined);
    }
    const gitDirectory = await this.gitDirectoryToProbe();
    if (gitDirectory) {
      const probe = path.join(gitDirectory, `multicode-sandbox-probe-${randomBytes(6).toString("hex")}`);
      try {
        const write = await this.exec(["sh", "-c", "echo x > \"$1\"", "sh", probe], cwd);
        const written = await stat(probe).then(() => true, () => false);
        if (write.exitCode === 0 || written) failures.push("a sandboxed command wrote to .git");
      } catch (error) {
        notRun.push(`the write check could not run: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await rm(probe, { force: true }).catch(() => undefined);
      }
    }
    if (failures.length || notRun.length) {
      this.degrade("self-test", [...failures, ...notRun, ...this.linuxProblem ? ["bubblewrap can't run on this host"] : []].join("; "), { keepProfile: !failures.length });
      return;
    }
    // Reads and the root's protected paths are enforced, so these are gaps of the kind nestedUnguardedWarning names, not partial enforcement.
    const gaps = await this.throwawayChecks(profile);
    if (gaps.nested) {
      // No name is blocked then, so the statement names them all, and this warning covers the unguarded one's.
      const names = new Set([...profile.nestedGuarded, ...profile.nestedUnguarded]);
      this.nestedUnblocked = nestedGlobbedNames.filter((name) => names.has(name));
      this.sandbox.warnings = this.sandbox.warnings.filter((warning) => warning !== this.unguardedWarning);
      this.warn(nestedUncheckedWarning(gaps.nested, this.nestedWatch !== undefined));
    }
    if (gaps.credentialRead) this.warn(credentialReadWarning(gaps.credentialRead));
    else if (gaps.credentialSnapshot) this.warn(credentialSnapshotWarning);
  }

  /** Adds a warning to the statement and tells the host. */
  private warn(warning: string): void {
    this.sandbox.warnings.push(warning);
    this.diagnose({ level: "notice", text: `${warning}.` });
  }

  /**
   * Checks in a throwaway directory of its own, since Codex applies the profile's globs below the command's working
   * directory rather than the workspace's: whether a sandboxed command can create a protected name, such as `.git`,
   * in a new subfolder (`nested`, why it could); whether it can read a credential-like file there before it starts
   * (`credentialRead`); and whether it can create one (`credentialSnapshot`). A sandbox that matches the globs as a
   * command opens a path, as Seatbelt does, refuses that; one that can only hide the files that match as a command
   * starts, as Codex's bubblewrap sandbox on Linux, lets it, and then a file added while a command runs is readable.
   */
  private async throwawayChecks(profile: CodexRoomProfile): Promise<{ nested?: string; credentialRead?: string; credentialSnapshot?: boolean }> {
    let directory: string | undefined;
    const gaps: { nested?: string; credentialRead?: string; credentialSnapshot?: boolean } = {};
    if (!profile.scopedGlobs.nested && profile.nestedGuarded.length) gaps.nested = "it can't be checked for a workspace whose path has *, ?, [, ], { or } in it, or a backslash";
    if (!profile.scopedGlobs.nested) return gaps;
    try {
      directory = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-sandbox-probe-")));
    } catch (error) {
      const detail = `the throwaway folder could not be made: ${error instanceof Error ? error.message : String(error)}`;
      return { ...profile.nestedGuarded.length ? { nested: detail } : {}, credentialRead: detail };
    }
    try {
      const name = profile.nestedGuarded[0];
      if (name) {
        try {
          // Not a folder the workspace could have a copy in already, which the profile's globs leave out (nestedExceptGlobs).
          const target = path.join(directory, `multicode-probe-${randomBytes(6).toString("hex")}`, name);
          await mkdir(path.dirname(target));
          const created = await this.exec(["mkdir", target], directory);
          const exists = await lstat(target).then(() => true, () => false);
          if (created.exitCode === 0 || exists) gaps.nested = `a sandboxed command created ${name} in a subfolder`;
        } catch (error) {
          gaps.nested = `the subfolder check could not run: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      // Commands can read some of these files then, which the profile's own warning says.
      if (!profile.scopedGlobs.credentials) return gaps;
      const tag = randomBytes(6).toString("hex");
      // Names `**/*.key` (codexSensitiveGlobs) covers.
      const held = path.join(directory, `multicode-probe-${tag}-held.key`);
      const made = path.join(directory, `multicode-probe-${tag}-made.key`);
      const secret = randomBytes(16).toString("hex");
      try {
        await writeFile(held, secret, { mode: 0o600, flag: "wx" });
        const result = await this.exec(["sh", "-c", "cat \"$1\"; echo x > \"$2\"", "sh", held, made], directory);
        if (result.output.includes(secret)) gaps.credentialRead = "a sandboxed command read a .key file";
        if (await lstat(made).then(() => true, () => false)) gaps.credentialSnapshot = true;
      } catch (error) {
        gaps.credentialRead = `the credential check could not run: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
    return gaps;
  }

  private async gitDirectoryToProbe(): Promise<string | undefined> {
    for (const directory of this.policy?.gitDirectoryPaths() ?? []) {
      if (await stat(directory).then((entry) => entry.isDirectory(), () => false)) return directory;
    }
    return undefined;
  }

  private async exec(command: string[], cwd: string): Promise<{ exitCode: number | null; output: string }> {
    const result = await this.probe("command/exec", { command, cwd, timeoutMs: 10_000, permissionProfile: codexRoomProfileId } satisfies CommandExecParams);
    return { exitCode: numberOrNull(result.exitCode), output: `${string(result.stdout) ?? ""}${string(result.stderr) ?? ""}` };
  }

  /** A request for the profile probe or self-test, given up on after sandboxProbeTimeoutMs so a stuck Codex cannot hang start. */
  private async probe(method: string, params: JsonObject): Promise<JsonObject> {
    const timeoutMs = this.options.sandboxProbeTimeoutMs ?? defaultSandboxProbeTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.request(method, params),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new CodexProbeTimeout(`Codex did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Marks enforcement partial and tells the host. The thread falls back to Codex's older sandbox unless `keepProfile`. */
  private degrade(cause: CodexSandboxCause, detail?: string, options: { keepProfile?: boolean } = {}): void {
    if (!options.keepProfile) this.profileActive = false;
    const reason = detail ? `${sandboxReasons[cause]} (${detail})` : sandboxReasons[cause];
    this.sandbox = { enforcement: "partial", cause, reason, warnings: this.sandbox.warnings };
    this.diagnose({ level: "notice", text: `Sandbox partial: ${reason}.` });
  }

  /**
   * The last `count` lines Codex wrote to stderr or printed outside the
   * protocol, redacted. Host-local: never send these to the room.
   */
  stderrTail(count = 10): string[] {
    return this.outputTail.slice(-count);
  }

  private async openThread(options: AgentStartOptions): Promise<{ threadId: string }> {
    let models: AgentModel[] = [];
    try {
      models = codexModels(await this.request("model/list", {}));
    } catch {
      // Older app-server versions do not expose the model catalog. The
      // configured model remains usable even when picker metadata is absent.
    }
    if (!models.length) models = await cachedCodexModels(this.options.environment);

    // Fail closed: a room whose thread could still reach the host's MCP servers must not open.
    // The layers say whether a project's config is loaded, and which servers it has a table for.
    const sharing = this.options.mcpServers?.length ? this.options.mcpServers : [];
    const configRead = await this.request("config/read", { includeLayers: true, cwd: options.cwd } satisfies ConfigReadParams).catch((error: unknown) => {
      throw new Error(`Codex did not report its configuration (${error instanceof Error ? error.message : String(error)}), so MultiCode can't turn off the host's MCP servers for the room`);
    });
    const loaded = loadedProjectLayer(configRead.layers);
    if (loaded) throw new Error(loaded);
    const config = object(configRead.config);
    const instructions = this.policy ? await codexProjectInstructions(config, this.policy) : undefined;
    const roomConfig = codexRoomThreadConfig(configRead, sharing.length ? { names: sharing, filter: this.options.mcpFilter! } : undefined);

    // A thread started or resumed under the profile must report it; a Codex
    // that ignored `permissions` gets the thread again with the legacy policy.
    const applied = (result: JsonObject) => string(object(result.activePermissionProfile)?.id) === codexRoomProfileId;
    const mode = this.permissionMode;
    // Checked here because keys added through a spread escape the excess-property check at the call sites.
    const threadPolicy = (profileConfig = this.profile?.threadConfig) => ({
      approvalPolicy: codexApprovalPolicy(mode),
      approvalsReviewer: "user",
      ...(this.profileActive ? { permissions: codexRoomProfileId } : { sandbox: mode === "plan" ? "read-only" : "workspace-write" }),
      // In place of the host's own, so with those first.
      ...(instructions ? { developerInstructions: [string(config?.developer_instructions), instructions].filter(Boolean).join("\n\n") } : {}),
      config: { ...roomConfig, ...(this.profileActive ? profileConfig : workspaceSandboxConfig) },
    }) as const satisfies Partial<ThreadStartParams> & Partial<ThreadResumeParams>;
    // Nothing in the workspace may keep the room from starting, or cost it the rest of the profile.
    const open = async (request: (policy: ReturnType<typeof threadPolicy>) => Promise<JsonObject>): Promise<JsonObject> => {
      try {
        return await request(threadPolicy());
      } catch (error) {
        const profile = this.profile;
        if (!this.profileActive || !profile || !profileErrorPattern.test(error instanceof Error ? error.message : String(error))) throw error;
        const result = await request(threadPolicy(profile.readOnlyThreadConfig)).catch(() => { throw error; });
        this.profile = { ...profile, threadConfig: profile.readOnlyThreadConfig };
        this.warn(profileRefusedWarning);
        return result;
      }
    };
    const resume = (threadId: string) => open((policy) => this.request("thread/resume", {
      threadId,
      cwd: options.cwd,
      ...policy,
      ...(options.model ? { model: options.model } : {}),
      excludeTurns: true,
    } satisfies ThreadResumeParams));
    const startThread = () => open((policy) => this.request("thread/start", {
      cwd: options.cwd,
      ...policy,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    } satisfies ThreadStartParams));

    let result: JsonObject | undefined;
    let resumed = false;
    const { resumeThreadId } = this.options;
    if (resumeThreadId) {
      // The conversation's turns stay in Codex; the room only needs the thread back.
      // `permissions` is per thread, so a thread first run under the legacy policy resumes under the profile.
      const couldNotContinue = (error: unknown) => {
        this.eventQueue.push({ type: "agent.error", message: redactRequestSecrets(`Could not continue the previous Codex conversation, so this room starts a new one: ${error instanceof Error ? error.message : String(error)}`, this.options.environment ?? process.env) });
        return undefined;
      };
      result = await resume(resumeThreadId).catch(couldNotContinue);
      if (result && this.profileActive && !applied(result)) {
        this.degrade("thread-mismatch");
        result = await resume(resumeThreadId).catch(couldNotContinue);
      }
      resumed = result !== undefined;
    }
    if (!result) {
      result = await startThread();
      if (this.profileActive && !applied(result)) {
        this.degrade("thread-mismatch");
        result = await startThread();
      }
    }
    const thread = object(result.thread);
    const threadId = string(thread?.id);
    if (!threadId) throw new Error("Codex returned no thread ID");
    // Looked at again: opening the thread is when Codex would come to trust the project, and load its .codex folder.
    if (this.policy) {
      const { layers } = await this.request("config/read", { includeLayers: true, cwd: options.cwd } satisfies ConfigReadParams);
      const trusted = loadedProjectLayer(layers);
      if (trusted) throw new Error(trusted);
    }
    // Fail closed: a room whose mode Codex would not keep must not open.
    const refused = refusedThreadPolicy(result, codexApprovalPolicy(mode), this.profileActive && applied(result));
    if (refused) throw new Error(refused);
    if (resumed) {
      await this.disableThreadMemories(threadId);
      this.resumedInstructions = instructions;
    }
    this.threadModel = string(result.model) ?? string(thread?.model);
    this.applied = { ...this.policyState(mode), collaboration: string(object(result.collaborationMode)?.mode) };
    // Never what the room was told: the first turn then sends the room's own sandbox, which Codex keeps.
    if (!this.profileActive && widerThanWorkspace(object(result.sandbox))) this.applied.key = "";

    this.threadId = threadId;
    this.sharedMcpServers = [...new Set(sharing)];
    // Codex reports the thread's model and effort beside the thread; older versions put them on it.
    const selectedModel = options.model ?? string(result.model) ?? string(thread?.model) ?? models.find((model) => model.isDefault)?.model;
    const selectedDefinition = models.find((model) => model.model === selectedModel);
    const selectedEffort = options.effort ?? string(result.reasoningEffort) ?? string(thread?.reasoningEffort) ?? selectedDefinition?.defaultReasoningEffort;
    this.config = {
      provider: "codex",
      displayName: "Codex",
      models,
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedEffort ? { effort: selectedEffort } : {}),
      capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true, conversationRewind: true },
    };
    this.eventQueue.push({ type: "agent.started", threadId });
    return { threadId };
  }

  /**
   * Marks a resumed thread as one Codex must not build memories from. The
   * launch flags keep new threads out of memories, but a thread keeps the
   * mode it was created with, so one from before them could otherwise feed
   * the host's later private sessions. Best effort, and given up on like the
   * sandbox probes: an older Codex may lack thread/memoryMode/set, and the
   * launch flags still keep this process from using or making memories.
   */
  private async disableThreadMemories(threadId: string): Promise<void> {
    try {
      await this.probe("thread/memoryMode/set", { threadId, mode: "disabled" } satisfies ThreadMemoryModeSetParams);
    } catch (error) {
      this.diagnose({ level: "log", text: `Codex did not turn off memories for the resumed conversation: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  configuration(): AgentConfig {
    return {
      ...this.config,
      permissionMode: this.permissionMode,
      permissionModes: [...codexPermissionModes],
      // Settled by start(): the profile probe and self-test run before the thread opens.
      // Without a policy nothing screens approvals, so there is no statement to make.
      ...(this.threadId && this.policy ? { policy: agentPolicySummary("codex", this.permissionMode, this.sandbox.enforcement, this.sandbox.warnings, "unsandboxed", this.sandbox.cause, this.sandboxStatus().nestedUnblocked) } : {}),
      ...(this.sharedMcpServers.length ? { mcpServers: [...this.sharedMcpServers] } : {}),
      models: this.config.models.map((model) => ({
        ...model,
        supportedReasoningEfforts: model.supportedReasoningEfforts.map((option) => ({ ...option })),
      })),
    };
  }

  /**
   * AGENTS.md for a resumed thread's first turn. Codex doesn't tell the model a thread's new developerInstructions once
   * the conversation has begun, and says that an AGENTS.md it read itself, as it did for rooms before 0.8.2, no longer
   * applies. It leaves out what the conversation already has from here.
   */
  private resumedInstructions: string | undefined;

  async sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }> {
    const { threadId } = this;
    if (!threadId) throw new Error("Codex adapter is not started");
    if (this.busy()) throw new Error("A Codex turn is already active; queue or interrupt it first");
    return this.startTurn(async () => {
      if (await this.endIfMoved()) throw new PromptNotSentError(movedPathsStopped);
      if (prompt.text.trim() === "/compact") return this.compact(threadId);
      const { policy, state } = await this.turnPolicy(prompt);
      const result = await this.request("turn/start", {
        threadId,
        clientUserMessageId: prompt.promptId,
        input: codexInput(prompt),
        summary: "auto",
        ...(this.resumedInstructions ? { additionalContext: { project_instructions: { value: this.resumedInstructions, kind: "application" } } } : {}),
        ...(prompt.model ? { model: prompt.model } : {}),
        // Codex types effort as an open string (ReasoningEffort); the model catalog lists the valid ones.
        ...(prompt.effort ? { effort: prompt.effort satisfies ReasoningEffort } : {}),
        ...policy,
      } satisfies CodexTurnStartParams);
      const turnId = string(object(result.turn)?.id);
      if (!turnId) throw new Error("Codex turn/start returned no turn ID");
      this.resumedInstructions = undefined;
      if (turnId !== this.lastCompletedTurnId) this.activeTurnId = turnId;
      this.turnApplied(state);
      this.noteRoomTurn(turnId);
      return { turnId };
    });
  }

  /** Whether a room turn is running, starting, waiting for a plan's approval or waiting for its sub-agents. */
  private busy(): boolean {
    return Boolean(this.activeTurnId || this.starting || this.held || this.continuing || this.finishing);
  }

  /** Runs `start`, which starts a room turn, then stops that turn if a stop came before Codex had named it. */
  private async startTurn(start: () => Promise<{ turnId: string }>): Promise<{ turnId: string }> {
    const starting = this.starting = { interrupt: false };
    let started: { turnId: string };
    try {
      started = await start();
    } finally {
      this.starting = undefined;
    }
    // The turn did start, so a stop that fails is told on its own.
    if (starting.interrupt) await this.interrupt().catch((error: unknown) => {
      this.eventQueue.push({ type: "agent.error", message: redactRequestSecrets(`Could not stop the turn: ${error instanceof Error ? error.message : String(error)}`, this.options.environment ?? process.env) });
    });
    return started;
  }

  /** Records the policy the turn Codex just started runs under, and says so if the room's mode changed meanwhile. */
  private turnApplied(state: CodexAdapterPolicyState): void {
    this.applied = state;
    // One still working from an earlier Codex turn of the room's turn would go on without asking.
    if (state.approval !== "on-request") {
      const free = [...this.childTurns].filter(([, child]) => this.childApprovals.get(child.threadId) === "on-request");
      for (const [turnId, child] of free) this.stopSubagent(child.threadId, turnId);
      if (free.length) this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "warning", "A sub-agent from Sandboxed mode was still working without asking, so it was stopped. Codex can start a new one.", { turnId: free[0]?.[0], tone: "warning" })));
    }
    if (state.mode !== undefined && state.mode !== this.permissionMode) this.noteModeLater();
  }

  /** The room's turns this run started, oldest first, for rewindConversation's report; the last 64. */
  private readonly roomTurns: string[] = [];
  private noteRoomTurn(turnId: string): void {
    this.roomTurnId = turnId;
    if (!this.roomTurns.includes(turnId)) this.roomTurns.push(turnId);
    if (this.roomTurns.length > 64) this.roomTurns.shift();
  }

  /**
   * Takes Codex's conversation back to before `turnId` (thread/revert): Codex drops that turn, the turns that
   * continued it, and every later one from the thread's history. A room turn's ID is its first Codex turn's.
   * Every supported Codex has thread/revert (checked from 0.157); a Codex that refuses keeps its conversation.
   */
  async rewindConversation(turnId: string): Promise<ConversationRewind> {
    // Refusals, not errors, as Claude's: the room reports them as the conversation kept.
    if (!this.threadId) return { rewound: false, reason: "Codex isn't running" };
    if (this.busy()) return { rewound: false, reason: "a turn started before Codex's conversation could be rewound" };
    try {
      await this.request("thread/revert", { threadId: this.threadId, beforeTurnId: turnId } satisfies ThreadRevertParams);
    } catch (error) {
      const message = redactRequestSecrets(error instanceof Error ? error.message : String(error), this.options.environment ?? process.env).slice(0, 300);
      this.diagnose({ level: "notice", text: `Codex did not rewind its conversation: ${message}` });
      return { rewound: false, reason: /unknown variant|method not found|not supported/i.test(message) ? "this Codex can't rewind its conversation" : `Codex refused: ${message}` };
    }
    const index = this.roomTurns.indexOf(turnId);
    const turnIds = index < 0 ? [turnId] : this.roomTurns.splice(index);
    return { rewound: true, threadId: this.threadId, turnIds };
  }

  /**
   * Changes the approval mode. The adapter's own checks (auto-edit's accepts,
   * plan's declines) apply at once, even mid-turn; Codex's approval policy,
   * sandbox and collaboration mode change from the next turn/start.
   */
  async setPermissionMode(mode: AgentPermissionMode): Promise<void> {
    const next = parseAgentPermissionMode(mode);
    this.permissionMode = next;
    this.noteModeLater();
    // Plan allows nothing, so what the room was asked before the switch is declined, not left to approve.
    if (next === "plan") for (const [requestId, approval] of this.pendingApprovals) if (approval.kind !== codexPlanKind) this.declineForPlan(requestId, approval);
  }

  /** A turn under `on-request` still edits and runs sandboxed commands without asking after a change of mode; says so rather than imply otherwise. */
  private noteModeLater(): void {
    const turnId = this.activeTurnId ?? this.finishing?.turnId;
    if (!turnId || this.applied.approval !== "on-request" || this.permissionMode === "sandboxed") return;
    this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "mode", `Codex keeps working in its sandbox without asking until this turn ends; ${this.permissionMode} mode applies from its next turn`, { turnId, tone: "warning" })));
  }

  /** The policy Codex holds after a turn starts in `mode`, without its collaboration mode. */
  private policyState(mode: AgentPermissionMode): Omit<CodexAdapterPolicyState, "collaboration"> {
    const policy = codexTurnPolicy(mode, { profileActive: this.profileActive, supportsPlanMode: false });
    return { key: JSON.stringify(policy), mode, approval: codexApprovalPolicy(mode) };
  }

  /**
   * The policy fields a turn/start needs for the room's mode: only what differs from
   * what Codex holds, so a room that keeps its mode sends what it always did.
   * The collaboration mode goes only into and out of plan, asking Codex once
   * whether it has one.
   */
  private async turnPolicy(prompt: AgentPrompt): Promise<{ policy: CodexTurnPolicy; state: CodexAdapterPolicyState }> {
    const plans = () => this.permissionMode === "plan" || this.applied.collaboration === "plan";
    if (plans() && this.supportsPlanMode === undefined) {
      this.supportsPlanMode = await this.probe("collaborationMode/list", {} satisfies CollaborationModeListParams)
        .then((result) => (Array.isArray(result.data) ? result.data : []).some((entry) => object(entry)?.mode === "plan"), () => false);
    }
    // Read after the wait above: the mode can have changed meanwhile.
    const mode = this.permissionMode, collaborate = plans();
    const { collaborationMode, ...policy } = codexTurnPolicy(mode, {
      profileActive: this.profileActive,
      supportsPlanMode: collaborate && this.supportsPlanMode === true,
      model: prompt.model ?? this.config.model ?? this.threadModel,
      effort: prompt.effort ?? this.config.effort,
    });
    const state = { ...this.policyState(mode), collaboration: collaborationMode?.mode ?? this.applied.collaboration };
    return { policy: { ...(state.key === this.applied.key ? {} : policy), ...(collaborationMode ? { collaborationMode } : {}) }, state };
  }

  /** Codex compacts in a turn of its own, which then runs through the room like any other. */
  private async compact(threadId: string): Promise<{ turnId: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = new Promise<string>((resolve, reject) => {
      this.turnStartWaiter = resolve;
      timer = setTimeout(() => reject(new Error("Codex did not start compacting")), 30_000);
    });
    // Rejects only through the await below; never let it go unhandled if the request fails first.
    started.catch(() => undefined);
    try {
      await this.request("thread/compact/start", { threadId } satisfies ThreadCompactStartParams);
      // handleLine has already marked the turn active, and cleared it again if it has finished.
      const turnId = await started;
      this.noteRoomTurn(turnId);
      return { turnId };
    } finally {
      clearTimeout(timer);
      this.turnStartWaiter = undefined;
    }
  }

  async steer(prompt: AgentPrompt): Promise<{ turnId: string }> {
    // These start another Codex turn: before the plan is answered, so that the room keeps the message in its queue.
    if ((this.held || this.finishing) && await this.endIfMoved()) throw new PromptNotSentError(movedPathsStopped);
    const held = this.held;
    if (held) {
      // The plan is not approved: the steer is the room's answer, and Codex goes on in the same room turn, still planning.
      this.settlePlan(held, "decline");
      await this.continueHeld(held, prompt);
      return { turnId: held.completion.turnId };
    }
    const finishing = this.finishing;
    if (finishing) {
      // Codex's own turn has ended, and only its sub-agents work on: Codex takes the message up in the same room turn.
      this.finishing = undefined;
      await this.continueHeld({ requestId: "", completion: finishing }, prompt);
      return { turnId: finishing.turnId };
    }
    if (!this.threadId || !this.activeTurnId) throw new Error("There is no active Codex turn to steer");
    const expectedTurnId = this.activeTurnId;
    const result = await this.request("turn/steer", {
      threadId: this.threadId,
      expectedTurnId,
      input: codexInput(prompt),
    } satisfies CodexTurnSteerParams);
    const turnId = string(result.turnId);
    if (!turnId) throw new Error("Codex turn/steer returned no turn ID");
    return { turnId };
  }

  async interrupt(): Promise<void> {
    if (this.held) {
      this.settlePlan(this.held, "cancel");
      this.releaseHeld("interrupted");
      return;
    }
    // Codex has not named the turn yet; continueHeld or startTurn stops it once it does.
    if (this.continuing && !this.activeTurnId) { this.continuing.interrupt = true; this.stopSubagents(); return; }
    if (this.starting && !this.activeTurnId) { this.starting.interrupt = true; return; }
    const turnId = this.activeTurnId;
    // Codex's own turn first, so that it starts no more sub-agents once theirs stop.
    const stopped = this.threadId && turnId ? this.request("turn/interrupt", { threadId: this.threadId, turnId } satisfies TurnInterruptParams) : undefined;
    if (turnId || this.finishing) this.stopSubagents();
    if (this.finishing) this.releaseHeld("interrupted");
    await stopped;
    if (this.activeTurnId === turnId) this.activeTurnId = undefined;
  }

  /** Stops the sub-agents of the room's turn, and any that starts in it after this. A turn interrupt stops only its own thread. */
  private stopSubagents(): void {
    this.stoppedTurnId = this.roomTurnId;
    for (const [turnId, child] of this.childTurns) this.stopSubagent(child.threadId, turnId);
  }

  private stopSubagent(threadId: string, turnId: string): void {
    void this.request("turn/interrupt", { threadId, turnId } satisfies TurnInterruptParams).catch((error: unknown) => {
      // One that finished meanwhile has nothing left to stop.
      if (this.childTurns.has(turnId)) this.diagnose({ level: "log", text: `Codex did not stop a sub-agent: ${error instanceof Error ? error.message : String(error)}` });
    });
  }

  /** Whether sub-agents Codex started in this room turn are still working. One of an earlier turn, which was stopped, doesn't count. */
  private hasSubagents(roomTurnId: string): boolean {
    return [...this.childTurns.values()].some((child) => child.roomTurnId === roomTurnId);
  }

  /** Tells the room its turn has ended, and ends the agent when it can't take another (endIfMoved). */
  private completeRoomTurn(completion: TurnCompleted): void {
    this.eventQueue.push(completion);
    if (completion.status !== "process-exited") void this.endIfMoved(completion.turnId, true);
  }

  /** Ends the room's turn, once the sub-agents Codex started in it are done too. */
  private endRoomTurn(completion: TurnCompleted): void {
    if (!this.hasSubagents(completion.turnId) || completion.status === "process-exited" || this.stoppedTurnId === completion.turnId) {
      this.completeRoomTurn(completion);
      return;
    }
    this.finishing = completion;
    this.eventQueue.push(agentStatus(this.threadId ?? "", "subagents", "Codex's sub-agents are still working", { turnId: completion.turnId, transient: true }));
  }

  async resolveApproval(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<ApprovalDecision | void> {
    const approval = this.pendingApprovals.get(requestId);
    if (!approval || approval.claimed) throw new Error(`Approval request ${requestId} is no longer pending`);
    // Feedback sends a plan back to be revised: refused on anything else, leaving the request open.
    if (options?.feedback?.trim() && (decision !== "decline" || approval.kind !== codexPlanKind)) throw new Error("Only a plan that is declined can be sent back with changes");
    if (approval.kind === codexPlanKind) { await this.resolvePlan(requestId, decision, options); return; }
    if (decision === "accept" && approval.targets?.length) {
      // A command still running can have put a link in the way since the room was shown where the paths lead.
      approval.claimed = true;
      const moved = await this.movedTarget(approval.targets);
      if (this.pendingApprovals.get(requestId) !== approval) throw new Error(`Approval request ${requestId} is no longer pending`);
      if (moved) {
        const reason = `${noticePath(moved)} no longer leads where it did when the room was asked, so it was declined`;
        this.write({ id: requestId, result: approvalResponse(approval, "decline") });
        this.pendingApprovals.delete(requestId);
        this.eventQueue.push({ type: "approval.resolved", requestId, decision: "decline", reason });
        return "decline";
      }
    }
    this.write({ id: requestId, result: approvalResponse(approval, decision) });
    // No await since the lookup: of two concurrent calls only this one got here, so only it names its actor.
    this.pendingApprovals.delete(requestId);
    if (decision === "accept") this.rememberApprovedRun(approval);
    this.eventQueue.push({ type: "approval.resolved", requestId, decision, ...(options?.actorName ? { actorName: options.actorName } : {}) });
  }

  /**
   * The room's answer to a held plan. Accept leaves plan mode for ask, as
   * Claude's ExitPlanMode does, and has Codex implement the plan in the same
   * room turn; decline ends the turn still in plan mode, unless it sends the
   * plan back with feedback, which Codex revises the plan from in the same
   * room turn, still in plan mode (as a steer does); cancel ends it as
   * interrupted.
   */
  private async resolvePlan(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<void> {
    const held = this.held;
    // Claimed before any await, so of two answers only the first acts.
    this.pendingApprovals.delete(requestId);
    const feedback = decision === "decline" ? options?.feedback?.trim() : undefined;
    // Feedback is counted as a prompt once this resolves, so one that reaches no plan says so.
    if (held?.requestId !== requestId) {
      if (feedback) throw new Error("That plan is no longer waiting for an answer.");
      return;
    }
    if (feedback) {
      this.settlePlan(held, decision, options);
      await this.continueHeld(held, { promptId: `${held.requestId}:revise`, text: revisePlanText(feedback, this.permissionMode === "plan") });
      return;
    }
    if (decision !== "accept") {
      this.settlePlan(held, decision, options);
      this.releaseHeld(decision === "cancel" ? "interrupted" : "completed");
      return;
    }
    // Continuing from here, so a stop before Codex starts the implementation turn stops it once it does.
    this.held = undefined;
    this.continuing = { held };
    // As with Claude's ExitPlanMode, only plan gives way to ask; a mode the host chose meanwhile stays.
    // Set before approval.resolved, which is when the host republishes the agent's config.
    if (this.permissionMode === "plan") await this.setPermissionMode("ask");
    this.settlePlan(held, decision, options);
    await this.continueHeld(held, { promptId: `${held.requestId}:implement`, text: implementPlanText });
  }

  /** Takes the held plan's approval off the open requests and tells the room how it was answered. */
  private settlePlan(held: HeldTurn, decision: ApprovalDecision, options?: ResolveDecisionOptions): void {
    this.pendingApprovals.delete(held.requestId);
    const feedback = decision === "decline" ? options?.feedback?.trim() : undefined;
    this.eventQueue.push({ type: "approval.resolved", requestId: held.requestId, decision, ...(options?.actorName ? { actorName: options.actorName } : {}), ...(feedback ? { feedback } : {}) });
  }

  /** Ends the held room turn (or one whose continuation Codex has yet to start, or that waits for its sub-agents) with `status`. */
  private releaseHeld(status: string): void {
    if (this.finishing) {
      const completion = this.finishing;
      this.finishing = undefined;
      this.completeRoomTurn({ ...completion, status });
      return;
    }
    const continuation = this.continuing?.released ? undefined : this.continuing;
    const held = this.held ?? continuation?.held;
    if (!held) return;
    this.held = undefined;
    if (continuation?.held === held) continuation.released = true;
    if (status === "interrupted") this.stopSubagents();
    this.endRoomTurn({ ...held.completion, status });
  }

  /**
   * Starts the Codex turn that continues a held room turn, under the current
   * mode's policy. Its events carry the room turn's id, and its turn.started
   * is not shown: for the room it is the same turn. A failed start ends the
   * room turn as failed, and one that ended the agent (endIfMoved) as such.
   */
  private async continueHeld(held: HeldTurn, prompt: AgentPrompt): Promise<void> {
    const continuation: Continuation = this.continuing?.held === held ? this.continuing : { held };
    this.held = undefined;
    this.continuing = continuation;
    try {
      if (!this.threadId) throw new Error("Codex adapter is not started");
      if (await this.endIfMoved(held.completion.turnId)) throw new PromptNotSentError(movedPathsStopped);
      const { policy, state } = await this.turnPolicy(prompt);
      const result = await this.request("turn/start", {
        threadId: this.threadId,
        clientUserMessageId: prompt.promptId,
        input: codexInput(prompt),
        summary: "auto",
        ...policy,
      } satisfies CodexTurnStartParams);
      const turnId = string(object(result.turn)?.id);
      if (!turnId) throw new Error("Codex turn/start returned no turn ID");
      if (turnId !== this.lastCompletedTurnId) {
        this.alias(turnId, held.completion.turnId);
        this.activeTurnId = turnId;
      }
      this.turnApplied(state);
      if (this.continuing === continuation) this.continuing = undefined;
    } catch (error) {
      if (this.continuing === continuation) this.continuing = undefined;
      if (continuation.released) return;
      continuation.released = true;
      this.eventQueue.push({ type: "agent.error", message: redactRequestSecrets(`Codex could not continue the turn: ${error instanceof Error ? error.message : String(error)}`, this.options.environment ?? process.env) });
      this.endRoomTurn({ ...held.completion, status: error instanceof PromptNotSentError ? "process-exited" : "failed" });
      return;
    }
    // Outside the try: the turn started, so Codex's own completion ends the room turn even if this stop fails.
    if (continuation.interrupt) await this.interrupt();
  }

  async resolveInput(requestId: string, answers: AgentInputAnswers | null, options?: ResolveDecisionOptions): Promise<void> {
    const pending = this.pendingInputs.get(requestId);
    if (!pending) throw new Error(`Input request ${requestId} is no longer pending`);
    const reply: ToolRequestUserInputResponse["answers"] = {};
    for (const question of answers ? pending.questions : []) {
      const answer = answers?.[question.id];
      const list = answer === undefined ? [] : Array.isArray(answer) ? answer : [answer];
      if (list.length) reply[question.id] = { answers: list };
    }
    this.write({ id: pending.rpcId, result: { answers: reply } satisfies ToolRequestUserInputResponse });
    this.pendingInputs.delete(requestId);
    const actor = options?.actorName ? { actorName: options.actorName } : {};
    this.eventQueue.push(answers ? { type: "input.answered", requestId, answers, ...actor } : { type: "input.cancelled", requestId, reason: "Skipped", ...actor });
  }

  events(): AsyncIterable<AgentEvent> {
    return this.eventQueue;
  }

  async stop(): Promise<void> {
    const child = this.process;
    // Already stopping (endIfMoved): the caller releases the room only once that is done.
    if (!child) { await this.stopped; return; }
    const turnId = this.activeTurnId ? this.turnAlias.get(this.activeTurnId) ?? this.activeTurnId : this.finishing?.turnId;
    this.stopping = true;
    this.process = undefined;
    let settle = () => undefined as void;
    this.stopped = new Promise((resolve) => { settle = resolve; });
    let exit = undefined as CodexExit | undefined;
    try {
      // Waits for Codex to exit, so the room is not released, nor the workspace looked at a last time, while it
      // still runs commands. One that ignores SIGTERM is killed.
      const exited = (this.exits.get(child) ?? Promise.resolve(undefined)).then((how) => { exit = how; });
      child.kill("SIGTERM");
      if (!await settlesWithin(exited, stopGraceMs)) {
        child.kill("SIGKILL");
        await settlesWithin(exited, stopGraceMs);
      }
      // Once Codex is stopped, one last look for a folder a background command moved in after the last
      // check; none when no thread ran (`multicode doctor`'s checkSandbox).
      if (this.threadId) await this.checkWorkspace(turnId, true);
    } finally {
      // After the last look, whose warning the room gets before the events end.
      this.end(exit?.exitCode ?? null, exit?.signal ?? null);
      settle();
    }
  }

  private async handleExit(child: CodexProcess, exitCode: number | null, signal: NodeJS.Signals | null, stderrClosed: Promise<void>): Promise<void> {
    if (this.superseded.has(child)) return;
    // 'exit' can fire before stdio drains. Wait briefly so the last lines Codex wrote are in the tail.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([stderrClosed, new Promise<void>((resolve) => { timer = setTimeout(resolve, stderrDrainMs); })]);
    clearTimeout(timer);
    // stop() tells the room itself, after its last look (checkNestedArrivals).
    if (this.stopping || this.superseded.has(child)) return;
    const exited = `Codex exited${exitCode === null ? "" : ` with code ${exitCode}`}`;
    if (this.retryable === child) {
      // Before initialize answered, with the profile's flags: start() runs Codex again without them.
      this.superseded.add(child);
      this.fail(new CodexEarlyExit(exited));
      return;
    }
    if (this.threadId && (exitCode !== 0 || signal !== null)) {
      // The room learns that Codex died, never what it printed; the host's log has the details.
      this.eventQueue.push({ type: "agent.error", message: `${exited}${signal ? ` (${signal})` : ""}. Details are in the host's MultiCode log.` });
      const tail = this.stderrTail(10);
      this.diagnose({ level: "notice", text: tail.length ? `${exited}. Its last output:\n${tail.join("\n")}` : `${exited}.` });
    }
    this.end(exitCode, signal);
  }

  /** Tells the room Codex is gone, and ends the events; once only. */
  private end(exitCode: number | null, signal: NodeJS.Signals | null): void {
    if (this.eventQueue.isClosed) return;
    this.withdrawApprovals("Codex exited");
    this.releaseHeld("process-exited");
    this.eventQueue.push({ type: "agent.exited", exitCode, signal });
    this.fail(new Error(`Codex exited${exitCode === null ? "" : ` with code ${exitCode}`}`));
    this.eventQueue.close();
  }

  /** Keeps one line of Codex output for the host: ANSI stripped, redacted, capped, and never sent to the room. */
  private recordOutput(raw: string): void {
    const line = diagnosticOutputLine(raw, this.options.environment ?? process.env);
    if (!line.trim()) return;
    this.outputTail.push(line);
    if (this.outputTail.length > diagnosticTailLength) this.outputTail.shift();
    this.diagnose({ level: "log", text: line });
  }

  private diagnose(entry: AgentDiagnostic): void {
    deliverDiagnostic(this.options.onDiagnostic ?? terminalDiagnostics("codex"), entry);
  }

  private async request(method: string, params: JsonObject): Promise<JsonObject> {
    const id = this.nextRequestId++;
    const result = new Promise<JsonObject>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      this.write({ id, method, params });
    } catch (error) {
      // Nobody awaits `result` now, so a later rejection on exit would be unhandled and end the host.
      this.pending.delete(id);
      throw error;
    }
    return result;
  }

  private notify(method: string, params: JsonObject): void {
    this.write({ method, params });
  }

  private write(message: JsonRpcMessage): void {
    if (!this.process?.stdin.writable) throw new Error("Codex app-server is not writable");
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      // `null`, a number or an array parses but is not a message.
      const parsed = object(JSON.parse(line));
      if (!parsed) throw new Error("not an object");
      message = parsed as JsonRpcMessage;
    } catch {
      // Not protocol: Codex or something it ran printed to stdout. The host log gets it, the room does not.
      if (!line.trim()) return;
      this.diagnose({ level: "notice", text: `Invalid JSON from Codex (${Buffer.byteLength(line)} bytes)` });
      this.recordOutput(line);
      return;
    }

    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      // Codex's error text can quote the host's environment, and RoomHost shows a failed start to the room.
      if (message.error) pending.reject(new Error(redactRequestSecrets(message.error.message ?? "Codex request failed", this.options.environment ?? process.env)));
      else pending.resolve(object(message.result) ?? {});
      return;
    }

    if (message.method === "serverRequest/resolved") {
      // Codex no longer needs an answer. When the id is gone, resolveApproval already settled it.
      const requestId = object(message.params)?.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") this.screening.delete(requestId);
      if ((typeof requestId === "string" || typeof requestId === "number") && this.pendingApprovals.has(requestId)) {
        this.withdrawApprovals("Codex withdrew the request", (id) => id === requestId);
      }
      this.withdrawInputs("Codex continued without an answer", (input) => input.rpcId === requestId);
      return;
    }
    if (message.method === "item/started" || message.method === "item/completed") this.trackMcpCall(message);
    // A sub-agent's turn is no turn of the room's: it must not end the one that started it, or start another.
    const notifiedThreadId = message.id === undefined ? string(object(message.params)?.threadId) : undefined;
    const child = notifiedThreadId !== undefined && this.threadId !== undefined && notifiedThreadId !== this.threadId;
    if (child && (message.method === "turn/started" || message.method === "turn/completed" || message.method === "thread/closed")) {
      this.subagentTurn(message.method, notifiedThreadId, string(object(object(message.params)?.turn)?.id));
      return;
    }
    if (message.method === "turn/completed") {
      const completedTurnId = string(object(object(message.params)?.turn)?.id);
      if (!completedTurnId || this.activeTurnId === completedTurnId) this.activeTurnId = undefined;
      this.lastCompletedTurnId = completedTurnId;
      this.settleTurn((turnId) => !turnId || turnId === completedTurnId);
    }
    if (message.method === "turn/started") {
      const turnId = string(object(object(message.params)?.turn)?.id);
      // The continuation, before turn/start's reply names it: its events belong to the held room turn.
      if (turnId && this.continuing) this.alias(turnId, this.continuing.held.completion.turnId);
      // Its sub-agents can start before the reply is handled too.
      if (turnId) this.roomTurnId = this.turnAlias.get(turnId) ?? turnId;
    }
    if (message.method === "item/completed" && !child) {
      const p = object(message.params);
      const item = loose<ItemOf<"plan">>(p?.item);
      if (item?.type === "plan") this.latestPlan = { turnId: string(p?.turnId) ?? "", text: string(item.text) ?? "" };
    }
    if (message.method === "turn/started" && this.turnStartWaiter) {
      const turnId = string(object(object(message.params)?.turn)?.id);
      if (turnId) {
        this.activeTurnId = turnId;
        this.turnStartWaiter(turnId);
        this.turnStartWaiter = undefined;
      }
    }
    if (message.method === "thread/tokenUsage/updated") {
      const usage = codexTokenUsage(object(message.params), this.tokenTotals);
      if (usage) this.eventQueue.push(this.aliased(usage));
      const context = child ? undefined : codexContextUsage(object(message.params));
      if (context) this.eventQueue.push(context);
      return;
    }
    if (message.method === "configWarning" || message.method === "deprecationNotice") {
      // Host-only: these name the host's config files and setup, so they go to its log, never the room.
      const p = object(message.params);
      const details = string(p?.details);
      const notice = `Codex ${message.method === "configWarning" ? "config warning" : "deprecation notice"}: ${string(p?.summary) ?? ""}${details ? ` (${details})` : ""}`;
      this.diagnose({ level: "notice", text: redactRequestSecrets(notice, this.options.environment ?? process.env) });
      return;
    }
    if (message.id !== undefined && message.method && serverRequestRouteFor(message.method) === "input") {
      this.requestInput(message.id, loose<ToolRequestUserInputParams>(message.params));
      return;
    }
    if (message.id !== undefined && message.method === mcpElicitationMethod) {
      // Codex asking to call a shared server's tool goes to the room; any other elicitation is declined below.
      const approval = this.mcpToolApproval(message.id, object(message.params));
      if (approval) {
        this.routeApproval(approval);
        return;
      }
    }
    if (message.id !== undefined && message.method) {
      const resolved = this.resolvedRequest(message);
      if (typeof resolved === "string") {
        // Never reaches the room: an accept would grant something no one could be shown.
        try { this.write({ id: message.id, result: approvalResponse({ kind: message.method, params: object(message.params) ?? {} }, "decline") }); } catch { return; }
        const turnId = string(object(message.params)?.turnId);
        this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "warning", `Codex asked for more access (${resolved}) in a form MultiCode can't resolve to exact paths to show the room, so it was declined.`, { turnId, tone: "warning" })));
        return;
      }
      message = resolved;
    }
    // A sub-agent's progress is not Codex's: it leaves the status on the room's working line.
    const events = normalizeCodexMessage(message, child ? { ...this.normalization, statusShown: undefined } : this.normalization);
    if (message.id !== undefined && message.method) {
      let approval = events.find((event) => event.type === "approval.requested");
      if (!approval) {
        // A request the room cannot answer (a "decline" or "unsupported" serverRequestRoute).
        // Codex blocks its turn until it gets a reply.
        try { this.write({ id: message.id, ...unsupportedRequestReply(message.method) }); } catch { return; }
        this.eventQueue.push(agentStatus(this.threadId ?? "", "warning", `Codex asked for ${message.method}, which MultiCode does not support yet, so it was declined.`, { tone: "warning" }));
        return;
      }
      const verdict = this.policy ? this.screenApproval(approval.approvalKind, approval.details) : undefined;
      if (verdict?.decision === "deny") { this.refuseApproval(approval, hostControlRefusal); return; }
      if (verdict?.decision === "ask") approval = withVerdict(approval, verdict);
      if (this.policy && targetedApprovals.has(approval.approvalKind) && this.permissionMode !== "plan") this.checkTargets(this.policy, approval);
      else this.routeApproval(approval);
      return;
    }
    for (const codexEvent of child ? events.flatMap((event) => subagentEvent(event) ?? []) : events) {
      const event = child ? this.subagentStep(codexEvent, string(object(message.params)?.turnId)) : this.aliased(codexEvent);
      // A continuation's start is not news to the room: its turn never ended.
      if (event.type === "turn.started" && event !== codexEvent) continue;
      // A folder a command's background process moved in after the command returned.
      if (event.type === "turn.completed") void this.checkWorkspace(event.turnId);
      if (codexEvent.type === "turn.completed" && event.type === "turn.completed" && this.holdForPlan(codexEvent.turnId, event)) continue;
      // Codex's own error and warning text can quote the host's environment.
      const environment = this.options.environment ?? process.env;
      if (event.type === "turn.completed") this.endRoomTurn(event);
      else if (event.type === "agent.status") this.eventQueue.push({ ...event, text: redactRequestSecrets(event.text, environment) });
      else if (event.type === "agent.error") this.eventQueue.push({ ...event, message: redactRequestSecrets(event.message, environment) });
      else this.eventQueue.push(event);
      if (event.type === "command.exited") void this.checkWorkspace(event.turnId);
    }
  }

  /** Maps a Codex turn that continues a held room turn onto it; the oldest are forgotten past 64. */
  private alias(codexTurnId: string, roomTurnId: string): void {
    this.turnAlias.set(codexTurnId, roomTurnId);
    for (const oldest of this.turnAlias.keys()) {
      if (this.turnAlias.size <= 64) break;
      this.turnAlias.delete(oldest);
    }
  }

  /**
   * The event with the room turn's id when its Codex turn continues one, or is a sub-agent's, and then with the room's
   * thread too: the room resumes the thread its events name. Kept after the turn ends, for late usage reports.
   */
  private aliased<E extends AgentEvent>(event: E): E {
    const { turnId, threadId } = event as { turnId?: unknown; threadId?: unknown };
    const child = typeof turnId === "string" ? this.childTurns.get(turnId) : undefined;
    if (child || (typeof threadId === "string" && threadId && this.threadId && threadId !== this.threadId)) return this.subagentStep(event, turnId);
    const roomTurnId = typeof turnId === "string" ? this.turnAlias.get(turnId) : undefined;
    return roomTurnId ? { ...event, turnId: roomTurnId } : event;
  }

  /** A sub-agent's event as part of the room turn that started it. */
  private subagentStep<E extends AgentEvent>(event: E, childTurnId: unknown): E {
    const turnId = (typeof childTurnId === "string" ? this.childTurns.get(childTurnId)?.roomTurnId : undefined) ?? this.roomTurnId;
    return { ...event, ...(this.threadId ? { threadId: this.threadId } : {}), ...(turnId ? { turnId } : {}) };
  }

  /** Keeps childTurns up to date, and ends the room's turn when it was waiting only for the last of them. */
  private subagentTurn(method: string, threadId: string, turnId: string | undefined): void {
    if (method === "turn/started") {
      if (!turnId || !this.roomTurnId) return;
      this.childTurns.set(turnId, { threadId, roomTurnId: this.roomTurnId });
      if (this.stoppedTurnId === this.roomTurnId) { this.stopSubagent(threadId, turnId); return; }
      const approval = this.childApprovals.get(threadId) ?? this.applied.approval;
      this.childApprovals.set(threadId, approval);
      if (approval === "on-request" && this.applied.approval !== approval) {
        this.stopSubagent(threadId, turnId);
        this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "warning", "Codex gave more work to a sub-agent from Sandboxed mode, which would still work without asking, so it was stopped. Codex can start a new one.", { turnId, tone: "warning" })));
      }
      return;
    }
    if (method === "thread/closed") this.childApprovals.delete(threadId);
    // A thread that closed ends whatever turn it had.
    const ended = method === "thread/closed" ? [...this.childTurns].flatMap(([id, child]) => child.threadId === threadId ? [id] : []) : turnId ? [turnId] : [];
    for (const id of ended) {
      this.settleTurn((candidate) => candidate === id);
      forgetTurnFileChanges(this.normalization, id);
      const roomTurnId = this.childTurns.get(id)?.roomTurnId ?? this.roomTurnId;
      this.childTurns.delete(id);
      void this.checkWorkspace(roomTurnId);
    }
    if (this.finishing && !this.hasSubagents(this.finishing.turnId)) {
      const completion = this.finishing;
      this.finishing = undefined;
      this.completeRoomTurn(completion);
    }
  }

  /** Drops what was open for the Codex turn that ended: a backstop for Codex builds that do not send serverRequest/resolved. */
  private settleTurn(ended: (turnId: string | undefined) => boolean): void {
    for (const [id, turnId] of this.screening) if (ended(turnId)) this.screening.delete(id);
    this.withdrawApprovals("Turn ended before the request was answered", (_id, approval) => approval.kind !== codexPlanKind && ended(approval.params.turnId ? String(approval.params.turnId) : undefined));
    this.withdrawInputs("Turn ended before the question was answered", (input) => ended(input.turnId || undefined));
    for (const [itemId, run] of this.approvedRuns) if (ended(run.turnId || undefined)) this.approvedRuns.delete(itemId);
    for (const [itemId, call] of this.mcpCalls) if (ended(call.turnId || undefined)) this.mcpCalls.delete(itemId);
  }

  /**
   * Holds a plan-mode turn that ended with a plan for the room's approval
   * instead of ending the room's turn; see `held`. Only in plan mode, on a
   * Codex with a plan collaboration mode (the only one that writes plan
   * items), and only for a turn that completed.
   */
  private holdForPlan(codexTurnId: string, completion: TurnCompleted): boolean {
    const plan = this.latestPlan?.turnId === codexTurnId ? this.latestPlan.text.trim() : "";
    this.latestPlan = undefined;
    if (!plan || completion.status !== "completed" || this.permissionMode !== "plan" || this.supportsPlanMode !== true) return false;
    // The first plan of a room turn is named after it; a later one (after a steer) after its own Codex turn.
    const requestId = `codex-plan:${codexTurnId}`;
    const approval = codexPlanApproval(requestId, plan);
    this.held = { requestId, completion };
    this.pendingApprovals.set(requestId, { kind: codexPlanKind, params: approval.details });
    this.eventQueue.push(approval);
    return true;
  }

  /**
   * Applies the mode to an approval the policy let through, then puts what is
   * left to the room. Plan declines every approval (patches, permission
   * requests, commands, and kinds a newer Codex adds) with a notice: under
   * `untrusted` Codex runs a command the room approves outside its sandbox
   * when the sandbox blocks it (codex.binary.test.ts), so no approval could
   * keep plan read-only. Auto-edit accepts a patch itself when its every
   * file, after links, is an unprotected file in the workspace
   * (`patchAllowed`). Codex asking again to run an approved command
   * outside its sandbox is accepted as the room approved it (retryOfApproved).
   * Everything else asks the room.
   */
  private routeApproval(approval: ApprovalRequested, targets: PendingApproval["targets"] = [], patchAllowed = false): void {
    const kind = approval.approvalKind;
    if (this.permissionMode === "plan") { this.declineForPlan(approval.requestId, { kind, params: approval.details }); return; }
    if (this.permissionMode === "auto-edit" && patchAllowed) {
      try { this.write({ id: approval.requestId, result: approvalResponse({ kind, params: approval.details }, "accept") }); } catch { /* Codex is gone; its exit tells the room. */ }
      return;
    }
    if (this.retryOfApproved(kind, approval.details, targets)) {
      try { this.write({ id: approval.requestId, result: approvalResponse({ kind, params: approval.details }, "accept") }); } catch { return; }
      const turnId = string(approval.details.turnId);
      const command = approval.request?.kind === "command" ? approval.request.command : undefined;
      this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "sandbox-retry", sandboxRetryNotice(command), { turnId, tone: "warning" })));
      return;
    }
    this.pendingApprovals.set(approval.requestId, { kind, params: approval.details, targets });
    this.eventQueue.push(grantsNetwork(approval.details) && (this.options.environment ?? process.env).SSH_AUTH_SOCK ? withReason(approval, [sshAgentNote]) : approval);
  }

  /** Declines a request that no one in the room may allow, so it never reaches the room, and says why. */
  private refuseApproval(approval: ApprovalRequested, why: string): void {
    try { this.write({ id: approval.requestId, result: approvalResponse({ kind: approval.approvalKind, params: approval.details }, "decline") }); } catch { return; }
    this.eventQueue.push(why === hostControlRefusal ? { type: "agent.error", message: why }
      : this.aliased(agentStatus(this.threadId ?? "", "warning", why, { turnId: string(approval.details.turnId), tone: "warning" })));
  }

  /** Follows an approval's targets (followTargets), then declines it or puts it to the room, unless it was withdrawn meanwhile. */
  private checkTargets(policy: AgentPolicy, approval: ApprovalRequested): void {
    const { requestId } = approval;
    this.screening.set(requestId, string(approval.details.turnId));
    void this.followTargets(policy, approval).catch((): CheckedApproval => ({ refused: "MultiCode couldn't check what a Codex request would open, so it was declined." })).then((checked) => {
      if (!this.screening.delete(requestId)) return;
      if ("refused" in checked) this.refuseApproval(approval, checked.refused);
      else this.routeApproval(checked.approval, checked.targets, checked.patchAllowed);
    });
  }

  /**
   * An approval with its files as Codex will really open them. Codex follows links when it applies a grant, and again
   * for each command under it, so a link would have the room allow one place and Codex open another. The policy
   * screens where each path leads; the room is shown that, and the name Codex used. A folder granted through a link
   * that sandboxed commands can change is refused: they could point it anywhere once it is allowed, and Codex grants
   * nothing for the real path unless that is what it asked for.
   */
  private async followTargets(policy: AgentPolicy, approval: ApprovalRequested): Promise<CheckedApproval> {
    const { approvalKind: kind, details: params } = approval;
    const context = this.pathContext(params);
    const cwd = context.cwd ?? policy.workspace;
    const own = new Set(this.cwd ? (await followedTarget(this.cwd, this.cwd).catch(() => ({ links: [] }))).links : []);
    const environment = this.options.environment ?? process.env;
    const temporary = context.platform === "win32" ? [environment.TEMP, environment.TMP] : [context.tmpdir, "/tmp"];
    const writable = [policy.workspace, ...await Promise.all(temporary.flatMap((folder) => folder && path.isAbsolute(folder) ? [followedTarget(folder, folder).then((entry) => entry.real, () => folder)] : []))];
    const targets: Array<{ path: string; real: string }> = [];
    /** Where the paths that go through a link lead, as the room is shown them. */
    const real = new Map<string, string>();
    const notes: string[] = [];
    const verdicts: PolicyVerdict[] = [];
    /** Follows one path; a string says why it is refused. `granted` opens it for later commands too. */
    const follow = async (file: string, granted: boolean): Promise<string | { real: string }> => {
      // Another machine must not be contacted to find out where a path on it leads: it is shown as it is named.
      if (isNetworkPath(file, policy.platform) && !policy.isWithin(policy.workspace, file)) return { real: file };
      let followed: Awaited<ReturnType<typeof followedTarget>>;
      try {
        followed = await followedTarget(file, policy.workspace);
      } catch (error) {
        return `Codex asked for ${noticePath(file)}, which MultiCode couldn't follow to a real path (${error instanceof Error ? error.message : String(error)}), so it was declined.`;
      }
      const links = followed.links.filter((link) => !own.has(link));
      targets.push({ path: file, real: followed.real });
      if (!links.length) return followed;
      const shown = this.cwd && policy.isWithin(policy.workspace, followed.real) ? path.join(this.cwd, path.relative(policy.workspace, followed.real)) : followed.real;
      if (granted && links.some((link) => writable.some((folder) => policy.isWithin(folder, link)))) {
        return `Codex asked for access to ${noticePath(file)}, which leads to ${noticePath(followed.real)} through a link that its commands could change once it is allowed, so it was declined. It can ask for ${noticePath(followed.real)} itself.`;
      }
      real.set(file, shown);
      notes.push(`Codex named ${roomPath(this.cwd, file)}, which leads to ${roomPath(this.cwd, shown)} through a link.`);
      return followed;
    };
    const screen = async (files: ReadonlyArray<{ path: string; operation: "read" | "write" }>, granted: boolean): Promise<string | undefined> => {
      for (const file of files) {
        const followed = await follow(file.path, granted);
        if (typeof followed === "string") return followed;
        verdicts.push(policy.screenPath(followed.real, file.operation, cwd));
      }
      return undefined;
    };
    let refused: string | undefined;
    let changes = kind === "item/fileChange/requestApproval" ? this.normalization.fileChanges.get(string(params.itemId) ?? "") : undefined;
    let patchAllowed = false;
    if (kind === "item/permissions/requestApproval") refused = await screen(requestedPaths(object(params.permissions)?.fileSystem, context), true);
    if (kind === "item/commandExecution/requestApproval") {
      refused = await screen(requestedPaths(object(params.additionalPermissions)?.fileSystem, context), false);
      // Where the command runs decides what its relative paths name. A folder that can't be followed is judged by its name alone.
      const folder = string(params.cwd), command = string(params.command);
      const followed = folder ? await follow(folder, false) : undefined;
      if (command && followed && typeof followed !== "string") verdicts.push(policy.evaluateCommand(command, followed.real));
    }
    if (kind === "item/fileChange/requestApproval") {
      const root = string(params.grantRoot);
      if (root) refused = await screen([{ path: path.resolve(cwd, root), operation: "write" }], true);
      const files = [...new Set((changes ?? []).flatMap((change) => change.movePath ? [change.path, change.movePath] : [change.path]))];
      for (const file of files) {
        const followed = await follow(path.resolve(cwd, file), false);
        if (typeof followed === "string") refused ??= followed;
        else if (real.has(path.resolve(cwd, file))) real.set(file, real.get(path.resolve(cwd, file)) as string);
      }
      const judged = await Promise.all(files.map((file) => policy.evaluate({ path: file, operation: "write", cwd })));
      patchAllowed = files.length > 0 && !root && judged.every((entry) => entry.decision === "allow");
      // Outside the workspace the room decides, as when Codex names such a file itself.
      verdicts.push(...judged.filter((entry) => entry.rule !== "outside-workspace"));
      changes = changes?.map((change) => ({ ...change, path: real.get(change.path) ?? change.path, ...(change.movePath ? { movePath: real.get(change.movePath) ?? change.movePath } : {}) }));
    }
    if (verdicts.some((entry) => entry.decision === "deny")) return { refused: hostControlRefusal };
    if (refused) return { refused };
    // No one looks at a patch auto-edit accepts, and a command still running can have put a link in the way since it was judged.
    const moved = patchAllowed ? await this.movedTarget(targets) : undefined;
    if (moved) return { refused: `${noticePath(moved)} no longer leads where it did when MultiCode checked it, so Codex's change to it was declined.` };
    let checked = approval;
    if (real.size) {
      const shown = { ...params, ...(params.cwd ? { cwd: real.get(String(params.cwd)) ?? params.cwd } : {}), permissions: shownPermissions(object(params.permissions), real), additionalPermissions: shownPermissions(object(params.additionalPermissions), real), ...(params.grantRoot ? { grantRoot: real.get(path.resolve(cwd, String(params.grantRoot))) ?? params.grantRoot } : {}) };
      const request = codexApprovalRequest(kind, shown, new Map(changes ? [[string(params.itemId) ?? "", changes]] : []), this.cwd);
      checked = { ...approval, details: { ...params, ...(changes ? fileChangeApprovalDetails(changes, this.cwd) : {}) }, ...(request ? { request } : {}), ...(approvalNotShown(kind, shown, changes, this.cwd) ? { truncated: true as const } : {}) };
      const flagged = string(object(params.policy)?.why);
      checked = withReason(checked, [...flagged ? [flagged] : [], ...new Set(notes)]);
    }
    const ask = params.policy ? undefined : verdicts.find((entry) => entry.decision === "ask");
    return { approval: ask ? withVerdict(checked, ask) : checked, targets, patchAllowed: patchAllowed && !checked.details.policy && !ask };
  }

  /** The first target that no longer leads where it did when the room was asked. */
  private async movedTarget(targets: NonNullable<PendingApproval["targets"]>): Promise<string | undefined> {
    const now = await Promise.all(targets.map((target) => followedTarget(target.path, this.policy?.workspace ?? target.path).then((followed) => followed.real, () => undefined)));
    return targets.find((target, index) => now[index] !== target.real)?.path;
  }

  /** Records a first command approval the room accepted, for retryOfApproved. */
  private rememberApprovedRun(approval: PendingApproval): void {
    const key = approvedRun(approval.kind, approval.params);
    const itemId = string(approval.params.itemId);
    if (!key || !itemId || string(approval.params.approvalId)) return;
    this.approvedRuns.delete(itemId);
    this.approvedRuns.set(itemId, { key, targets: JSON.stringify(approval.targets ?? []), turnId: string(approval.params.turnId) });
    for (const oldest of this.approvedRuns.keys()) {
      if (this.approvedRuns.size <= 32) break;
      this.approvedRuns.delete(oldest);
    }
  }

  /**
   * Whether this command approval is Codex asking again to run, outside its
   * sandbox, a command the room approved and the sandbox blocked: a callback
   * of its own (approvalId) on the approved item, asking for exactly what the
   * room approved (same thread, turn, command, folder and extra access, which
   * lead where they did: the run in the sandbox can have changed that).
   * Anything else, such as a retry of a command that ran without asking or a
   * sub-command of an approved script, goes to the room. Each approval
   * answers one retry.
   */
  private retryOfApproved(kind: string, params: JsonObject, targets: NonNullable<PendingApproval["targets"]>): boolean {
    const itemId = string(params.itemId);
    if (!itemId || !string(params.approvalId)) return false;
    const key = approvedRun(kind, params);
    const approved = this.approvedRuns.get(itemId);
    if (!key || approved?.key !== key || approved.targets !== JSON.stringify(targets)) return false;
    this.approvedRuns.delete(itemId);
    return true;
  }

  /** Declines what plan mode does not allow (resolving it if the room was asked), telling the room once per turn. */
  private declineForPlan(requestId: string | number, approval: PendingApproval): void {
    try { this.write({ id: requestId, result: approvalResponse(approval, "decline") }); } catch { return; }
    if (this.pendingApprovals.delete(requestId)) this.eventQueue.push({ type: "approval.resolved", requestId, decision: "decline", reason: planDeclinedNotice });
    const turnId = string(approval.params.turnId) ?? this.activeTurnId;
    if (this.planNoticeTurn !== undefined && this.planNoticeTurn === (turnId ?? "")) return;
    this.planNoticeTurn = turnId ?? "";
    this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "plan-mode", planDeclinedNotice, { turnId, tone: "warning" })));
  }

  /**
   * Puts Codex's questions to the room. A request with a secret question is
   * declined whole, without asking: answers are broadcast and saved with the
   * room, and a partial answer could mislead Codex.
   */
  private requestInput(rpcId: string | number, params: Loose<ToolRequestUserInputParams> | undefined): void {
    const turnId = string(params?.turnId);
    const raw = (Array.isArray(params?.questions) ? params.questions : []).flatMap((value) => {
      const question = loose<ToolRequestUserInputQuestion>(value);
      return question ? [question] : [];
    });
    const decline = (text: string) => {
      try { this.write({ id: rpcId, result: { answers: {} } satisfies ToolRequestUserInputResponse }); } catch { return; }
      this.eventQueue.push(this.aliased(agentStatus(this.threadId ?? "", "warning", text, { turnId, tone: "warning" })));
    };
    if (raw.some((question) => mcpApprovalQuestion.test(string(question.id) ?? ""))) {
      decline("Codex asked to call an MCP tool as a question rather than an approval, so the call was declined.");
      return;
    }
    const secret = raw.find((question) => question.isSecret === true);
    if (secret) {
      const label = string(secret.header)?.trim() || string(secret.question)?.trim().slice(0, 60) || "a secret";
      decline(`Codex asked for a secret (“${label}”). MultiCode doesn't collect secrets in a shared room, so the question was skipped.`);
      return;
    }
    const questions = codexQuestions(raw);
    if (!questions.length) {
      decline("Codex asked the room a question with no text, so it was skipped.");
      return;
    }
    const requestId = `codex:${String(rpcId)}`.slice(0, 128);
    this.pendingInputs.set(requestId, { rpcId, turnId, questions });
    this.eventQueue.push({ type: "input.requested", requestId, toolUseId: string(params?.itemId) || requestId, questions });
  }

  /** Keeps mcpCalls up to date from an item/started or item/completed. */
  private trackMcpCall(message: JsonRpcMessage): void {
    const params = object(message.params);
    const item = loose<ItemOf<"mcpToolCall">>(params?.item);
    const itemId = string(item?.id);
    if (item?.type !== "mcpToolCall" || !itemId) return;
    if (message.method === "item/completed") {
      this.mcpCalls.delete(itemId);
      return;
    }
    const server = string(item.server), tool = string(item.tool);
    if (!server || !tool || !this.sharedMcpServers.includes(server)) return;
    const threadId = string(params?.threadId);
    if (!threadId) return;
    this.mcpCalls.set(itemId, { threadId, turnId: string(params?.turnId), server, tool, arguments: item.arguments, asked: false });
    for (const oldest of this.mcpCalls.keys()) {
      if (this.mcpCalls.size <= 64) break;
      this.mcpCalls.delete(oldest);
    }
  }

  /**
   * The room approval for an MCP elicitation that is Codex asking to call a shared server's tool, or undefined for
   * any other (which is declined). It must be Codex's own approval form (`codex_approval_kind: mcp_tool_call`) for a
   * call Codex has started (item/started comes first, in codex-cli 0.157 to 0.179) on the same thread and turn, to that
   * server, to the tool it names (0.178 and later; 0.157 names none) and with exactly the arguments it carries
   * (`tool_params`, which Codex leaves out when the call has none), and the first for that call: an MCP server can send
   * an elicitation of its own with the same `_meta`, and this keeps one from being shown as Codex's. Codex can run
   * read-only tools in parallel, so when calls that differ in what they'd do all match (two tools with the same
   * arguments, on 0.157, which names no tool), it is declined rather than risk showing the room the wrong one; matching
   * calls that are the same call take the oldest. The room sees the call's arguments as Codex reported them.
   */
  private mcpToolApproval(rpcId: string | number, params: JsonObject | undefined): Extract<AgentEvent, { type: "approval.requested" }> | undefined {
    const server = string(params?.serverName);
    const threadId = string(params?.threadId);
    const meta = object(params?._meta);
    if (!server || !threadId || params?.mode !== "form" || meta?.codex_approval_kind !== "mcp_tool_call" || !this.sharedMcpServers.includes(server)) return undefined;
    const tool = string(meta.tool_name);
    const toolParams = Object.hasOwn(meta, "tool_params") ? canonicalJson(meta.tool_params) : undefined;
    const turnId = string(params?.turnId);
    const matches = [...this.mcpCalls].filter(([, call]) => !call.asked && call.threadId === threadId && call.server === server
      && (!turnId || !call.turnId || call.turnId === turnId) && (!tool || call.tool === tool)
      && (toolParams === undefined ? noArguments(call.arguments) : canonicalJson(call.arguments ?? null) === toolParams));
    const entry = matches[0];
    if (!entry || new Set(matches.map(([, call]) => canonicalJson([call.tool, noArguments(call.arguments) ? null : call.arguments]))).size > 1) return undefined;
    const [itemId, call] = entry;
    call.asked = true;
    const toolName = `mcp__${server}__${call.tool}`;
    const displayName = mcpDisplayName(server, call.tool);
    const input = object(call.arguments) ?? {};
    const shown = claudeToolArguments(input);
    const reason = `It's a tool of the host's MCP server ${server}, which acts with the host's own access to that service. MultiCode asks the room before every call.`;
    return {
      type: "approval.requested",
      requestId: rpcId,
      approvalKind: mcpElicitationMethod,
      details: {
        threadId, ...(turnId ?? call.turnId ? { turnId: turnId ?? call.turnId } : {}), itemId,
        toolName, displayName, title: `Allow Codex to use ${displayName}?`, reason, input, summary: displayName,
      },
      request: { kind: "tool", title: `Allow Codex to use ${displayName}?`, toolName, reason, arguments: shown.text },
      ...(shown.cut ? { truncated: true as const, ...(shown.omittedBytes ? { omittedBytes: shown.omittedBytes } : {}) } : {}),
    };
  }

  /** What the paths in a request's permissions resolve against (CodexPathContext). */
  private pathContext(params: JsonObject | undefined): CodexPathContext {
    const policy = this.policy;
    const cwd = string(params?.cwd) ?? this.cwd ?? policy?.workspace;
    // "/" on POSIX. On Windows a drive root each: the workspace's and those holding MultiCode's data and the credentials.
    const anchors = policy ? [cwd ?? policy.workspace, policy.workspace, policy.home, ...policy.hostControlPaths(), ...policy.credentialPaths()] : cwd ? [cwd] : [];
    return {
      cwd,
      projectRoot: this.cwd ?? policy?.workspace ?? cwd,
      home: policy?.home ?? this.options.policy?.home ?? homedir(),
      tmpdir: (this.options.environment ?? process.env).TMPDIR,
      roots: [...new Set(anchors.map((entry) => path.parse(path.resolve(entry)).root))],
      platform: this.options.policy?.platform ?? process.platform,
    };
  }

  /**
   * A permission request with its file-system targets resolved to absolute paths (resolvedPermissions), so what the room
   * is shown, what the policy screens and what an accept grants are the same; or why it can't be resolved. A command's
   * extra permissions are resolved the same way for the room and the screen; Codex grants them as it sent them, which
   * the same resolution describes.
   */
  private resolvedRequest(message: JsonRpcMessage): JsonRpcMessage | string {
    const params = object(message.params), method = message.method;
    if (method === "item/permissions/requestApproval" satisfies ServerRequest["method"]) {
      const permissions = resolvedPermissions(object(params?.permissions), this.pathContext(params));
      return typeof permissions === "string" ? permissions : { ...message, params: { ...params, permissions } };
    }
    const extra = method === "item/commandExecution/requestApproval" satisfies ServerRequest["method"] ? object(params?.additionalPermissions) : undefined;
    const additionalPermissions = extra ? resolvedPermissions(extra, this.pathContext(params)) : undefined;
    if (typeof additionalPermissions === "string") return additionalPermissions;
    return additionalPermissions ? { ...message, params: { ...params, additionalPermissions } } : message;
  }

  /**
   * The policy's verdict on an approval request, from the paths and command
   * it names: `deny` for MultiCode's data and credential stores, `ask` (sent
   * with the request as `details.policy`) for protected paths. Lexical and
   * best effort; the profile is what the kernel enforces.
   */
  private screenApproval(kind: string, params: JsonObject): PolicyVerdict | undefined {
    const policy = this.policy;
    if (!policy) return undefined;
    const context = this.pathContext(params);
    const cwd = context.cwd ?? policy.workspace;
    const verdicts: PolicyVerdict[] = [];
    const screen = (fileSystem: unknown) => {
      for (const entry of requestedPaths(fileSystem, context)) verdicts.push(policy.screenPath(entry.path, entry.operation, cwd));
    };
    if (kind === "item/permissions/requestApproval") screen(object(params.permissions)?.fileSystem);
    if (kind === "item/commandExecution/requestApproval") {
      const command = string(params.command);
      if (command) verdicts.push(policy.evaluateCommand(command, cwd));
      screen(object(params.additionalPermissions)?.fileSystem);
    }
    if (kind === "item/fileChange/requestApproval") {
      const root = string(params.grantRoot);
      if (root) verdicts.push(policy.screenPath(root, "write", cwd));
      // The patch's files, which the normalizer adds from the item.
      for (const entry of Array.isArray(params.paths) ? params.paths : []) if (typeof entry === "string") verdicts.push(policy.screenPath(entry, "write", cwd));
    }
    return verdicts.find((verdict) => verdict.decision === "deny") ?? verdicts.find((verdict) => verdict.decision === "ask");
  }

  private fail(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.screening.clear();
    this.approvedRuns.clear();
    this.childTurns.clear();
    this.childApprovals.clear();
    this.withdrawApprovals(error.message);
    this.withdrawInputs(error.message);
    this.releaseHeld("process-exited");
  }

  /** Drops the open questions that match, telling the room each was withdrawn. No reply goes to Codex. */
  private withdrawInputs(reason: string, match: (input: PendingInput) => boolean = () => true): void {
    for (const [requestId, input] of this.pendingInputs) {
      if (!match(input)) continue;
      this.pendingInputs.delete(requestId);
      this.eventQueue.push({ type: "input.cancelled", requestId, reason, withdrawn: true });
    }
  }

  /**
   * Drops the open approvals that match, telling the room each was withdrawn.
   * No reply goes to Codex: it abandoned the request, or is gone.
   */
  private withdrawApprovals(reason: string, match: (id: string | number, approval: PendingApproval) => boolean = () => true): void {
    for (const [requestId, approval] of this.pendingApprovals) {
      if (!match(requestId, approval)) continue;
      this.pendingApprovals.delete(requestId);
      this.eventQueue.push({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason });
    }
  }
}
