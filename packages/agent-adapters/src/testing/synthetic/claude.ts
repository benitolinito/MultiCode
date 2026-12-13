import type {
  ModelInfo,
  PermissionMode,
  PermissionResult,
  SDKAssistantMessage,
  SDKCompactBoundaryMessage,
  SDKControlSetPermissionModeResponse,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultError,
  SDKResultSuccess,
  SDKSystemMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeEntry, ClaudeTimeline } from "../timeline.js";

/**
 * Builders for synthetic Claude timelines. Every frame `satisfies` the SDK's
 * own SDKMessage types, with helpers filling the BetaMessage fields Claude
 * Code always sends, so a timeline is built from what the SDK can really
 * yield. Paths use `{{workspace}}`, which the player expands to the replay's
 * workspace so the adapter's workspace guard sees a real path inside it.
 */

type BetaMessage = SDKAssistantMessage["message"];
type Usage = SDKResultSuccess["usage"];
type StreamEvent = SDKPartialAssistantMessage["event"];
type Uuid = NonNullable<SDKUserMessage["uuid"]>;

/** The session id in synthetic frames. The adapter keeps its own thread id, so this never reaches events. */
export const syntheticSessionId = "00000000-0000-4000-8000-00000000c1a0";
export const syntheticClaudeModel = "claude-synthetic";

let uuidCounter = 0;
/** Distinct, UUID-shaped and deterministic within a run. */
function nextUuid(): Uuid {
  uuidCounter += 1;
  return `00000000-0000-4000-8000-${uuidCounter.toString(16).padStart(12, "0")}`;
}

const frame = (value: SDKMessage): ClaudeEntry => ({ k: "frame", frame: value });

export const syntheticModels: ModelInfo[] = [{
  value: syntheticClaudeModel,
  displayName: "Claude Synthetic",
  description: "Synthetic contract model",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high"],
  supportsAdaptiveThinking: false,
  supportsFastMode: false,
}];

/** supportedModels, which start() calls to spawn Claude Code; answered whenever it comes. */
export function supportedModels(models: ModelInfo[] = syntheticModels): ClaudeEntry {
  return { k: "call", method: "supportedModels", result: models };
}

/** The adapter's interrupt(), answered. */
export const interruptCall: ClaudeEntry = { k: "call", method: "interrupt" };
/**
 * The adapter's setPermissionMode on the live query (an approved plan switches
 * to `default`), answered with the mode now in effect as `claude -p` names it.
 * Pass `null` for an answer that names no mode, as older SDKs give.
 */
export function setPermissionModeCall(mode: PermissionMode, answer: SDKControlSetPermissionModeResponse | null = { mode }): ClaudeEntry {
  return { k: "call", method: "setPermissionMode", args: [mode], ...(answer ? { result: answer } : {}) };
}
/** The adapter's stop() closing the query. */
export const closeCall: ClaudeEntry = { k: "call", method: "close" };

/** Claude Code exits by itself, with the error the SDK throws when it crashes. */
export function streamEnd(error?: string): ClaudeEntry {
  return error === undefined ? { k: "end" } : { k: "end", error };
}

/** A room member's text, as the adapter pushes it (stamped human; uuid and session_id are not recorded). */
export function prompt(text: string): ClaudeEntry {
  const message = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, origin: { kind: "human" } } satisfies SDKUserMessage;
  return { k: "prompt", message };
}

export function usage(input = 10, output = 5): Usage {
  return {
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    fallback_credit: { status: { type: "not_applied", reason: "not_enabled" } },
    inference_geo: "us",
    input_tokens: input,
    iterations: [],
    output_tokens: output,
    output_tokens_details: { thinking_tokens: 0 },
    server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
    service_tier: "standard",
    speed: "standard",
  };
}

function betaMessage(id: string, content: BetaMessage["content"]): BetaMessage {
  return {
    id,
    container: null,
    content,
    context_management: null,
    diagnostics: null,
    model: syntheticClaudeModel,
    role: "assistant",
    stop_details: null,
    stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
    stop_sequence: null,
    type: "message",
    usage: usage(),
  };
}

/** Claude Code's init frame. `permissionMode` is the mode the adapter started it in (plan offers ExitPlanMode). */
export function claudeInit(cwd = "{{workspace}}", permissionMode: PermissionMode = "default"): ClaudeEntry {
  return frame({
    type: "system",
    subtype: "init",
    apiKeySource: "none",
    claude_code_version: "synthetic",
    cwd,
    tools: ["Bash", "Read", "Edit", "Write", "AskUserQuestion", ...(permissionMode === "plan" ? ["ExitPlanMode"] : [])],
    mcp_servers: [],
    model: syntheticClaudeModel,
    permissionMode,
    slash_commands: ["compact"],
    output_style: "default",
    skills: [],
    plugins: [],
    uuid: nextUuid(),
    session_id: syntheticSessionId,
  } satisfies SDKSystemMessage);
}

function streamEvent(event: StreamEvent): ClaudeEntry {
  return frame({ type: "stream_event", event, parent_tool_use_id: null, uuid: nextUuid(), session_id: syntheticSessionId } satisfies SDKPartialAssistantMessage);
}

/** A text block of message `messageId` streamed as `chunks`, as includePartialMessages yields it. */
export function streamText(messageId: string, chunks: readonly string[], index = 0): ClaudeEntry[] {
  return [
    streamEvent({ type: "message_start", message: betaMessage(messageId, []) }),
    streamEvent({ type: "content_block_start", index, content_block: { type: "text", text: "", citations: null } }),
    ...chunks.map((text) => streamEvent({ type: "content_block_delta", index, delta: { type: "text_delta", text } })),
    streamEvent({ type: "content_block_stop", index }),
  ];
}

/** The finished text block, as Claude Code sends each block of a message in its own assistant frame. */
export function assistantText(messageId: string, text: string): ClaudeEntry {
  return frame({
    type: "assistant",
    message: betaMessage(messageId, [{ type: "text", text, citations: null }]),
    parent_tool_use_id: null,
    uuid: nextUuid(),
    session_id: syntheticSessionId,
  } satisfies SDKAssistantMessage);
}

export function assistantToolUse(messageId: string, toolUseId: string, name: string, input: Record<string, unknown>): ClaudeEntry {
  return frame({
    type: "assistant",
    message: betaMessage(messageId, [{ type: "tool_use", id: toolUseId, name, input }]),
    parent_tool_use_id: null,
    uuid: nextUuid(),
    session_id: syntheticSessionId,
  } satisfies SDKAssistantMessage);
}

export function toolResult(toolUseId: string, content: string, options: { isError?: boolean; toolUseResult?: unknown } = {}): ClaudeEntry {
  return frame({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, ...(options.isError ? { is_error: true } : {}) }] },
    parent_tool_use_id: null,
    ...(options.toolUseResult !== undefined ? { tool_use_result: options.toolUseResult } : {}),
    uuid: nextUuid(),
    session_id: syntheticSessionId,
  } satisfies SDKUserMessage);
}

export function compactBoundary(preTokens = 1_000): ClaudeEntry {
  return frame({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "manual", pre_tokens: preTokens, post_tokens: Math.floor(preTokens / 10) },
    uuid: nextUuid(),
    session_id: syntheticSessionId,
  } satisfies SDKCompactBoundaryMessage);
}

/**
 * The turn's result frame. 'success' ends a turn normally; an interrupted run
 * ends with 'error_during_execution', as Claude Code reports an abort.
 */
export function result(subtype: "success" | SDKResultError["subtype"], tokens: Usage = usage(), options: { costUsd?: number; text?: string } = {}): ClaudeEntry {
  const common = {
    type: "result" as const,
    duration_ms: 1_000,
    duration_api_ms: 800,
    num_turns: 1,
    stop_reason: subtype === "success" ? "end_turn" : null,
    total_cost_usd: options.costUsd ?? 0.001,
    usage: tokens,
    modelUsage: {},
    permission_denials: [],
    uuid: nextUuid(),
    session_id: syntheticSessionId,
  };
  if (subtype === "success") return frame({ ...common, subtype, is_error: false, result: options.text ?? "" } satisfies SDKResultSuccess);
  return frame({ ...common, subtype, is_error: true, errors: [options.text ?? "Request was aborted."] } satisfies SDKResultError);
}

/**
 * The SDK asks canUseTool about a tool call. `requestId` is the SDK's
 * permission request id, which the adapter reports as the approval's id.
 */
export function permission(toolName: string, input: Record<string, unknown>, requestId: string, toolUseId = requestId): ClaudeEntry {
  return { k: "permission", id: requestId, toolName, input, options: { toolUseID: toolUseId, requestId } };
}

/** What canUseTool must have answered. Only `behavior` (and `interrupt`, when given) is compared. */
export function permissionResult(requestId: string, outcome: PermissionResult): ClaudeEntry {
  return { k: "permission.result", id: requestId, result: { ...outcome } };
}

export function claudeTimeline(scenario: string, entries: ClaudeEntry[]): ClaudeTimeline {
  return {
    meta: { k: "meta", provider: "claude", agentVersion: "synthetic", sdkVersion: "0.3.337", scenario, recordedAt: "2026-01-01T00:00:00.000Z", model: syntheticClaudeModel, scrubbed: true },
    entries,
  };
}
