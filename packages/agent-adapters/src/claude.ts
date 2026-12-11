import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  CanUseTool,
  EffortLevel,
  HookCallback,
  ModelInfo,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  query as sdkQuery,
  SDKControlGetContextUsageResponse,
  SDKMessage,
  SDKMessageOrigin,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentAdapter,
  AgentConfig,
  AgentPermissionMode,
  AgentEvent,
  AgentInputAnswers,
  AgentModel,
  AgentPlanItem,
  AgentPrompt,
  AgentQuestion,
  AgentStartOptions,
  ApprovalDecision,
} from "@multicode/protocol";
import { planItemStatus } from "@multicode/protocol";
import { type AgentDiagnosticSink, capDiagnosticLine, deliverDiagnostic, terminalDiagnostics } from "./diagnostics.js";
import { AgentPolicy, type AgentPolicyOptions, type PolicyAccess, type PolicyVerdict } from "./policy.js";
import { redactSecrets } from "./redact.js";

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
  setPermissionMode(mode: PermissionMode): Promise<void>;
  interrupt(): Promise<unknown>;
  close(): void;
  /** Absent from older SDKs; the context meter then stays hidden. */
  getContextUsage?(): Promise<Pick<SDKControlGetContextUsageResponse, "totalTokens" | "maxTokens" | "rawMaxTokens">>;
}

/**
 * Starts a query. `options` is the SDK's own Options type, so an SDK release
 * that renames an option MultiCode relies on (settingSources, canUseTool,
 * pathToClaudeCodeExecutable) fails to compile instead of silently falling
 * back to a default that could bypass room approvals.
 */
export type ClaudeQueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

/** Compile-time check that the real SDK `query` is a ClaudeQueryFactory. */
export type SdkQueryFitsClaudeQueryFactory = typeof sdkQuery extends ClaudeQueryFactory ? true : never;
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

/**
 * Host-selected approval policy. `ask` requires a room decision for every
 * mutation and command, `auto-edit` lets Claude edit files inside the
 * workspace without asking, and `plan` keeps Claude read-only until a
 * reviewer approves its plan. Bypassing permissions is deliberately absent:
 * prompts come from every room participant, not only the host.
 */
export type ClaudePermissionMode = AgentPermissionMode;

export const claudePermissionModes: readonly ClaudePermissionMode[] = ["ask", "auto-edit", "plan"];

const sdkPermissionModes: Record<ClaudePermissionMode, PermissionMode> = { ask: "default", "auto-edit": "acceptEdits", plan: "plan" };

export function claudePermissionMode(value: string | undefined): ClaudePermissionMode {
  if (value === undefined) return "ask";
  if ((claudePermissionModes as readonly string[]).includes(value)) return value as ClaudePermissionMode;
  throw new Error(`Unsupported Claude permission mode: ${value}. Use ${claudePermissionModes.join(", ")}.`);
}

export interface ClaudeAgentAdapterOptions {
  executablePath?: string;
  environment?: NodeJS.ProcessEnv;
  queryFactory?: ClaudeQueryFactory;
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
  /**
   * The host-local log for Claude Code's stderr and the full text of exit
   * errors. None of it is ever sent to the room. Without one, notices go to stderr.
   */
  onDiagnostic?: AgentDiagnosticSink;
  /** Host paths and repository facts for the agent policy. Defaults keep only `~/.multicode` off limits. */
  policy?: AgentPolicyOptions;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Largest CLAUDE.md MultiCode appends to the system prompt. */
const maximumProjectInstructionsBytes = 64 * 1024;

async function projectInstructions(cwd: string): Promise<string | undefined> {
  try {
    const contents = await readFile(path.join(cwd, "CLAUDE.md"), "utf8");
    if (!contents.trim()) return undefined;
    const truncated = Buffer.byteLength(contents) > maximumProjectInstructionsBytes;
    const body = truncated ? Buffer.from(contents).subarray(0, maximumProjectInstructionsBytes).toString("utf8") : contents;
    return `Project instructions from CLAUDE.md in the workspace root${truncated ? " (truncated)" : ""}:\n\n${body}`;
  } catch {
    return undefined;
  }
}

class AsyncPushQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  get isClosed(): boolean { return this.closed; }

  push(value: T): void {
    if (this.closed) throw new Error("Claude input stream is closed");
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        const value = this.values.shift();
        if (value !== undefined) return { value, done: false };
        if (this.closed) return { value: undefined, done: true };
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

class AgentEventQueue extends AsyncPushQueue<AgentEvent> {}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function text(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function number(value: unknown): number | undefined { return typeof value === "number" ? value : undefined; }

function safePreview(value: unknown, maximum = 2_000): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!serialized) return "";
  return serialized.length > maximum ? `${serialized.slice(0, maximum)}…` : serialized;
}

function toolDisplayName(name: string): string {
  const known: Record<string, string> = {
    Bash: "Shell command", Read: "Read file", Edit: "Edit file", Write: "Write file",
    Glob: "Find files", Grep: "Search files", AskUserQuestion: "Question", ExitPlanMode: "Plan approval",
  };
  return known[name] ?? name.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function toolSummary(name: string, input: JsonObject): string {
  if (name === "Bash") return text(input.command) ?? "Run a shell command";
  for (const key of ["file_path", "path", "pattern", "query", "description"]) {
    const value = text(input[key]);
    if (value) return `${toolDisplayName(name)}: ${value}`;
  }
  return toolDisplayName(name);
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
}

export function createClaudeNormalizationState(): ClaudeNormalizationState {
  return { threadId: "", turnId: undefined, streamMessageId: undefined, tools: new Map() };
}

/** Normalizes one SDK frame without throwing on future or unknown frame types. */
export function normalizeClaudeMessage(message: SDKMessage | unknown, state: ClaudeNormalizationState, now = Date.now()): AgentEvent[] {
  const frame = object(message);
  if (!frame) return [];
  const type = text(frame.type);
  const sessionId = text(frame.session_id);
  if (sessionId && !state.threadId) state.threadId = sessionId;
  const threadId = state.threadId;
  const turnId = state.turnId ?? "";

  if (type === "system" && frame.subtype === "init") {
    return threadId ? [{ type: "agent.started", threadId }] : [];
  }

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
  if (toolName === "Bash") return [];
  return ["file_path", "path", "notebook_path", "directory", "source_path", "destination_path"]
    .flatMap((key) => typeof input[key] === "string" ? [input[key] as string] : []);
}

/** One access a Claude tool call makes: a file access, or a shell command. */
export type ClaudeToolAccess = PolicyAccess | { operation: "command"; command: string };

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
  if (toolName === "Bash") return [{ operation: "command", command: text(input.command) ?? "" }];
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

/**
 * Refuses a file tool call whose paths leave the workspace or touch
 * MultiCode's data, a host-control path or a credential store. A thin wrapper
 * over AgentPolicy, kept for existing callers; pass `policy` to reuse one.
 * Shell commands are not checked here (the adapter checks them itself).
 */
export async function assertToolPathsWithinWorkspace(cwd: string, toolName: string, input: JsonObject, policy?: AgentPolicy): Promise<void> {
  const accesses = claudeToolAccesses(toolName, input).flatMap((access) => access.operation === "command" ? [] : [access]);
  if (accesses.length === 0) return;
  const active = policy ?? await AgentPolicy.create({ workspace: cwd });
  for (const access of accesses) {
    const verdict = await active.evaluate(access);
    if (verdict.decision === "deny") throw new Error(refusal(toolName, verdict));
  }
}

interface PendingPermission {
  toolName: string;
  input: JsonObject;
  suggestions?: PermissionUpdate[];
  resolve: (result: PermissionResult) => void;
  promise: Promise<PermissionResult>;
  cleanup: () => void;
}

interface PendingInput {
  input: JsonObject;
  questions: AgentQuestion[];
  resolve: (result: PermissionResult) => void;
  promise: Promise<PermissionResult>;
  cleanup: () => void;
}

export class ClaudeAgentAdapter implements AgentAdapter {
  private readonly eventQueue = new AgentEventQueue();
  private readonly inputQueue = new AsyncPushQueue<SDKUserMessage>();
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
  private readonly pendingSteers: string[] = [];
  private stopped = false;
  private cwd = "";
  private policy: AgentPolicy | undefined;
  private permissionMode: ClaudePermissionMode;
  private config: AgentConfig = {
    provider: "claude", displayName: "Claude", models: [],
    capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true },
  };

  constructor(private readonly options: ClaudeAgentAdapterOptions = {}) {
    this.permissionMode = options.permissionMode ?? "ask";
    if (options.resumeSessionId !== undefined && !uuidPattern.test(options.resumeSessionId)) throw new Error("Claude resume session ID must be a UUID");
  }

  async start(options: AgentStartOptions): Promise<{ threadId: string }> {
    if (this.query) throw new Error("Claude adapter has already started");
    this.cwd = await realpath(options.cwd);
    this.policy = await AgentPolicy.create({ ...this.options.policy, workspace: this.cwd });
    const queryFactory: ClaudeQueryFactory = this.options.queryFactory ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    const canUseTool: CanUseTool = (toolName, input, permissionOptions) => this.requestToolPermission(toolName, input, permissionOptions);
    // canUseTool only runs when Claude would otherwise prompt. A PreToolUse
    // hook runs for every call, so the agent policy holds in every mode
    // (auto-edit included) and for anything a settings rule pre-approves:
    // refusals are refused, and protected writes, sensitive reads and risky
    // commands go to the room through canUseTool. Claude Code's own
    // protected-directory check depends on its version, so this one is primary.
    const workspaceGuard: HookCallback = async (hookInput) => {
      if (hookInput.hook_event_name !== "PreToolUse") return {};
      const input = object(hookInput.tool_input) ?? {};
      const verdict = await this.policyVerdict(hookInput.tool_name, input);
      if (verdict?.decision === "deny") {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal(hookInput.tool_name, verdict) } };
      }
      if (verdict?.decision === "ask") {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: verdict.why ?? "MultiCode's agent policy asks the room first." } };
      }
      const updatedInput = grepWithoutSensitiveFiles(hookInput.tool_name, input);
      return updatedInput ? { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } } : {};
    };
    const loadProjectSettings = this.options.loadProjectSettings === true;
    const instructions = loadProjectSettings ? undefined : await projectInstructions(this.cwd);
    // MultiCode owns its stable thread identity just as it owns turn IDs, and
    // gives the same UUID to Claude as its session ID so the conversation can
    // be resumed by a later host process.
    const resumeSessionId = this.options.resumeSessionId;
    const threadId = resumeSessionId ?? randomUUID();
    const environment = {
      ...(this.options.environment ? { ...this.options.environment } : { ...process.env }),
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      CLAUDE_AGENT_SDK_CLIENT_APP: "multicode",
    };
    const effort = options.effort && options.effort !== "none" ? claudeEffort(options.effort) : undefined;
    const sdkOptions: Options = {
      cwd: this.cwd,
      env: environment,
      includePartialMessages: true,
      permissionMode: sdkPermissionModes[this.permissionMode],
      canUseTool,
      hooks: { PreToolUse: [{ hooks: [workspaceGuard] }] },
      // Without an explicit list the SDK loads user, project, and local
      // settings, whose allow rules would skip the room's approvals.
      settingSources: loadProjectSettings ? ["project"] : [],
      systemPrompt: { type: "preset", preset: "claude_code", ...(instructions ? { append: instructions } : {}) },
      persistSession: true,
      ...(resumeSessionId ? { resume: resumeSessionId } : { sessionId: threadId }),
      ...(options.model ? { model: options.model } : {}),
      ...(effort ? { effort } : {}),
      ...(this.options.executablePath ? { pathToClaudeCodeExecutable: this.options.executablePath } : {}),
      // Claude Code's stderr is for the host's log, never the room.
      stderr: (data) => this.logStderr(data),
    };
    this.query = queryFactory({ prompt: this.inputQueue, options: sdkOptions });

    // The SDK does not emit its init frame until the first user message, while
    // MultiCode must finish room startup before accepting that message.
    this.threadId = threadId;
    this.normalizer.threadId = threadId;
    this.consumeTask = this.consume();
    // Streaming-input queries defer spawning until they receive input or a
    // control request. Model discovery is a harmless control request that
    // starts the subprocess and allows the init frame to arrive before the
    // first user turn.
    const modelsPromise = this.query.supportedModels();
    const timeoutMs = this.options.initializationTimeoutMs ?? 15_000;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let discoveredModels: ModelInfo[];
    try {
      discoveredModels = await Promise.race([
        modelsPromise,
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("Claude Agent SDK initialization timed out during model discovery")), timeoutMs); }),
      ]);
    } catch (error) {
      this.inputQueue.close();
      this.query?.close();
      await this.consumeTask.catch(() => undefined);
      this.query = undefined;
      throw new Error(this.redact(error instanceof Error ? error.message : String(error)));
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    // Claude can answer model discovery and then exit before startup resumes;
    // consume() has already reported the exit and closed the event stream.
    if (!this.query) throw new Error("Claude exited during startup");
    const models = claudeModels(discoveredModels);
    const selectedModel = options.model ?? models.find((model) => model.isDefault)?.model;
    const selected = models.find((model) => model.model === selectedModel);
    const selectedEffort = options.effort ?? selected?.defaultReasoningEffort;
    this.config = {
      provider: "claude", displayName: "Claude", models,
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedEffort && selectedEffort !== "none" ? { effort: selectedEffort } : {}),
      capabilities: { modelSelection: models.length > 0, effortSelection: models.some((model) => model.supportedReasoningEfforts.length > 0), steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true },
    };
    this.eventQueue.push({ type: "agent.started", threadId });
    return { threadId };
  }

  /** Current host-selected approval policy. */
  currentPermissionMode(): ClaudePermissionMode { return this.permissionMode; }

  /** Changes the approval policy for later tool calls, including mid-turn. */
  async setPermissionMode(mode: ClaudePermissionMode): Promise<void> {
    if (!this.query) throw new Error("Claude adapter is not started");
    await this.query.setPermissionMode(sdkPermissionModes[claudePermissionMode(mode)]);
    this.permissionMode = mode;
  }

  configuration(): AgentConfig {
    return { ...this.config, permissionMode: this.permissionMode, capabilities: { ...this.config.capabilities }, models: this.config.models.map((model) => ({ ...model, supportedReasoningEfforts: model.supportedReasoningEfforts.map((effort) => ({ ...effort })) })) };
  }

  async sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.query || !this.threadId) throw new Error("Claude adapter is not started");
    if (this.activeTurnId) throw new Error("A Claude turn is already active; queue or interrupt it first");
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
    this.pushUserMessage(prompt.text, prompt.promptId);
    return { turnId };
  }

  /**
   * Redirects the active turn. Claude has no in-place steer, so MultiCode
   * interrupts the current run and continues the same MultiCode turn with the
   * new instruction once the interrupted run reports its result. Room
   * participants see one uninterrupted turn, as with Codex.
   */
  async steer(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.query || !this.threadId || !this.activeTurnId) throw new Error("There is no active Claude turn to steer");
    const turnId = this.activeTurnId;
    const alreadyInterrupting = this.pendingSteers.length > 0;
    this.pendingSteers.push(prompt.text);
    if (!alreadyInterrupting) {
      this.interruptedTurnId = turnId;
      this.withdrawReason = "Turn redirected by a collaborator";
      this.cancelPending("Turn redirected by a collaborator");
      await this.query.interrupt();
    }
    return { turnId };
  }

  /** Pushes text a room member typed. See humanOrigin for why it is stamped human. */
  private pushUserMessage(text: string, uuid: string = randomUUID()): void {
    this.inputQueue.push({
      type: "user",
      message: { role: "user", content: text },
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
    await this.query.interrupt();
    this.cancelPending("Turn interrupted");
  }

  async resolveApproval(requestId: string | number, decision: ApprovalDecision): Promise<void> {
    const id = String(requestId);
    const pending = this.pendingPermissions.get(id);
    if (!pending) throw new Error(`Approval request ${id} is no longer pending`);
    this.pendingPermissions.delete(id); pending.cleanup();
    if (decision === "accept") {
      // An approved plan ends plan mode. Set it explicitly so the room's
      // reported mode matches what Claude will do next.
      if (pending.toolName === "ExitPlanMode" && this.permissionMode === "plan" && this.query) {
        await this.query.setPermissionMode(sdkPermissionModes.ask);
        this.permissionMode = "ask";
      }
      pending.resolve({ behavior: "allow", updatedInput: pending.input });
    } else pending.resolve({ behavior: "deny", message: decision === "cancel" ? "Turn cancelled by user" : "Tool use declined by user", ...(decision === "cancel" ? { interrupt: true } : {}) });
    this.eventQueue.push({ type: "approval.resolved", requestId: id, decision });
    if (decision === "cancel") await this.interrupt();
  }

  async resolveInput(requestId: string, answers: AgentInputAnswers | null): Promise<void> {
    const pending = this.pendingInputs.get(requestId);
    if (!pending) throw new Error(`Input request ${requestId} is no longer pending`);
    this.pendingInputs.delete(requestId); pending.cleanup();
    if (!answers) {
      pending.resolve({ behavior: "deny", message: "Question cancelled by user" });
      this.eventQueue.push({ type: "input.cancelled", requestId, reason: "Cancelled by user" });
      return;
    }
    const byQuestion: Record<string, string> = {};
    for (const question of pending.questions) {
      const answer = answers[question.id];
      if (answer !== undefined) byQuestion[question.question] = Array.isArray(answer) ? answer.join(", ") : answer;
    }
    pending.resolve({ behavior: "allow", updatedInput: { ...pending.input, answers: byQuestion } });
    this.eventQueue.push({ type: "input.answered", requestId, answers });
  }

  events(): AsyncIterable<AgentEvent> { return this.eventQueue; }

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

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelPending("Claude adapter stopped");
    this.inputQueue.close();
    this.query?.close();
    await this.consumeTask?.catch(() => undefined);
    this.query = undefined;
    this.eventQueue.close();
  }

  private async consume(): Promise<void> {
    try {
      const query = this.query;
      if (!query) return;
      for await (const message of query) {
        const normalized = normalizeClaudeMessage(message, this.normalizer);
        for (let event of normalized) {
          if (event.type === "agent.started") continue;
          // The SDK currently reports an internal diagnostic error as part of
          // some successful interrupt sequences. The requested interruption is
          // represented by the terminal turn event, not as an agent failure.
          if (event.type === "agent.error" && this.interruptedTurnId === this.normalizer.turnId) continue;
          if (event.type === "agent.error") event = { ...event, message: this.redact(event.message) };
          if (event.type === "turn.completed" && this.pendingSteers.length && event.turnId === this.activeTurnId) {
            // The interrupted run finished; continue the same turn with the
            // steering instruction instead of reporting a completion.
            const steering = this.pendingSteers.splice(0).join("\n\n");
            this.interruptedTurnId = undefined;
            this.withdrawReason = undefined;
            this.cancelPending("Turn redirected by a collaborator");
            this.pushUserMessage(steering);
            continue;
          }
          if (event.type === "turn.completed") {
            if (this.interruptedTurnId === event.turnId) event = { ...event, status: "interrupted" };
            this.activeTurnId = undefined; this.normalizer.turnId = undefined; this.interruptedTurnId = undefined; this.withdrawReason = undefined;
            this.cancelPending("Turn completed before the request was answered");
          }
          this.eventQueue.push(event);
          if (event.type === "turn.completed") void this.reportContextUsage(event.threadId);
        }
      }
    } catch (error) {
      // The SDK appends ". stderr: <tail>" to process-exit errors. The room
      // gets only the head; the whole message goes to the host's log.
      const message = this.redact(error instanceof Error ? error.message : String(error));
      const stderrAt = message.search(/\. stderr: /);
      this.eventQueue.push({ type: "agent.error", message: stderrAt >= 0 ? message.slice(0, stderrAt) : message });
      this.diagnose({ level: "notice", text: message });
    } finally {
      // Claude Code's last stderr line may not end in a newline.
      if (this.stderrBuffer) this.logStderr("\n");
      // Open requests settle before the turn and process end, the order every client expects.
      this.cancelPending("Claude process exited");
      this.withdrawReason = undefined;
      const exitedThreadId = this.stopped ? undefined : this.threadId;
      if (exitedThreadId) {
        if (this.activeTurnId) {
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

  /** The agent policy's strictest verdict on a tool call; a failed check refuses (fails closed). */
  private async policyVerdict(toolName: string, input: JsonObject): Promise<PolicyVerdict | undefined> {
    try {
      if (!this.policy) throw new Error("the Claude adapter is not started");
      return await strictestVerdict(this.policy, toolName, input);
    } catch (error) {
      return { decision: "deny", message: `could not be checked: ${error instanceof Error ? error.message : String(error)}`, sessionGrantable: false };
    }
  }

  private async requestToolPermission(toolName: string, input: JsonObject, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    // The hook already ruled on this call, but canUseTool must not trust that
    // it ran (older Claude Code, or a call the hook did not see).
    const verdict = await this.policyVerdict(toolName, input);
    if (verdict?.decision === "deny") return { behavior: "deny", message: refusal(toolName, verdict) };
    const policy = verdict?.decision === "ask" ? verdict : undefined;
    // Already withdrawn: nothing was announced, so nothing needs settling.
    if (options.signal.aborted) return { behavior: "deny", message: "Permission request aborted" };
    if (toolName === "AskUserQuestion") return this.requestStructuredInput(input, options);
    if (!policy && ["Read", "Glob", "Grep"].includes(toolName)) return { behavior: "allow", updatedInput: grepWithoutSensitiveFiles(toolName, input) ?? input };
    const requestId = options.requestId || randomUUID();
    const existing = this.pendingPermissions.get(requestId);
    if (existing) return existing.promise;
    let settle!: (result: PermissionResult) => void;
    const promise = new Promise<PermissionResult>((resolve) => { settle = resolve; });
    {
      const abort = () => {
        if (!this.pendingPermissions.delete(requestId)) return;
        settle({ behavior: "deny", message: "Permission request aborted" });
        this.emit({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason: this.withdrawReason ?? "Claude withdrew the request" });
      };
      options.signal.addEventListener("abort", abort, { once: true });
      const resolve = settle;
      // A policy prompt is for this one call: Claude's "always allow" suggestions are not offered with it.
      const suggestions = policy ? undefined : options.suggestions;
      this.pendingPermissions.set(requestId, { toolName, input, ...(suggestions ? { suggestions } : {}), resolve, promise, cleanup: () => options.signal.removeEventListener("abort", abort) });
      this.eventQueue.push({ type: "approval.requested", requestId, approvalKind: `claude.tool.${toolName}`, details: {
        toolName, displayName: options.displayName ?? toolDisplayName(toolName), title: options.title ?? `Allow Claude to use ${toolDisplayName(toolName)}?`, description: options.description,
        reason: policy?.why ?? options.decisionReason, input, summary: toolSummary(toolName, input), suggestions: suggestions ?? [],
        // Additive: clients that predate it show the generic approval.
        ...(policy ? { policy: { rule: policy.rule, path: policy.path, why: policy.why, sessionGrantable: false } } : {}),
      } });
    }
    return promise;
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
      if (line.trim()) this.diagnose({ level: "log", text: capDiagnosticLine(this.redact(line.trimEnd())) });
    }
  }
}
