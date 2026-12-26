import type { AgentEvent, AgentModel, AgentQuestion, ApprovalRequest } from "@multicode/protocol";
import { agentStatus, planItemStatus, shellCommand } from "@multicode/protocol";
import { type JsonObject, object, string } from "./json.js";
import { compactPreview, mcpDisplayName, roomPath, safePreview } from "./tools.js";
// The Codex app-server schema, vendored by scripts/codex-types.mjs. Types only:
// these imports must stay `import type` so no bundle ever includes them.
import type { ServerNotification, ServerRequest } from "./generated/codex/index.js";
import type { DynamicToolCallOutputContentItem } from "./generated/codex/v2/DynamicToolCallOutputContentItem.js";
import type { FileUpdateChange } from "./generated/codex/v2/FileUpdateChange.js";
import type { McpToolCallError } from "./generated/codex/v2/McpToolCallError.js";
import type { McpToolCallResult } from "./generated/codex/v2/McpToolCallResult.js";
import type { PatchChangeKind } from "./generated/codex/v2/PatchChangeKind.js";
import type { ThreadItem } from "./generated/codex/v2/ThreadItem.js";
import type { ThreadTokenUsage } from "./generated/codex/v2/ThreadTokenUsage.js";
import type { ToolRequestUserInputQuestion } from "./generated/codex/v2/ToolRequestUserInputQuestion.js";
import type { TokenUsageBreakdown } from "./generated/codex/v2/TokenUsageBreakdown.js";
import type { Turn } from "./generated/codex/v2/Turn.js";
import type { TurnPlanStep } from "./generated/codex/v2/TurnPlanStep.js";
import type { WebSearchAction } from "./generated/codex/v2/WebSearchAction.js";

/**
 * A Codex payload as it may arrive: the schema's keys, so a renamed key fails
 * to compile, but every value unknown, so reads still go through string() and
 * object(). Older binaries in the supported range send older shapes.
 */
export type Loose<T> = { [K in keyof T]?: unknown };

export function loose<T>(value: unknown): Loose<T> | undefined {
  return object(value) as Loose<T> | undefined;
}

/** The params Codex sends with notification `M`. */
type NotificationParams<M extends ServerNotification["method"]> = Extract<ServerNotification, { method: M }>["params"];

/** One kind of item in item/started and item/completed. */
export type ItemOf<T extends ThreadItem["type"]> = Extract<ThreadItem, { type: T }>;

export interface JsonRpcMessage extends JsonObject {
  id?: string | number;
  method?: string;
  params?: JsonObject;
  result?: JsonObject;
  error?: { code?: number; message?: string };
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

export function numberOrNull(value: unknown): number | null {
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
  "thread/closed",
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
  /** The turn each file-change item belongs to: a sub-agent's turn can end while another's patch waits for its approval. */
  fileChangeTurns: Map<string, string>;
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
  return { fileChanges: new Map(), startedFileSteps: new Map(), fileChangeTurns: new Map(), ...(cwd ? { cwd } : {}) };
}

/** File-change items remembered at once (they carry diffs); older ones are forgotten first, and a turn's when it completes. */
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

function recordFileChanges(state: CodexNormalizationState, id: string, turnId: string, changes: CodexFileChange[]): void {
  state.fileChanges.delete(id);
  state.fileChanges.set(id, changes);
  state.fileChangeTurns.set(id, turnId);
  for (const oldest of state.fileChanges.keys()) {
    if (state.fileChanges.size <= rememberedFileChanges) break;
    forgetFileChange(state, oldest);
  }
}

function forgetFileChange(state: CodexNormalizationState, id: string): void {
  state.fileChanges.delete(id);
  state.startedFileSteps.delete(id);
  state.fileChangeTurns.delete(id);
}

/** Forgets the patches of a turn that completed: each has completed too, and its diffs are no longer needed. */
export function forgetTurnFileChanges(state: CodexNormalizationState, turnId: string): void {
  for (const [id, patchTurnId] of state.fileChangeTurns) if (!patchTurnId || patchTurnId === turnId) forgetFileChange(state, id);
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

/**
 * Characters git quotes a file name for: a client that finds a patch's files by its `diff --git` lines can miss a file
 * with one, or show its content under another's name.
 */
const quotedInDiffs = /["\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Why the room can't count on seeing all a patch would do, or undefined. */
function patchNotShown(changes: readonly CodexFileChange[] | undefined, cwd: string | undefined): string | undefined {
  if (!changes?.length) return "Codex didn't say which files it would change, so this can't show what allowing it does.";
  if (changes.some((change) => change.diff === undefined)) return "Codex didn't send what it would change in some of these files, so this can't show all of it.";
  const names = changes.flatMap((change) => change.movePath ? [change.path, change.movePath] : [change.path]);
  if (names.some((name) => quotedInDiffs.test(name))) return "A file name here has a quotation mark or a control character, so the content of that file may not be shown, or shown under another name.";
  // The second name in a `diff --git` line starts at " b/".
  if (names.some((name) => / b[\\/]/.test(shownPath(name, cwd)))) return "The path of a file here has \" b/\" in it, so the content of that file may be shown under another name.";
  return undefined;
}

/** Codex's own words for input to a running command: `write_stdin --session-id 12 'the input'`. */
const stdinCommand = /^write_stdin --session-id \S+ \S/;

/** Why an approval doesn't show all that allowing it does, or undefined: it is then marked as cut, which takes a second step to allow. */
export function approvalNotShown(method: string, params: JsonObject, changes: readonly CodexFileChange[] | undefined, cwd: string | undefined): string | undefined {
  switch (method) {
    case "item/fileChange/requestApproval" satisfies ServerRequest["method"]: return patchNotShown(changes, cwd);
    case "item/commandExecution/requestApproval" satisfies ServerRequest["method"]:
      return params.kind === "writeStdin" && !stdinCommand.test(string(params.command) ?? "") ? "Codex didn't say what input it would send, so this can't show it." : undefined;
    case "item/permissions/requestApproval" satisfies ServerRequest["method"]: return undefined;
    default: return "This version of MultiCode doesn't know this kind of request.";
  }
}

/** What a file-change approval adds to Codex's params, which name no file, so the room sees what it approves. */
export function fileChangeApprovalDetails(changes: CodexFileChange[], cwd: string | undefined): JsonObject {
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
    const title = params.kind === "writeStdin" ? `Send input to a running command${network ? `, letting it reach ${string(network.host) ?? "the network"}` : ""}` : network ? `Allow Codex to reach ${string(network.host) ?? "the network"}?` : "Allow Codex to run a command?";
    // Access the command asks for beyond the sandbox, which allowing it grants for that run.
    const permissions = permissionLines(object(params.additionalPermissions));
    const why = [reason, approvalNotShown(method, params, undefined, cwd)].filter(Boolean).join("\n");
    return { kind: network ? "network" : "command", title, ...(command ? { command } : {}), ...(at ? { cwd: at } : {}), ...(why ? { reason: why } : {}), ...(permissions.length ? { permissions } : {}) };
  }
  if (method === "item/fileChange/requestApproval" satisfies ServerRequest["method"]) {
    const changes = fileChanges.get(string(params.itemId) ?? "");
    const grantRoot = string(params.grantRoot);
    const why = [reason, grantRoot ? `Also asks to allow writes under ${grantRoot}` : undefined, approvalNotShown(method, params, changes, cwd)].filter(Boolean).join("\n");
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
    forgetTurnFileChanges(state, turnId);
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
    const base = { threadId: string(p.threadId) ?? "", turnId: string(p.turnId) ?? "" };
    recordFileChanges(state, id, base.turnId, parseChanges(p.changes));
    return startFileSteps(state, base, id);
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
      if (started || changes.length || !state.fileChanges.has(id)) recordFileChanges(state, id, base.turnId, changes);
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
      ...(approvalNotShown(request, params, changes, state.cwd) ? { truncated: true as const } : {}),
    }];
  }

  return [];
}

/**
 * What the room sees of an event from a sub-agent Codex started, which works on a thread of its own: its commands, file
 * changes and tool calls, as steps of the turn that started it, and what it spends. Not its messages, thinking and
 * plans, which are its report to Codex (as with Claude's). An error ends the sub-agent, not the room's turn.
 */
export function subagentEvent(event: AgentEvent): AgentEvent | undefined {
  switch (event.type) {
    case "tool.started":
      return event.toolName === "compact" ? undefined : { ...event, summary: `Subagent · ${event.summary}` };
    case "tool.completed":
      return event.toolName === "compact" ? undefined : event;
    case "command.started":
    case "command.output":
    case "command.exited":
    case "tool.output":
      return event;
    case "agent.error":
      return agentStatus("", "warning", `A Codex sub-agent stopped: ${event.message}`, { tone: "warning" });
    case "agent.status":
      // The usage limit is the host's plan's, so the room's queue waits for it too.
      return event.kind === "warning" || event.kind === "rate-limited" ? event : undefined;
    default:
      return undefined;
  }
}

/**
 * Codex's questions as the room asks them: at most 10, each with a short
 * header and at most 20 options. Questions without an id or text are dropped.
 */
export function codexQuestions(raw: Array<Loose<ToolRequestUserInputQuestion>>): AgentQuestion[] {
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
export function unsupportedRequestReply(method: string): Pick<JsonRpcMessage, "result" | "error"> {
  // mcpServer/elicitation/request is the only "decline" route.
  if (serverRequestRouteFor(method) === "decline") return { result: { action: "decline" } };
  return { error: { code: -32601, message: `MultiCode does not support ${method}` } };
}
