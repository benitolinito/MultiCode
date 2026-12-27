import path from "node:path";
import type { ModelInfo, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, AgentModel, AgentPlanItem, ApprovalFileChange, ApprovalRequest } from "@multicode/protocol";
import { agentStatus, formatTokens, planItemStatus, truncateUtf8 } from "@multicode/protocol";
import { shellCommand, toolPath } from "./claude-tool-access.js";
import { type JsonObject, number, object, string as text } from "./json.js";
import { mcpDisplayName, planApprovalOptions, roomPath, safePreview } from "./tools.js";

/** How long a Monitor runs when its call sets no timeout_ms, and the most it runs (Claude Code's MonitorInput). */
const claudeMonitorDefaultTimeoutMs = 300_000, claudeMonitorMaxTimeoutMs = 1_800_000;
/** The Monitor options a request shows, or that only gloss it; with any other, the reviewer reads the call's own arguments too. */
const monitorOptions: ReadonlySet<string> = new Set(["command", "description", "timeout_ms", "persistent"]);

export function toolDisplayName(name: string): string {
  // `mcp__server__tool`, named as Codex's MCP steps are.
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return mcpDisplayName(mcp[1]!, mcp[2]!);
  const known: Record<string, string> = {
    Bash: "Shell command", Read: "Read file", Edit: "Edit file", Write: "Write file",
    Glob: "Find files", Grep: "Search files", AskUserQuestion: "Question", ExitPlanMode: "Plan approval",
  };
  return known[name] ?? name.replace(/([a-z])([A-Z])/g, "$1 $2");
}

export function toolSummary(name: string, input: JsonObject): string {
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
 * target is already there, so it reads as an overwrite. `runsIn`: the directory Claude Code is in, which a command runs
 * in and relative paths start from; unlike `cwd`, the workspace, a `cd` moves it. `outsideSandbox`: a Bash or PowerShell call that would leave a sandbox the
 * room has (without one, every command runs with the same rights, so none is flagged). Pure: the caller checks both.
 */
export function claudeApprovalRequest(cwd: string, toolName: string, input: JsonObject, options: { title?: string | undefined; description?: string | undefined; decisionReason?: string | undefined; outsideSandbox?: boolean; runsIn?: string | undefined }, exists: boolean): ApprovalRequest {
  const title = options.title ?? `Allow Claude to use ${toolDisplayName(toolName)}?`;
  const reason = options.decisionReason ?? options.description;
  const base = { title, toolName, ...(reason ? { reason } : {}) };
  const given = text(input.file_path) ?? text(input.notebook_path);
  const file = given && toolPath(toolName, given);
  // Lexically relative to the workspace when inside it (the policy already checked containment).
  const shown = file ? roomPath(cwd, options.runsIn && !/^~(?:[\\/]|$)/.test(file) ? path.resolve(options.runsIn, file) : file) : undefined;
  const edit = (raw: unknown) => { const item = object(raw); const oldText = text(item?.old_string), newText = text(item?.new_string); return oldText === undefined || newText === undefined ? [] : [{ oldText, newText, ...(item?.replace_all === true ? { replaceAll: true } : {}) }]; };
  const files = (changes: ApprovalFileChange[]): ApprovalRequest => ({ kind: "file-change", ...base, files: changes });
  const command = shellCommand(toolName, input);
  if (command !== undefined) {
    // For Bash and PowerShell, the options that change where or how the command runs (`description` only glosses it, so it isn't shown).
    // Any timeout the call sets is shown: its default differs in the background, and in the foreground it can background the command.
    // A Monitor always runs in the background, until its timeout_ms deadline (Claude Code's default when unset); `persistent`,
    // which older versions take (2.1.327), leaves it without one.
    const endless = toolName === "Monitor" && input.persistent === true;
    const limit = endless ? undefined : toolName !== "Monitor" ? input.timeout : Math.min(typeof input.timeout_ms === "number" ? input.timeout_ms : claudeMonitorDefaultTimeoutMs, claudeMonitorMaxTimeoutMs);
    const timeout = typeof limit === "number" && Number.isFinite(limit) ? { timeoutMs: limit } : {};
    const background = toolName === "Monitor" || input.run_in_background === true;
    const run = { ...(toolName !== "Monitor" && options.outsideSandbox ? { outsideSandbox: true as const } : {}), ...(background ? { background: true as const } : {}), ...timeout };
    const unnamed = toolName === "Monitor" && Object.keys(input).some((key) => !monitorOptions.has(key));
    return {
      kind: "command", ...base, ...(endless ? { reason: [reason, "It has no time limit: it runs until it is stopped or the room ends."].filter(Boolean).join(" ") } : {}),
      ...(command ? { command } : {}), ...(options.runsIn ? { cwd: options.runsIn } : {}), ...run, ...(unnamed ? { arguments: claudeToolArguments(input).text } : {}),
    };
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
export function legacyApprovalInput(toolName: string, input: JsonObject): JsonObject {
  return fileTools.has(toolName) ? Object.fromEntries(Object.entries(input).filter(([key]) => !heavyInputKeys.includes(key))) : input;
}

export function cappedSummary(summary: string): string {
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
  costUsd?: number | undefined;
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
      // A total below the last one started again at zero.
      costUsd = totalCost >= (state.costUsd ?? 0) ? totalCost - (state.costUsd ?? 0) : totalCost;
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
