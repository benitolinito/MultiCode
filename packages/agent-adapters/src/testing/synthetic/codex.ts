import type { JsonRpcMessage } from "../../codex.js";
import type {
  CommandExecutionRequestApprovalResponse,
  InitializeParams,
  InitializeResponse,
  ModelListResponse,
  ServerNotification,
  ServerRequest,
  ThreadCompactStartParams,
  ThreadStartParams,
  ThreadStartResponse,
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResponse,
  TurnSteerParams,
  TurnSteerResponse,
} from "../../generated/codex/index.js";
import type { Model } from "../../generated/codex/v2/Model.js";
import type { Thread } from "../../generated/codex/v2/Thread.js";
import type { ThreadItem } from "../../generated/codex/v2/ThreadItem.js";
import type { Turn } from "../../generated/codex/v2/Turn.js";
import type { TurnStatus } from "../../generated/codex/v2/TurnStatus.js";
import type { CodexEntry, CodexTimeline } from "../timeline.js";

/**
 * Builders for synthetic Codex timelines. Every message `satisfies` the
 * vendored app-server schema (src/generated/codex), so a timeline is built
 * from what Codex can really send, and a schema change that renames or adds a
 * required field fails to compile here.
 *
 * Request ids of the adapter's own requests are recorded ids: the player maps
 * them to the live ones, so they only have to be unique within a timeline.
 * Server-request ids (approvals) are Codex's, and the adapter echoes them.
 */

type Notification<M extends ServerNotification["method"]> = Extract<ServerNotification, { method: M }>;
type Request<M extends ServerRequest["method"]> = Extract<ServerRequest, { method: M }>;
type AgentMessageItem = Extract<ThreadItem, { type: "agentMessage" }>;
type ContextCompactionItem = Extract<ThreadItem, { type: "contextCompaction" }>;
type PlanItem = Extract<ThreadItem, { type: "plan" }>;

/** The one place a schema-typed value becomes the adapter's loose JsonRpcMessage. */
function message(value: object): JsonRpcMessage {
  return value as JsonRpcMessage;
}

/** The thread `config` the adapter sends when Codex lists no MCP servers. */
export const codexRoomThreadConfig = { mcp_servers: {}, features: { apps: false, plugins: false, write_stdin_approval: true } };

/** Codex wrote this. */
export const codexOut = (value: object): CodexEntry => ({ k: "out", msg: message(value) });
/** The adapter wrote this. */
export const codexIn = (value: object): CodexEntry => ({ k: "in", msg: message(value) });

/** The adapter's kill() on stop. */
export const codexKilled: CodexEntry = { k: "exit", code: null, signal: "SIGTERM" };
/** Codex exits by itself, as a crash does. */
export const codexExited = (code: number): CodexEntry => ({ k: "exit", code, signal: null });

/** Fixed times, so a timeline serializes the same way every run. */
const startedAt = 1_767_225_600;
const startedAtMs = startedAt * 1_000;

const syntheticCodexModel: Model = {
  id: "gpt-synthetic",
  model: "gpt-synthetic",
  upgrade: null,
  upgradeInfo: null,
  availabilityNux: null,
  displayName: "GPT Synthetic",
  description: "Synthetic contract model",
  modelSpecialty: null,
  hidden: false,
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Balanced" }, { reasoningEffort: "high", description: "Thorough" }],
  defaultReasoningEffort: "medium",
  inputModalities: ["text"],
  supportsPersonality: false,
  multiAgentVersion: null,
  additionalSpeedTiers: [],
  serviceTiers: [],
  defaultServiceTier: null,
  availableAccessPrograms: null,
  isDefault: true,
};

export function codexThread(id: string, cwd = "{{workspace}}"): Thread {
  return {
    id,
    environments: null,
    extra: null,
    sessionId: id,
    forkedFromId: null,
    parentThreadId: null,
    attachedToThreadId: null,
    preview: "",
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: "legacy",
    modelProvider: "openai",
    model: syntheticCodexModel.model,
    reasoningEffort: null,
    createdAt: startedAt,
    updatedAt: startedAt,
    recencyAt: null,
    status: { type: "idle" },
    path: null,
    cwd,
    cliVersion: "0.180.0",
    originator: null,
    source: "appServer",
    canAcceptDirectInput: null,
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    daybreakEnabled: null,
    daybreakProgramPropagationEnrolled: null,
    turns: [],
  };
}

function codexTurn(id: string, status: TurnStatus): Turn {
  const done = status !== "inProgress";
  return { id, clientTurnId: null, rootTurnId: null, items: [], itemsView: "notLoaded", status, error: null, startedAt, completedAt: done ? startedAt + 1 : null, durationMs: done ? 1_000 : null };
}

/**
 * initialize, initialized, model/list, config/read and thread/start, answered
 * as Codex does, with no MCP servers configured. Uses request ids 1 to 4. The model list is never empty, so start()
 * never falls back to the developer's cached catalog. `permissionMode` is the
 * adapter's: plan opens the thread read-only under `untrusted`, as Codex
 * reports it back.
 */
export function codexHandshake(options: { threadId: string; models?: readonly Model[]; permissionMode?: "sandboxed" | "plan" }): CodexEntry[] {
  const models = options.models?.length ? [...options.models] : [syntheticCodexModel];
  const plan = options.permissionMode === "plan";
  const approvalPolicy = plan ? "untrusted" : "on-request";
  return [
    codexIn({ id: 1, method: "initialize", params: { clientInfo: { name: "multicode", title: "MultiCode", version: "0.1.0" }, capabilities: { experimentalApi: true, requestAttestation: false } } satisfies InitializeParams }),
    codexOut({ id: 1, result: { userAgent: "codex_cli_rs/0.180.0", codexHome: "{{home}}/.codex", platformFamily: "unix", platformOs: "linux" } satisfies InitializeResponse }),
    codexIn({ method: "initialized", params: {} }),
    codexIn({ id: 2, method: "model/list", params: {} }),
    codexOut({ id: 2, result: { data: models, nextCursor: null } satisfies ModelListResponse }),
    codexIn({ id: 3, method: "config/read", params: { includeLayers: false, cwd: "{{workspace}}" } }),
    codexOut({ id: 3, result: { config: { mcp_servers: {} }, origins: {}, layers: null } }),
    codexIn({ id: 4, method: "thread/start", params: { cwd: "{{workspace}}", approvalPolicy, approvalsReviewer: "user", sandbox: plan ? "read-only" : "workspace-write", config: codexRoomThreadConfig } satisfies ThreadStartParams }),
    codexOut({
      id: 4,
      result: {
        thread: codexThread(options.threadId),
        model: models[0]?.model ?? syntheticCodexModel.model,
        modelProvider: "openai",
        serviceTier: null,
        disabledPluginIds: [],
        cwd: "{{workspace}}",
        runtimeWorkspaceRoots: [],
        instructionSources: [],
        approvalPolicy,
        approvalsReviewer: "user",
        sandbox: plan
          ? { type: "readOnly", networkAccess: false }
          : { type: "workspaceWrite", writableRoots: ["{{workspace}}"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        activePermissionProfile: null,
        reasoningEffort: null,
        multiAgentMode: "explicitRequestOnly",
      } satisfies ThreadStartResponse,
    }),
  ];
}

/** One entry of collaborationMode/list, which the vendored schema leaves out (EXPERIMENTAL); shaped as Codex 0.157 through 0.178 answer it. */
interface CollaborationModeEntry { name: string; mode: string; model: string | null; reasoning_effort: string | null }

/** The adapter's collaborationMode/list (asked the first time plan mode needs it) and Codex's answer, listing plan and default. */
export function collaborationModeList(requestId: number): CodexEntry[] {
  const data: CollaborationModeEntry[] = [
    { name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
    { name: "Default", mode: "default", model: null, reasoning_effort: null },
  ];
  return [codexIn({ id: requestId, method: "collaborationMode/list", params: {} }), codexOut({ id: requestId, result: { data } })];
}

export function turnStarted(threadId: string, turnId: string): CodexEntry {
  return codexOut({ method: "turn/started", params: { threadId, turn: codexTurn(turnId, "inProgress") } } satisfies Notification<"turn/started">);
}

/** The adapter's turn/start, Codex's answer, and turn/started. */
export function turnStart(requestId: number, options: { threadId: string; turnId: string; text: string }): CodexEntry[] {
  const { threadId, turnId, text } = options;
  return [
    codexIn({ id: requestId, method: "turn/start", params: { threadId, input: [{ type: "text", text, text_elements: [] }], summary: "auto" } satisfies TurnStartParams }),
    codexOut({ id: requestId, result: { turn: codexTurn(turnId, "inProgress") } satisfies TurnStartResponse }),
    turnStarted(threadId, turnId),
  ];
}

export function agentDelta(options: { threadId: string; turnId: string; itemId: string; delta: string }): CodexEntry {
  const { threadId, turnId, itemId, delta } = options;
  return codexOut({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta } } satisfies Notification<"item/agentMessage/delta">);
}

export function agentMessage(id: string, text: string): AgentMessageItem {
  return { type: "agentMessage", id, text, moderation: null, phase: null, memoryCitation: null, delivery: null, questions: null, fileEnvironment: null };
}

/** The plan a plan-mode turn writes; Codex names it after its turn. */
export function planItem(turnId: string, text: string): PlanItem {
  return { type: "plan", id: `${turnId}-plan`, text };
}

export function planDelta(options: { threadId: string; turnId: string; delta: string }): CodexEntry {
  const { threadId, turnId, delta } = options;
  return codexOut({ method: "item/plan/delta", params: { threadId, turnId, itemId: planItem(turnId, "").id, delta } } satisfies Notification<"item/plan/delta">);
}

export function contextCompaction(id: string): ContextCompactionItem {
  return { type: "contextCompaction", id };
}

export function itemStarted(options: { threadId: string; turnId: string; item: ThreadItem }): CodexEntry {
  const { threadId, turnId, item } = options;
  return codexOut({ method: "item/started", params: { item, threadId, turnId, startedAtMs } } satisfies Notification<"item/started">);
}

export function itemCompleted(options: { threadId: string; turnId: string; item: ThreadItem }): CodexEntry {
  const { threadId, turnId, item } = options;
  return codexOut({ method: "item/completed", params: { item, threadId, turnId, completedAtMs: startedAtMs + 500 } } satisfies Notification<"item/completed">);
}

export function turnCompleted(options: { threadId: string; turnId: string; status: TurnStatus }): CodexEntry {
  const { threadId, turnId, status } = options;
  return codexOut({ method: "turn/completed", params: { threadId, turn: codexTurn(turnId, status) } } satisfies Notification<"turn/completed">);
}

/** Codex asks to run a command. `id` is Codex's own server-request id. */
export function commandApprovalRequest(
  id: number,
  params: { threadId: string; turnId: string; itemId: string; command: string; cwd?: string; reason?: string },
): CodexEntry {
  return codexOut({
    id,
    method: "item/commandExecution/requestApproval",
    params: { kind: "command", startedAtMs, environmentId: null, cwd: "{{workspace}}", ...params },
  } satisfies Request<"item/commandExecution/requestApproval">);
}

/** The adapter's answer to a command approval, as Codex must receive it. */
export function commandApprovalAnswer(id: number, response: CommandExecutionRequestApprovalResponse): CodexEntry {
  return codexIn({ id, result: response });
}

/** Codex withdraws a server request it no longer needs answered (after an interrupt, for example). */
export function serverRequestResolved(options: { threadId: string; requestId: number | string }): CodexEntry {
  return codexOut({ method: "serverRequest/resolved", params: { threadId: options.threadId, requestId: options.requestId } } satisfies Notification<"serverRequest/resolved">);
}

/** The adapter's turn/interrupt and Codex's empty answer. */
export function turnInterrupt(requestId: number, params: TurnInterruptParams): CodexEntry[] {
  return [
    codexIn({ id: requestId, method: "turn/interrupt", params: params satisfies TurnInterruptParams }),
    codexOut({ id: requestId, result: {} }),
  ];
}

/** The adapter's turn/steer and Codex's answer, which names the steered turn. */
export function turnSteer(requestId: number, options: { threadId: string; turnId: string; text: string }): CodexEntry[] {
  const { threadId, turnId, text } = options;
  return [
    codexIn({ id: requestId, method: "turn/steer", params: { threadId, expectedTurnId: turnId, input: [{ type: "text", text, text_elements: [] }] } satisfies TurnSteerParams }),
    codexOut({ id: requestId, result: { turnId } satisfies TurnSteerResponse }),
  ];
}

/** The adapter's thread/compact/start and Codex's empty answer; Codex then compacts in a turn of its own. */
export function compactStart(requestId: number, params: ThreadCompactStartParams): CodexEntry[] {
  return [
    codexIn({ id: requestId, method: "thread/compact/start", params: params satisfies ThreadCompactStartParams }),
    codexOut({ id: requestId, result: {} }),
  ];
}

export function codexTimeline(scenario: string, entries: CodexEntry[]): CodexTimeline {
  return {
    meta: { k: "meta", provider: "codex", agentVersion: "synthetic", scenario, recordedAt: "2026-01-01T00:00:00.000Z", model: syntheticCodexModel.model, scrubbed: true },
    entries,
  };
}
