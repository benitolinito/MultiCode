import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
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
  ApprovalRequest,
  ConversationRewind,
  ResolveDecisionOptions,
} from "@multicode/protocol";
import { agentStatus, normalizePolicySegment, parseAgentPermissionMode, planItemStatus, productVersion, shellCommand } from "@multicode/protocol";
import { AsyncQueue } from "./async-queue.js";
import { type AgentDiagnostic, type AgentDiagnosticSink, capDiagnosticLine, deliverDiagnostic, redactSecrets, stripAnsi, terminalDiagnostics } from "./diagnostics.js";
import { AgentPolicy, type AgentPolicyOptions, type CodexRoomProfile, type CodexSandboxCause, type PolicyVerdict, agentPolicySummary, codexRoomProfile, codexRoomProfileId, expandHome, scanWorkspaceSensitivePaths, tomlString, type WorkspaceScanLimits } from "./policy.js";
import { compactPreview, mcpDisplayName, planApprovalOptions, roomPath, safePreview } from "./tools.js";
import { WindowsCommandLineTooLong, killProcessTree, windowsLaunch } from "./windows-spawn.js";
// The Codex app-server schema, vendored by scripts/codex-types.mjs. Types only:
// these imports must stay `import type` so no bundle ever includes them.
import type {
  CommandExecutionRequestApprovalResponse,
  FileChangeRequestApprovalResponse,
  InitializeParams,
  PermissionsRequestApprovalResponse,
  ServerNotification,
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
import type { DynamicToolCallOutputContentItem } from "./generated/codex/v2/DynamicToolCallOutputContentItem.js";
import type { FileUpdateChange } from "./generated/codex/v2/FileUpdateChange.js";
import type { McpToolCallError } from "./generated/codex/v2/McpToolCallError.js";
import type { McpToolCallResult } from "./generated/codex/v2/McpToolCallResult.js";
import type { PatchChangeKind } from "./generated/codex/v2/PatchChangeKind.js";
import type { SandboxPolicy } from "./generated/codex/v2/SandboxPolicy.js";
import type { ThreadItem } from "./generated/codex/v2/ThreadItem.js";
import type { ThreadTokenUsage } from "./generated/codex/v2/ThreadTokenUsage.js";
import type { ToolRequestUserInputParams } from "./generated/codex/v2/ToolRequestUserInputParams.js";
import type { ToolRequestUserInputQuestion } from "./generated/codex/v2/ToolRequestUserInputQuestion.js";
import type { ToolRequestUserInputResponse } from "./generated/codex/v2/ToolRequestUserInputResponse.js";
import type { TokenUsageBreakdown } from "./generated/codex/v2/TokenUsageBreakdown.js";
import type { Turn } from "./generated/codex/v2/Turn.js";
import type { TurnPlanStep } from "./generated/codex/v2/TurnPlanStep.js";
import type { UserInput } from "./generated/codex/v2/UserInput.js";
import type { WebSearchAction } from "./generated/codex/v2/WebSearchAction.js";

type JsonObject = Record<string, unknown>;

/**
 * A Codex payload as it may arrive: the schema's keys, so a renamed key fails
 * to compile, but every value unknown, so reads still go through string() and
 * object(). Older binaries in the supported range send older shapes.
 */
type Loose<T> = { [K in keyof T]?: unknown };

function loose<T>(value: unknown): Loose<T> | undefined {
  return object(value) as Loose<T> | undefined;
}

/** The params Codex sends with notification `M`. */
type NotificationParams<M extends ServerNotification["method"]> = Extract<ServerNotification, { method: M }>["params"];

/** One kind of item in item/started and item/completed. */
type ItemOf<T extends ThreadItem["type"]> = Extract<ThreadItem, { type: T }>;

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
/** `scope` defaults to "turn". */
type CodexApprovalResponse = CommandExecutionRequestApprovalResponse | FileChangeRequestApprovalResponse | Defaulted<PermissionsRequestApprovalResponse, "scope">;

export interface JsonRpcMessage extends JsonObject {
  id?: string | number;
  method?: string;
  params?: JsonObject;
  result?: JsonObject;
  error?: { code?: number; message?: string };
}

interface PendingRequest {
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
}

interface PendingApproval {
  kind: string;
  params: JsonObject;
}

/** A Codex question the room has yet to answer, under the request id Codex is waiting on. */
interface PendingInput {
  rpcId: string | number;
  turnId: string | undefined;
  questions: AgentQuestion[];
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Codex reports a running token total per thread. The first report for a
 * thread (including a resumed one) counts only its latest request, so earlier
 * history is not charged to whoever prompted first.
 */
export function codexTokenUsage(params: Record<string, unknown> | undefined, totals: Map<string, number>): Extract<AgentEvent, { type: "turn.usage" }> | undefined {
  const p = params as Loose<NotificationParams<"thread/tokenUsage/updated">> | undefined;
  const threadId = string(p?.threadId);
  const usage = loose<ThreadTokenUsage>(p?.tokenUsage);
  const total = numberOrNull(loose<TokenUsageBreakdown>(usage?.total)?.totalTokens);
  const last = numberOrNull(loose<TokenUsageBreakdown>(usage?.last)?.totalTokens) ?? 0;
  if (!threadId || total === null) return undefined;
  const previous = totals.get(threadId) ?? total - last;
  totals.set(threadId, total);
  const tokens = Math.max(0, total - previous);
  return tokens > 0 ? { type: "turn.usage", threadId, turnId: string(p?.turnId) ?? "", tokens } : undefined;
}

/** `tokenUsage.last` is the latest model call, so its total is what the context holds now. */
export function codexContextUsage(params: Record<string, unknown> | undefined): Extract<AgentEvent, { type: "context.usage" }> | undefined {
  const p = params as Loose<NotificationParams<"thread/tokenUsage/updated">> | undefined;
  const threadId = string(p?.threadId);
  const usage = loose<ThreadTokenUsage>(p?.tokenUsage);
  const usedTokens = numberOrNull(loose<TokenUsageBreakdown>(usage?.last)?.totalTokens);
  const windowTokens = numberOrNull(usage?.modelContextWindow);
  if (!threadId || usedTokens === null || !windowTokens || windowTokens <= 0) return undefined;
  return { type: "context.usage", threadId, usedTokens, windowTokens };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

export function codexModels(result: JsonObject): AgentModel[] {
  const values = Array.isArray(result.data) ? result.data : Array.isArray(result.models) ? result.models : [];
  return values.flatMap((value) => {
    const model = object(value);
    const id = string(model?.id) ?? string(model?.slug);
    const slug = string(model?.model) ?? string(model?.slug);
    const displayName = string(model?.displayName) ?? string(model?.display_name);
    const defaultReasoningEffort = string(model?.defaultReasoningEffort) ?? string(model?.default_reasoning_level);
    if (!id || !slug || !displayName || !defaultReasoningEffort) return [];
    const effortValues = Array.isArray(model?.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts
      : Array.isArray(model?.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
    const supportedReasoningEfforts = effortValues.flatMap((option) => {
      const item = object(option);
      const reasoningEffort = string(item?.reasoningEffort) ?? string(item?.effort);
      if (!reasoningEffort) return [];
      return [{ reasoningEffort, description: string(item?.description) ?? "" }];
    });
    return [{
      id,
      model: slug,
      displayName,
      description: string(model?.description) ?? "",
      isDefault: model?.isDefault === true,
      defaultReasoningEffort,
      supportedReasoningEfforts,
    }];
  });
}

/** The model catalog Codex cached, read from the adapter's own environment so tests never see the developer's. */
async function cachedCodexModels(environment: NodeJS.ProcessEnv | undefined): Promise<AgentModel[]> {
  const codexDirectory = environment?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || path.join(environment?.HOME ?? homedir(), ".codex");
  try {
    const cache = object(JSON.parse(await readFile(path.join(codexDirectory, "models_cache.json"), "utf8")));
    return cache ? codexModels(cache) : [];
  } catch {
    return [];
  }
}

/**
 * How the adapter answers each server request Codex can send. Exhaustive, so
 * a method added by a regeneration fails to compile until it has a route: an
 * unanswered request blocks Codex's turn.
 * - approval: routed to the room as approval.requested.
 * - input: routed to the room as input.requested; secret questions are declined.
 * - decline: answered with a refusal Codex accepts.
 * - unsupported: answered with -32601 and broadcast as agent.error.
 */
export const serverRequestRoute = {
  "item/commandExecution/requestApproval": "approval",
  "item/fileChange/requestApproval": "approval",
  "item/permissions/requestApproval": "approval",
  "mcpServer/elicitation/request": "decline",
  "item/tool/requestUserInput": "input",
  "item/tool/call": "unsupported",
  "account/chatgptAuthTokens/refresh": "unsupported",
  "attestation/generate": "unsupported",
  // Deprecated v1 approvals; Codex sends the v2 item/*/requestApproval forms to v2 clients.
  "applyPatchApproval": "unsupported",
  "execCommandApproval": "unsupported",
} as const satisfies Record<ServerRequest["method"], "approval" | "input" | "decline" | "unsupported">;

type ServerRequestRoute = (typeof serverRequestRoute)[keyof typeof serverRequestRoute];

/** The route for a server request, including methods newer than the vendored schema. */
export function serverRequestRouteFor(method: string): ServerRequestRoute {
  if (Object.hasOwn(serverRequestRoute, method)) return serverRequestRoute[method as keyof typeof serverRequestRoute];
  // A newer Codex's approval is still recognised by name and goes to the room; anything else is refused.
  return method.endsWith("/requestApproval") ? "approval" : "unsupported";
}

/**
 * The notifications the adapter acts on (normalizeCodexMessage and handleLine).
 * Not exhaustive: Codex adds notifications often and ignoring one is safe.
 * The check catches a renamed or misspelled method.
 */
export const handledNotifications = [
  "item/reasoning/summaryTextDelta",
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/fileChange/patchUpdated",
  "item/mcpToolCall/progress",
  "turn/started",
  "turn/completed",
  "turn/plan/updated",
  "item/commandExecution/outputDelta",
  "item/started",
  "item/completed",
  "thread/tokenUsage/updated",
  "serverRequest/resolved",
  "error",
  "warning",
  "guardianWarning",
  "model/rerouted",
  "configWarning",
  "deprecationNotice",
  "account/rateLimits/updated",
] as const satisfies readonly ServerNotification["method"][];

/** One file in a Codex patch. */
export interface CodexFileChange {
  path: string;
  kind: "add" | "delete" | "update";
  movePath?: string;
  /** The change itself, for the approval; steps never carry it. */
  diff?: string;
}

/**
 * What normalizeCodexMessage remembers between messages: each patch's files,
 * for its steps and for the approval Codex asks for it, which names no file.
 */
export interface CodexNormalizationState {
  /** Each file-change item's latest files, least recently updated first. */
  fileChanges: Map<string, CodexFileChange[]>;
  /** The step ids each file-change item has started. */
  startedFileSteps: Map<string, Set<string>>;
  /** The workspace, so steps show workspace-relative paths. */
  cwd?: string;
  /** The kind of the transient status on the room's working line, cleared when Codex next makes progress. */
  statusShown?: string | undefined;
  /** Turns whose failure an `error` notification already reported, so turn/completed does not report it again. */
  erroredTurns?: Set<string>;
  /** When the plan's exhausted usage window resets (epoch ms), from Codex's latest rate-limit update. */
  limitResetsAt?: number | undefined;
}

/** Codex errors that mean the host's plan or budget is used up: the room holds its queue rather than send more prompts into it. */
const usageLimitErrors: ReadonlySet<string> = new Set(["usageLimitExceeded", "rateLimitExceeded", "sessionBudgetExceeded", "apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded", "gatewaySpendLimitExceeded"]);

/** The latest reset of a rate-limit window that is used up, in epoch ms; Codex sends seconds. */
function exhaustedWindowReset(snapshot: JsonObject | undefined): number | undefined {
  let latest: number | undefined;
  for (const window of [object(snapshot?.primary), object(snapshot?.secondary)]) {
    const used = typeof window?.usedPercent === "number" ? window.usedPercent : undefined;
    const resetsAt = typeof window?.resetsAt === "number" && Number.isFinite(window.resetsAt) ? window.resetsAt : undefined;
    if (used === undefined || used < 100 || resetsAt === undefined) continue;
    const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
    latest = latest === undefined ? ms : Math.max(latest, ms);
  }
  return latest;
}

export function createCodexNormalizationState(cwd?: string): CodexNormalizationState {
  return { fileChanges: new Map(), startedFileSteps: new Map(), ...(cwd ? { cwd } : {}) };
}

/** File-change items remembered at once (they carry diffs); older ones are forgotten first, and all at turn/completed. */
const rememberedFileChanges = 64;
/** Above this many files a patch shows as one step, so it cannot flood the timeline. */
const maxFileSteps = 10;
const fileStepNames = { add: "Write file", delete: "Delete file", update: "Edit file" } as const;

/** A patch's files from FileUpdateChange[]; `kind` is `{type, move_path}`. */
function parseChanges(raw: unknown): CodexFileChange[] {
  return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    const change = loose<FileUpdateChange>(entry);
    const filePath = string(change?.path);
    if (!filePath) return [];
    const kind = object(change?.kind) as Loose<Extract<PatchChangeKind, { type: "update" }>> | undefined;
    const type = string(kind?.type) ?? string(change?.kind);
    const movePath = string(kind?.move_path), diff = string(change?.diff);
    return [{ path: filePath, kind: type === "add" || type === "delete" ? type : "update", ...(movePath ? { movePath } : {}), ...(diff !== undefined ? { diff } : {}) }];
  });
}

/** A path as the room sees it: relative to the workspace, with `/` separators, when it is inside it (see roomPath). */
const shownPath = (filePath: string, cwd: string | undefined): string => roomPath(cwd, filePath);

function fileChangeSummary(change: CodexFileChange, cwd: string | undefined): string {
  const move = change.movePath ? ` → ${shownPath(change.movePath, cwd)}` : "";
  return `${fileStepNames[change.kind]}: ${shownPath(change.path, cwd)}${move}`;
}

interface FileStep { itemId: string; displayName: string; summary: string; preview: JsonObject }

/** A patch's steps: one per file, or a single `${id}:all` step above maxFileSteps files. Previews carry no diff; the turn diff has the content. */
function fileSteps(id: string, changes: CodexFileChange[], cwd: string | undefined): FileStep[] {
  if (changes.length > maxFileSteps) {
    const names = changes.slice(0, 3).map((change) => shownPath(change.path, cwd)).join(", ");
    return [{ itemId: `${id}:all`, displayName: "Edit files", summary: `Edit ${changes.length} files: ${names}…`, preview: { files: changes.length } }];
  }
  return changes.map((change, index) => ({
    itemId: `${id}:${index}`,
    displayName: fileStepNames[change.kind],
    summary: fileChangeSummary(change, cwd),
    preview: { path: change.path, kind: change.kind, ...(change.movePath ? { movePath: change.movePath } : {}) },
  }));
}

function recordFileChanges(state: CodexNormalizationState, id: string, changes: CodexFileChange[]): void {
  state.fileChanges.delete(id);
  state.fileChanges.set(id, changes);
  for (const oldest of state.fileChanges.keys()) {
    if (state.fileChanges.size <= rememberedFileChanges) break;
    state.fileChanges.delete(oldest);
    state.startedFileSteps.delete(oldest);
  }
}

/** tool.started for each of the patch's steps not started yet. */
function startFileSteps(state: CodexNormalizationState, base: { threadId: string; turnId: string }, id: string): AgentEvent[] {
  const started = state.startedFileSteps.get(id) ?? new Set<string>();
  state.startedFileSteps.set(id, started);
  return fileSteps(id, state.fileChanges.get(id) ?? [], state.cwd).flatMap((step): AgentEvent[] => {
    if (started.has(step.itemId)) return [];
    started.add(step.itemId);
    return [{ type: "tool.started", ...base, itemId: step.itemId, toolName: "apply_patch", displayName: step.displayName, summary: step.summary, preview: step.preview }];
  });
}

/** Missing starts, then tool.completed for every step the patch started. */
function completeFileSteps(state: CodexNormalizationState, base: { threadId: string; turnId: string }, id: string, status: string | undefined): AgentEvent[] {
  const events = startFileSteps(state, base, id);
  const names = new Map(fileSteps(id, state.fileChanges.get(id) ?? [], state.cwd).map((step) => [step.itemId, step.displayName]));
  const outcome = status === "failed" || status === "declined" ? "failed" : "completed";
  for (const stepId of state.startedFileSteps.get(id) ?? []) {
    events.push({
      type: "tool.completed",
      ...base,
      itemId: stepId,
      toolName: "apply_patch",
      displayName: names.get(stepId) ?? (stepId.endsWith(":all") ? "Edit files" : "Edit file"),
      status: outcome,
      ...(status === "declined" ? { output: "Declined" } : {}),
    });
  }
  return events;
}

/** What a file-change approval adds to Codex's params, which name no file, so the room sees what it approves. */
function fileChangeApprovalDetails(changes: CodexFileChange[], cwd: string | undefined): JsonObject {
  const summaries = changes.map((change) => fileChangeSummary(change, cwd));
  return {
    title: "Allow Codex to change files?",
    summary: summaries.slice(0, 5).join("; ") + (summaries.length > 5 ? "; …" : ""),
    paths: changes.flatMap((change) => change.movePath ? [change.path, change.movePath] : [change.path]),
  };
}

const accessLabels: Record<string, string> = { read: "Read", write: "Write", deny: "Deny" };

/**
 * One line per extra permission a permissions request asks for. The adapter resolves a request first
 * (resolvedPermissions), so each target is an absolute path or pattern; a special path is spelled out whole.
 */
function permissionLines(permissions: JsonObject | undefined): string[] {
  const lines: string[] = [];
  if (object(permissions?.network)?.enabled === true) lines.push("Network access");
  const fileSystem = object(permissions?.fileSystem);
  for (const access of ["read", "write"] as const) {
    for (const entry of Array.isArray(fileSystem?.[access]) ? fileSystem[access] : []) if (string(entry)) lines.push(`${accessLabels[access]}: ${string(entry)}`);
  }
  for (const raw of Array.isArray(fileSystem?.entries) ? fileSystem.entries : []) {
    const entry = object(raw), where = object(entry?.path), access = string(entry?.access);
    const target = string(where?.path) ?? string(where?.pattern) ?? JSON.stringify(where?.value ?? where ?? null);
    lines.push(`${accessLabels[access ?? ""] ?? access ?? "Access"}: ${target}`);
  }
  // Codex can name one target in both the legacy list and an entry; the room needs to read it once.
  return [...new Set(lines)];
}

/**
 * The typed request a Codex approval shows the room (see ApprovalRequest), from its params and the patch cache. Pure;
 * undefined for an approval method this version does not know, which clients show from `details`.
 */
export function codexApprovalRequest(method: string, params: JsonObject, fileChanges: Map<string, CodexFileChange[]>, cwd?: string): ApprovalRequest | undefined {
  const reason = string(params.reason)?.trim() || undefined, at = string(params.cwd);
  if (method === "item/commandExecution/requestApproval" satisfies ServerRequest["method"]) {
    const network = object(params.networkApprovalContext);
    const command = Array.isArray(params.command) ? shellCommand(params.command) : string(params.command);
    const title = params.kind === "writeStdin" ? "Send input to a running command" : network ? `Allow Codex to reach ${string(network.host) ?? "the network"}?` : "Allow Codex to run a command?";
    // Access the command asks for beyond the sandbox, which allowing it grants for that run.
    const permissions = permissionLines(object(params.additionalPermissions));
    return { kind: network ? "network" : "command", title, ...(command ? { command } : {}), ...(at ? { cwd: at } : {}), ...(reason ? { reason } : {}), ...(permissions.length ? { permissions } : {}) };
  }
  if (method === "item/fileChange/requestApproval" satisfies ServerRequest["method"]) {
    const changes = fileChanges.get(string(params.itemId) ?? "");
    const grantRoot = string(params.grantRoot);
    const why = [reason, grantRoot ? `Also asks to allow writes under ${grantRoot}` : undefined].filter(Boolean).join("\n");
    return {
      kind: "file-change", title: changes?.length ? "Allow Codex to change files?" : "Codex wants to change files",
      files: (changes ?? []).map((change) => ({ path: shownPath(change.path, cwd), change: "patch", operation: change.kind, diff: change.diff ?? "", ...(change.movePath ? { movePath: shownPath(change.movePath, cwd) } : {}) })),
      ...(why ? { reason: why } : {}),
    };
  }
  if (method === "item/permissions/requestApproval" satisfies ServerRequest["method"]) {
    return { kind: "permissions", title: "Allow Codex more access?", permissions: permissionLines(object(params.permissions)), ...(at ? { cwd: at } : {}), ...(reason ? { reason } : {}) };
  }
  return undefined;
}

function durationField(value: unknown): { durationMs?: number } {
  return typeof value === "number" ? { durationMs: value } : {};
}

/** The text parts of a tool result, capped. */
function textParts(parts: unknown, type: string): string {
  const texts = (Array.isArray(parts) ? parts : []).flatMap((part) => {
    const entry = object(part);
    return entry?.type === type && typeof entry.text === "string" ? [entry.text] : [];
  });
  return safePreview(texts.join("\n"));
}

/** A tool step's started and completed events: MCP and dynamic tool calls share them. */
function callEvents(
  started: boolean,
  step: { threadId: string; turnId: string; itemId: string; toolName: string; displayName: string },
  input: unknown,
  completion: { failed: boolean; output: string; durationMs?: number },
): AgentEvent[] {
  if (started) {
    const args = compactPreview(input);
    return [{ type: "tool.started", ...step, summary: args ? `${step.displayName}: ${args}` : step.displayName, ...(input !== undefined ? { preview: input } : {}) }];
  }
  return [{
    type: "tool.completed",
    ...step,
    status: completion.failed ? "failed" : "completed",
    ...(completion.durationMs !== undefined ? { durationMs: completion.durationMs } : {}),
    ...(completion.output ? { output: completion.output } : {}),
  }];
}

/**
 * Codex messages as room events. Plural because one patch is several steps,
 * and stateful because a patch's files arrive before the approval for it.
 *
 * Not shown, on purpose: subAgentActivity, collabAgentToolCall, hookPrompt,
 * functionCallOutput, enteredReviewMode/exitedReviewMode, sleep,
 * imageGeneration and userMessage items (the room already has the prompt),
 * and the deprecated v1 applyPatchApproval and execCommandApproval requests
 * (serverRequestRoute answers those). Unknown items produce nothing.
 */
export function normalizeCodexMessage(message: JsonRpcMessage, state: CodexNormalizationState = createCodexNormalizationState()): AgentEvent[] {
  const events = normalizeCodexEvent(message, state);
  const progress = message.method === "item/started" || message.method === "item/agentMessage/delta" || message.method === "item/reasoning/summaryTextDelta";
  if (!progress || !state.statusShown) return events;
  // Codex is moving again: the retry on the working line is over.
  const p = object(message.params);
  const clear = agentStatus(string(p?.threadId) ?? "", state.statusShown, "", { turnId: string(p?.turnId), transient: true });
  state.statusShown = undefined;
  return [clear, ...events];
}

/** Codex's errors, warnings and reroutes, as statuses (or, for a final error, agent.error). */
function codexStatus(method: string, params: JsonObject, state: CodexNormalizationState): AgentEvent[] {
  const threadId = string(params.threadId) ?? "";
  if (method === "account/rateLimits/updated") {
    // Only remembered: the usage-limit error that follows says when the limit lifts.
    const resetsAt = exhaustedWindowReset(object(params.rateLimits));
    if (resetsAt !== undefined) state.limitResetsAt = resetsAt;
    return [];
  }
  if (method === "error") {
    const p = params as Loose<NotificationParams<"error">>;
    const turnId = string(p.turnId);
    const message = string(object(p.error)?.message) ?? "Codex reported an error";
    if (p.willRetry === true) {
      state.statusShown = "retrying";
      return [agentStatus(threadId, "retrying", `Codex error: ${message.slice(0, 300)}`, { turnId, transient: true })];
    }
    if (turnId) (state.erroredTurns ??= new Set()).add(turnId);
    const info = object(p.error)?.codexErrorInfo;
    if (typeof info === "string" && usageLimitErrors.has(info)) {
      // As Claude's rejected rate_limit_event: the room pauses its queue until the reset, when Codex said when.
      const until = state.limitResetsAt !== undefined && state.limitResetsAt > Date.now() ? state.limitResetsAt : undefined;
      state.statusShown = "rate-limited";
      return [{ type: "agent.error", message }, agentStatus(threadId, "rate-limited", "Codex usage limit reached", { turnId, transient: true, tone: "warning", ...(until !== undefined ? { until } : {}) })];
    }
    return [{ type: "agent.error", message }];
  }
  if (method === "warning" || method === "guardianWarning") {
    const message = string(params.message);
    return message ? [agentStatus(threadId, "warning", message, { tone: "warning" })] : [];
  }
  if (method === "model/rerouted") {
    // Per turn: the thread's configured model is unchanged, so the room's config is too.
    const p = params as Loose<NotificationParams<"model/rerouted">>;
    const from = string(p.fromModel) ?? "the selected model";
    const to = string(p.toModel) ?? "another model";
    return [agentStatus(threadId, "model-rerouted", `Codex switched from ${from} to ${to}`, { turnId: string(p.turnId) })];
  }
  return [];
}

const codexStatusMethods = new Set<string>(["error", "warning", "guardianWarning", "model/rerouted", "account/rateLimits/updated"] satisfies (typeof handledNotifications)[number][]);

function normalizeCodexEvent(message: JsonRpcMessage, state: CodexNormalizationState): AgentEvent[] {
  const params = object(message.params);
  if (message.method && codexStatusMethods.has(message.method) && message.id === undefined && params) return codexStatus(message.method, params, state);

  if ((message.method === "item/reasoning/summaryTextDelta" || message.method === "item/agentMessage/delta" || message.method === "item/plan/delta") && params) {
    const p = params as Loose<NotificationParams<"item/reasoning/summaryTextDelta"> & NotificationParams<"item/agentMessage/delta"> & NotificationParams<"item/plan/delta">>;
    return [{
      type: message.method === "item/reasoning/summaryTextDelta" ? "agent.reasoning.delta" : "agent.message.delta",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      itemId: string(p.itemId) ?? "",
      text: string(p.delta) ?? "",
    }];
  }

  if (message.method === "turn/started" && params) {
    const p = params as Loose<NotificationParams<"turn/started">>;
    const turn = loose<Turn>(p.turn);
    return [{
      type: "turn.started",
      threadId: string(p.threadId) ?? "",
      turnId: string(turn?.id) ?? "",
    }];
  }

  if (message.method === "turn/completed" && params) {
    const p = params as Loose<NotificationParams<"turn/completed">>;
    const turn = loose<Turn>(p.turn);
    const status = string(turn?.status);
    const turnId = string(turn?.id) ?? "";
    const reported = state.erroredTurns?.delete(turnId) === true;
    const failure = status === "failed" && !reported ? string(object(turn?.error)?.message) : undefined;
    if (state.statusShown) state.statusShown = undefined;
    // Every patch of the turn has completed; its diffs are no longer needed.
    state.fileChanges.clear(); state.startedFileSteps.clear();
    return [
      ...(failure ? [{ type: "agent.error" as const, message: failure }] : []),
      { type: "turn.completed", threadId: string(p.threadId) ?? "", turnId, ...(status ? { status } : {}) },
    ];
  }

  if (message.method === "turn/plan/updated" && params) {
    const p = params as Loose<NotificationParams<"turn/plan/updated">>;
    const steps = Array.isArray(p.plan) ? p.plan : [];
    const items = steps.flatMap((raw) => {
      const step = loose<TurnPlanStep>(raw);
      const label = string(step?.step)?.trim();
      return label ? [{ text: label, status: planItemStatus(step?.status) }] : [];
    }).slice(0, 50);
    const explanation = string(p.explanation)?.trim();
    return [{
      type: "plan.updated",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      items,
      ...(explanation ? { explanation } : {}),
    }];
  }

  if (message.method === "item/commandExecution/outputDelta" && params) {
    const p = params as Loose<NotificationParams<"item/commandExecution/outputDelta">>;
    return [{
      type: "command.output",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      itemId: string(p.itemId) ?? "",
      text: string(p.delta) ?? "",
    }];
  }

  if (message.method === "item/mcpToolCall/progress" && params) {
    const p = params as Loose<NotificationParams<"item/mcpToolCall/progress">>;
    const text = string(p.message);
    return text ? [{ type: "tool.output", threadId: string(p.threadId) ?? "", turnId: string(p.turnId) ?? "", itemId: string(p.itemId) ?? "", text: `${text}\n` }] : [];
  }

  if (message.method === "item/fileChange/patchUpdated" && params) {
    // The patch as Codex now has it: it can name files item/started did not.
    const p = params as Loose<NotificationParams<"item/fileChange/patchUpdated">>;
    const id = string(p.itemId);
    if (!id) return [];
    recordFileChanges(state, id, parseChanges(p.changes));
    return startFileSteps(state, { threadId: string(p.threadId) ?? "", turnId: string(p.turnId) ?? "" }, id);
  }

  if ((message.method === "item/started" || message.method === "item/completed") && params) {
    // item/started and item/completed carry the same keys apart from their timestamps.
    const p = params as Loose<NotificationParams<"item/started"> & NotificationParams<"item/completed">>;
    const base = { threadId: string(p.threadId) ?? "", turnId: string(p.turnId) ?? "" };
    const started = message.method === "item/started";
    const kind = loose<ThreadItem>(p.item)?.type;
    const id = string(loose<ThreadItem>(p.item)?.id) ?? "";

    if (kind === "agentMessage" || kind === "plan") {
      if (started) return [];
      const item = loose<ItemOf<"agentMessage"> | ItemOf<"plan">>(p.item);
      return [{ type: "agent.message.completed", ...base, itemId: id, text: string(item?.text) ?? "" }];
    }

    if (kind === "reasoning") {
      if (started) return [];
      const item = loose<ItemOf<"reasoning">>(p.item);
      const summary = Array.isArray(item?.summary)
        ? item.summary.filter((part): part is string => typeof part === "string").join("\n")
        : "";
      return [{ type: "agent.reasoning.completed", ...base, itemId: id, text: summary }];
    }

    if (kind === "contextCompaction") {
      const step = { ...base, itemId: id, toolName: "compact", displayName: "Compact" };
      return [started
        ? { type: "tool.started", ...step, summary: "Summarizing the conversation to free context" }
        : { type: "tool.completed", ...step, status: "completed" }];
    }

    if (kind === "commandExecution") {
      const item = loose<ItemOf<"commandExecution">>(p.item);
      if (started) {
        const cwd = string(item?.cwd);
        return [{ type: "command.started", ...base, itemId: id, command: string(item?.command) ?? "", ...(cwd ? { cwd } : {}) }];
      }
      const output = string(item?.aggregatedOutput);
      return [{ type: "command.exited", ...base, itemId: id, exitCode: numberOrNull(item?.exitCode), ...(output ? { output } : {}) }];
    }

    if (kind === "fileChange") {
      if (!id) return [];
      const item = loose<ItemOf<"fileChange">>(p.item);
      const changes = parseChanges(item?.changes);
      // A completed item lists the patch as applied; an empty list keeps what was seen before.
      if (started || changes.length || !state.fileChanges.has(id)) recordFileChanges(state, id, changes);
      return started ? startFileSteps(state, base, id) : completeFileSteps(state, base, id, string(item?.status));
    }

    if (kind === "mcpToolCall") {
      const item = loose<ItemOf<"mcpToolCall">>(p.item);
      const server = string(item?.server) ?? "mcp";
      const tool = string(item?.tool) ?? "tool";
      const error = string(loose<McpToolCallError>(item?.error)?.message);
      return callEvents(started, { ...base, itemId: id, toolName: `mcp__${server}__${tool}`, displayName: mcpDisplayName(server, tool) }, item?.arguments, {
        failed: item?.status === "failed" || object(item?.error) !== undefined,
        output: textParts(loose<McpToolCallResult>(item?.result)?.content, "text") || (error ? safePreview(error) : ""),
        ...durationField(item?.durationMs),
      });
    }

    if (kind === "dynamicToolCall") {
      const item = loose<ItemOf<"dynamicToolCall">>(p.item);
      const namespace = string(item?.namespace);
      const tool = string(item?.tool) ?? "tool";
      return callEvents(started, { ...base, itemId: id, toolName: namespace ? `${namespace}__${tool}` : tool, displayName: mcpDisplayName(namespace ?? "tool", tool) }, item?.arguments, {
        failed: item?.status === "failed" || item?.success === false,
        output: textParts(item?.contentItems, "inputText" satisfies DynamicToolCallOutputContentItem["type"]),
        ...durationField(item?.durationMs),
      });
    }

    if (kind === "webSearch") {
      const item = loose<ItemOf<"webSearch">>(p.item);
      const action = object(item?.action) as Loose<Omit<Extract<WebSearchAction, { type: "search" }>, "type"> & Omit<Extract<WebSearchAction, { type: "findInPage" }>, "type">> | undefined;
      const queries = Array.isArray(action?.queries) ? action.queries : [];
      const target = [item?.query, action?.query, queries.find((query) => string(query)?.trim()), action?.url, action?.pattern]
        .map((value) => string(value)?.trim()).find(Boolean) ?? "";
      const step = { ...base, itemId: id, toolName: "web_search", displayName: "Web search" };
      // Codex often fills in the query only on completion, so the step's output names it.
      return [started
        ? { type: "tool.started", ...step, summary: target ? `Web search: ${target}` : "Web search" }
        : { type: "tool.completed", ...step, status: "completed", ...(target ? { output: target } : {}) }];
    }

    if (kind === "imageView") {
      const item = loose<ItemOf<"imageView">>(p.item);
      const imagePath = string(item?.path) ?? "";
      const step = { ...base, itemId: id, toolName: "view_image", displayName: "View image" };
      return [started
        ? { type: "tool.started", ...step, summary: imagePath ? `View image: ${shownPath(imagePath, state.cwd)}` : "View image", ...(imagePath ? { preview: { path: imagePath } } : {}) }
        : { type: "tool.completed", ...step, status: "completed" }];
    }
    return [];
  }

  const request = message.method;
  if (request && message.id !== undefined && params && serverRequestRouteFor(request) === "approval") {
    // Codex names no file in a file-change approval; the files come from the item it belongs to.
    // The raw params stay for older parsers. An unknown item adds nothing.
    const changes = request === "item/fileChange/requestApproval" satisfies ServerRequest["method"] ? state.fileChanges.get(string(params.itemId) ?? "") : undefined;
    const typed = codexApprovalRequest(request, params, state.fileChanges, state.cwd);
    return [{
      type: "approval.requested",
      requestId: message.id,
      approvalKind: request,
      details: changes?.length ? { ...params, ...fileChangeApprovalDetails(changes, state.cwd) } : params,
      ...(typed ? { request: typed } : {}),
    }];
  }

  return [];
}

/** The modes Codex takes, its default first. */
const codexPermissionModes: readonly AgentPermissionMode[] = ["sandboxed", "ask", "auto-edit", "plan"];

/**
 * Codex's default mode: the policy Codex rooms have always had, so rooms
 * saved before Codex had modes behave as they did. The CLI's defaultAgentMode
 * and the extension's multicode.codexMode default are kept equal to it by tests.
 */
const defaultCodexPermissionMode: AgentPermissionMode = "sandboxed";

/**
 * Prompts come from every room participant, not only the host, so the thread
 * never inherits the host's own approval or sandbox settings. `sandboxed`
 * keeps `on-request`: Codex works in the workspace sandbox without asking and
 * asks the room before stepping outside it. The other modes use `untrusted`,
 * where only Codex's known-safe read-only commands (ls, cat, git status…) run
 * without asking; the adapter then accepts or declines per mode.
 */
function codexApprovalPolicy(mode: AgentPermissionMode): "on-request" | "untrusted" {
  return mode === "sandboxed" ? "on-request" : "untrusted";
}

/** The workspace sandbox an older Codex leaves out of its thread response. */
const defaultWorkspaceSandbox: SandboxPolicy = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const readOnlySandbox: SandboxPolicy = { type: "readOnly", networkAccess: false };

/** What the turn policy for a mode depends on besides the mode. */
interface CodexPolicyContext {
  /** Threads run under MultiCode's permission profile, which replaces the sandbox setting. */
  profileActive: boolean;
  /** The workspace sandbox the thread reported (without the profile). */
  workspaceSandbox: SandboxPolicy;
  /** Codex lists a `plan` collaboration mode (collaborationMode/list). */
  supportsPlanMode: boolean;
  /** The model and effort a collaboration mode must name; without a model none is sent. */
  model?: string | undefined;
  effort?: string | undefined;
}

/** The policy Codex holds for a thread, as the adapter tracks it; `key` compares policies. */
interface CodexAdapterPolicyState { key: string; approval: "on-request" | "untrusted"; collaboration: string | undefined }

type CodexTurnPolicy = Pick<TurnStartParams, "approvalPolicy" | "approvalsReviewer" | "sandboxPolicy" | "permissions" | "collaborationMode">;

/**
 * The turn/start policy for a mode; Codex keeps each field for later turns.
 * Plan runs read-only, except under the profile, whose kernel read denies
 * matter more; either way the adapter declines every change and command
 * that asks. `developer_instructions: null` asks Codex for its built-in
 * instructions.
 */
export function codexTurnPolicy(mode: AgentPermissionMode, context: CodexPolicyContext): CodexTurnPolicy {
  const plan = mode === "plan";
  return {
    approvalPolicy: codexApprovalPolicy(mode),
    approvalsReviewer: "user",
    ...(context.profileActive ? { permissions: codexRoomProfileId } : { sandboxPolicy: plan ? readOnlySandbox : context.workspaceSandbox }),
    ...(context.supportsPlanMode && context.model
      ? { collaborationMode: { mode: plan ? "plan" : "default", settings: { model: context.model, reasoning_effort: context.effort ?? null, developer_instructions: null } } }
      : {}),
  };
}

/**
 * Why a thread's effective policy can't carry the room's mode, from Codex's
 * thread/start or thread/resume response; undefined when it can. A thread
 * under MultiCode's profile reports the profile's legacy translation as its
 * sandbox, so only the approval policy and reviewer are checked there.
 */
export function refusedThreadPolicy(result: Record<string, unknown>, requested: "on-request" | "untrusted", profileApplied: boolean): string | undefined {
  const sandbox = string(object(result.sandbox)?.type);
  if (!profileApplied && (sandbox === "dangerFullAccess" || sandbox === "externalSandbox")) {
    return `Codex's own configuration runs this conversation with sandbox ${sandbox}, so anyone who can prompt the room could run any command on this computer. Remove the sandbox_mode setting (or the managed requirement) that sets it from Codex's config, then start the room again`;
  }
  const approval = result.approvalPolicy;
  if (approval !== undefined && approval !== null && approval !== requested) {
    return `Codex's own configuration (config.toml or a managed requirements file) sets approval policy ${JSON.stringify(approval)} instead of "${requested}", so MultiCode can't keep the room's approval mode. Remove that approval_policy override, then start the room again`;
  }
  // Another reviewer (Codex's auto-review subagent) would decide requests to leave the sandbox without the room seeing them.
  const reviewer = result.approvalsReviewer;
  if (reviewer !== undefined && reviewer !== null && reviewer !== "user") {
    return `Codex's own configuration (config.toml or a managed requirements file) sends approval requests to reviewer ${JSON.stringify(reviewer)} instead of the room's reviewers. Remove that approvals_reviewer setting or requirement, then start the room again`;
  }
  return undefined;
}

/** collaborationMode/list, which the vendored schema leaves out (EXPERIMENTAL). */
interface CollaborationModeListParams { cursor?: string | null }

/** What the room is told when plan mode turns a change away. */
const planDeclinedNotice = "Plan mode is read-only; Codex was not allowed to change files or run commands";

/** The pending-approval kind of a plan the room approves before Codex implements it; Codex itself is never asked. */
const codexPlanKind = "codex.plan";

/** What Codex is told once the room approves its plan. */
const implementPlanText = "Implement the plan.";

type TurnCompleted = Extract<AgentEvent, { type: "turn.completed" }>;

/** A room turn held open for a plan approval: the request, and the turn.completed the room turn ends with. */
interface HeldTurn { requestId: string; completion: TurnCompleted }

/** A held turn's continuation until Codex answers its turn/start: `interrupt` once a stop came meanwhile, `released` once the room turn ended. */
interface Continuation { held: HeldTurn; interrupt?: boolean; released?: boolean }

/**
 * The approval for a plan Codex finished in plan mode. The same details as
 * Claude's ExitPlanMode, which every client already shows as a plan approval.
 */
function codexPlanApproval(requestId: string, plan: string): Extract<AgentEvent, { type: "approval.requested" }> {
  return {
    type: "approval.requested",
    requestId,
    approvalKind: codexPlanKind,
    details: { toolName: "ExitPlanMode", displayName: "Plan approval", title: "Approve this plan?", input: { plan }, summary: "Plan approval" },
    request: { kind: "plan", title: "Approve this plan?", toolName: "ExitPlanMode", plan, options: planApprovalOptions() },
  };
}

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

/**
 * Host variables commands Codex runs get on top of its core set: the locale (and every LC_*), the terminal type, the
 * SSH agent socket, CA-bundle paths, where toolchains and their caches live (a sandboxed build has no network to fetch
 * them again), the XDG base directories, and the Windows system variables programs need to start, which Codex's core
 * set may lack. None holds a secret; tokens and proxy settings (a proxy URL can carry a password) stay out.
 */
const codexCommandVariables = new Set([
  "LANG", "LANGUAGE", "TERM", "SSH_AUTH_SOCK", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
  "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "GOPATH", "GOROOT", "GOMODCACHE", "GOCACHE", "JAVA_HOME", "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV",
  "PYENV_ROOT", "NVM_DIR", "PNPM_HOME", "BUN_INSTALL", "DOTNET_ROOT", "ANDROID_HOME", "ANDROID_SDK_ROOT",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMW6432", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS",
]);

/**
 * `-c` overrides every `codex app-server` MultiCode starts gets, with or
 * without the permission profile; they touch only that process, never
 * config.toml. Commands Codex runs get only its core variables (HOME, PATH,
 * SHELL, USER, TMPDIR and the like) plus codexCommandVariables, copied from
 * `environment` (Codex's own) into `shell_environment_policy.set`, not the
 * host's whole environment with its tokens. The host's own `set` entries in
 * config.toml still apply. Room threads neither use the host's Codex
 * memories nor add to them.
 */
export function codexRoomLaunchFlags(environment: NodeJS.ProcessEnv = process.env): string[] {
  const passed = Object.entries(environment).flatMap(([name, value]) =>
    value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && (codexCommandVariables.has(name.toUpperCase()) || /^LC_[A-Z]+$/i.test(name)) ? [[name, value] as const] : []);
  return [
    "-c", "shell_environment_policy.inherit=\"core\"",
    ...passed.flatMap(([name, value]) => ["-c", `shell_environment_policy.set.${name}=${tomlString(value)}`]),
    "-c", "memories.use_memories=false",
    "-c", "memories.generate_memories=false",
  ];
}

/**
 * The per-thread `config` that turns off the host's own MCP servers (each
 * server `config/read` lists, project layers included), ChatGPT apps and
 * installed Codex plugins, whose bundled MCP servers `config/read` may not
 * list, so a room thread never reaches the host's tools and accounts. Throws
 * when the answer has no config to read the servers from.
 */
export function codexRoomThreadConfig(configRead: JsonObject): { mcp_servers: Record<string, { enabled: false }>; features: { apps: false; plugins: false } } {
  const config = object(configRead.config);
  if (!config) throw new Error("Codex did not report its configuration, so MultiCode can't turn off the host's MCP servers for the room");
  const servers = config.mcp_servers ?? null;
  const listed = servers === null ? {} : object(servers);
  if (!listed) throw new Error("Codex reported its MCP servers in a form MultiCode can't read, so it can't turn them off for the room");
  return {
    mcp_servers: Object.fromEntries(Object.keys(listed).map((name) => [name, { enabled: false } as const])),
    features: { apps: false, plugins: false },
  };
}

/** What a Codex that rejects a `-c` override prints before exiting. */
const configErrorPattern = /invalid type|unknown (field|variant)|missing field|invalid value|error loading config|failed to (load|parse) config|`permissions`|default_permissions|permission profile/i;

/** A Codex that exited before answering initialize; start() may retry it without the profile. */
class CodexEarlyExit extends Error {}

/** A profile probe or self-test request Codex did not answer in time. */
class CodexProbeTimeout extends Error {}

/**
 * How much of MultiCode's policy Codex enforces in this process. Host-local:
 * the room sees only `enforcement`, through the policy statement.
 */
interface CodexSandboxStatus {
  /** `full` once the MultiCode profile is active on the thread and passed its self-test. */
  enforcement: "full" | "partial";
  cause?: CodexSandboxCause;
  /** Why enforcement is partial. */
  reason?: string;
  /** Gaps that do not make enforcement partial, such as a workspace scan that stopped early. */
  warnings: string[];
}

const sandboxReasons: Record<CodexSandboxCause, string> = {
  "not-configured": "MultiCode's permission profile is not configured for this Codex adapter",
  unsupported: "Codex does not offer MultiCode's permission profile, so its commands can read MultiCode's room secrets and the host's credentials",
  rejected: "Codex did not start with MultiCode's permission profile, so MultiCode restarted it with its older sandbox, whose commands can read MultiCode's room secrets. Codex's output in the host's agent log says why; a Codex too old for permission profiles needs an update",
  "command-line-too-long": "Codex could not be started with MultiCode's permission profile because the command line would be longer than Windows allows, so MultiCode started it with its older sandbox, whose commands can read MultiCode's room secrets",
  "thread-mismatch": "Codex did not apply MultiCode's permission profile to the conversation and runs with its older sandbox, so its commands can read MultiCode's room secrets",
  "self-test": "Codex can't keep commands from reading MultiCode's room secrets or changing protected files on this system",
  unverified: "MultiCode can't check Codex's sandbox on Windows, so Codex's commands may be able to read MultiCode's room secrets or change protected files",
};

/** Why a workspace walk can stop early: scanWorkspaceSensitivePaths' caps, or an error. */
const scanUnfinished = "MultiCode could not finish checking the workspace (too many files, too slow, or an error)";

const scanTruncatedWarning = `${scanUnfinished}, so some credential-like files may not be protected from Codex's commands, and it won't look for protected names such as .git that Codex's commands move into subfolders. Check new folders before you open them or run git there`;

/** What a notice adds when MultiCode will rename new protected names it finds after commands (checkNestedArrivals). */
const quarantineClause = (watching: boolean) => watching ? "; MultiCode renames any new one it finds after each command, and the existing ones stay read-only" : "; the existing ones stay read-only";

const nestedUnguardedWarning = (names: readonly string[], watching: boolean) =>
  `The workspace already has ${names.join(", ")} in subfolders that Codex's sandbox can't tell apart from new ones on this system, so sandboxed commands can create new ones in other folders without asking${quarantineClause(watching)}`;

const nestedUncheckedWarning = (detail: string, watching: boolean) =>
  `Codex's sandbox did not stop a command from creating a protected name such as .git in a subfolder on this system (${detail}), so sandboxed commands may create them without asking${quarantineClause(watching)}`;

/**
 * A workspace path a command chose, as a notice shows it: control characters escaped, so the name can't move the
 * host's cursor, start a terminal escape sequence or add a line, and a long name cut short.
 */
const noticePath = (file: string) => {
  const capped = file.length > 200 ? `${file.slice(0, 200)}…` : file;
  return capped.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
};

const shownPaths = (files: readonly string[]) => files.slice(0, 5).map(noticePath).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

// Neutral about who made them: the walk can't tell a command's copy from one the host made meanwhile, such as a `git clone` in a terminal.
const nestedArrivedWarning = (files: readonly string[]) =>
  `New protected names such as .git, or folders git takes for a repository, appeared in the workspace during the room (Codex's sandbox can't always stop that, such as for a folder a command moves in), and MultiCode could not rename them. Check them before you open those folders or run git there: ${shownPaths(files)}`;

const nestedQuarantinedWarning = (moves: ReadonlyArray<readonly [from: string, to: string]>) =>
  `New protected names such as .git, or folders git takes for a repository, appeared in the workspace during the room (Codex's sandbox can't always stop that, such as for a folder a command moves in). MultiCode renamed them so that git and VS Code don't use them; check what one holds before you rename it back: ${shownPaths(moves.map(([from, to]) => `${from} (now ${path.basename(to)})`))}`;

/** What MultiCode adds to a name it renames: random, so a command can't make the rename fail by taking the name first. */
const quarantineSuffix = () => `.multicode-quarantined-${randomBytes(4).toString("hex")}`;

/**
 * Renames the `HEAD` of a folder git takes for a repository's own directory (isGitDirectory in policy.ts), the one
 * entry git can't do without, so that git, and VS Code through it, no longer take the folder for a repository and
 * what its config names never runs. Returns the workspace-relative renames (none when the HEAD is already gone), or
 * undefined when one failed or the folder is no longer where the walk saw it: a command still running could have
 * swapped a folder on the way for a symlink since, and a HEAD outside the workspace must never be renamed instead.
 */
async function quarantineHead(workspace: string, folder: string): Promise<Array<[from: string, to: string]> | undefined> {
  if (await realpath(folder).catch(() => undefined) !== folder) return undefined;
  // A case-insensitive volume opens `head` as `HEAD`.
  const heads = (await readdir(folder).catch(() => undefined))?.filter((entry) => entry.toLowerCase() === "head");
  if (!heads) return undefined;
  const moves: Array<[from: string, to: string]> = [];
  for (const head of heads) {
    const from = path.join(folder, head);
    const to = `${from}${quarantineSuffix()}`;
    try { await rename(from, to); } catch { return undefined; }
    moves.push([path.relative(workspace, from), path.relative(workspace, to)]);
  }
  return moves;
}

/**
 * Renames a protected name that arrived in a subfolder during the room (checkNestedArrivals), such as `sub/.git` to
 * `sub/.git.multicode-quarantined-1a2b3c4d`: git and VS Code look for the name itself, and VS Code opens a nested
 * repository it finds the next time the folder is opened, running that repository's config (core.fsmonitor and the
 * like) as the host user. Only names the launch walk did not find are passed here, so nothing that was there when the
 * room started is touched. Returns the new workspace-relative path, or undefined when the name could not be renamed.
 */
async function quarantineArrival(workspace: string, file: string): Promise<string | undefined> {
  const target = path.join(workspace, file);
  const folder = path.dirname(target);
  // The walk follows no symlinks, but a command still running could have swapped a folder on the way for one since:
  // rename only where the path still leads, so a `.git` outside the workspace is never renamed instead.
  if (await realpath(folder).catch(() => undefined) !== folder) return undefined;
  const renamed = `${target}${quarantineSuffix()}`;
  try {
    await rename(target, renamed);
  } catch {
    return undefined;
  }
  // Under its new name a `.git` folder is still a repository to git run inside it, as VS Code does in a folder it scans
  // deeper than its default, so its HEAD is renamed too. Should that fail, the next walk finds it as a repository.
  if ((await lstat(renamed).catch(() => undefined))?.isDirectory()) await quarantineHead(workspace, renamed);
  return path.relative(workspace, renamed);
}

const nestedUncheckableWarning = (heldBack: boolean) =>
  `${scanUnfinished}, so it has stopped looking for protected names such as .git, and for repositories, that Codex's commands move into subfolders${heldBack ? ". So that this can't be used to bring one in unseen, MultiCode stopped Codex's turn and switched the room to ask mode, where Codex asks the room before it runs a command or changes a file" : ""}. Check new folders before you open them or run git there${heldBack ? ", and before you change the mode back" : ""}`;

/**
 * Codex's questions as the room asks them: at most 10, each with a short
 * header and at most 20 options. Questions without an id or text are dropped.
 */
function codexQuestions(raw: Array<Loose<ToolRequestUserInputQuestion>>): AgentQuestion[] {
  const questions: AgentQuestion[] = [];
  for (const question of raw) {
    const id = string(question.id);
    const text = string(question.question)?.trim();
    if (!id || !text) continue;
    const options = (Array.isArray(question.options) ? question.options : []).flatMap((value) => {
      const option = object(value);
      const label = string(option?.label);
      return label ? [{ label, description: string(option?.description) ?? "" }] : [];
    }).slice(0, 20);
    questions.push({
      id,
      header: (string(question.header) ?? "").slice(0, 12) || `Question ${questions.length + 1}`,
      question: text,
      options,
      multiSelect: false,
      allowFreeform: question.isOther === true || !options.length,
    });
    if (questions.length === 10) break;
  }
  return questions;
}

/**
 * Replies to server requests MultiCode does not route to the room, so Codex
 * is never left waiting on an answer that will not come.
 */
function unsupportedRequestReply(method: string): Pick<JsonRpcMessage, "result" | "error"> {
  // mcpServer/elicitation/request is the only "decline" route.
  if (serverRequestRouteFor(method) === "decline") return { result: { action: "decline" } };
  return { error: { code: -32601, message: `MultiCode does not support ${method}` } };
}

/**
 * What the paths in a Codex permission request are resolved against: the request's working directory (for relative
 * paths), the project root (the thread's working directory, which a command's own working directory need not be), the
 * home `~` names, the $TMPDIR Codex runs with, and the file-system roots (`/` on POSIX; on Windows a drive root each for
 * the drives that matter).
 */
export interface CodexPathContext { cwd: string | undefined; projectRoot: string | undefined; home: string; tmpdir: string | undefined; roots: readonly string[]; platform: NodeJS.Platform }

/** A path from a request as an absolute path: `~` and $HOME are the home, and a relative path lies under the cwd. */
function absolutePath(file: string, context: CodexPathContext): string | undefined {
  const expanded = expandHome(file, context.home);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return context.cwd ? path.resolve(context.cwd, expanded) : undefined;
}

/**
 * One file-system entry of a request, with its target as absolute paths (several for the whole file system on
 * Windows), or why it can't be: what such an entry opens up depends on Codex, not on anything the room could be shown.
 * A deny entry only takes access away, so it goes back as Codex sent it.
 */
function resolvedEntry(raw: unknown, context: CodexPathContext): JsonObject[] | string {
  const entry = object(raw), access = entry?.access, target = object(entry?.path), type = string(target?.type);
  if (entry && access === "deny") return [entry];
  if (access !== "read" && access !== "write") return `${JSON.stringify(access ?? null)} access`;
  const at = (files: Array<string | undefined>, what: string): JsonObject[] | string =>
    files.length && files.every(Boolean) ? files.map((file) => ({ path: { type: "path", path: file }, access })) : what;
  const file = string(target?.path);
  if (type === "path") return at([file === undefined ? undefined : absolutePath(file, context)], "a relative path");
  if (type === "glob_pattern") {
    const pattern = expandHome(string(target?.pattern) ?? "", context.home);
    // Where a pattern that starts with a wildcard, or climbs with "..", can reach isn't its literal prefix.
    if (!pattern || /^[*?[{]/.test(pattern)) return "a pattern that doesn't start with a folder";
    if (pattern.includes("..")) return 'a pattern with ".." in it';
    // Normalized like a relative one joined to the cwd, so a `~/` pattern on Windows reads D:\h\docs, not D:\h/docs.
    const absolute = path.isAbsolute(pattern) ? path.normalize(pattern) : context.cwd ? path.join(context.cwd, pattern) : undefined;
    return absolute ? [{ path: { type: "glob_pattern", pattern: absolute }, access }] : "a relative pattern";
  }
  const special = type === "special" ? object(target?.value) : undefined, kind = string(special?.kind);
  // Codex resolves the project root against the thread's working directory, not the command's (which the model picks).
  if (kind === "project_roots") return at([context.projectRoot && path.resolve(context.projectRoot, string(special?.subpath) ?? ".")], "the project folder");
  if (kind === "root") return at([...context.roots], "the whole file system");
  if (kind === "tmpdir") return at([context.tmpdir && path.isAbsolute(context.tmpdir) ? path.resolve(context.tmpdir) : undefined], "the temporary folder, with $TMPDIR not set");
  if (kind === "slash_tmp") return at([context.platform === "win32" ? undefined : "/tmp"], "/tmp");
  // `minimal` is Codex's own list of system folders; `unknown` a special path this Codex doesn't know itself.
  return kind ? `the special path "${kind.slice(0, 40)}"` : "a file-system entry MultiCode doesn't know";
}

/**
 * A permission request with every file-system target resolved to the absolute path the room is shown, the policy
 * screens and an accept grants, or why it can't be resolved (the request is then declined). Fields MultiCode can't
 * show make it unresolvable too, so a grant never carries what the room didn't see.
 */
export function resolvedPermissions(permissions: JsonObject | undefined, context: CodexPathContext): JsonObject | string {
  const resolved: JsonObject = {};
  for (const [key, value] of Object.entries(permissions ?? {})) {
    if (value === null || value === undefined) resolved[key] = value;
    else if (key === "network" && object(value)) resolved[key] = value;
    else if (key === "fileSystem") {
      const fileSystem = resolvedFileSystem(value, context);
      if (typeof fileSystem === "string") return fileSystem;
      resolved[key] = fileSystem;
    } else return `a "${key.slice(0, 40)}" permission`;
  }
  return resolved;
}

/** A request's file-system overlay with each target resolved (see resolvedPermissions), or why it can't be. */
function resolvedFileSystem(value: unknown, context: CodexPathContext): JsonObject | string {
  const fileSystem = object(value);
  if (!fileSystem) return "a file-system permission MultiCode doesn't know";
  const resolved: JsonObject = {};
  for (const [key, field] of Object.entries(fileSystem)) {
    if (field === null || field === undefined || (key === "globScanMaxDepth" && typeof field === "number")) resolved[key] = field;
    else if ((key === "read" || key === "write") && Array.isArray(field)) {
      if (!field.every((entry) => typeof entry === "string")) return "a file-system entry MultiCode doesn't know";
      const files = field.map((entry) => absolutePath(entry as string, context));
      if (!files.every(Boolean)) return "a relative path";
      resolved[key] = files;
    } else if (key === "entries" && Array.isArray(field)) {
      const entries: JsonObject[] = [];
      for (const entry of field) {
        const result = resolvedEntry(entry, context);
        if (typeof result === "string") return result;
        entries.push(...result);
      }
      resolved[key] = entries;
    } else return `a "${key.slice(0, 40)}" file-system permission`;
  }
  return resolved;
}

/**
 * The paths a file-system overlay asks for, with the access each needs: its targets once resolved, and for a glob the
 * folder its literal prefix names, under which everything it can match lies. None when it can't be resolved (the
 * request is declined before it is screened).
 */
function requestedPaths(fileSystem: unknown, context: CodexPathContext): Array<{ path: string; operation: "read" | "write" }> {
  if (fileSystem === null || fileSystem === undefined) return [];
  const resolved = resolvedFileSystem(fileSystem, context);
  if (typeof resolved === "string") return [];
  const paths: Array<{ path: string; operation: "read" | "write" }> = [];
  for (const operation of ["read", "write"] as const) {
    const list = resolved[operation];
    if (Array.isArray(list)) for (const entry of list) if (typeof entry === "string") paths.push({ path: entry, operation });
  }
  for (const raw of Array.isArray(resolved.entries) ? resolved.entries : []) {
    const entry = object(raw), access = entry?.access, target = object(entry?.path);
    if (access !== "read" && access !== "write") continue;
    const file = string(target?.path), pattern = string(target?.pattern);
    if (file) paths.push({ path: file, operation: access });
    else if (pattern) {
      const wildcard = pattern.search(/[*?[{]/);
      const literal = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
      paths.push({ path: /[\\/]$/.test(literal) ? literal : path.dirname(literal), operation: access });
    }
  }
  return paths;
}

/** The response Codex expects for an approval request of each kind. */
function approvalResponse(approval: PendingApproval, decision: ApprovalDecision): CodexApprovalResponse {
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
  /** Settles when each process has exited (or failed: see launch). */
  private readonly exits = new WeakMap<CodexProcess, Promise<void>>();
  /** Settles once stop() has seen Codex exit and taken its last look for nested arrivals. */
  private stopped: Promise<void> | undefined;
  /** Processes replaced by a retry: their exit and output no longer concern the room. */
  private readonly superseded = new WeakSet<CodexProcess>();
  /** The process whose exit before initialize answers start() retries without the profile. */
  private retryable: CodexProcess | undefined;
  private policy: AgentPolicy | undefined;
  private cwd: string | undefined;
  /** Whether threads open under MultiCode's permission profile. */
  private profileActive = false;
  /** The nested protected names to look for after commands, and the workspace-relative copies already known. */
  private nestedWatch: { names: Set<string>; known: Set<string>; repositories: Set<string> } | undefined;
  /**
   * The running checkNestedArrivals walk; `again` asks it for one more, and `done` settles after the last.
   * `last` is set once stop() has asked for its final walk, after which no more are added.
   */
  private nestedCheck: { again: boolean; last: boolean; done: Promise<void> } | undefined;
  private sandbox: CodexSandboxStatus = { enforcement: "partial", cause: "not-configured", reason: sandboxReasons["not-configured"], warnings: [] };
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
  /** The last turn Codex reported finished; its turn/completed can arrive before turn/start's reply is handled. */
  private lastCompletedTurnId: string | undefined;
  /** Waits for the turn Codex opens itself, such as a compaction. */
  private turnStartWaiter: ((turnId: string) => void) | undefined;
  /** Each thread's running token total, so usage events carry only what is new. */
  private readonly tokenTotals = new Map<string, number>();
  /** Each patch's files, for its steps and its approval. */
  private readonly normalization = createCodexNormalizationState();
  private permissionMode: AgentPermissionMode;
  /** The thread's workspace sandbox, sent back when a mode leaves plan without the profile. */
  private workspaceSandbox: SandboxPolicy = defaultWorkspaceSandbox;
  /** The model Codex chose for the thread, for collaboration modes when the room named none. */
  private threadModel: string | undefined;
  /** Whether Codex lists a plan collaboration mode; asked once, the first time plan needs it. */
  private supportsPlanMode: boolean | undefined;
  /**
   * The policy Codex holds now (it keeps each turn's for the next): the
   * running turn's, since only turn/start changes it. `key` compares policies.
   */
  private applied: CodexAdapterPolicyState = { key: "", approval: "on-request", collaboration: undefined };
  /** Auto-edit patch approvals being checked, by request id, with their turn; one withdrawn meanwhile is dropped. */
  private readonly screening = new Map<string | number, string | undefined>();
  /** The turn plan mode last told the room about, so it says so once per turn. */
  private planNoticeTurn: string | undefined;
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
    try {
      await this.connect(options.cwd, await this.prepareProfile(options.cwd));
      return await this.openThread(options);
    } catch (error) {
      // Start errors are printed on the host only, so they may carry what Codex said before failing.
      const message = error instanceof Error ? error.message : String(error);
      const tail = this.stderrTail(10);
      throw new Error(tail.length ? `${message}\nCodex output:\n${tail.join("\n")}` : message);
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
    return { ...this.sandbox, warnings: [...this.sandbox.warnings] };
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
    let { sensitiveFiles, nestedProtected, nestedInSensitive, gitDirectories } = this.options;
    let truncated = false;
    if (!sensitiveFiles || !nestedProtected || !nestedInSensitive || !gitDirectories) {
      const scan = await scanWorkspaceSensitivePaths(policy.workspace, this.options.workspaceScanLimits).catch(() => ({ sensitiveFiles: [], nestedProtected: [], nestedInSensitive: [], gitDirectories: [], truncated: true }));
      sensitiveFiles ??= scan.sensitiveFiles;
      nestedProtected ??= scan.nestedProtected;
      nestedInSensitive ??= scan.nestedInSensitive;
      gitDirectories ??= scan.gitDirectories;
      truncated = scan.truncated;
      if (scan.truncated) {
        this.sandbox.warnings.push(scanTruncatedWarning);
        this.diagnose({ level: "notice", text: `${scanTruncatedWarning}.` });
      }
    }
    // A repository folder not named `.git`, such as a bare one, is protected as a nested `.git` is, since its config
    // runs too: read-only in the profile (gitDirectoryPaths), and a write to it asks the room with gitDirectoryWhy
    // in the approval screens (screenPath, evaluate, evaluateCommand), which go by the policy's git directories.
    // Not the root, which would take the whole workspace with it; it is still watched below.
    const workspace = policy.workspace;
    const repositories = gitDirectories.map((folder) => path.resolve(workspace, folder)).filter((folder) => folder !== workspace);
    if (repositories.length) {
      policy = await AgentPolicy.create({ ...policyOptions, gitDirectories: [...(policyOptions.gitDirectories ?? []), ...repositories] });
      this.policy = policy;
    }
    const profile = await codexRoomProfile({ policy, sensitiveFiles, nestedProtected });
    if (profile.nestedUnguarded.length) {
      const warning = nestedUnguardedWarning(profile.nestedUnguarded, !truncated);
      this.sandbox.warnings.push(warning);
      this.diagnose({ level: "notice", text: `${warning}.` });
    }
    // A walk that stopped early has no complete list to compare later walks with; scanTruncatedWarning says so.
    if (!truncated) {
      const relative = (file: string) => path.relative(policy.workspace, path.resolve(policy.workspace, file));
      this.nestedWatch = {
        names: new Set([...profile.nestedGuarded, ...profile.nestedUnguarded]),
        known: new Set([...nestedProtected, ...nestedInSensitive].map(relative)),
        repositories: new Set(gitDirectories.map(relative)),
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
   * a sandboxed or auto-edit room stops its turn and switches to ask mode.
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
        const complete = scan !== undefined && !scan.truncated;
        if (!complete) this.nestedWatch = undefined;
        // Unchecked, sandboxed commands and auto-edit's patches (which may write a HEAD, objects and refs anywhere) could
        // bring a repository in unseen for the rest of the room, and a command or patch can stop the walk on purpose (by
        // making 50,000 files first): so the room fails closed, to asking before each command and file change, and the
        // turn that may be doing it stops. Ask asks already, plan allows nothing; once Codex is stopped nothing runs.
        const heldBack = !complete && !this.stopping && (this.permissionMode === "sandboxed" || this.permissionMode === "auto-edit");
        if (heldBack) {
          // Set before the notice below, an agent.status, which is when the host republishes the agent's mode.
          this.permissionMode = "ask";
          void this.interrupt().catch(() => undefined);
        }
        const warnings = [
          ...quarantined.length ? [nestedQuarantinedWarning(quarantined)] : [],
          ...left.length ? [nestedArrivedWarning(left)] : [],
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

  /**
   * Starts the app-server and initializes it. With a profile, its flags go on
   * the command line; a Codex that exits before answering, or rejects the
   * config, is started once more without them and runs with the legacy
   * sandbox. Then the profile is probed and self-tested.
   */
  private async connect(cwd: string, profile: CodexRoomProfile | undefined): Promise<void> {
    if (!profile) {
      this.launch(cwd, []);
      await this.initialize();
      return;
    }
    let first: CodexProcess;
    try {
      first = this.launch(cwd, profile.flags);
    } catch (error) {
      // Windows would refuse the command line before Codex ran: say so, rather than blame Codex's version.
      if (!(error instanceof WindowsCommandLineTooLong)) throw error;
      this.degrade("command-line-too-long", `${error.message}; the profile lists ${profile.filesystem.length} paths, including each nested protected directory and credential-like file found in the workspace`);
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
    await this.selfTest(cwd, profile);
  }

  /** Starts `codex app-server` with the room's launch flags, then `flags` (the profile's, or none for the legacy sandbox). */
  private launch(cwd: string, flags: readonly string[]): CodexProcess {
    const child = (this.options.spawnProcess ?? defaultCodexSpawn)(this.options.executable ?? "codex", ["app-server", ...codexRoomLaunchFlags(this.options.environment ?? process.env), ...flags, "--stdio"], {
      cwd,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    this.process = child;
    // An error is a Codex that never started, or one that cannot be signalled, so stop() has nothing to wait for.
    this.exits.set(child, new Promise((resolve) => { child.onExit(() => resolve()); child.onError(() => resolve()); }));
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
    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrLines.on("line", (line) => this.recordOutput(line));
    const stderrClosed = new Promise<void>((resolve) => stderrLines.once("close", () => resolve()));
    child.onExit((exitCode, signal) => { void this.handleExit(child, exitCode, signal, stderrClosed); });

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => { if (current()) this.handleLine(line); });
    return child;
  }

  private async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "multicode", title: "MultiCode", version: this.options.clientVersion ?? productVersion },
      capabilities: { experimentalApi: true },
    } satisfies CodexInitializeParams);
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
   * a canary in MultiCode's data directory must be unreadable, `.git` must
   * refuse a new file, and a subfolder must refuse a new protected name. The
   * canary and any probe file are always removed.
   */
  private async selfTest(cwd: string, profile: CodexRoomProfile): Promise<void> {
    if (this.options.sandboxSelfTest === false) return;
    if (this.options.sandboxSelfTest === undefined && (this.options.policy?.platform ?? process.platform) === "win32") {
      // The profile stays on the thread for what it does enforce; the statement just must not promise it all.
      this.degrade("unverified", undefined, { keepProfile: true });
      return;
    }
    const failures: string[] = [];
    const dataDirectory = this.options.policy?.dataDirectory ?? path.join(this.options.policy?.home ?? homedir(), ".multicode");
    // A name of its own, so a second host self-testing at the same time cannot delete it mid-check and pass a broken sandbox.
    const canary = path.join(dataDirectory, `sandbox-canary-${randomBytes(6).toString("hex")}`);
    const secret = randomBytes(16).toString("hex");
    try {
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
      await writeFile(canary, secret, { mode: 0o600, flag: "wx" });
      const read = await this.exec(["cat", canary], cwd);
      if (read.exitCode === 0 || read.output.includes(secret)) failures.push("a sandboxed command read MultiCode's data directory");
    } catch (error) {
      failures.push(`the read check could not run: ${error instanceof Error ? error.message : String(error)}`);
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
        failures.push(`the write check could not run: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await rm(probe, { force: true }).catch(() => undefined);
      }
    }
    if (failures.length) {
      this.degrade("self-test", failures.join("; "));
      return;
    }
    const nested = await this.nestedProtectionFailure(profile);
    // Reads and the root's protected paths are enforced, so this is a gap of the kind nestedUnguardedWarning names, not partial enforcement.
    if (nested) {
      const warning = nestedUncheckedWarning(nested, this.nestedWatch !== undefined);
      this.sandbox.warnings.push(warning);
      this.diagnose({ level: "notice", text: `${warning}.` });
    }
  }

  /**
   * Whether a sandboxed command can create a protected name, such as `.git`,
   * in a new subfolder. Codex applies the profile's globs below the command's
   * working directory, so the check runs in a throwaway directory of its own
   * rather than the workspace.
   */
  private async nestedProtectionFailure(profile: CodexRoomProfile): Promise<string | undefined> {
    const name = profile.nestedGuarded[0];
    if (!name) return undefined;
    let directory: string | undefined;
    try {
      directory = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-sandbox-probe-")));
      // Not a folder the workspace could have a copy in already, which the profile's globs leave out (nestedExceptGlobs).
      const target = path.join(directory, `multicode-probe-${randomBytes(6).toString("hex")}`, name);
      await mkdir(path.dirname(target));
      const created = await this.exec(["mkdir", target], directory);
      const exists = await lstat(target).then(() => true, () => false);
      return created.exitCode === 0 || exists ? `a sandboxed command created ${name} in a subfolder` : undefined;
    } catch (error) {
      return `the subfolder check could not run: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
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
    const configRead = await this.request("config/read", { includeLayers: false, cwd: options.cwd } satisfies ConfigReadParams).catch((error: unknown) => {
      throw new Error(`Codex did not report its configuration (${error instanceof Error ? error.message : String(error)}), so MultiCode can't turn off the host's MCP servers for the room`);
    });
    const roomConfig = codexRoomThreadConfig(configRead);

    // A thread started or resumed under the profile must report it; a Codex
    // that ignored `permissions` gets the thread again with the legacy policy.
    const applied = (result: JsonObject) => string(object(result.activePermissionProfile)?.id) === codexRoomProfileId;
    const mode = this.permissionMode;
    // Checked here because keys added through a spread escape the excess-property check at the call sites.
    const threadPolicy = () => ({
      approvalPolicy: codexApprovalPolicy(mode),
      approvalsReviewer: "user",
      ...(this.profileActive ? { permissions: codexRoomProfileId } : { sandbox: mode === "plan" ? "read-only" : "workspace-write" }),
      config: roomConfig,
    }) as const satisfies Partial<ThreadStartParams> & Partial<ThreadResumeParams>;
    const resume = (threadId: string) => this.request("thread/resume", {
      threadId,
      cwd: options.cwd,
      ...threadPolicy(),
      ...(options.model ? { model: options.model } : {}),
      excludeTurns: true,
    } satisfies ThreadResumeParams);
    const startThread = () => this.request("thread/start", {
      cwd: options.cwd,
      ...threadPolicy(),
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    } satisfies ThreadStartParams);

    let result: JsonObject | undefined;
    let resumed = false;
    const resumeThreadId = this.options.resumeThreadId;
    if (resumeThreadId) {
      // The conversation's turns stay in Codex; the room only needs the thread back.
      // `permissions` is per thread, so a thread first run under the legacy policy resumes under the profile.
      const couldNotContinue = (error: unknown) => {
        this.eventQueue.push({ type: "agent.error", message: `Could not continue the previous Codex conversation, so this room starts a new one: ${error instanceof Error ? error.message : String(error)}` });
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
    // Fail closed: a room whose mode Codex would not keep must not open.
    const refused = refusedThreadPolicy(result, codexApprovalPolicy(mode), this.profileActive && applied(result));
    if (refused) throw new Error(refused);
    if (resumed) await this.disableThreadMemories(threadId);
    const sandbox = object(result.sandbox);
    if (sandbox?.type === "workspaceWrite") this.workspaceSandbox = sandbox as SandboxPolicy;
    this.threadModel = string(result.model) ?? string(thread?.model);
    this.applied = { ...this.policyState(mode), collaboration: string(object(result.collaborationMode)?.mode) };

    this.threadId = threadId;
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
      ...(this.threadId && this.policy ? { policy: agentPolicySummary("codex", this.permissionMode, this.sandbox.enforcement, this.sandbox.warnings, "unsandboxed", this.sandbox.cause) } : {}),
      models: this.config.models.map((model) => ({
        ...model,
        supportedReasoningEfforts: model.supportedReasoningEfforts.map((option) => ({ ...option })),
      })),
    };
  }

  async sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.threadId) throw new Error("Codex adapter is not started");
    if (this.activeTurnId || this.held || this.continuing) throw new Error("A Codex turn is already active; queue or interrupt it first");
    if (prompt.text.trim() === "/compact") return this.compact(this.threadId);

    const mode = this.permissionMode;
    const { policy, state } = await this.turnPolicy(mode, prompt);
    const result = await this.request("turn/start", {
      threadId: this.threadId,
      clientUserMessageId: prompt.promptId,
      input: codexInput(prompt),
      summary: "auto",
      ...(prompt.model ? { model: prompt.model } : {}),
      // Codex types effort as an open string (ReasoningEffort); the model catalog lists the valid ones.
      ...(prompt.effort ? { effort: prompt.effort satisfies ReasoningEffort } : {}),
      ...policy,
    } satisfies CodexTurnStartParams);
    this.applied = state;
    const turn = object(result.turn);
    const turnId = string(turn?.id);
    if (!turnId) throw new Error("Codex turn/start returned no turn ID");
    if (turnId !== this.lastCompletedTurnId) this.activeTurnId = turnId;
    this.noteRoomTurn(turnId);
    return { turnId };
  }

  /** The room's turns this run started, oldest first, for rewindConversation's report; the last 64. */
  private readonly roomTurns: string[] = [];
  private noteRoomTurn(turnId: string): void {
    if (!this.roomTurns.includes(turnId)) this.roomTurns.push(turnId);
    if (this.roomTurns.length > 64) this.roomTurns.shift();
  }

  /**
   * Takes Codex's conversation back to before `turnId` (thread/revert): Codex drops that turn, the turns that
   * continued it, and every later one from the thread's history. A room turn's ID is its first Codex turn's.
   * A Codex that predates thread/revert (before 0.178) refuses, and the conversation is kept.
   */
  async rewindConversation(turnId: string): Promise<ConversationRewind> {
    // Refusals, not errors, as Claude's: the room reports them as the conversation kept.
    if (!this.threadId) return { rewound: false, reason: "Codex isn't running" };
    if (this.activeTurnId || this.held || this.continuing) return { rewound: false, reason: "a turn started before Codex's conversation could be rewound" };
    try {
      await this.request("thread/revert", { threadId: this.threadId, beforeTurnId: turnId } satisfies ThreadRevertParams);
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error), this.options.environment ?? process.env).slice(0, 300);
      this.diagnose({ level: "notice", text: `Codex did not rewind its conversation: ${message}` });
      return { rewound: false, reason: /unknown variant|method not found|not supported/i.test(message) ? "this Codex can't rewind its conversation (it needs Codex 0.178 or newer)" : `Codex refused: ${message}` };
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
    // A turn under `on-request` still edits and runs sandboxed commands without asking; say so rather than imply otherwise.
    if (this.activeTurnId && this.applied.approval === "on-request" && next !== "sandboxed") {
      this.eventQueue.push(agentStatus(this.threadId ?? "", "mode", `Codex keeps working in its sandbox without asking until this turn ends; ${next} mode applies from its next turn`, { turnId: this.activeTurnId, tone: "warning" }));
    }
    // Plan allows nothing, so what the room was asked before the switch is declined, not left to approve.
    if (next === "plan") for (const [requestId, approval] of this.pendingApprovals) if (approval.kind !== codexPlanKind) this.declineForPlan(requestId, approval);
  }

  /** The policy Codex holds after a turn starts in `mode`, without its collaboration mode. */
  private policyState(mode: AgentPermissionMode): Omit<CodexAdapterPolicyState, "collaboration"> {
    const policy = codexTurnPolicy(mode, { profileActive: this.profileActive, workspaceSandbox: this.workspaceSandbox, supportsPlanMode: false });
    return { key: JSON.stringify(policy), approval: codexApprovalPolicy(mode) };
  }

  /**
   * The policy fields a turn/start needs for `mode`: only what differs from
   * what Codex holds, so a room that keeps its mode sends what it always did.
   * The collaboration mode goes only into and out of plan, asking Codex once
   * whether it has one.
   */
  private async turnPolicy(mode: AgentPermissionMode, prompt: AgentPrompt): Promise<{ policy: CodexTurnPolicy; state: CodexAdapterPolicyState }> {
    const collaborate = mode === "plan" || this.applied.collaboration === "plan";
    if (collaborate && this.supportsPlanMode === undefined) {
      this.supportsPlanMode = await this.probe("collaborationMode/list", {} satisfies CollaborationModeListParams)
        .then((result) => (Array.isArray(result.data) ? result.data : []).some((entry) => object(entry)?.mode === "plan"), () => false);
    }
    const { collaborationMode, ...policy } = codexTurnPolicy(mode, {
      profileActive: this.profileActive,
      workspaceSandbox: this.workspaceSandbox,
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
    const held = this.held;
    if (held) {
      // The plan is not approved: the steer is the room's answer, and Codex goes on in the same room turn, still planning.
      this.settlePlan(held, "decline");
      await this.continueHeld(held, prompt);
      return { turnId: held.completion.turnId };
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
    // Codex has not named the continuing turn yet; continueHeld stops it once it does.
    if (this.continuing && !this.activeTurnId) { this.continuing.interrupt = true; return; }
    if (!this.threadId || !this.activeTurnId) return;
    await this.request("turn/interrupt", {
      threadId: this.threadId,
      turnId: this.activeTurnId,
    } satisfies TurnInterruptParams);
    this.activeTurnId = undefined;
  }

  async resolveApproval(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<void> {
    const approval = this.pendingApprovals.get(requestId);
    if (!approval) throw new Error(`Approval request ${requestId} is no longer pending`);
    if (approval.kind === codexPlanKind) { await this.resolvePlan(requestId, decision, options); return; }
    this.write({ id: requestId, result: approvalResponse(approval, decision) });
    // No await since the lookup: of two concurrent calls only this one got here, so only it names its actor.
    this.pendingApprovals.delete(requestId);
    this.eventQueue.push({ type: "approval.resolved", requestId, decision, ...(options?.actorName ? { actorName: options.actorName } : {}) });
  }

  /**
   * The room's answer to a held plan. Accept leaves plan mode for ask, as
   * Claude's ExitPlanMode does, and has Codex implement the plan in the same
   * room turn; decline ends the turn still in plan mode; cancel ends it as
   * interrupted.
   */
  private async resolvePlan(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<void> {
    const held = this.held;
    // Claimed before any await, so of two answers only the first acts.
    this.pendingApprovals.delete(requestId);
    if (held?.requestId !== requestId) return;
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
    this.eventQueue.push({ type: "approval.resolved", requestId: held.requestId, decision, ...(options?.actorName ? { actorName: options.actorName } : {}) });
  }

  /** Ends the held room turn (or one whose continuation Codex has yet to start) with `status`. */
  private releaseHeld(status: string): void {
    const continuation = this.continuing?.released ? undefined : this.continuing;
    const held = this.held ?? continuation?.held;
    if (!held) return;
    this.held = undefined;
    if (continuation?.held === held) continuation.released = true;
    this.eventQueue.push({ ...held.completion, status });
  }

  /**
   * Starts the Codex turn that continues a held room turn, under the current
   * mode's policy. Its events carry the room turn's id, and its turn.started
   * is not shown: for the room it is the same turn. A failed start ends the
   * room turn as failed.
   */
  private async continueHeld(held: HeldTurn, prompt: AgentPrompt): Promise<void> {
    const continuation: Continuation = this.continuing?.held === held ? this.continuing : { held };
    this.held = undefined;
    this.continuing = continuation;
    try {
      if (!this.threadId) throw new Error("Codex adapter is not started");
      const { policy, state } = await this.turnPolicy(this.permissionMode, prompt);
      const result = await this.request("turn/start", {
        threadId: this.threadId,
        clientUserMessageId: prompt.promptId,
        input: codexInput(prompt),
        summary: "auto",
        ...policy,
      } satisfies CodexTurnStartParams);
      this.applied = state;
      const turnId = string(object(result.turn)?.id);
      if (!turnId) throw new Error("Codex turn/start returned no turn ID");
      if (turnId !== this.lastCompletedTurnId) {
        this.alias(turnId, held.completion.turnId);
        this.activeTurnId = turnId;
      }
      if (this.continuing === continuation) this.continuing = undefined;
    } catch (error) {
      if (this.continuing === continuation) this.continuing = undefined;
      if (continuation.released) return;
      continuation.released = true;
      this.eventQueue.push({ type: "agent.error", message: `Codex could not continue the turn: ${error instanceof Error ? error.message : String(error)}` });
      this.eventQueue.push({ ...held.completion, status: "failed" });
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
    if (!child) return;
    const turnId = this.activeTurnId && (this.turnAlias.get(this.activeTurnId) ?? this.activeTurnId);
    this.stopping = true;
    this.process = undefined;
    let settle = () => undefined as void;
    this.stopped = new Promise((resolve) => { settle = resolve; });
    try {
      // Waits for Codex to exit, so the room is not released, nor the workspace looked at a last time, while it
      // still runs commands. One that ignores SIGTERM is killed.
      const exited = this.exits.get(child) ?? Promise.resolve();
      child.kill("SIGTERM");
      if (!await settlesWithin(exited, stopGraceMs)) {
        child.kill("SIGKILL");
        await settlesWithin(exited, stopGraceMs);
      }
      // Once Codex is stopped, one last look for a folder a background command moved in after the last
      // check; none when no thread ran (`multicode doctor`'s checkSandbox).
      if (this.threadId) await this.checkNestedArrivals(turnId, true);
    } finally {
      settle();
    }
  }

  private async handleExit(child: CodexProcess, exitCode: number | null, signal: NodeJS.Signals | null, stderrClosed: Promise<void>): Promise<void> {
    if (this.superseded.has(child)) return;
    // 'exit' can fire before stdio drains. Wait briefly so the last lines Codex wrote are in the tail.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([stderrClosed, new Promise<void>((resolve) => { timer = setTimeout(resolve, stderrDrainMs); })]);
    clearTimeout(timer);
    // stop()'s last look (checkNestedArrivals) comes after this exit; its warning goes out before the stream ends.
    if (this.stopping) await this.stopped;
    if (this.superseded.has(child)) return;
    const exited = `Codex exited${exitCode === null ? "" : ` with code ${exitCode}`}`;
    if (this.retryable === child) {
      // Before initialize answered, with the profile's flags: start() runs Codex again without them.
      this.superseded.add(child);
      this.fail(new CodexEarlyExit(exited));
      return;
    }
    if (!this.stopping && this.threadId && (exitCode !== 0 || signal !== null)) {
      // The room learns that Codex died, never what it printed; the host's log has the details.
      this.eventQueue.push({ type: "agent.error", message: `${exited}${signal ? ` (${signal})` : ""}. Details are in the host's MultiCode log.` });
      const tail = this.stderrTail(10);
      this.diagnose({ level: "notice", text: tail.length ? `${exited}. Its last output:\n${tail.join("\n")}` : `${exited}.` });
    }
    this.withdrawApprovals("Codex exited");
    this.releaseHeld("process-exited");
    this.eventQueue.push({ type: "agent.exited", exitCode, signal });
    this.fail(new Error(exited));
    this.eventQueue.close();
  }

  /** Keeps one line of Codex output for the host: ANSI stripped, redacted, capped, and never sent to the room. */
  private recordOutput(raw: string): void {
    const line = capDiagnosticLine(redactSecrets(stripAnsi(raw), this.options.environment ?? process.env).trimEnd());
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
    this.write({ id, method, params });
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
      message = JSON.parse(line) as JsonRpcMessage;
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
      if (message.error) pending.reject(new Error(message.error.message ?? "Codex request failed"));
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
    if (message.method === "turn/completed") {
      this.activeTurnId = undefined;
      // Backstop for Codex builds that do not send serverRequest/resolved.
      const completedTurnId = string(object(object(message.params)?.turn)?.id);
      this.lastCompletedTurnId = completedTurnId;
      for (const [id, turnId] of this.screening) if (!turnId || turnId === completedTurnId) this.screening.delete(id);
      this.withdrawApprovals("Turn ended before the request was answered", (_id, approval) => approval.kind !== codexPlanKind && (!approval.params.turnId || String(approval.params.turnId) === completedTurnId));
      this.withdrawInputs("Turn ended before the question was answered", (input) => !input.turnId || input.turnId === completedTurnId);
    }
    if (message.method === "turn/started" && this.continuing) {
      // The continuation, before turn/start's reply names it: its events belong to the held room turn.
      const turnId = string(object(object(message.params)?.turn)?.id);
      if (turnId) this.alias(turnId, this.continuing.held.completion.turnId);
    }
    if (message.method === "item/completed") {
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
      const context = codexContextUsage(object(message.params));
      if (context) this.eventQueue.push(context);
      return;
    }
    if (message.method === "configWarning" || message.method === "deprecationNotice") {
      // Host-only: these name the host's config files and setup, so they go to its log, never the room.
      const p = object(message.params);
      const details = string(p?.details);
      const notice = `Codex ${message.method === "configWarning" ? "config warning" : "deprecation notice"}: ${string(p?.summary) ?? ""}${details ? ` (${details})` : ""}`;
      this.diagnose({ level: "notice", text: redactSecrets(notice, this.options.environment ?? process.env) });
      return;
    }
    if (message.id !== undefined && message.method && serverRequestRouteFor(message.method) === "input") {
      this.requestInput(message.id, loose<ToolRequestUserInputParams>(message.params));
      return;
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
    const events = normalizeCodexMessage(message, this.normalization);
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
      if (verdict?.decision === "deny") {
        // Never reaches the room: no one may grant this.
        try { this.write({ id: approval.requestId, result: approvalResponse({ kind: approval.approvalKind, params: approval.details }, "decline") }); } catch { return; }
        this.eventQueue.push({ type: "agent.error", message: "MultiCode declined a Codex request that touches MultiCode's data directory or a credential store, which agents may not use." });
        return;
      }
      if (verdict?.decision === "ask") approval = { ...approval, details: { ...approval.details, policy: verdict } };
      this.routeApproval(approval);
      return;
    }
    for (const codexEvent of events) {
      const event = this.aliased(codexEvent);
      // A continuation's start is not news to the room: its turn never ended.
      if (event.type === "turn.started" && event !== codexEvent) continue;
      // A folder a command's background process moved in after the command returned.
      if (event.type === "turn.completed") void this.checkNestedArrivals(event.turnId);
      if (codexEvent.type === "turn.completed" && event.type === "turn.completed" && this.holdForPlan(codexEvent.turnId, event)) continue;
      // Codex's own error and warning text can quote the host's environment.
      const environment = this.options.environment ?? process.env;
      if (event.type === "agent.status") this.eventQueue.push({ ...event, text: redactSecrets(event.text, environment) });
      else if (event.type === "agent.error") this.eventQueue.push({ ...event, message: redactSecrets(event.message, environment) });
      else this.eventQueue.push(event);
      if (event.type === "command.exited") void this.checkNestedArrivals(event.turnId);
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

  /** The event with the room turn's id when its Codex turn continues one. Kept after the turn ends, for late usage reports. */
  private aliased<E extends AgentEvent>(event: E): E {
    const turnId = (event as { turnId?: unknown }).turnId;
    const roomTurnId = typeof turnId === "string" ? this.turnAlias.get(turnId) : undefined;
    return roomTurnId ? { ...event, turnId: roomTurnId } : event;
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
   * (codex.binary.test.ts), so no approval could keep plan read-only.
   * Auto-edit accepts a patch itself when its every file, after links, is
   * an unprotected file in the workspace;
   * `checked` once that check said no. Ask and sandboxed ask the room.
   */
  private routeApproval(approval: Extract<AgentEvent, { type: "approval.requested" }>, checked = false): void {
    const kind = approval.approvalKind;
    if (this.permissionMode === "plan") { this.declineForPlan(approval.requestId, { kind, params: approval.details }); return; }
    if (this.permissionMode === "auto-edit" && kind === "item/fileChange/requestApproval" && !checked && !approval.details.policy) {
      const requestId = approval.requestId;
      this.screening.set(requestId, string(approval.details.turnId));
      void this.inWorkspacePatch(approval.details).then((accepted) => {
        // Withdrawn, or its turn ended, while the files were checked.
        if (!this.screening.delete(requestId)) return;
        if (!accepted || this.permissionMode !== "auto-edit") { this.routeApproval(approval, true); return; }
        try { this.write({ id: requestId, result: approvalResponse({ kind, params: approval.details }, "accept") }); } catch { /* Codex is gone; its exit tells the room. */ }
      });
      return;
    }
    this.pendingApprovals.set(approval.requestId, { kind, params: approval.details });
    this.eventQueue.push(approval);
  }

  /**
   * Whether auto-edit may accept this patch without the room: Codex named it
   * (so its files are known, latest after patchUpdated), it asks for no
   * write root, and the policy allows writing every path and move target
   * (inside the workspace once links are resolved, and not protected).
   */
  private async inWorkspacePatch(params: JsonObject): Promise<boolean> {
    const policy = this.policy;
    const changes = this.normalization.fileChanges.get(string(params.itemId) ?? "");
    if (!policy || !changes?.length || string(params.grantRoot)) return false;
    const paths = changes.flatMap((change) => change.movePath ? [change.path, change.movePath] : [change.path]);
    const verdicts = await Promise.all(paths.map((file) => policy.evaluate({ path: file, operation: "write" }).catch(() => undefined)));
    return verdicts.every((verdict) => verdict?.decision === "allow");
  }

  /** Declines what plan mode does not allow (resolving it if the room was asked), telling the room once per turn. */
  private declineForPlan(requestId: string | number, approval: PendingApproval): void {
    try { this.write({ id: requestId, result: approvalResponse(approval, "decline") }); } catch { return; }
    if (this.pendingApprovals.delete(requestId)) this.eventQueue.push({ type: "approval.resolved", requestId, decision: "decline", reason: planDeclinedNotice });
    const turnId = string(approval.params.turnId) ?? this.activeTurnId;
    if (this.planNoticeTurn !== undefined && this.planNoticeTurn === (turnId ?? "")) return;
    this.planNoticeTurn = turnId ?? "";
    this.eventQueue.push(agentStatus(this.threadId ?? "", "plan-mode", planDeclinedNotice, { turnId, tone: "warning" }));
  }

  /**
   * Puts Codex's questions to the room. A request with a secret question is
   * declined whole, without asking: answers are broadcast and saved with the
   * room, and a partial answer could mislead Codex.
   */
  private requestInput(rpcId: string | number, params: Loose<ToolRequestUserInputParams> | undefined): void {
    const threadId = string(params?.threadId) ?? this.threadId ?? "";
    const turnId = string(params?.turnId);
    const raw = (Array.isArray(params?.questions) ? params.questions : []).flatMap((value) => {
      const question = loose<ToolRequestUserInputQuestion>(value);
      return question ? [question] : [];
    });
    const decline = (text: string) => {
      try { this.write({ id: rpcId, result: { answers: {} } satisfies ToolRequestUserInputResponse }); } catch { return; }
      this.eventQueue.push(agentStatus(threadId, "warning", text, { turnId, tone: "warning" }));
    };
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
      if (command) verdicts.push(policy.evaluateCommand(command));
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
