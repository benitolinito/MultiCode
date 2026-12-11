import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type {
  AgentAdapter,
  AgentEvent,
  AgentConfig,
  AgentModel,
  AgentPrompt,
  AgentStartOptions,
  ApprovalDecision,
} from "@multicode/protocol";
import { planItemStatus } from "@multicode/protocol";
import { type AgentDiagnostic, type AgentDiagnosticSink, capDiagnosticLine, deliverDiagnostic, terminalDiagnostics } from "./diagnostics.js";
import { redactSecrets, stripAnsi } from "./redact.js";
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
  ThreadStartParams,
  TurnInterruptParams,
  TurnStartParams,
  TurnSteerParams,
} from "./generated/codex/index.js";
import type { InitializeCapabilities } from "./generated/codex/InitializeCapabilities.js";
import type { ReasoningEffort } from "./generated/codex/ReasoningEffort.js";
import type { GrantedPermissionProfile } from "./generated/codex/v2/GrantedPermissionProfile.js";
import type { ThreadItem } from "./generated/codex/v2/ThreadItem.js";
import type { ThreadTokenUsage } from "./generated/codex/v2/ThreadTokenUsage.js";
import type { TokenUsageBreakdown } from "./generated/codex/v2/TokenUsageBreakdown.js";
import type { Turn } from "./generated/codex/v2/Turn.js";
import type { TurnPlanStep } from "./generated/codex/v2/TurnPlanStep.js";
import type { UserInput } from "./generated/codex/v2/UserInput.js";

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
type CodexTurnStartParams = Omit<TurnStartParams, "input"> & { input: CodexTextInput[] };
type CodexTurnSteerParams = Omit<TurnSteerParams, "input"> & { input: CodexTextInput[] };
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

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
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
 * - decline: answered with a refusal Codex accepts.
 * - unsupported: answered with -32601 and broadcast as agent.error.
 */
export const serverRequestRoute = {
  "item/commandExecution/requestApproval": "approval",
  "item/fileChange/requestApproval": "approval",
  "item/permissions/requestApproval": "approval",
  "mcpServer/elicitation/request": "decline",
  "item/tool/requestUserInput": "unsupported",
  "item/tool/call": "unsupported",
  "account/chatgptAuthTokens/refresh": "unsupported",
  "attestation/generate": "unsupported",
  "currentTime/read": "unsupported",
  // Deprecated v1 approvals; Codex sends the v2 item/*/requestApproval forms to v2 clients.
  "applyPatchApproval": "unsupported",
  "execCommandApproval": "unsupported",
} as const satisfies Record<ServerRequest["method"], "approval" | "decline" | "unsupported">;

export type ServerRequestRoute = (typeof serverRequestRoute)[keyof typeof serverRequestRoute];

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
  "turn/started",
  "turn/completed",
  "turn/plan/updated",
  "item/commandExecution/outputDelta",
  "item/started",
  "item/completed",
  "thread/tokenUsage/updated",
] as const satisfies readonly ServerNotification["method"][];

export function normalizeCodexMessage(message: JsonRpcMessage): AgentEvent | undefined {
  const params = object(message.params);

  if (message.method === "item/reasoning/summaryTextDelta" && params) {
    const p = params as Loose<NotificationParams<"item/reasoning/summaryTextDelta">>;
    return {
      type: "agent.reasoning.delta",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      itemId: string(p.itemId) ?? "",
      text: string(p.delta) ?? "",
    };
  }

  if (message.method === "item/agentMessage/delta" && params) {
    const p = params as Loose<NotificationParams<"item/agentMessage/delta">>;
    return {
      type: "agent.message.delta",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      itemId: string(p.itemId) ?? "",
      text: string(p.delta) ?? "",
    };
  }

  if (message.method === "turn/started" && params) {
    const p = params as Loose<NotificationParams<"turn/started">>;
    const turn = loose<Turn>(p.turn);
    return {
      type: "turn.started",
      threadId: string(p.threadId) ?? "",
      turnId: string(turn?.id) ?? "",
    };
  }

  if (message.method === "turn/completed" && params) {
    const p = params as Loose<NotificationParams<"turn/completed">>;
    const turn = loose<Turn>(p.turn);
    const status = string(turn?.status);
    return {
      type: "turn.completed",
      threadId: string(p.threadId) ?? "",
      turnId: string(turn?.id) ?? "",
      ...(status ? { status } : {}),
    };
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
    return {
      type: "plan.updated",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      items,
      ...(explanation ? { explanation } : {}),
    };
  }

  if (message.method === "item/commandExecution/outputDelta" && params) {
    const p = params as Loose<NotificationParams<"item/commandExecution/outputDelta">>;
    return {
      type: "command.output",
      threadId: string(p.threadId) ?? "",
      turnId: string(p.turnId) ?? "",
      itemId: string(p.itemId) ?? "",
      text: string(p.delta) ?? "",
    };
  }

  if ((message.method === "item/started" || message.method === "item/completed") && params) {
    // item/started and item/completed carry the same keys apart from their timestamps.
    const p = params as Loose<NotificationParams<"item/started"> & NotificationParams<"item/completed">>;
    const threadId = string(p.threadId) ?? "";
    const turnId = string(p.turnId) ?? "";
    const kind = loose<ThreadItem>(p.item)?.type;
    if (kind === "agentMessage") {
      if (message.method === "item/completed") {
        const item = loose<ItemOf<"agentMessage">>(p.item);
        return {
          type: "agent.message.completed",
          threadId,
          turnId,
          itemId: string(item?.id) ?? "",
          text: string(item?.text) ?? "",
        };
      }
      return undefined;
    }

    if (kind === "reasoning") {
      if (message.method === "item/completed") {
        const item = loose<ItemOf<"reasoning">>(p.item);
        const summary = Array.isArray(item?.summary)
          ? item.summary.filter((part): part is string => typeof part === "string").join("\n")
          : "";
        return {
          type: "agent.reasoning.completed",
          threadId,
          turnId,
          itemId: string(item?.id) ?? "",
          text: summary,
        };
      }
      return undefined;
    }

    if (kind === "contextCompaction") {
      const item = loose<ItemOf<"contextCompaction">>(p.item);
      const base = { threadId, turnId, itemId: string(item?.id) ?? "", toolName: "compact", displayName: "Compact" };
      return message.method === "item/started"
        ? { type: "tool.started", ...base, summary: "Summarizing the conversation to free context" }
        : { type: "tool.completed", ...base, status: "completed" };
    }

    if (kind === "commandExecution") {
      const item = loose<ItemOf<"commandExecution">>(p.item);
      if (message.method === "item/started") {
        const cwd = string(item?.cwd);
        return {
          type: "command.started",
          threadId,
          turnId,
          itemId: string(item?.id) ?? "",
          command: string(item?.command) ?? "",
          ...(cwd ? { cwd } : {}),
        };
      }
      const output = string(item?.aggregatedOutput);
      return {
        type: "command.exited",
        threadId,
        turnId,
        itemId: string(item?.id) ?? "",
        exitCode: numberOrNull(item?.exitCode),
        ...(output ? { output } : {}),
      };
    }
  }

  if (message.method && message.id !== undefined && params && serverRequestRouteFor(message.method) === "approval") {
    return {
      type: "approval.requested",
      requestId: message.id,
      approvalKind: message.method,
      details: params,
    };
  }

  return undefined;
}

/**
 * Prompts come from every room participant, not only the host, so the thread
 * never inherits the host's own approval or sandbox settings: Codex works in
 * the workspace sandbox and asks the room before stepping outside it.
 */
// Checked here because keys added through a spread escape the excess-property check at the call sites.
const roomThreadPolicy = { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" } as const satisfies Partial<ThreadStartParams> & Partial<ThreadResumeParams>;

/**
 * Replies to server requests MultiCode does not route to the room, so Codex
 * is never left waiting on an answer that will not come.
 */
function unsupportedRequestReply(method: string): Pick<JsonRpcMessage, "result" | "error"> {
  // mcpServer/elicitation/request is the only "decline" route.
  if (serverRequestRouteFor(method) === "decline") return { result: { action: "decline" } };
  return { error: { code: -32601, message: `MultiCode does not support ${method}` } };
}

/** The response Codex expects for an approval request of each kind. */
function approvalResponse(approval: PendingApproval, decision: ApprovalDecision): CodexApprovalResponse {
  if (approval.kind === "item/permissions/requestApproval") {
    // Accepting grants what was asked for this turn; anything else grants nothing.
    // The grant echoes Codex's own request back, so it has the profile's shape.
    const requested = decision === "accept" ? object(approval.params.permissions) as GrantedPermissionProfile | undefined : undefined;
    return requested ? { permissions: requested, scope: "turn" } : { permissions: {} };
  }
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

export const defaultCodexSpawn: CodexSpawn = (command, args, options) => {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    stdio: ["pipe", "pipe", "pipe"],
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: (signal) => { child.kill(signal); },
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
}

/** Lines of Codex output kept for start failures and exit notices. */
const diagnosticTailLength = 50;
/** How long an exit waits for stderr to drain; a grandchild can hold the pipe open forever. */
const stderrDrainMs = 200;

export class CodexAppServerAdapter implements AgentAdapter {
  private process: CodexProcess | undefined;
  /** Recent redacted Codex output, newest last. */
  private readonly outputTail: string[] = [];
  private stopping = false;
  private readonly eventQueue = new AsyncEventQueue<AgentEvent>();
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly pendingApprovals = new Map<string | number, PendingApproval>();
  private nextRequestId = 1;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  /** Waits for the turn Codex opens itself, such as a compaction. */
  private turnStartWaiter: ((turnId: string) => void) | undefined;
  /** Each thread's running token total, so usage events carry only what is new. */
  private readonly tokenTotals = new Map<string, number>();
  private config: AgentConfig = {
    provider: "codex",
    displayName: "Codex",
    models: [],
    capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: false, compaction: true },
  };

  constructor(private readonly options: CodexAppServerAdapterOptions = {}) {}

  async start(options: AgentStartOptions): Promise<{ threadId: string }> {
    if (this.process) throw new Error("Codex adapter has already started");

    const child = (this.options.spawnProcess ?? defaultCodexSpawn)(this.options.executable ?? "codex", ["app-server", "--stdio"], {
      cwd: options.cwd,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    this.process = child;

    child.onError((error) => this.fail(error));
    // A write that races Codex exiting fails with EPIPE on stdin; unhandled, it would take the host down.
    child.stdin.on("error", (error) => {
      this.eventQueue.push({ type: "agent.error", message: `Codex input closed: ${error.message}` });
      this.fail(error);
    });
    // Codex's stderr is for the host alone: it can hold paths, config and
    // credentials, and real failures already reach the room through JSON-RPC
    // errors, turn/completed and agent.exited.
    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrLines.on("line", (line) => this.recordOutput(line));
    const stderrClosed = new Promise<void>((resolve) => stderrLines.once("close", () => resolve()));
    child.onExit((exitCode, signal) => { void this.handleExit(exitCode, signal, stderrClosed); });

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.handleLine(line));

    try {
      return await this.openThread(options);
    } catch (error) {
      // Start errors are printed on the host only, so they may carry what Codex said before failing.
      const message = error instanceof Error ? error.message : String(error);
      const tail = this.stderrTail(10);
      throw new Error(tail.length ? `${message}\nCodex output:\n${tail.join("\n")}` : message);
    }
  }

  /**
   * The last `count` lines Codex wrote to stderr or printed outside the
   * protocol, redacted. Host-local: never send these to the room.
   */
  stderrTail(count = 10): string[] {
    return this.outputTail.slice(-count);
  }

  private async openThread(options: AgentStartOptions): Promise<{ threadId: string }> {
    await this.request("initialize", {
      clientInfo: { name: "multicode", title: "MultiCode", version: this.options.clientVersion ?? "0.1.0" },
      capabilities: { experimentalApi: true },
    } satisfies CodexInitializeParams);
    this.notify("initialized", {});

    let models: AgentModel[] = [];
    try {
      models = codexModels(await this.request("model/list", {}));
    } catch {
      // Older app-server versions do not expose the model catalog. The
      // configured model remains usable even when picker metadata is absent.
    }
    if (!models.length) models = await cachedCodexModels(this.options.environment);

    let result: JsonObject | undefined;
    if (this.options.resumeThreadId) {
      // The conversation's turns stay in Codex; the room only needs the thread back.
      result = await this.request("thread/resume", {
        threadId: this.options.resumeThreadId,
        cwd: options.cwd,
        ...roomThreadPolicy,
        ...(options.model ? { model: options.model } : {}),
        excludeTurns: true,
      } satisfies ThreadResumeParams).catch((error: unknown) => {
        this.eventQueue.push({ type: "agent.error", message: `Could not continue the previous Codex conversation, so this room starts a new one: ${error instanceof Error ? error.message : String(error)}` });
        return undefined;
      });
    }
    result ??= await this.request("thread/start", {
      cwd: options.cwd,
      ...roomThreadPolicy,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    } satisfies ThreadStartParams);
    const thread = object(result.thread);
    const threadId = string(thread?.id);
    if (!threadId) throw new Error("Codex returned no thread ID");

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
      capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: false, compaction: true },
    };
    this.eventQueue.push({ type: "agent.started", threadId });
    return { threadId };
  }

  configuration(): AgentConfig {
    return {
      ...this.config,
      models: this.config.models.map((model) => ({
        ...model,
        supportedReasoningEfforts: model.supportedReasoningEfforts.map((option) => ({ ...option })),
      })),
    };
  }

  async sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.threadId) throw new Error("Codex adapter is not started");
    if (this.activeTurnId) throw new Error("A Codex turn is already active; queue or interrupt it first");
    if (prompt.text.trim() === "/compact") return this.compact(this.threadId);

    const result = await this.request("turn/start", {
      threadId: this.threadId,
      clientUserMessageId: prompt.promptId,
      input: [{ type: "text", text: prompt.text }],
      summary: "auto",
      ...(prompt.model ? { model: prompt.model } : {}),
      // Codex types effort as an open string (ReasoningEffort); the model catalog lists the valid ones.
      ...(prompt.effort ? { effort: prompt.effort satisfies ReasoningEffort } : {}),
    } satisfies CodexTurnStartParams);
    const turn = object(result.turn);
    const turnId = string(turn?.id);
    if (!turnId) throw new Error("Codex turn/start returned no turn ID");
    this.activeTurnId = turnId;
    return { turnId };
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
      return { turnId: await started };
    } finally {
      clearTimeout(timer);
      this.turnStartWaiter = undefined;
    }
  }

  async steer(prompt: AgentPrompt): Promise<{ turnId: string }> {
    if (!this.threadId || !this.activeTurnId) throw new Error("There is no active Codex turn to steer");
    const expectedTurnId = this.activeTurnId;
    const result = await this.request("turn/steer", {
      threadId: this.threadId,
      expectedTurnId,
      input: [{ type: "text", text: prompt.text }],
    } satisfies CodexTurnSteerParams);
    const turnId = string(result.turnId);
    if (!turnId) throw new Error("Codex turn/steer returned no turn ID");
    return { turnId };
  }

  async interrupt(): Promise<void> {
    if (!this.threadId || !this.activeTurnId) return;
    await this.request("turn/interrupt", {
      threadId: this.threadId,
      turnId: this.activeTurnId,
    } satisfies TurnInterruptParams);
    this.activeTurnId = undefined;
  }

  async resolveApproval(requestId: string | number, decision: ApprovalDecision): Promise<void> {
    const approval = this.pendingApprovals.get(requestId);
    if (!approval) throw new Error(`Approval request ${requestId} is no longer pending`);
    this.write({ id: requestId, result: approvalResponse(approval, decision) });
    this.pendingApprovals.delete(requestId);
    this.eventQueue.push({ type: "approval.resolved", requestId, decision });
  }

  async resolveInput(): Promise<void> {
    throw new Error("Codex does not support structured input requests");
  }

  events(): AsyncIterable<AgentEvent> {
    return this.eventQueue;
  }

  async stop(): Promise<void> {
    if (!this.process) return;
    this.stopping = true;
    this.process.kill("SIGTERM");
    this.process = undefined;
  }

  private async handleExit(exitCode: number | null, signal: NodeJS.Signals | null, stderrClosed: Promise<void>): Promise<void> {
    // 'exit' can fire before stdio drains. Wait briefly so the last lines Codex wrote are in the tail.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([stderrClosed, new Promise<void>((resolve) => { timer = setTimeout(resolve, stderrDrainMs); })]);
    clearTimeout(timer);
    const exited = `Codex exited${exitCode === null ? "" : ` with code ${exitCode}`}`;
    if (!this.stopping && this.threadId && (exitCode !== 0 || signal !== null)) {
      // The room learns that Codex died, never what it printed; the host's log has the details.
      this.eventQueue.push({ type: "agent.error", message: `${exited}${signal ? ` (${signal})` : ""}. Details are in the host's MultiCode log.` });
      const tail = this.stderrTail(10);
      this.diagnose({ level: "notice", text: tail.length ? `${exited}. Its last output:\n${tail.join("\n")}` : `${exited}.` });
    }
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

    if (message.method === "turn/completed") this.activeTurnId = undefined;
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
      if (usage) this.eventQueue.push(usage);
      const context = codexContextUsage(object(message.params));
      if (context) this.eventQueue.push(context);
      return;
    }
    const event = normalizeCodexMessage(message);
    if (event?.type === "approval.requested") this.pendingApprovals.set(event.requestId, { kind: event.approvalKind, params: event.details });
    else if (message.id !== undefined && message.method) {
      // A request the room cannot answer (a "decline" or "unsupported" serverRequestRoute).
      // Codex blocks its turn until it gets a reply.
      try { this.write({ id: message.id, ...unsupportedRequestReply(message.method) }); } catch { return; }
      this.eventQueue.push({ type: "agent.error", message: `Codex asked for ${message.method}, which MultiCode does not support yet, so it was declined.` });
      return;
    }
    if (event) this.eventQueue.push(event);
  }

  private fail(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.pendingApprovals.clear();
  }
}
