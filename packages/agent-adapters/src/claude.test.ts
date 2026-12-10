import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CanUseTool, HookCallbackMatcher, ModelInfo, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@multicode/protocol";
import {
  assertToolPathsWithinWorkspace,
  ClaudeAgentAdapter,
  claudeModels,
  claudePermissionMode,
  createClaudeNormalizationState,
  normalizeClaudeMessage,
  type ClaudeQueryFactory,
} from "./claude.js";
import { createAgentAdapter } from "./factory.js";

class FixtureStream<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void { const waiter = this.waiters.shift(); if (waiter) waiter({ value, done: false }); else this.values.push(value); }
  close(): void { this.closed = true; for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true }); }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: async () => this.values.length ? { value: this.values.shift() as T, done: false } : this.closed ? { value: undefined, done: true } : new Promise((resolve) => this.waiters.push(resolve)) };
  }
}

class FakeQuery extends FixtureStream<unknown> {
  readonly models: ModelInfo[] = [{ value: "claude-test", displayName: "Claude Test", description: "Fixture", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsAdaptiveThinking: false, supportsFastMode: false }];
  readonly modelChanges: string[] = [];
  readonly flagChanges: unknown[] = [];
  readonly permissionModes: string[] = [];
  interrupts = 0;
  setPermissionMode = async (mode: string) => { this.permissionModes.push(mode); };
  supportedModels = async () => this.models;
  setModel = async (model: string) => { this.modelChanges.push(model); };
  applyFlagSettings = async (settings: unknown) => { this.flagChanges.push(settings); };
  interrupt = async () => { this.interrupts += 1; };
}

describe("normalizeClaudeMessage", () => {
  it("turns TodoWrite into a checklist instead of a tool step", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    expect(normalizeClaudeMessage({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "todo-1", name: "TodoWrite", input: { todos: [
      { content: "Read the failing test", status: "completed", activeForm: "Reading the failing test" },
      { content: "Fix the parser", status: "in_progress", activeForm: "Fixing the parser" },
      { content: "Run the suite", status: "pending", activeForm: "Run the suite" },
      { content: "  ", status: "pending" },
    ] } }] } }, state)).toEqual([{ type: "plan.updated", threadId: "session-1", turnId: "turn-1", items: [
      { text: "Read the failing test", status: "completed", activeText: "Reading the failing test" },
      { text: "Fix the parser", status: "in_progress", activeText: "Fixing the parser" },
      { text: "Run the suite", status: "pending" },
    ] }]);
    expect(normalizeClaudeMessage({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "todo-1", content: "Todos updated" }] } }, state)).toEqual([]);
    // A subagent's own list is not the room's.
    expect(normalizeClaudeMessage({ type: "assistant", parent_tool_use_id: "task-1", message: { id: "s", content: [{ type: "tool_use", id: "todo-2", name: "TodoWrite", input: { todos: [{ content: "x", status: "pending" }] } }] } }, state)).toEqual([]);
  });

  it("uses stable item IDs so completed text replaces streamed text", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    normalizeClaudeMessage({ type: "stream_event", session_id: "session-1", event: { type: "message_start", message: { id: "message-1" } } }, state);
    expect(normalizeClaudeMessage({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } }, state)).toEqual([
      { type: "agent.message.delta", threadId: "session-1", turnId: "turn-1", itemId: "message-1:0", text: "Hel" },
    ]);
    expect(normalizeClaudeMessage({ type: "assistant", message: { id: "message-1", content: [{ type: "text", text: "Hello" }] } }, state)).toEqual([
      { type: "agent.message.completed", threadId: "session-1", turnId: "turn-1", itemId: "message-1:0", text: "Hello" },
    ]);
  });

  it("keeps a reply after thinking as one message when Claude Code sends each block as its own frame", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    const stream = (event: object) => normalizeClaudeMessage({ type: "stream_event", event }, state);
    stream({ type: "message_start", message: { id: "message-1" } });
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
    expect(stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan" } })).toMatchObject([{ itemId: "message-1:0" }]);
    expect(normalizeClaudeMessage({ type: "assistant", message: { id: "message-1", content: [{ type: "thinking", thinking: "Plan" }] } }, state)).toMatchObject([{ type: "agent.reasoning.completed", itemId: "message-1:0" }]);
    stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
    expect(stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } })).toMatchObject([{ itemId: "message-1:1" }]);
    // The finished reply arrives alone, as block 0, but must replace the text streamed as block 1.
    expect(normalizeClaudeMessage({ type: "assistant", message: { id: "message-1", content: [{ type: "text", text: "Hi!" }] } }, state)).toEqual([
      { type: "agent.message.completed", threadId: "session-1", turnId: "turn-1", itemId: "message-1:1", text: "Hi!" },
    ]);
  });

  it("normalizes thinking, Bash, generic tools, and tool results", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    expect(normalizeClaudeMessage({ type: "assistant", message: { id: "message-1", content: [
      { type: "thinking", thinking: "Inspecting" },
      { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "npm test" } },
      { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "README.md" } },
    ] } }, state, 100)).toMatchObject([
      { type: "agent.reasoning.completed", text: "Inspecting" },
      { type: "command.started", itemId: "bash-1", command: "npm test" },
      { type: "tool.started", itemId: "read-1", toolName: "Read" },
    ]);
    expect(normalizeClaudeMessage({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "bash-1", content: "ok" },
      { type: "tool_result", tool_use_id: "read-1", content: "contents" },
    ] } }, state, 125)).toMatchObject([
      { type: "command.output", itemId: "bash-1" },
      { type: "command.exited", itemId: "bash-1", exitCode: 0 },
      { type: "tool.output", itemId: "read-1" },
      { type: "tool.completed", itemId: "read-1", status: "completed", durationMs: 25 },
    ]);
  });

  it("labels subagent tools and keeps subagent text out of the main reply", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    expect(normalizeClaudeMessage({ type: "assistant", parent_tool_use_id: "task-1", message: { id: "sub", content: [
      { type: "text", text: "internal notes" },
      { type: "tool_use", id: "grep-1", name: "Grep", input: { pattern: "TODO" } },
    ] } }, state)).toMatchObject([{ type: "tool.started", itemId: "grep-1", summary: "Subagent · Search files: TODO" }]);
  });

  it("reports each turn's tokens and its share of the session's running cost", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    const usage = (output: number) => ({ input_tokens: 2, output_tokens: output, cache_creation_input_tokens: 100, cache_read_input_tokens: 1_000 });
    expect(normalizeClaudeMessage({ type: "result", subtype: "success", usage: usage(3), total_cost_usd: 0.003 }, state)).toEqual([
      { type: "turn.usage", threadId: "session-1", turnId: "turn-1", tokens: 1_105, costUsd: 0.003 },
      { type: "turn.completed", threadId: "session-1", turnId: "turn-1", status: "completed" },
    ]);
    state.turnId = "turn-2";
    const [second] = normalizeClaudeMessage({ type: "result", subtype: "success", usage: usage(111), total_cost_usd: 0.0048 }, state);
    expect(second).toMatchObject({ type: "turn.usage", turnId: "turn-2", tokens: 1_213 });
    expect((second as { costUsd: number }).costUsd).toBeCloseTo(0.0018);
  });

  it("handles failures, budget limits, and unknown future frames", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    expect(normalizeClaudeMessage({ type: "future_frame", payload: true }, state)).toEqual([]);
    expect(normalizeClaudeMessage({ type: "result", subtype: "error_max_budget_usd", is_error: true, errors: ["Budget reached"] }, state)).toEqual([
      { type: "agent.error", message: "Budget reached" },
      { type: "turn.completed", threadId: "session-1", turnId: "turn-1", status: "error_max_budget_usd" },
    ]);
  });
});

describe("ClaudeAgentAdapter", () => {
  it("starts with a fake SDK transport, discovers models, and scrubs subprocess credentials", async () => {
    const query = new FakeQuery();
    let sdkOptions: Record<string, unknown> | undefined;
    let promptStream: AsyncIterable<SDKUserMessage> | undefined;
    const factory: ClaudeQueryFactory = ({ prompt, options }) => { promptStream = prompt; sdkOptions = options; return query as unknown as Query; };
    const adapter = new ClaudeAgentAdapter({ queryFactory: factory, environment: { ANTHROPIC_API_KEY: "sk-ant-secret" } });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-adapter-"));

    await expect(adapter.start({ cwd })).resolves.toEqual({ threadId: expect.any(String) });
    expect(adapter.configuration()).toMatchObject({ provider: "claude", displayName: "Claude", model: "claude-test", capabilities: { steering: true, effortSelection: true } });
    expect((sdkOptions?.env as NodeJS.ProcessEnv).CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    expect((sdkOptions?.env as NodeJS.ProcessEnv).CLAUDE_AGENT_SDK_CLIENT_APP).toBe("multicode");

    const first = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000001", text: "Hello" });
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000002", text: "Again" })).rejects.toThrow(/already active/);
    const prompt = await promptStream?.[Symbol.asyncIterator]().next();
    expect(prompt?.value.message).toMatchObject({ role: "user", content: "Hello" });
    expect(first.turnId).toEqual(expect.any(String));
    query.push({ type: "result", subtype: "success", is_error: false, session_id: "session-1" });
    await adapter.stop();
  });

  it("reports how full the context is after each turn, as /context measures it", async () => {
    const query = new FakeQuery() as FakeQuery & { getContextUsage: () => Promise<unknown> };
    query.getContextUsage = async () => ({ totalTokens: 84_000, maxTokens: 200_000, rawMaxTokens: 160_000, percentage: 53, categories: [] });
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query as unknown as Query });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-context-")) });
    const events = adapter.events()[Symbol.asyncIterator]();
    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000003", text: "Hi" });
    query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
    const seen: AgentEvent[] = [];
    while (!seen.some((event) => event.type === "context.usage")) seen.push((await events.next()).value as AgentEvent);
    expect(seen.map((event) => event.type)).toEqual(expect.arrayContaining(["turn.completed", "context.usage"]));
    expect(seen.find((event) => event.type === "turn.completed")).toMatchObject({ turnId });
    expect(seen.at(-1)).toMatchObject({ type: "context.usage", usedTokens: 84_000, windowTokens: 160_000 });
    await adapter.stop();
  });

  it("isolates repository settings, guards paths with a hook, and uses its thread ID as the Claude session", async () => {
    const query = new FakeQuery();
    let sdkOptions: Record<string, unknown> | undefined;
    const adapter = new ClaudeAgentAdapter({ queryFactory: (({ options }) => { sdkOptions = options; return query as unknown as Query; }), permissionMode: "auto-edit" });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-settings-"));
    await writeFile(path.join(cwd, "CLAUDE.md"), "Use tabs.");
    const { threadId } = await adapter.start({ cwd });
    expect(sdkOptions).toMatchObject({ settingSources: [], permissionMode: "acceptEdits", persistSession: true, sessionId: threadId, systemPrompt: { type: "preset", preset: "claude_code" } });
    expect((sdkOptions?.systemPrompt as { append?: string }).append).toContain("Use tabs.");

    const guard = (sdkOptions?.hooks as { PreToolUse: HookCallbackMatcher[] }).PreToolUse[0]?.hooks[0];
    const signal = new AbortController().signal;
    const base = { session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse" as const, tool_use_id: "tool-1" };
    await expect(guard?.({ ...base, tool_name: "Write", tool_input: { file_path: "../outside.txt" } }, "tool-1", { signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(guard?.({ ...base, tool_name: "Write", tool_input: { file_path: "inside.txt" } }, "tool-1", { signal })).resolves.toEqual({});

    await adapter.setPermissionMode("plan");
    expect(query.permissionModes).toEqual(["plan"]);
    expect(adapter.currentPermissionMode()).toBe("plan");
    expect(adapter.configuration().permissionMode).toBe("plan");

    const canUseTool = sdkOptions?.canUseTool as CanUseTool;
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    const planApproval = canUseTool("ExitPlanMode", { plan: "1. Add tests" }, { signal, toolUseID: "plan-1", requestId: "plan-request" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: "plan-request", details: { displayName: "Plan approval" } } });
    await adapter.resolveApproval("plan-request", "accept");
    await expect(planApproval).resolves.toMatchObject({ behavior: "allow" });
    expect(query.permissionModes).toEqual(["plan", "default"]);
    expect(adapter.currentPermissionMode()).toBe("ask");
    await adapter.stop();
  });

  it("resumes a previous Claude session and opts into project settings only when asked", async () => {
    const query = new FakeQuery();
    let sdkOptions: Record<string, unknown> | undefined;
    const resumeSessionId = "00000000-0000-4000-8000-0000000000aa";
    const adapter = new ClaudeAgentAdapter({ queryFactory: (({ options }) => { sdkOptions = options; return query as unknown as Query; }), resumeSessionId, loadProjectSettings: true });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-resume-"));
    await expect(adapter.start({ cwd })).resolves.toEqual({ threadId: resumeSessionId });
    expect(sdkOptions).toMatchObject({ resume: resumeSessionId, settingSources: ["project"] });
    expect(sdkOptions?.sessionId).toBeUndefined();
    await adapter.stop();
    expect(() => new ClaudeAgentAdapter({ resumeSessionId: "../../etc" })).toThrow(/UUID/);
    expect(claudePermissionMode(undefined)).toBe("ask");
    expect(() => claudePermissionMode("bypass")).toThrow(/Unsupported/);
  });

  it("steers by interrupting the run and continuing the same turn", async () => {
    const query = new FakeQuery();
    let promptStream: AsyncIterable<SDKUserMessage> | undefined;
    const adapter = new ClaudeAgentAdapter({ queryFactory: (({ prompt }) => { promptStream = prompt; return query as unknown as Query; }) });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-steer-"));
    await adapter.start({ cwd });
    const prompts = promptStream?.[Symbol.asyncIterator]();
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    await expect(adapter.steer({ promptId: "none", text: "nothing active" })).rejects.toThrow(/no active Claude turn/);

    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000005", text: "Build it" });
    await events.next();
    await prompts?.next();
    await expect(adapter.steer({ promptId: "steer-1", text: "Use SQLite instead" })).resolves.toEqual({ turnId });
    await adapter.steer({ promptId: "steer-2", text: "and add tests" });
    expect(query.interrupts).toBe(1);

    query.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"], session_id: "s" });
    const continued = await prompts?.next();
    expect(continued?.value.message).toMatchObject({ role: "user", content: "Use SQLite instead\n\nand add tests" });
    query.push({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "Switched." }] } });
    query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.message.completed", turnId, text: "Switched." } });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "turn.completed", turnId, status: "completed" } });
    await adapter.stop();
  });

  it("does not restore credentials omitted from an explicitly supplied environment", async () => {
    const query = new FakeQuery();
    let sdkEnvironment: NodeJS.ProcessEnv | undefined;
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-secret";
    try {
      const adapter = new ClaudeAgentAdapter({
        queryFactory: (({ options }) => { sdkEnvironment = options.env as NodeJS.ProcessEnv; return query as unknown as Query; }),
        environment: { PATH: process.env.PATH },
      });
      const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-environment-"));
      await adapter.start({ cwd });
      expect(sdkEnvironment?.ANTHROPIC_API_KEY).toBeUndefined();
      await adapter.stop();
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  });

  it("refuses new prompts once the Claude process has exited on its own", async () => {
    const query = new FakeQuery();
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query as unknown as Query });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-exit-")) });
    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000005", text: "Hi" });
    query.close();
    const seen: AgentEvent[] = [];
    for await (const event of adapter.events()) seen.push(event);
    expect(seen.map((event) => event.type)).toEqual(["agent.started", "turn.started", "turn.completed", "agent.exited"]);
    expect(seen[2]).toMatchObject({ turnId, status: "process-exited" });
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000006", text: "Again" })).rejects.toThrow(/not started/);
    await expect(adapter.interrupt()).resolves.toBeUndefined();
    await adapter.stop();
  });

  it("closes the SDK transport and redacts initialization failures", async () => {
    const query = new FakeQuery();
    query.supportedModels = async () => { throw new Error("Unable to authenticate sk-ant-startup-secret"); };
    const adapter = new ClaudeAgentAdapter({ queryFactory: (() => query as unknown as Query), environment: { ANTHROPIC_API_KEY: "sk-ant-startup-secret" } });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-start-error-"));
    await expect(adapter.start({ cwd })).rejects.toThrow("Unable to authenticate [REDACTED]");
  });

  it("keeps concurrent approvals distinct and rejects stale resolutions", async () => {
    const query = new FakeQuery();
    let canUseTool: CanUseTool | undefined;
    const adapter = new ClaudeAgentAdapter({ queryFactory: (({ options }) => { canUseTool = options.canUseTool as CanUseTool; return query as unknown as Query; }) });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-approvals-"));
    await adapter.start({ cwd });
    const eventIterator = adapter.events()[Symbol.asyncIterator]();
    await eventIterator.next();
    const first = canUseTool?.("Write", { file_path: "one.txt" }, { signal: new AbortController().signal, toolUseID: "tool-1", requestId: "request-1" });
    const second = canUseTool?.("Edit", { file_path: "two.txt" }, { signal: new AbortController().signal, toolUseID: "tool-2", requestId: "request-2" });
    const requested = await Promise.all([eventIterator.next(), eventIterator.next()]);
    expect(requested.map((event) => event.value && event.value.type === "approval.requested" ? event.value.requestId : undefined).sort()).toEqual(["request-1", "request-2"]);
    await adapter.resolveApproval("request-2", "decline");
    await adapter.resolveApproval("request-1", "accept");
    await expect(first).resolves.toMatchObject({ behavior: "allow", updatedInput: { file_path: "one.txt" } });
    await expect(second).resolves.toMatchObject({ behavior: "deny" });
    await expect(adapter.resolveApproval("request-1", "accept")).rejects.toThrow(/no longer pending/);

    const controller = new AbortController();
    const aborted = canUseTool?.("Write", { file_path: "three.txt" }, { signal: controller.signal, toolUseID: "tool-3", requestId: "request-3" });
    await eventIterator.next(); controller.abort();
    await expect(aborted).resolves.toMatchObject({ behavior: "deny", message: "Permission request aborted" });
    await expect(adapter.resolveApproval("request-3", "accept")).rejects.toThrow(/no longer pending/);
    await adapter.stop();
  });

  it("redacts credentials from failures and reports requested interruption without a spurious error", async () => {
    const query = new FakeQuery();
    const adapter = new ClaudeAgentAdapter({ queryFactory: (() => query as unknown as Query), environment: { ANTHROPIC_API_KEY: "sk-ant-super-secret" } });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-errors-"));
    await adapter.start({ cwd });
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000003", text: "Fail safely" }); await events.next();
    query.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Failed with sk-ant-super-secret"], session_id: "session-1" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.error", message: "Failed with [REDACTED]" } });
    await events.next();

    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000004", text: "Interrupt me" }); await events.next();
    await adapter.interrupt();
    query.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"], session_id: "session-1" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "turn.completed", status: "interrupted" } });
    expect(query.interrupts).toBe(1);
    await adapter.stop();
  });

  it("redacts bearer and Claude OAuth credentials from failures", async () => {
    const query = new FakeQuery();
    query.supportedModels = async () => { throw new Error("Tokens auth-token-secret and oauth-token-secret must stay private"); };
    const adapter = new ClaudeAgentAdapter({
      queryFactory: (() => query as unknown as Query),
      environment: { ANTHROPIC_AUTH_TOKEN: "auth-token-secret", CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-secret" },
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-token-redaction-"));
    await expect(adapter.start({ cwd })).rejects.toThrow("Tokens [REDACTED] and [REDACTED] must stay private");
  });

  it("maps structured question answers back to AskUserQuestion", async () => {
    const query = new FakeQuery();
    let canUseTool: CanUseTool | undefined;
    const adapter = new ClaudeAgentAdapter({ queryFactory: (({ options }) => { canUseTool = options.canUseTool as CanUseTool; return query as unknown as Query; }) });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-input-"));
    await adapter.start({ cwd });
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    const response = canUseTool?.("AskUserQuestion", { questions: [{ header: "Style", question: "Which style?", options: [{ label: "Simple", description: "Minimal" }], multiSelect: false }] }, { signal: new AbortController().signal, toolUseID: "question-tool", requestId: "question-1" });
    const requested = await events.next();
    expect(requested.value).toMatchObject({ type: "input.requested", requestId: "question-1", questions: [{ question: "Which style?" }] });
    const questionId = requested.value && requested.value.type === "input.requested" ? requested.value.questions[0]?.id : undefined;
    await adapter.resolveInput("question-1", { [questionId as string]: "Simple" });
    await expect(response).resolves.toMatchObject({ behavior: "allow", updatedInput: { answers: { "Which style?": "Simple" } } });
    await adapter.stop();
  });
});

describe("Claude adapter security and factory", () => {
  it("rejects traversal and symlink escapes while allowing workspace paths", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "multicode-claude-root-"));
    const outside = await mkdtemp(path.join(tmpdir(), "multicode-claude-outside-"));
    await mkdir(path.join(root, "src"));
    await symlink(outside, path.join(root, "escape"));
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "src/new.ts" })).resolves.toBeUndefined();
    await expect(assertToolPathsWithinWorkspace(root, "Read", { file_path: "../secret" })).rejects.toThrow(/escapes/);
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "escape/new.ts" })).rejects.toThrow(/escapes/);
  });

  it("follows dangling symlinks to where a write would land", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "multicode-claude-root-"));
    const outside = await mkdtemp(path.join(tmpdir(), "multicode-claude-outside-"));
    await symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
    await symlink(path.join(outside, "missing-dir"), path.join(root, "dangling-dir"));
    await symlink("hop.txt", path.join(root, "chain.txt"));
    await symlink(path.join(outside, "missing.txt"), path.join(root, "hop.txt"));
    await symlink("loop", path.join(root, "loop"));
    await symlink("not-yet.txt", path.join(root, "pending.txt"));
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "dangling.txt" })).rejects.toThrow(/escapes/);
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "dangling-dir/new.ts" })).rejects.toThrow(/escapes/);
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "chain.txt" })).rejects.toThrow(/escapes/);
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "loop" })).rejects.toThrow();
    // A link to a file not yet created inside the workspace is still fine.
    await expect(assertToolPathsWithinWorkspace(root, "Write", { file_path: "pending.txt" })).resolves.toBeUndefined();
  });

  it("converts SDK models and validates providers through the factory", () => {
    expect(claudeModels([{ value: "claude-test", displayName: "Claude Test", description: "Fixture", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsAdaptiveThinking: false, supportsFastMode: false }])).toMatchObject([
      { model: "claude-test", isDefault: true, defaultReasoningEffort: "high" },
    ]);
    expect(createAgentAdapter({ provider: "codex" }).configuration().provider).toBe("codex");
    expect(createAgentAdapter({ provider: "claude" }).configuration().provider).toBe("claude");
    expect(() => createAgentAdapter({ provider: "unknown" as "claude" })).toThrow(/Unsupported/);
  });
});
