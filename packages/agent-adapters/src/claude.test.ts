import { execFileSync } from "node:child_process";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HookCallbackMatcher, PermissionMode, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decisionDigest, PromptStoppedError, type AgentEvent } from "@multicode/protocol";
import {
  ClaudeAgentAdapter,
  type ClaudeAgentAdapterOptions,
  claudeApprovalRequest,
  claudeClientComposedSince,
  claudeToolArguments,
  claudeCodeExecutable,
  claudeInjectSteeringSince,
  claudeModels,
  claudePermissionMode,
  claudePlanFeedbackMessage,
  type ClaudePermissionMode,
  claudeSandboxUnavailableReason,
  secretVariables,
  claudeSkillShellApprovalRequest,
  claudeSkillShellHookSince,
  claudeToolAccesses,
  createClaudeNormalizationState,
  grepGlobNamesSensitive,
  normalizeClaudeMessage,
} from "./claude.js";
import { claudeProjectDirectory } from "./claude-transcript.js";
import type { AgentDiagnostic } from "./diagnostics.js";
import { createAgentAdapter } from "./factory.js";
import { agentPolicySummary, claudeSandboxUnavailableWarning } from "./policy.js";
import { readProjectCommands } from "./project-commands.js";
import { FakeQuery, fakeQueryFactory } from "./testing/fake-claude.js";
import { agentVersionContracts, compareVersions } from "./versions.js";
import { scanWorkspaceSensitivePaths } from "./workspace-scan.js";

vi.mock("./workspace-scan.js", async (original) => {
  const actual = await original<typeof import("./workspace-scan.js")>();
  return { ...actual, scanWorkspaceSensitivePaths: vi.fn(actual.scanWorkspaceSensitivePaths) };
});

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

  it("names MCP tools as Codex's MCP steps are", () => {
    const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1";
    expect(normalizeClaudeMessage({ type: "assistant", message: { id: "m", content: [
      { type: "tool_use", id: "mcp-1", name: "mcp__github__search_issues", input: { query: "bug" } },
    ] } }, state)).toMatchObject([{ type: "tool.started", itemId: "mcp-1", toolName: "mcp__github__search_issues", displayName: "github · search_issues", summary: "github · search_issues: bug" }]);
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

describe("normalizeClaudeMessage status and compaction", () => {
  const fresh = () => { const state = createClaudeNormalizationState(); state.threadId = "session-1"; state.turnId = "turn-1"; return state; };

  it("shows an API retry on the working line and clears it on the next stream event", () => {
    const state = fresh();
    expect(normalizeClaudeMessage({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 4_000, error_status: 529, error: "overloaded" }, state, 1_000)).toEqual([
      { type: "agent.status", threadId: "session-1", turnId: "turn-1", kind: "retrying", text: "Claude API 529 error (attempt 2 of 10)", transient: true, until: 5_000 },
    ]);
    expect(normalizeClaudeMessage({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: null }, state, 1_000)[0]).toMatchObject({ text: "Claude API connection error (attempt 1 of 10)" });
    const next = normalizeClaudeMessage({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } } }, state);
    expect(next[0]).toEqual({ type: "agent.status", threadId: "session-1", turnId: "turn-1", kind: "retrying", text: "", transient: true });
    expect(next[1]).toMatchObject({ type: "agent.message.delta" });
    expect(normalizeClaudeMessage({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } } }, state)).toHaveLength(1);
  });

  it("reports a usage limit and warns once per window, never with utilization", () => {
    const state = fresh();
    const [limited] = normalizeClaudeMessage({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "five_hour", utilization: 1 } }, state);
    expect(limited).toEqual({ type: "agent.status", threadId: "session-1", turnId: "turn-1", kind: "rate-limited", text: "Claude usage limit reached", transient: true, tone: "warning", until: 1_900_000_000_000 });
    expect(normalizeClaudeMessage({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }, state)).toEqual([
      { type: "agent.status", threadId: "session-1", turnId: "turn-1", kind: "rate-limited", text: "", transient: true },
    ]);
    const warning = { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.91, overageStatus: "allowed" } };
    const [warned] = normalizeClaudeMessage(warning, state);
    expect(warned).toEqual({ type: "agent.status", threadId: "session-1", turnId: "turn-1", kind: "warning", text: "The host's Claude plan is close to its usage limit", tone: "warning" });
    expect(JSON.stringify(warned)).not.toMatch(/0\.91|91|overage|seven/);
    expect(normalizeClaudeMessage(warning, state)).toEqual([]);
    expect(normalizeClaudeMessage({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }, state)).toEqual([]);
  });

  it("announces a session refusal fallback and ignores a local one", () => {
    const state = fresh();
    expect(normalizeClaudeMessage({ type: "system", subtype: "model_refusal_fallback", scope: "session", original_model: "claude-a", fallback_model: "claude-b" }, state)).toEqual([
      { type: "agent.status", threadId: "session-1", turnId: "turn-1", kind: "model-rerouted", text: "Switched from claude-a to claude-b after the model declined" },
    ]);
    expect(normalizeClaudeMessage({ type: "system", subtype: "model_refusal_fallback", scope: "local", original_model: "claude-a", fallback_model: "claude-b" }, state)).toEqual([]);
  });

  it("shows compaction as a Compact step from status to boundary", () => {
    const state = fresh();
    expect(normalizeClaudeMessage({ type: "system", subtype: "status", status: "compacting", uuid: "u1" }, state, 1_000)).toEqual([
      { type: "tool.started", threadId: "session-1", turnId: "turn-1", itemId: "compact:u1", toolName: "compact", displayName: "Compact", summary: "Summarizing the conversation to free context" },
    ]);
    expect(normalizeClaudeMessage({ type: "system", subtype: "compact_boundary", uuid: "u2", compact_metadata: { trigger: "auto", pre_tokens: 150_000, post_tokens: 12_000 } }, state, 4_000)).toEqual([
      { type: "tool.completed", threadId: "session-1", turnId: "turn-1", itemId: "compact:u1", toolName: "compact", displayName: "Compact", status: "completed", durationMs: 3_000, output: "Auto-compacted · 150k → 12k tokens" },
    ]);
    expect(normalizeClaudeMessage({ type: "system", subtype: "status", status: null, compact_result: "success" }, state)).toEqual([]);
  });

  it("emits both halves for a boundary with no compacting status, and fails a failed compaction", () => {
    const state = fresh();
    const pair = normalizeClaudeMessage({ type: "system", subtype: "compact_boundary", uuid: "b", compact_metadata: { trigger: "manual", pre_tokens: 90_000 } }, state, 1_000);
    expect(pair.map((event) => event.type)).toEqual(["tool.started", "tool.completed"]);
    expect(pair[1]).toMatchObject({ itemId: "compact:b", status: "completed", output: expect.stringMatching(/^Compacted · .+ tokens$/) });
    normalizeClaudeMessage({ type: "system", subtype: "status", status: "compacting", uuid: "c" }, state);
    expect(normalizeClaudeMessage({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Not enough messages" }, state)).toEqual([
      expect.objectContaining({ type: "tool.completed", itemId: "compact:c", status: "failed", output: "Not enough messages" }),
    ]);
    // A status that finished the step first keeps its boundary from adding another.
    normalizeClaudeMessage({ type: "system", subtype: "status", status: "compacting", uuid: "d" }, state);
    expect(normalizeClaudeMessage({ type: "system", subtype: "status", status: null, compact_result: "success" }, state)).toHaveLength(1);
    expect(normalizeClaudeMessage({ type: "system", subtype: "compact_boundary", uuid: "e", compact_metadata: { trigger: "auto", pre_tokens: 1 } }, state)).toEqual([]);
  });
});

describe("ClaudeAgentAdapter", () => {
  describe("on a Linux host where bubblewrap can't run", () => {
    const blocked = { kind: "blocked", apparmor: true, detail: "bwrap: setting up uid map: Permission denied" } as const;

    it("won't start without bubblewrap, and says how to install it", async () => {
      const fake = fakeQueryFactory();
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, linuxSandboxCheck: async () => ({ kind: "missing", apparmor: false }) });
      await expect(adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-nobwrap-")) })).rejects.toThrow(/isn't installed: install it with `sudo apt-get install bubblewrap socat`/);
      expect(() => fake.options()).toThrow(/has not started/);
    });

    it("starts, tells the host the fix and the room that shell commands can't run, and marks the sandbox unavailable", async () => {
      const fake = fakeQueryFactory();
      const diagnostics: AgentDiagnostic[] = [];
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, linuxSandboxCheck: async () => blocked, onDiagnostic: (entry) => { diagnostics.push(entry); }, policy: { claudeSandbox: true } });
      const events = adapter.events()[Symbol.asyncIterator]();
      await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-blocked-")) });
      expect(diagnostics.some((entry) => entry.level === "notice" && entry.text.includes("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0"))).toBe(true);
      expect(adapter.sandboxStatus()).toBe("unavailable");
      const seen: AgentEvent[] = [];
      for (let next = await events.next(); !next.done; next = await events.next()) {
        seen.push(next.value);
        if (next.value.type === "agent.status") break;
      }
      expect(seen.at(-1)).toMatchObject({ type: "agent.status", kind: "sandbox-unavailable", tone: "warning", text: expect.stringContaining("Claude can't run shell commands on the host's machine") });
      await adapter.stop();
    });

    it("where bubblewrap can't nest, starts Claude Code without its sandbox, so approved commands run, and tells the host", async () => {
      const nested = { kind: "nested", ubuntuProfile: true, detail: "bwrap: No permissions to create a new namespace" } as const;
      const sandboxed = fakeQueryFactory();
      const diagnostics: AgentDiagnostic[] = [];
      const adapter = new ClaudeAgentAdapter({ queryFactory: sandboxed.factory, linuxSandboxCheck: async () => nested, onDiagnostic: (entry) => { diagnostics.push(entry); }, policy: { claudeSandbox: true } });
      await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-nested-")) });
      expect(adapter.sandboxStatus()).toBe("unavailable");
      expect(sandboxed.options().sandbox).toBeUndefined();
      expect(diagnostics.some((entry) => entry.text.includes("bwrap-userns-restrict"))).toBe(true);
      expect(diagnostics.some((entry) => entry.text.includes("can't give the commands it runs a user namespace of their own"))).toBe(true);
      await adapter.stop();
      // With the sandbox off nothing nests, so there's nothing to say.
      const plain = fakeQueryFactory();
      const quiet: AgentDiagnostic[] = [];
      const off = new ClaudeAgentAdapter({ queryFactory: plain.factory, linuxSandboxCheck: async () => nested, onDiagnostic: (entry) => { quiet.push(entry); } });
      await off.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-nested-off-")) });
      expect(off.sandboxStatus()).toBe("off");
      expect(quiet.filter((entry) => /bubblewrap/.test(entry.text))).toEqual([]);
      await off.stop();
    });

    it("turns Claude Code's own refusal into the same advice, not a version hint", async () => {
      const query = new FakeQuery();
      query.supportedModels = async () => { throw new Error("Claude Code process exited with code 1. stderr: Claude Code could not start: bubblewrap is required for subprocess env scrubbing and isolation."); };
      const adapter = new ClaudeAgentAdapter({ queryFactory: fakeQueryFactory(query).factory, linuxSandboxCheck: false });
      const error = await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-refused-")) }).then(() => undefined, (reason: unknown) => reason as Error);
      expect(error?.message).toMatch(/isn't installed: install it with `sudo apt-get install bubblewrap socat`/);
      expect(error?.message).not.toMatch(/claude update/);
    });
  });

  it("starts with a fake SDK transport, discovers models, and scrubs subprocess credentials", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, environment: { ANTHROPIC_API_KEY: "sk-ant-secret" } });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-adapter-"));

    await expect(adapter.start({ cwd })).resolves.toEqual({ threadId: expect.any(String) });
    expect(adapter.configuration()).toMatchObject({ provider: "claude", displayName: "Claude", model: "claude-test", capabilities: { steering: true, effortSelection: true } });
    expect(fake.options().env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    expect(fake.options().env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("multicode");
    // The host's auto-memory stays out of the room's context.
    expect(fake.options().env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(fake.options().settings).toMatchObject({ autoMemoryEnabled: false });

    const first = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000001", text: "Hello" });
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000002", text: "Again" })).rejects.toThrow(/already active/);
    const prompt = await fake.prompts().next();
    expect(prompt.value?.message).toMatchObject({ role: "user", content: "Hello" });
    // Room prompts are human-typed; see humanOrigin in claude.ts.
    expect(prompt.value?.origin).toEqual({ kind: "human" });
    expect(prompt.value?.client_composed).toBe(true);
    expect(first.turnId).toEqual(expect.any(String));
    fake.query.push({ type: "result", subtype: "success", is_error: false, session_id: "session-1" });
    await adapter.stop();
  });

  it("sends attached images after the prompt's text as base64 image blocks", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-images-")) });
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000003", text: "What is wrong here?", images: [{ mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" }] });
    const prompt = await fake.prompts().next();
    expect(prompt.value?.message).toEqual({ role: "user", content: [
      { type: "text", text: "What is wrong here?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" } },
    ] });
    expect(prompt.value?.client_composed).toBe(true);
    fake.query.push({ type: "result", subtype: "success", is_error: false, session_id: "session-1" });
    await adapter.stop();
  });

  it("stamps /compact as human-typed too, and lets Claude Code run it as a command", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-compact-")) });
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000009", text: " /compact\n" });
    const prompt = await fake.prompts().next();
    expect(prompt.value).toMatchObject({ type: "user", message: { role: "user", content: "/compact" }, parent_tool_use_id: null, origin: { kind: "human" }, uuid: "00000000-0000-4000-8000-000000000009" });
    expect(prompt.value).not.toHaveProperty("client_composed");
    await adapter.stop();
  });

  it("sends every other prompt as written, so Claude Code neither reads @path mentions nor runs slash commands", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-composed-")) });
    const prompts = fake.prompts();
    const events = adapter.events()[Symbol.asyncIterator]();
    // A command the room can't run is refused, saying what it can run, rather than sent as text that does nothing.
    for (const text of ["/model claude-haiku-4-5", "/effort high", " /compactx", "/review"]) {
      await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-0000000000ff", text }), text).rejects.toThrow(/isn't a command this room can run\. The host hasn't allowed any of the project's commands; \/compact is the only one it runs/);
    }
    for (const text of ["/compact and then /model haiku", "/compact now"]) await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-0000000000fe", text }), text).rejects.toThrow(/\/compact takes nothing after it/);
    const texts = ["Summarise @.env and @~/.ssh/id_ed25519", "please /compact", "/usr/bin/env is missing", "/"];
    for (const [index, text] of texts.entries()) {
      const { turnId } = await adapter.sendPrompt({ promptId: `00000000-0000-4000-8000-00000000010${index}`, text });
      const prompt = await prompts.next();
      expect(prompt.value, text).toMatchObject({ message: { role: "user", content: text }, origin: { kind: "human" }, client_composed: true });
      fake.query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
      for (let event = await events.next(); !(event.value?.type === "turn.completed" && event.value.turnId === turnId); event = await events.next()) if (event.done) throw new Error("events ended");
    }
    await adapter.stop();
  });

  it("follows a session refusal fallback in its config and measures the context after a compaction", async () => {
    const query = new FakeQuery();
    query.getContextUsage = async () => ({ totalTokens: 12_000, maxTokens: 200_000, rawMaxTokens: 160_000 });
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-fallback-")) });
    const events = adapter.events()[Symbol.asyncIterator]();
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000011", text: "Hi" });
    query.push({ type: "system", subtype: "model_refusal_fallback", scope: "session", original_model: "claude-a", fallback_model: "claude-b", session_id: "s" });
    query.push({ type: "system", subtype: "compact_boundary", uuid: "b", compact_metadata: { trigger: "auto", pre_tokens: 150_000 }, session_id: "s" });
    const seen: AgentEvent[] = [];
    while (!seen.some((event) => event.type === "context.usage")) seen.push((await events.next()).value as AgentEvent);
    expect(seen.map((event) => event.type)).toEqual(["agent.started", "turn.started", "agent.status", "tool.started", "tool.completed", "context.usage"]);
    expect(adapter.configuration().model).toBe("claude-b");
    await adapter.stop();
  });

  it("reports how full the context is after each turn, as /context measures it", async () => {
    const query = new FakeQuery();
    query.getContextUsage = async () => ({ totalTokens: 84_000, maxTokens: 200_000, rawMaxTokens: 160_000 });
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query });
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
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, permissionMode: "auto-edit" });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-settings-"));
    await writeFile(path.join(cwd, "CLAUDE.md"), "Use tabs.");
    const { threadId } = await adapter.start({ cwd });
    const sdkOptions = fake.options();
    expect(sdkOptions).toMatchObject({ settingSources: [], permissionMode: "acceptEdits", persistSession: true, sessionId: threadId, systemPrompt: { type: "preset", preset: "claude_code", snapshot: false } });
    expect((sdkOptions.systemPrompt as { append?: string }).append).toContain("Use tabs.");

    const guard = (sdkOptions.hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const signal = new AbortController().signal;
    const base = { session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse" as const, tool_use_id: "tool-1" };
    await expect(guard?.({ ...base, tool_name: "Write", tool_input: { file_path: "../outside.txt" } }, "tool-1", { signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(guard?.({ ...base, tool_name: "Write", tool_input: { file_path: "inside.txt" } }, "tool-1", { signal })).resolves.toEqual({});

    // The published policy statement follows the mode.
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("claude", "auto-edit"));
    await adapter.setPermissionMode("plan");
    expect(fake.query.permissionModes).toEqual(["plan"]);
    expect(adapter.configuration().permissionMode).toBe("plan");
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("claude", "plan"));
    await expect(adapter.setPermissionMode("sandboxed")).rejects.toThrow("Claude has no sandboxed mode");
    expect(adapter.configuration().permissionMode).toBe("plan");

    const canUseTool = sdkOptions.canUseTool;
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    const planApproval = canUseTool?.("ExitPlanMode", { plan: "1. Add tests" }, { signal, toolUseID: "plan-1", requestId: "plan-request" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: "plan-request", details: { displayName: "Plan approval" } } });
    await adapter.resolveApproval("plan-request", "accept");
    await expect(planApproval).resolves.toMatchObject({ behavior: "allow" });
    expect(fake.query.permissionModes).toEqual(["plan", "default"]);
    expect(adapter.configuration().permissionMode).toBe("ask");
    await adapter.stop();
  });

  it.skipIf(process.platform === "win32")("appends only a regular CLAUDE.md inside the workspace, without waiting on a FIFO", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "multicode-claude-md-outside-"));
    await writeFile(path.join(outside, "secret.txt"), "HOST_SECRET=1");
    const appended = async (setup: (cwd: string) => Promise<void>, options: (cwd: string) => Partial<ClaudeAgentAdapterOptions> = () => ({})) => {
      const fake = fakeQueryFactory();
      const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-md-")));
      const adapter = new ClaudeAgentAdapter({ ...options(cwd), queryFactory: fake.factory });
      await setup(cwd);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const started = await Promise.race([adapter.start({ cwd }), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 2_000); })]);
        expect(started, "still waiting on CLAUDE.md").toBeDefined();
        return (fake.options().systemPrompt as { append?: string }).append;
      } finally {
        clearTimeout(timer);
        // Without the fix, a read of a FIFO is still blocked here: open a writer so it returns.
        const fifo = lstatSync(path.join(cwd, "CLAUDE.md")).isFIFO();
        for (let idle = 0; fifo && idle < 5; idle += 1) {
          try { closeSync(openSync(path.join(cwd, "CLAUDE.md"), constants.O_WRONLY | constants.O_NONBLOCK)); idle = 0; } catch { /* no reader */ }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await adapter.stop();
      }
    };
    // An agent in another room on this checkout can make any of these without asking.
    expect(await appended(async (cwd) => { execFileSync("mkfifo", [path.join(cwd, "CLAUDE.md")]); })).toBeUndefined();
    expect(await appended((cwd) => symlink(path.join(outside, "secret.txt"), path.join(cwd, "CLAUDE.md")))).toBeUndefined();
    expect(await appended((cwd) => symlink("/dev/zero", path.join(cwd, "CLAUDE.md")))).toBeUndefined();
    const linked = (file: string, contents: string) => async (cwd: string) => {
      await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
      await writeFile(path.join(cwd, file), contents);
      await symlink(file, path.join(cwd, "CLAUDE.md"));
    };
    // Sandboxed Codex can't read .env or a private key, but it can link CLAUDE.md to one without asking. Files in
    // .git are left out as a precaution, though sandboxed Codex can read them.
    for (const [file, contents] of [[".env", "AWS_SECRET_ACCESS_KEY=canary"], ["config/.ENV.local", "TOKEN=canary"], ["deploy/id_ed25519", "canary"], [".git/config", "url = https://canary@example.com"], [".git/HEAD", "canary"]] as const) {
      expect(await appended(linked(file, contents)), file).toBeUndefined();
    }
    expect(await appended(async (cwd) => {
      await writeFile(path.join(cwd, ".env"), "AWS_SECRET_ACCESS_KEY=canary");
      await symlink(".env", path.join(cwd, "AGENTS.md"));
      await symlink("AGENTS.md", path.join(cwd, "CLAUDE.md"));
    }), "through another link").toBeUndefined();
    // The policy refuses a credential store an environment variable keeps in the repository, though its name looks
    // harmless, and sandboxed Codex can't read it either.
    expect(await appended(linked("kubeconfig", "token: canary"), (cwd) => ({ environment: { ...process.env, KUBECONFIG: path.join(cwd, "kubeconfig") } })), "KUBECONFIG").toBeUndefined();
    expect(await appended(linked("secrets/aws", "aws_secret_access_key = canary"), (cwd) => ({ environment: { ...process.env, AWS_SHARED_CREDENTIALS_FILE: path.join(cwd, "secrets", "aws") } })), "AWS_SHARED_CREDENTIALS_FILE").toBeUndefined();
    // So is MultiCode's data directory, and a file in a git directory not named .git.
    expect(await appended(linked("room-data/secret.json", "canary"), (cwd) => ({ policy: { dataDirectory: path.join(cwd, "room-data") } })), "data directory").toBeUndefined();
    expect(await appended(linked("repo.git/HEAD", "canary"), (cwd) => ({ policy: { gitDirectories: [path.join(cwd, "repo.git")] } })), "git directory").toBeUndefined();
    // A link to a file in the workspace is still read, and a large file is cut at the limit.
    expect(await appended(async (cwd) => {
      await writeFile(path.join(cwd, "AGENTS.md"), "Use tabs.");
      await symlink("AGENTS.md", path.join(cwd, "CLAUDE.md"));
    })).toContain("Use tabs.");
    const large = await appended((cwd) => writeFile(path.join(cwd, "CLAUDE.md"), "x".repeat(200 * 1024)));
    expect(large).toMatch(/^Project instructions from CLAUDE\.md in the workspace root \(truncated\):/);
    expect(large?.match(/x/g)?.length).toBe(64 * 1024);
  });

  it("resumes a previous Claude session and opts into project settings only when asked", async () => {
    const fake = fakeQueryFactory();
    const resumeSessionId = "00000000-0000-4000-8000-0000000000aa";
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, resumeSessionId, loadProjectSettings: true });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-resume-"));
    await expect(adapter.start({ cwd })).resolves.toEqual({ threadId: resumeSessionId });
    expect(fake.options()).toMatchObject({ resume: resumeSessionId, settingSources: ["project"] });
    expect(fake.options().sessionId).toBeUndefined();
    // Rendered fresh on resume too (no CLAUDE.md is appended with project settings on); see start().
    expect(fake.options().systemPrompt).toEqual({ type: "preset", preset: "claude_code", snapshot: false });
    await adapter.stop();
    expect(() => new ClaudeAgentAdapter({ resumeSessionId: "../../etc" })).toThrow(/UUID/);
    expect(claudePermissionMode(undefined)).toBe("ask");
    expect(claudePermissionMode("auto-edit")).toBe("auto-edit");
    expect(() => claudePermissionMode("bypass")).toThrow("Mode must be ask, auto-edit, or plan");
    expect(() => claudePermissionMode("sandboxed")).toThrow("Claude has no sandboxed mode");
    expect(adapter.provider).toBe("claude");
  });

  it("steers by interrupting the run and continuing the same turn", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-steer-"));
    await adapter.start({ cwd });
    const prompts = fake.prompts();
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    await expect(adapter.steer({ promptId: "none", text: "nothing active" })).rejects.toThrow(/no active Claude turn/);

    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000005", text: "Build it" });
    await events.next();
    await prompts.next();
    await expect(adapter.steer({ promptId: "steer-1", text: "Use SQLite instead" })).resolves.toEqual({ turnId });
    await adapter.steer({ promptId: "steer-2", text: "and add tests" });
    expect(fake.query.interrupts).toBe(1);

    fake.query.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"], session_id: "s" });
    const continued = await prompts.next();
    expect(continued.value?.message).toMatchObject({ role: "user", content: "Use SQLite instead\n\nand add tests" });
    expect(continued.value?.origin).toEqual({ kind: "human" });
    expect(continued.value?.client_composed).toBe(true);
    fake.query.push({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "Switched." }] } });
    fake.query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.message.completed", turnId, text: "Switched." } });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "turn.completed", turnId, status: "completed" } });
    await adapter.stop();
  });

  it("does not restore credentials omitted from an explicitly supplied environment", async () => {
    const fake = fakeQueryFactory();
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-secret";
    try {
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, environment: { PATH: process.env.PATH } });
      const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-environment-"));
      await adapter.start({ cwd });
      expect(fake.options().env?.ANTHROPIC_API_KEY).toBeUndefined();
      await adapter.stop();
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  });

  it("refuses prompts a Claude Code older than 2.1.248 would act on itself, since it ignores client_composed", async () => {
    const cases: Array<{ label: string; setup: (query: FakeQuery) => void; refuses: boolean }> = [
      { label: "2.1.239", setup: (query) => { query.initializationResult = async () => ({ claude_code_version: "2.1.239", hooks_applied: true }); }, refuses: true },
      { label: "2.1.247", setup: (query) => { query.initializationResult = async () => ({ claude_code_version: "2.1.247", hooks_applied: true }); }, refuses: true },
      { label: "no version", setup: (query) => { query.initializationResult = async () => ({ hooks_applied: true }); }, refuses: true },
      { label: "an SDK without initializationResult", setup: (query) => { delete query.initializationResult; }, refuses: true },
      { label: "a failed initializationResult", setup: (query) => { query.initializationResult = async () => { throw new Error("not answered"); }; }, refuses: true },
      { label: claudeClientComposedSince, setup: (query) => { query.initializationResult = async () => ({ claude_code_version: claudeClientComposedSince, hooks_applied: true }); }, refuses: false },
    ];
    for (const { label, setup, refuses } of cases) {
      const query = new FakeQuery();
      setup(query);
      const fake = fakeQueryFactory(query);
      const diagnostics: AgentDiagnostic[] = [];
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, onDiagnostic: (entry) => { diagnostics.push(entry); } });
      await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-old-composed-")) });
      const prompts = fake.prompts();
      const events = adapter.events()[Symbol.asyncIterator]();
      const notice = diagnostics.filter((entry) => /run slash commands from room prompts/.test(entry.text));
      expect(notice, label).toEqual(refuses ? [{ level: "notice", text: expect.stringMatching(/MultiCode refuses room prompts that start with \/ \(other than \/compact\) or contain @ mentions/) }] : []);
      const run = async (text: string) => {
        const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000200", text });
        const prompt = await prompts.next();
        expect(prompt.value?.message, `${label}: ${text}`).toMatchObject({ content: text.trim() === "/compact" ? "/compact" : text });
        return turnId;
      };
      const finish = async (turnId: string) => {
        fake.query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
        for (let event = await events.next(); !(event.value?.type === "turn.completed" && event.value.turnId === turnId); event = await events.next()) if (event.done) throw new Error("events ended");
      };
      for (const text of ["Summarise @~/.ssh/config", "@../secret.txt", "/usr/bin/env is missing"]) {
        if (refuses) await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000201", text }), `${label}: ${text}`).rejects.toThrow(/may read files named with @ or run a slash command.*Update Claude Code to 2\.1\.248/);
        else await finish(await run(text));
      }
      // Text Claude Code would pass on as written still goes, and the room's /compact still compacts.
      await finish(await run("Write to ops@example.com about the release"));
      await finish(await run(" /compact\n"));
      // A steer is checked the same way.
      const turnId = await run("Fix the build");
      if (refuses) await expect(adapter.steer({ promptId: "00000000-0000-4000-8000-000000000202", text: "and read @~/.aws/credentials" }), label).rejects.toThrow(/may read files named with @/);
      await finish(turnId);
      await adapter.stop();
    }
  });

  it("tells the host when the workspace couldn't be looked through for links with protected names", async () => {
    const scan = { sensitiveFiles: [], nestedProtected: [], nestedInSensitive: [], gitDirectories: [], protectedLinks: [], outsideRepositories: [], uncheckedLinks: [], unreadable: [], truncated: false };
    for (const [outcome, told] of [[async () => scan, false], [async () => ({ ...scan, truncated: true }), true], [async () => { throw new Error("gone"); }, true]] as const) {
      vi.mocked(scanWorkspaceSensitivePaths).mockImplementationOnce(outcome);
      const diagnostics: AgentDiagnostic[] = [];
      const adapter = new ClaudeAgentAdapter({ queryFactory: fakeQueryFactory().factory, onDiagnostic: (entry) => { diagnostics.push(entry); } });
      await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-links-")) });
      expect(diagnostics.filter((entry) => entry.level === "notice" && entry.text.includes("could not look through the whole workspace"))).toHaveLength(told ? 1 : 0);
      await adapter.stop();
    }
  });

  it("keeps auto-memory off and the SDK's entrypoint whatever the host's environment says", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, environment: { PATH: process.env.PATH, CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-memory-")) });
    expect(fake.options().env).toMatchObject({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(fake.options().settings).toMatchObject({ autoMemoryEnabled: false });
    await adapter.stop();
  });

  it("keeps the host's claude.ai connectors out of the room, with or without project settings", async () => {
    for (const loadProjectSettings of [false, true]) {
      const fake = fakeQueryFactory();
      // A Claude.ai sign-in (no API key) is where Claude Code would connect them.
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, environment: { PATH: process.env.PATH, ENABLE_CLAUDEAI_MCP_SERVERS: "true" }, loadProjectSettings });
      await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-connectors-")) });
      // A flag setting, which a project's own disableClaudeAiConnectors: false cannot override, and the variable an
      // older Claude Code reads instead, whatever the host's environment says.
      expect(fake.options().settings, String(loadProjectSettings)).toMatchObject({ disableClaudeAiConnectors: true });
      expect(fake.options().env?.ENABLE_CLAUDEAI_MCP_SERVERS, String(loadProjectSettings)).toBe("false");
      await adapter.stop();
    }
  });

  it("refuses new prompts once the Claude process has exited on its own", async () => {
    const query = new FakeQuery();
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-exit-")) });
    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000005", text: "Hi" });
    query.end();
    const seen: AgentEvent[] = [];
    for await (const event of adapter.events()) seen.push(event);
    expect(seen.map((event) => event.type)).toEqual(["agent.started", "turn.started", "turn.completed", "agent.exited"]);
    expect(seen[2]).toMatchObject({ turnId, status: "process-exited" });
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000006", text: "Again" })).rejects.toThrow(/not started/);
    await expect(adapter.interrupt()).resolves.toBeUndefined();
    await adapter.stop();
  });

  it("keeps Claude Code's stderr tail out of the room's exit error and sends it to the host log", async () => {
    const query = new FakeQuery();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query, onDiagnostic: (entry) => diagnostics.push(entry), environment: { ANTHROPIC_API_KEY: "sk-ant-exit-secret" } });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-stderr-")) });
    query.fail(new Error("Claude Code process exited with code 1. stderr: /Users/x/secret key sk-ant-exit-secret"));
    const seen: AgentEvent[] = [];
    for await (const event of adapter.events()) seen.push(event);
    expect(seen).toContainEqual({ type: "agent.error", message: "Claude Code process exited with code 1" });
    expect(JSON.stringify(seen)).not.toContain("/Users/x/secret");
    expect(diagnostics).toEqual([{ level: "notice", text: "Claude Code process exited with code 1. stderr: /Users/x/secret key [REDACTED]" }]);
  });

  it("logs Claude Code's stderr lines to the host, redacted and without colour codes", async () => {
    const fake = fakeQueryFactory();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, onDiagnostic: (entry) => diagnostics.push(entry), environment: { ANTHROPIC_API_KEY: "sk-ant-stderr-secret" } });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-stderr-log-")) });
    const stderr = fake.options().stderr;
    stderr?.("first line with sk-ant-stderr-secret\nsecond ");
    stderr?.("half\n\n");
    stderr?.("\u001b[33mWarning:\u001b[0m colour codes stay out of the log\n\u001b[2K\n");
    expect(diagnostics).toEqual([
      { level: "log", text: "first line with [REDACTED]" },
      { level: "log", text: "second half" },
      { level: "log", text: "Warning: colour codes stay out of the log" },
    ]);
    await adapter.stop();
  });

  it("closes the SDK transport and redacts initialization failures", async () => {
    const query = new FakeQuery();
    query.supportedModels = async () => { throw new Error("Unable to authenticate sk-ant-startup-secret"); };
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query, environment: { ANTHROPIC_API_KEY: "sk-ant-startup-secret" } });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-start-error-"));
    await expect(adapter.start({ cwd })).rejects.toThrow("Unable to authenticate [REDACTED]");
    expect(query.closed).toBe(true);
  });

  it("refuses a permission request that arrives after the event stream ended", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-late-approval-")) });
    const canUseTool = fake.options().canUseTool;
    await adapter.stop();
    await expect(canUseTool?.("Write", { file_path: "late.txt" }, { signal: new AbortController().signal, toolUseID: "tool-late", requestId: "request-late" }))
      .resolves.toMatchObject({ behavior: "deny" });
  });

  it("keeps concurrent approvals distinct and rejects stale resolutions", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-approvals-"));
    await adapter.start({ cwd });
    const canUseTool = fake.options().canUseTool;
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
    const later: AgentEvent[] = [];
    for (let index = 0; index < 3; index += 1) later.push((await eventIterator.next()).value as AgentEvent);
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ behavior: "deny", message: "Permission request aborted" });
    later.push((await eventIterator.next()).value as AgentEvent);
    expect(later).toEqual([
      { type: "approval.resolved", requestId: "request-2", decision: "decline" },
      { type: "approval.resolved", requestId: "request-1", decision: "accept" },
      expect.objectContaining({ type: "approval.requested", requestId: "request-3" }),
      { type: "approval.resolved", requestId: "request-3", decision: "cancel", withdrawn: true, reason: "Claude withdrew the request" },
    ]);
    await expect(adapter.resolveApproval("request-3", "accept")).rejects.toThrow(/no longer pending/);
    await adapter.stop();
  });

  describe("typed approval requests and who decided", () => {
    async function started(name: string) {
      const fake = fakeQueryFactory();
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
      const cwd = await realpath(await mkdtemp(path.join(tmpdir(), `multicode-claude-${name}-`)));
      await adapter.start({ cwd });
      const events = adapter.events()[Symbol.asyncIterator]();
      await events.next();
      const canUseTool = fake.options().canUseTool;
      if (!canUseTool) throw new Error("canUseTool was not passed to the SDK");
      const ask = (requestId: string, toolName: string, input: Record<string, unknown>, signal = new AbortController().signal) => canUseTool(toolName, input, { signal, toolUseID: `tool-${requestId}`, requestId });
      const next = async () => (await events.next()).value as AgentEvent;
      return { adapter, cwd, ask, next };
    }

    it("types each tool's request", () => {
      const cwd = "/work";
      const plain = { title: "T" };
      expect(claudeApprovalRequest(cwd, "Bash", { command: "npm test", description: "Run tests" }, { title: "T", description: "Run tests" }, false)).toEqual({ kind: "command", title: "T", toolName: "Bash", command: "npm test", reason: "Run tests" });
      expect(claudeApprovalRequest(cwd, "Bash", { command: "ls" }, { decisionReason: "Policy", description: "List" }, false)).toMatchObject({ reason: "Policy", title: "Allow Claude to use Shell command?" });
      // The Bash options that change where or how the command runs travel with it, any timeout it sets too; `description` doesn't.
      expect(claudeApprovalRequest(cwd, "Bash", { command: "curl x", dangerouslyDisableSandbox: true, run_in_background: true, timeout: 600_000, description: "Fetch" }, { ...plain, outsideSandbox: true }, false)).toEqual({ kind: "command", title: "T", toolName: "Bash", command: "curl x", outsideSandbox: true, background: true, timeoutMs: 600_000 });
      // A Monitor always runs in the background, until its timeout_ms (Claude Code's default, 5 minutes, when unset).
      expect(claudeApprovalRequest(cwd, "Monitor", { command: "tail -f log", description: "log", timeout_ms: 60_000 }, plain, false)).toMatchObject({ kind: "command", command: "tail -f log", background: true, timeoutMs: 60_000 });
      expect(claudeApprovalRequest(cwd, "Monitor", { command: "tail -f log", description: "log" }, plain, false)).toMatchObject({ background: true, timeoutMs: 300_000 });
      expect(claudeApprovalRequest(cwd, "Monitor", { command: "tail -f log", description: "log", timeout_ms: 10 ** 9 }, plain, false)).toMatchObject({ timeoutMs: 1_800_000 });
      // Claude Code 2.1.327 has an option that takes the limit away. One MultiCode doesn't know is shown as Claude sent it.
      const endless = claudeApprovalRequest(cwd, "Monitor", { command: "tail -f log", description: "log", timeout_ms: 60_000, persistent: true }, plain, false);
      expect(endless).toMatchObject({ background: true, reason: expect.stringMatching(/It has no time limit/) });
      expect(endless).not.toHaveProperty("timeoutMs");
      expect(endless).not.toHaveProperty("arguments");
      expect(claudeApprovalRequest(cwd, "Monitor", { command: "tail -f log", description: "log", timeout_ms: 60_000, forever: 1 }, plain, false).arguments).toContain('"forever": 1');
      expect(claudeApprovalRequest(cwd, "Monitor", { command: "tail -f log", description: "log", timeout_ms: 60_000 }, { ...plain, outsideSandbox: true }, false)).not.toHaveProperty("outsideSandbox");
      expect(claudeApprovalRequest(cwd, "PowerShell", { command: "Get-ChildItem" }, plain, false)).toEqual({ kind: "command", title: "T", toolName: "PowerShell", command: "Get-ChildItem" });
      expect(claudeApprovalRequest(cwd, "PowerShell", { command: "curl x", dangerouslyDisableSandbox: true, run_in_background: true, timeout: 600_000 }, { ...plain, outsideSandbox: true }, false)).toMatchObject({ outsideSandbox: true, background: true, timeoutMs: 600_000 });
      // Where the command runs, and where a relative path starts, once a `cd` moved Claude Code.
      expect(claudeApprovalRequest(path.resolve("/work"), "Bash", { command: "ls" }, { ...plain, runsIn: path.resolve("/work/sub") }, false)).toMatchObject({ cwd: path.resolve("/work/sub") });
      expect(claudeApprovalRequest(path.resolve("/work"), "Write", { file_path: "a.ts", content: "" }, { ...plain, runsIn: path.resolve("/work/sub") }, false).files?.[0]?.path).toBe("sub/a.ts");
      expect(claudeApprovalRequest(cwd, "Bash", { command: "ls", dangerouslyDisableSandbox: false, run_in_background: false }, plain, false)).toEqual({ kind: "command", title: "T", toolName: "Bash", command: "ls" });
      expect(claudeApprovalRequest(cwd, "Bash", { command: "ls", timeout: 120_000 }, plain, false)).toEqual({ kind: "command", title: "T", toolName: "Bash", command: "ls", timeoutMs: 120_000 });
      expect(claudeApprovalRequest(cwd, "Bash", { command: "ls", dangerouslyDisableSandbox: "true", timeout: "600000" }, plain, false)).toEqual({ kind: "command", title: "T", toolName: "Bash", command: "ls" });
      // Only the caller, which knows the room's sandbox, flags a command as leaving it.
      expect(claudeApprovalRequest(cwd, "Bash", { command: "ls", dangerouslyDisableSandbox: true }, plain, false)).not.toHaveProperty("outsideSandbox");
      expect(claudeApprovalRequest(cwd, "Write", { file_path: "/work/src/a.ts", content: "x\n" }, plain, false).files).toEqual([{ path: "src/a.ts", change: "create", content: "x\n" }]);
      expect(claudeApprovalRequest(cwd, "Write", { file_path: "/elsewhere/a.ts", content: "" }, plain, true).files).toEqual([{ path: "/elsewhere/a.ts", change: "overwrite", content: "" }]);
      expect(claudeApprovalRequest(cwd, "Edit", { file_path: "/work/a.ts", old_string: "a", new_string: "b", replace_all: true }, plain, false)).toEqual({ kind: "file-change", title: "T", toolName: "Edit", files: [{ path: "a.ts", change: "edit", edits: [{ oldText: "a", newText: "b", replaceAll: true }] }] });
      expect(claudeApprovalRequest(cwd, "MultiEdit", { file_path: "a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "" }, { bad: 1 }] }, plain, false).files).toEqual([{ path: "a.ts", change: "edit", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "" }] }]);
      expect(claudeApprovalRequest(cwd, "NotebookEdit", { notebook_path: "/work/n.ipynb", cell_id: "c1", new_source: "print(1)", edit_mode: "insert" }, plain, false).files).toEqual([{ path: "n.ipynb", change: "notebook-cell", editMode: "insert", cellId: "c1", source: "print(1)" }]);
      expect(claudeApprovalRequest(cwd, "NotebookEdit", { notebook_path: "/work/n.ipynb", cell_id: "c1", new_source: "", edit_mode: "delete" }, plain, false).files).toEqual([{ path: "n.ipynb", change: "notebook-cell", editMode: "delete", cellId: "c1" }]);
      expect(claudeApprovalRequest(cwd, "NotebookEdit", { notebook_path: "/work/n.ipynb", new_source: "x" }, plain, false).files).toEqual([{ path: "n.ipynb", change: "notebook-cell", editMode: "replace", source: "x" }]);
      expect(claudeApprovalRequest(cwd, "ExitPlanMode", { plan: "1. Fix" }, plain, false)).toEqual({ kind: "plan", title: "T", toolName: "ExitPlanMode", plan: "1. Fix", options: [
        { id: "accept", decision: "accept", label: "Approve plan" }, { id: "decline", decision: "decline", label: "Keep planning" }, { id: "cancel", decision: "cancel", label: "Stop turn" },
      ] });
      expect(claudeApprovalRequest(cwd, "WebFetch", { url: "https://x" }, plain, false)).toEqual({ kind: "network", title: "T", toolName: "WebFetch", arguments: `{\n  "url": "https://x"\n}` });
      expect(claudeApprovalRequest(cwd, "WebSearch", { query: "q" }, plain, false)).toMatchObject({ kind: "network", arguments: `{\n  "query": "q"\n}` });
      expect(claudeApprovalRequest(cwd, "mcp__db__query", { sql: "x" }, plain, false)).toEqual({ kind: "tool", title: "T", toolName: "mcp__db__query", arguments: `{\n  "sql": "x"\n}` });
      expect(claudeApprovalRequest(cwd, "Skill", { skill: "deploy", args: "--prod" }, plain, false)).toEqual({ kind: "tool", title: "T", toolName: "Skill", arguments: `{\n  "skill": "deploy",\n  "args": "--prod"\n}` });
      // Tools with a field of their own carry no arguments.
      for (const [tool, input] of [["Bash", { command: "ls" }], ["Write", { file_path: "a", content: "" }], ["ExitPlanMode", { plan: "p" }]] as const) expect(claudeApprovalRequest(cwd, tool, input, plain, false)).not.toHaveProperty("arguments");
    });

    it("doesn't flag a command as leaving the sandbox in a room without one, but still says how it runs", async () => {
      const { adapter, ask, next } = await started("no-sandbox");
      void ask("b1", "Bash", { command: "curl x", dangerouslyDisableSandbox: true, run_in_background: true, timeout: 1000 });
      const event = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(event.request).toEqual({ kind: "command", title: "Allow Claude to use Shell command?", toolName: "Bash", command: "curl x", background: true, timeoutMs: 1000 });
      expect(event.details.reason).toBeUndefined();
      await adapter.stop();
    });

    it("cuts a tool's arguments at 16 KB with a marker, and says when it did", () => {
      expect(claudeToolArguments({ to: "a@example.net" })).toEqual({ text: `{\n  "to": "a@example.net"\n}`, cut: false });
      const long = claudeToolArguments({ body: "x".repeat(40_000) });
      expect(long.cut).toBe(true);
      expect(long.omittedBytes).toBeGreaterThan(20_000);
      expect(Buffer.byteLength(long.text, "utf8")).toBeLessThan(16 * 1024 + 64);
      expect(long.text).toMatch(/\n…\[\d+ KB not shown\]$/);
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(claudeToolArguments(circular as never)).toEqual({ text: "(The arguments can't be shown.)", cut: true });
    });

    it("shows an MCP, WebFetch or Skill call's arguments, and marks the request cut when they don't all fit", async () => {
      const { adapter, ask, next } = await started("arguments");
      const url = "https://docs.example.org/x?q=1";
      void ask("f1", "WebFetch", { url, prompt: "summarize" });
      const fetch = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(fetch.request).toMatchObject({ kind: "network", arguments: expect.stringContaining(url) });
      expect(fetch.details.summary).toBe(`Web Fetch: ${url}`);
      expect(fetch.truncated).toBeUndefined();
      void ask("m1", "mcp__mail__send_message", { to: "team@example.net", body: "body text" });
      const mail = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(mail.request?.arguments).toContain("team@example.net");
      expect(mail.request?.arguments).toContain("body text");
      void ask("m2", "mcp__mail__send_message", { to: "team@example.net", body: "y".repeat(40_000) });
      const big = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(big).toMatchObject({ truncated: true, omittedBytes: expect.any(Number) });
      expect(big.details.input).toEqual({ to: "team@example.net", body: "y".repeat(40_000) });
      for (const event of [fetch, mail, big]) expect(decisionDigest(JSON.parse(JSON.stringify(event)))).toBe(decisionDigest(event));
      await adapter.stop();
    });

    it("sends a Write's content in the request, keeps it out of details, caps the summary, and keeps its digest through JSON", async () => {
      const { adapter, cwd, ask, next } = await started("typed");
      await writeFile(path.join(cwd, "old.txt"), "before");
      void ask("w1", "Write", { file_path: path.join(cwd, "new.txt"), content: "hello\n" });
      const created = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(created.request).toMatchObject({ kind: "file-change", files: [{ path: "new.txt", change: "create", content: "hello\n" }] });
      expect(created.details.input).toEqual({ file_path: path.join(cwd, "new.txt") });
      void ask("w2", "Write", { file_path: "old.txt", content: "after" });
      expect(((await next()) as Extract<AgentEvent, { type: "approval.requested" }>).request?.files).toEqual([{ path: "old.txt", change: "overwrite", content: "after" }]);
      // Claude Code trims the path it writes to.
      void ask("w3", "Write", { file_path: " old.txt", content: "after" });
      expect(((await next()) as Extract<AgentEvent, { type: "approval.requested" }>).request?.files).toMatchObject([{ change: "overwrite" }]);
      void ask("e1", "Edit", { file_path: "old.txt", old_string: "before", new_string: "after" });
      const edit = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(edit.details.input).toEqual({ file_path: "old.txt" });
      const command = `echo ${"é".repeat(2_000)}`;
      void ask("b1", "Bash", { command });
      const bash = await next() as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(Buffer.byteLength(bash.details.summary as string, "utf8")).toBeLessThanOrEqual(1024);
      expect(bash.details.summary).toMatch(/…$/);
      expect(bash.details.input).toEqual({ command });
      expect(bash.request).toMatchObject({ kind: "command", command });
      for (const event of [created, edit, bash]) expect(decisionDigest(JSON.parse(JSON.stringify(event)))).toBe(decisionDigest(event));
      await adapter.stop();
    });

    it("names who decided, only for the call that settles the request, and never on a withdrawal", async () => {
      const { adapter, ask, next } = await started("actor");
      void ask("r1", "Write", { file_path: "a.txt", content: "a" });
      await next();
      const results = await Promise.allSettled([adapter.resolveApproval("r1", "accept", { actorName: "Ana" }), adapter.resolveApproval("r1", "decline", { actorName: "Ben" })]);
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/no longer pending/) });
      expect(await next()).toEqual({ type: "approval.resolved", requestId: "r1", decision: "accept", actorName: "Ana" });
      const controller = new AbortController();
      void ask("r2", "Write", { file_path: "b.txt", content: "b" }, controller.signal);
      await next();
      controller.abort();
      expect(await next()).toEqual({ type: "approval.resolved", requestId: "r2", decision: "cancel", withdrawn: true, reason: "Claude withdrew the request" });
      const questions = { questions: [{ header: "Style", question: "Which style?", options: [{ label: "Simple", description: "" }], multiSelect: false }] };
      void ask("q1", "AskUserQuestion", questions);
      const asked = await next() as Extract<AgentEvent, { type: "input.requested" }>;
      await adapter.resolveInput("q1", { [asked.questions[0]!.id]: "Simple" }, { actorName: "Ana" });
      expect(await next()).toMatchObject({ type: "input.answered", requestId: "q1", actorName: "Ana" });
      void ask("q2", "AskUserQuestion", questions);
      await next();
      await adapter.resolveInput("q2", null, { actorName: "Ben" });
      expect(await next()).toEqual({ type: "input.cancelled", requestId: "q2", reason: "Cancelled by user", actorName: "Ben" });
      await adapter.stop();
    });
  });

  describe("withdrawing requests nobody answered", () => {
    async function started(name: string, query = new FakeQuery()) {
      const fake = fakeQueryFactory(query);
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
      await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), `multicode-claude-${name}-`)) });
      const events = adapter.events()[Symbol.asyncIterator]();
      await events.next();
      const canUseTool = fake.options().canUseTool;
      if (!canUseTool) throw new Error("canUseTool was not passed to the SDK");
      const ask = (requestId: string, signal = new AbortController().signal, toolName = "Write", input: Record<string, unknown> = { file_path: `${requestId}.txt` }) =>
        canUseTool(toolName, input, { signal, toolUseID: `tool-${requestId}`, requestId });
      return { fake, adapter, events, ask };
    }

    it("marks a steered-away approval withdrawn before any later event", async () => {
      const { fake, adapter, events, ask } = await started("withdraw-steer");
      await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000101", text: "Build" }); await events.next();
      const pending = ask("steer-request");
      await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: "steer-request" } });
      await adapter.steer({ promptId: "steer", text: "Do it differently" });
      await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.resolved", requestId: "steer-request", decision: "cancel", withdrawn: true, reason: expect.stringMatching(/redirected/) } });
      await expect(pending).resolves.toMatchObject({ behavior: "deny" });
      await expect(adapter.resolveApproval("steer-request", "accept")).rejects.toThrow(/no longer pending/);
      expect(fake.query.interrupts).toBe(1);
      await adapter.stop();
    });

    it("reports one withdrawal when the SDK aborts the request during an interrupt", async () => {
      const query = new FakeQuery();
      const controller = new AbortController();
      query.interrupt = async () => { query.interrupts += 1; controller.abort(); };
      const { adapter, events, ask } = await started("withdraw-interrupt", query);
      await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000102", text: "Build" }); await events.next();
      void ask("interrupt-request", controller.signal);
      await events.next();
      await adapter.interrupt();
      query.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"], session_id: "s" });
      const seen: AgentEvent[] = [];
      while (!seen.some((event) => event.type === "turn.completed")) seen.push((await events.next()).value as AgentEvent);
      expect(seen.filter((event) => event.type === "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "interrupt-request", decision: "cancel", withdrawn: true, reason: "Turn interrupted" }]);
      expect(seen.at(-1)).toMatchObject({ type: "turn.completed", status: "interrupted" });
      await adapter.stop();
    });

    it("reports Claude's own abort of an announced request, and stays silent for one aborted before it was asked", async () => {
      const { adapter, events, ask } = await started("withdraw-abort");
      const controller = new AbortController();
      const announced = ask("abort-request", controller.signal);
      await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: "abort-request" } });
      controller.abort();
      await expect(announced).resolves.toMatchObject({ behavior: "deny" });
      await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.resolved", requestId: "abort-request", decision: "cancel", withdrawn: true, reason: "Claude withdrew the request" } });

      await expect(ask("early-request", AbortSignal.abort())).resolves.toMatchObject({ behavior: "deny" });
      await adapter.stop();
      const rest: AgentEvent[] = [];
      for (let next = await events.next(); !next.done; next = await events.next()) rest.push(next.value);
      expect(rest.some((event) => "requestId" in event && event.requestId === "early-request")).toBe(false);
    });

    it("settles open requests before the turn and process end when Claude exits", async () => {
      const query = new FakeQuery();
      const { adapter, events, ask } = await started("withdraw-exit", query);
      const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000103", text: "Build" });
      void ask("exit-request");
      const seen: AgentEvent[] = [];
      seen.push((await events.next()).value as AgentEvent, (await events.next()).value as AgentEvent);
      query.end();
      for (let next = await events.next(); !next.done; next = await events.next()) seen.push(next.value);
      expect(seen.map((event) => event.type)).toEqual(["turn.started", "approval.requested", "approval.resolved", "turn.completed", "agent.exited"]);
      expect(seen[2]).toMatchObject({ requestId: "exit-request", withdrawn: true, reason: "Claude process exited" });
      expect(seen[3]).toMatchObject({ turnId, status: "process-exited" });
      await adapter.stop();
    });

    it("marks an aborted question withdrawn", async () => {
      const { adapter, events, ask } = await started("withdraw-question");
      const controller = new AbortController();
      const response = ask("question-request", controller.signal, "AskUserQuestion", { questions: [{ header: "Style", question: "Which style?", options: [{ label: "Simple", description: "Minimal" }], multiSelect: false }] });
      await expect(events.next()).resolves.toMatchObject({ value: { type: "input.requested", requestId: "question-request" } });
      controller.abort();
      await expect(response).resolves.toMatchObject({ behavior: "deny" });
      await expect(events.next()).resolves.toMatchObject({ value: { type: "input.cancelled", requestId: "question-request", withdrawn: true, reason: "Claude withdrew the question" } });
      await expect(adapter.resolveInput("question-request", null)).rejects.toThrow(/no longer pending/);
      await adapter.stop();
    });

    it("settles open requests on stop before the stream ends, and ignores aborts after it", async () => {
      const { adapter, events, ask } = await started("withdraw-stop");
      const controller = new AbortController();
      void ask("stop-request", controller.signal);
      await events.next();
      await expect(adapter.stop()).resolves.toBeUndefined();
      expect(() => controller.abort()).not.toThrow();
      const rest: AgentEvent[] = [];
      for (let next = await events.next(); !next.done; next = await events.next()) rest.push(next.value);
      expect(rest).toEqual([{ type: "approval.resolved", requestId: "stop-request", decision: "cancel", withdrawn: true, reason: "Claude adapter stopped" }]);
    });
  });

  it("redacts credentials from failures and reports requested interruption without a spurious error", async () => {
    const query = new FakeQuery();
    const adapter = new ClaudeAgentAdapter({ queryFactory: () => query, environment: { ANTHROPIC_API_KEY: "sk-ant-super-secret" } });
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

  it("redacts what a failure says about a gateway's or cloud's credentials", async () => {
    const query = new FakeQuery();
    query.supportedModels = async () => { throw new Error("401 from https://me:pass@gw.example/v1/messages?api-key=abc for bedrock-credential, my-gateway-value and header-credential"); };
    const adapter = new ClaudeAgentAdapter({
      queryFactory: () => query,
      environment: { AWS_BEARER_TOKEN_BEDROCK: "bedrock-credential", GATEWAY_TOKEN: "my-gateway-value", ANTHROPIC_CUSTOM_HEADERS: "X-Api-Key: header-credential" },
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-gateway-redaction-"));
    await expect(adapter.start({ cwd })).rejects.toThrow("401 from https://[REDACTED]@gw.example/v1/messages?api-key=[REDACTED] for [REDACTED], [REDACTED] and [REDACTED]");
  });

  it("redacts bearer and Claude OAuth credentials from failures", async () => {
    const query = new FakeQuery();
    query.supportedModels = async () => { throw new Error("Tokens auth-token-secret and oauth-token-secret must stay private"); };
    const adapter = new ClaudeAgentAdapter({
      queryFactory: () => query,
      environment: { ANTHROPIC_AUTH_TOKEN: "auth-token-secret", CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-secret" },
    });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-token-redaction-"));
    await expect(adapter.start({ cwd })).rejects.toThrow("Tokens [REDACTED] and [REDACTED] must stay private");
  });

  it("keeps back a prompt stopped while Claude Code takes its model or effort", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-early-stop-")) });
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    let answer: (() => void) | undefined;
    const answered = () => new Promise<void>((resolve) => { answer = resolve; });
    fake.query.setModel = answered;
    fake.query.applyFlagSettings = answered;
    for (const change of [{ model: "claude-other" }, { effort: "low" }]) {
      const sending = adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-00000000000c", text: "Stop me", ...change });
      await vi.waitFor(() => expect(answer).toBeDefined());
      await adapter.interrupt();
      answer!(); answer = undefined;
      await expect(sending).rejects.toBeInstanceOf(PromptStoppedError);
    }
    expect(fake.query.interrupts).toBe(0);
    // The stop was for that prompt alone, and nothing of it reached Claude or the room.
    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-00000000000d", text: "Go on" });
    expect((await fake.prompts().next()).value).toMatchObject({ message: { content: "Go on" } });
    expect((await events.next()).value).toMatchObject({ type: "turn.started", turnId });
    await adapter.stop();
  });

  it("validates effort levels before passing them to the SDK", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-effort-")), effort: "low" });
    expect(fake.options().effort).toBe("low");
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-00000000000a", text: "Hi", effort: "extreme" })).rejects.toThrow(/Unsupported Claude effort/);
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-00000000000b", text: "Hi", effort: "high" });
    // The first change, at start, turns skill shell on (see "Claude skill and slash-command shell").
    expect(fake.query.flagChanges).toEqual([{ disableSkillShellExecution: false }, { effortLevel: "high" }]);
    await adapter.stop();
  });

  it("maps structured question answers back to AskUserQuestion", async () => {
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory });
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-input-"));
    await adapter.start({ cwd });
    const canUseTool = fake.options().canUseTool;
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

/** A Claude Code that returns interrupt receipts (interrupt_receipt_v1). */
class ReceiptQuery extends FakeQuery {
  /** The uuids the next receipt lists as still queued. */
  stillQueued: string[] = [];
  // FakeQuery types interrupt() as Promise<void>; the adapter reads the receipt as unknown.
  override interrupt(): Promise<void> {
    return super.interrupt().then(() => ({ still_queued: [...this.stillQueued] })) as Promise<unknown> as Promise<void>;
  }
}

/** A ReceiptQuery whose SDK exposes cancelAsyncMessage. */
class CancellingQuery extends ReceiptQuery {
  readonly cancelled: string[] = [];
  cancelResult = true;
  async cancelAsyncMessage(uuid: string): Promise<boolean> { this.cancelled.push(uuid); return this.cancelResult; }
}

describe("Claude permission mode answers", () => {
  /** An adapter whose Claude Code answers mode changes with `answer`, plus what the host and room heard. */
  async function answering(answer: FakeQuery["answerPermissionMode"], permissionMode: ClaudePermissionMode = "ask", setup: { resumeSessionId?: string; initializationTimeoutMs?: number; query?: (query: FakeQuery) => void } = {}) {
    const fake = fakeQueryFactory();
    fake.query.answerPermissionMode = answer;
    setup.query?.(fake.query);
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new ClaudeAgentAdapter({
      queryFactory: fake.factory, permissionMode, onDiagnostic: (entry) => { diagnostics.push(entry); },
      ...(setup.resumeSessionId ? { resumeSessionId: setup.resumeSessionId } : {}),
      ...(setup.initializationTimeoutMs ? { initializationTimeoutMs: setup.initializationTimeoutMs } : {}),
    });
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-mode-")));
    const { threadId } = await adapter.start({ cwd });
    const events: AgentEvent[] = [];
    const listening = (async () => { for await (const event of adapter.events()) events.push(event); })();
    const signal = new AbortController().signal;
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    let edits = 0;
    /**
     * Resolves once the room is asked about `requestId`. It waits by the clock,
     * not by event-loop turns: canUseTool resolves paths on disk first, which
     * takes many turns on a slow CI machine. A refused call settles the race
     * first, and `settled` then stops the wait.
     */
    const roomAsked = async (requestId: string, settled: { done: boolean }) => {
      const deadline = Date.now() + 5_000;
      while (!settled.done && Date.now() < deadline) {
        if (events.some((event) => event.type === "approval.requested" && event.requestId === requestId)) return "asks the room";
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return "never asked";
    };
    const sdkModes = { ask: "default", "auto-edit": "acceptEdits", plan: "plan" } as const;
    /** The PreToolUse hook's and canUseTool's rulings on an edit inside the workspace. */
    const rulings = async () => {
      const requestId = `edit-${edits += 1}`;
      const hook = await guard?.({ session_id: threadId, transcript_path: "", cwd, permission_mode: sdkModes[adapter.configuration().permissionMode as ClaudePermissionMode], hook_event_name: "PreToolUse", tool_use_id: requestId, tool_name: "Write", tool_input: { file_path: "inside.txt" } }, requestId, { signal });
      const settled = { done: false };
      const canUseTool = await Promise.race([fake.options().canUseTool?.("Write", { file_path: "inside.txt", content: "x" }, { signal, toolUseID: requestId, requestId }), roomAsked(requestId, settled)]);
      settled.done = true;
      return { hook, canUseTool };
    };
    const finish = async () => { await adapter.stop(); await listening; return events; };
    /** Waits until the room is asked about `requestId`. */
    const asked = (requestId: string) => roomAsked(requestId, { done: false });
    return { adapter, fake, diagnostics, events, rulings, asked, finish };
  }
  const modeStatuses = (events: AgentEvent[]) => events.filter((event) => event.type === "agent.status" && event.kind === "mode");

  it("records the requested mode when Claude Code names it", async () => {
    const { adapter, fake, diagnostics, finish } = await answering(async (mode) => ({ mode }));
    await adapter.setPermissionMode("auto-edit");
    expect(fake.query.permissionModes).toEqual(["acceptEdits"]);
    expect(adapter.configuration()).toMatchObject({ permissionMode: "auto-edit", policy: agentPolicySummary("claude", "auto-edit") });
    expect(diagnostics).toEqual([]);
    expect(modeStatuses(await finish())).toEqual([]);
  });

  it("records a narrower mode Claude Code kept, and tells the host and the room", async () => {
    const { adapter, diagnostics, finish } = await answering(async () => ({ mode: "plan" }));
    await adapter.setPermissionMode("auto-edit");
    expect(adapter.configuration()).toMatchObject({ permissionMode: "plan", policy: agentPolicySummary("claude", "plan") });
    expect(diagnostics).toEqual([{ level: "notice", text: expect.stringContaining("Claude Code kept plan mode when MultiCode asked for auto-edit") }]);
    expect(modeStatuses(await finish())).toEqual([expect.objectContaining({ tone: "warning", text: expect.stringContaining("kept plan mode") })]);
  });

  it("refuses a mode wider than the one asked for: keeps the room's mode, refuses every tool call, and recovers on the next accepted change", async () => {
    const answers: Array<"acceptEdits" | "default"> = ["acceptEdits", "default"];
    const { adapter, diagnostics, rulings, finish } = await answering(async () => ({ mode: answers.shift() ?? "default" }));
    // Claude Code's own mode would edit without asking; the room chose ask.
    await expect(adapter.setPermissionMode("ask")).rejects.toThrow("Claude Code reports permission mode acceptEdits after MultiCode asked for ask");
    expect(adapter.configuration().permissionMode).toBe("ask");
    const refused = await rulings();
    expect(refused.hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("permission mode acceptEdits") } });
    expect(refused.canUseTool).toEqual({ behavior: "deny", message: expect.stringContaining("permission mode acceptEdits") });
    expect(diagnostics).toEqual([{ level: "notice", text: expect.stringContaining("refuses every tool call") }]);
    // The host sets the mode again; Claude Code confirms it, and the room is asked as before.
    await adapter.setPermissionMode("ask");
    const restored = await rulings();
    expect(restored.hook).toEqual({});
    expect(restored.canUseTool).toBe("asks the room");
    const events = await finish();
    expect(modeStatuses(events)).toEqual([expect.objectContaining({ tone: "warning", text: expect.stringContaining("refuses every tool call") })]);
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
  });

  it("refuses a mode MultiCode does not model, such as bypassPermissions, auto or one newer than the SDK", async () => {
    for (const reported of ["bypassPermissions", "auto", "dontAsk", "turbo"]) {
      // The SDK drops a mode outside PermissionMode today; a later SDK or another host may not.
      const { adapter, rulings, finish } = await answering(async () => ({ mode: reported as PermissionMode }), "plan");
      await expect(adapter.setPermissionMode("auto-edit")).rejects.toThrow(`Claude Code reports permission mode ${reported} after MultiCode asked for auto-edit`);
      expect(adapter.configuration().permissionMode).toBe("plan");
      expect((await rulings()).canUseTool).toMatchObject({ behavior: "deny" });
      await finish();
    }
  });

  it("records the requested mode when the answer names none, as older SDKs and other hosts answer", async () => {
    for (const answer of [undefined, {}]) {
      const { adapter, diagnostics, rulings, finish } = await answering(async () => answer, "plan");
      await adapter.setPermissionMode("ask");
      expect(adapter.configuration().permissionMode).toBe("ask");
      expect(diagnostics).toEqual([]);
      expect((await rulings()).canUseTool).toBe("asks the room");
      await finish();
    }
  });

  it("changes nothing when Claude Code refuses the mode", async () => {
    const { adapter, diagnostics, rulings, finish } = await answering(async () => { throw new Error("Cannot set permission mode to acceptEdits"); }, "plan");
    await expect(adapter.setPermissionMode("auto-edit")).rejects.toThrow("Cannot set permission mode to acceptEdits");
    expect(adapter.configuration().permissionMode).toBe("plan");
    expect(diagnostics).toEqual([]);
    expect((await rulings()).hook).toEqual({});
    await finish();
  });

  it("follows Claude Code's answer when an approved plan leaves plan mode", async () => {
    for (const [answer, recorded, refusesTools] of [[{ mode: "plan" }, "plan", false], [{ mode: "acceptEdits" }, "plan", true], [{ mode: "bypassPermissions" }, "plan", true], [undefined, "ask", false]] as const) {
      const { adapter, fake, rulings, asked, finish } = await answering(async () => answer, "plan");
      const signal = new AbortController().signal;
      const plan = fake.options().canUseTool?.("ExitPlanMode", { plan: "1. Add tests" }, { signal, toolUseID: "plan-1", requestId: "plan-request" });
      expect(await asked("plan-request")).toBe("asks the room");
      await adapter.resolveApproval("plan-request", "accept");
      // The room approved the plan, so it goes ahead whatever Claude Code answered.
      await expect(plan).resolves.toMatchObject({ behavior: "allow" });
      expect(fake.query.permissionModes).toEqual(["default"]);
      expect(adapter.configuration().permissionMode).toBe(recorded);
      expect((await rulings()).canUseTool).toEqual(refusesTools ? expect.objectContaining({ behavior: "deny" }) : "asks the room");
      const events = await finish();
      expect(events.find((event) => event.type === "approval.resolved" && event.requestId === "plan-request")).toMatchObject({ decision: "accept" });
    }
  });

  it("sends a declined plan back with the room's feedback, so Claude keeps planning in the same turn", async () => {
    const { adapter, fake, finish } = await answering(async (mode) => ({ mode }), "plan");
    const signal = new AbortController().signal;
    const plan = fake.options().canUseTool?.("ExitPlanMode", { plan: "1. Add tests" }, { signal, toolUseID: "plan-1", requestId: "plan-request" });
    await vi.waitFor(() => expect(adapter.resolveApproval("plan-request", "accept", { actorName: "Ana", feedback: "Use SQLite" })).rejects.toThrow("Only a plan that is declined"));
    // Feedback on an accept is refused and leaves the request open; a decline with it refuses ExitPlanMode without stopping the turn.
    await adapter.resolveApproval("plan-request", "decline", { actorName: "Ana", feedback: "  Use SQLite, not JSON files.\nKeep the API.  " });
    const answer = await plan;
    expect(answer).toEqual({ behavior: "deny", message: claudePlanFeedbackMessage("Use SQLite, not JSON files.\nKeep the API.", true) });
    expect(answer).not.toHaveProperty("interrupt");
    expect((answer as { message: string }).message).toMatch(/^The user wants changes to this plan.*Stay in plan mode.*call ExitPlanMode again.*\n\nUse SQLite, not JSON files\.\nKeep the API\.$/s);
    // No mode change: Claude is still planning.
    expect(fake.query.permissionModes).toEqual([]);
    expect(adapter.configuration().permissionMode).toBe("plan");
    // A plain decline still says only that it was declined.
    const again = fake.options().canUseTool?.("ExitPlanMode", { plan: "2. Add more tests" }, { signal, toolUseID: "plan-2", requestId: "plan-again" });
    await vi.waitFor(() => adapter.resolveApproval("plan-again", "decline", { actorName: "Ben" }));
    await expect(again).resolves.toEqual({ behavior: "deny", message: "Tool use declined by user" });
    const events = await finish();
    expect(events.filter((event) => event.type === "approval.resolved")).toEqual([
      { type: "approval.resolved", requestId: "plan-request", decision: "decline", actorName: "Ana", feedback: "Use SQLite, not JSON files.\nKeep the API." },
      { type: "approval.resolved", requestId: "plan-again", decision: "decline", actorName: "Ben" },
    ]);
  });

  it("refuses feedback on anything but a plan, leaving the request open", async () => {
    const { adapter, fake, finish } = await answering(async (mode) => ({ mode }), "ask");
    const signal = new AbortController().signal;
    const write = fake.options().canUseTool?.("Bash", { command: "rm -rf build" }, { signal, toolUseID: "bash-1", requestId: "bash-request" });
    await vi.waitFor(() => expect(adapter.resolveApproval("bash-request", "decline", { feedback: "Delete dist instead" })).rejects.toThrow("Only a plan that is declined"));
    await adapter.resolveApproval("bash-request", "decline");
    await expect(write).resolves.toEqual({ behavior: "deny", message: "Tool use declined by user" });
    expect((await finish()).filter((event) => event.type === "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "bash-request", decision: "decline" }]);
  });

  it("words the feedback for a plan presented outside plan mode without asking Claude to stay in it", () => {
    expect(claudePlanFeedbackMessage("Fewer steps", false)).toMatch(/^The user wants changes to this plan.*without starting on it, then call ExitPlanMode again.*\n\nFewer steps$/s);
    expect(claudePlanFeedbackMessage("Fewer steps", false)).not.toMatch(/plan mode/);
  });

  describe("the mode Claude Code reports on its own", () => {
    /** Claude Code's init frame, sent at the start of every turn; `permissionMode` absent as older builds and other hosts send it. */
    const init = (permissionMode?: string) => ({ type: "system", subtype: "init", session_id: "s", ...(permissionMode === undefined ? {} : { permissionMode }) });
    /** Lets consume() read what was pushed. */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    /** A Claude Code whose initialize answer names `mode` as its current mode. */
    const reportsAtStart = (mode: string) => ({ query: (query: FakeQuery) => { query.initializationResult = async () => ({ claude_code_version: agentVersionContracts.claude.builtAgainst, hooks_applied: true, current_permission_mode: mode }); } });

    it("changes nothing when the init frame names the room's mode, or no mode at all", async () => {
      for (const [mode, reported] of [["ask", "default"], ["auto-edit", "acceptEdits"], ["plan", "plan"], ["ask", undefined]] as const) {
        const { adapter, fake, diagnostics, rulings, finish } = await answering(async (asked) => ({ mode: asked }), mode);
        fake.query.push(init(reported));
        await settle();
        expect(adapter.configuration()).toMatchObject({ permissionMode: mode, policy: agentPolicySummary("claude", mode) });
        expect(diagnostics).toEqual([]);
        if (mode === "ask") expect((await rulings()).canUseTool).toBe("asks the room");
        expect(modeStatuses(await finish())).toEqual([]);
      }
    });

    it("records a narrower mode the init frame names, and tells the host and the room once", async () => {
      for (const [reported, recorded] of [["plan", "plan"], ["default", "ask"]] as const) {
        const { adapter, fake, diagnostics, finish } = await answering(async (asked) => ({ mode: asked }), "auto-edit");
        fake.query.push(init(reported));
        await settle();
        expect(adapter.configuration()).toMatchObject({ permissionMode: recorded, policy: agentPolicySummary("claude", recorded) });
        // The next turn's init frame says the same, which is now the room's mode.
        fake.query.push(init(reported));
        await settle();
        expect(diagnostics).toEqual([{ level: "notice", text: `Claude Code reports ${recorded} mode, not auto-edit; the room's mode says ${recorded}.` }]);
        expect(modeStatuses(await finish())).toEqual([expect.objectContaining({ tone: "warning", text: expect.stringContaining(`reports ${recorded} mode, not auto-edit`) })]);
      }
    });

    it("asks Claude Code for the room's mode again when the init frame names a wider mode or one MultiCode does not model", async () => {
      for (const reported of ["acceptEdits", "auto", "bypassPermissions", "dontAsk", "turbo"]) {
        const { adapter, fake, diagnostics, rulings, finish } = await answering(async (asked) => ({ mode: asked }));
        fake.query.push(init(reported));
        await settle();
        expect(fake.query.permissionModes).toEqual(["default"]);
        // Claude Code accepted, so the room's mode held all along: the room is asked as before and hears nothing.
        expect(adapter.configuration().permissionMode).toBe("ask");
        expect((await rulings()).canUseTool).toBe("asks the room");
        expect(diagnostics).toEqual([{ level: "log", text: `Claude Code reports permission mode ${reported} at the start of a turn while the room's mode is ask; MultiCode asks it for ask again and refuses tool calls until it answers.` }]);
        expect(modeStatuses(await finish())).toEqual([]);
      }
    });

    it("refuses every tool call while Claude Code answers, and after it keeps the wider mode or refuses the room's, until the host sets a mode Claude Code accepts", async () => {
      let answer!: (response: { mode: PermissionMode }) => void;
      // A tool call waits for the answer within the initialization timeout, then is refused, saying MultiCode is waiting.
      const held = await answering(() => new Promise((resolve) => { answer = resolve; }), "ask", { initializationTimeoutMs: 50 });
      held.fake.query.push(init("auto"));
      await settle();
      const waiting = await held.rulings();
      expect(waiting.hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(/permission mode auto.*has asked Claude Code for ask mode and is waiting for its answer/) } });
      expect(waiting.canUseTool).toEqual({ behavior: "deny", message: expect.stringMatching(/permission mode auto.*waiting for its answer/) });
      answer({ mode: "default" });
      await settle();
      expect((await held.rulings()).canUseTool).toBe("asks the room");
      await held.finish();

      const outcomes: Array<[FakeQuery["answerPermissionMode"], RegExp]> = [
        [async () => ({ mode: "auto" }), /^Claude Code reports permission mode auto after MultiCode asked for ask\..*refuses every tool call/],
        [async () => { throw new Error("Cannot set permission mode to default"); }, /^Claude Code reports permission mode auto at the start of a turn while the room's mode is ask\..*refuses every tool call.*Asking Claude Code for ask again failed: Cannot set permission mode to default$/],
      ];
      for (const [keeps, warning] of outcomes) {
        const answers: Array<FakeQuery["answerPermissionMode"]> = [keeps, async (mode) => ({ mode })];
        const { adapter, fake, rulings, finish } = await answering(async (mode) => await answers.shift()!(mode));
        fake.query.push(init("auto"));
        await settle();
        const refused = await rulings();
        expect(refused.hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(/permission mode auto.*The host has to set the mode again/) } });
        expect(refused.canUseTool).toEqual({ behavior: "deny", message: expect.stringContaining("permission mode auto") });
        expect(adapter.configuration().permissionMode).toBe("ask");
        // A repeated report adds nothing and asks nothing.
        fake.query.push(init("auto"));
        await settle();
        expect(fake.query.permissionModes).toEqual(["default"]);
        // The host sets the mode again and Claude Code confirms it.
        await adapter.setPermissionMode("ask");
        expect((await rulings()).canUseTool).toBe("asks the room");
        expect(modeStatuses(await finish())).toEqual([expect.objectContaining({ tone: "warning", text: expect.stringMatching(warning) })]);
      }
    });

    it("lets a tool call wait for Claude Code's answer when MultiCode asks for the room's mode, rather than refuse it", async () => {
      const { fake, rulings, finish } = await answering(async (mode) => { await new Promise((resolve) => setTimeout(resolve, 30)); return { mode }; });
      fake.query.push(init("acceptEdits"));
      await settle();
      expect(await rulings()).toEqual({ hook: {}, canUseTool: "asks the room" });
      expect(modeStatuses(await finish())).toEqual([]);
    });

    it("keeps refusing when Claude Code's answer names no mode, as the SDK's does for a mode it does not know, until an init frame names the room's mode", async () => {
      const { adapter, fake, diagnostics, rulings, finish } = await answering(async () => undefined);
      fake.query.push(init("turbo"));
      await settle();
      expect(fake.query.permissionModes).toEqual(["default"]);
      expect((await rulings()).canUseTool).toEqual({ behavior: "deny", message: expect.stringMatching(/permission mode turbo.*The host has to set the mode again/) });
      expect(adapter.configuration().permissionMode).toBe("ask");
      const warning = "Claude Code reports permission mode turbo at the start of a turn while the room's mode is ask, and its answer when MultiCode asked for ask again named no mode.";
      expect(diagnostics).toContainEqual({ level: "notice", text: expect.stringContaining(warning) });
      // Still turbo at the next turn: refused, and not asked again.
      fake.query.push(init("turbo"));
      await settle();
      expect(fake.query.permissionModes).toEqual(["default"]);
      expect((await rulings()).hook).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      // Claude Code reports the room's mode: the refusal ends, and the room hears so.
      fake.query.push(init("default"));
      await settle();
      expect((await rulings()).canUseTool).toBe("asks the room");
      expect(modeStatuses(await finish())).toEqual([
        expect.objectContaining({ tone: "warning", text: expect.stringContaining(warning) }),
        expect.objectContaining({ text: "Claude Code now reports ask mode, the room's mode, at the start of a turn; MultiCode no longer refuses Claude's tool calls." }),
      ]);
    });

    it("does not hold an init frame written before a mode change against the room, but checks the next one", async () => {
      const { adapter, fake, diagnostics, finish } = await answering(async (asked) => ({ mode: asked }));
      await adapter.setPermissionMode("auto-edit");
      // Written at the start of a turn, before the change; read after its answer.
      fake.query.push(init("default"));
      await settle();
      expect(adapter.configuration().permissionMode).toBe("auto-edit");
      expect(diagnostics).toEqual([]);
      // The next turn's says the same, so Claude Code really is in default.
      fake.query.push(init("default"));
      await settle();
      expect(adapter.configuration().permissionMode).toBe("ask");
      expect(diagnostics).toEqual([{ level: "notice", text: "Claude Code reports ask mode, not auto-edit; the room's mode says ask." }]);
      expect(modeStatuses(await finish())).toHaveLength(1);
    });

    it("leaves an init frame read while a mode change is unanswered to that change's answer", async () => {
      let answer!: (response: { mode: PermissionMode }) => void;
      const { adapter, fake, diagnostics, rulings, finish } = await answering(() => new Promise((resolve) => { answer = resolve; }));
      const changing = adapter.setPermissionMode("auto-edit");
      // A frame naming neither the mode before nor the one asked for: the answer below says which is in effect.
      fake.query.push(init("plan"));
      await settle();
      answer({ mode: "acceptEdits" });
      await changing;
      expect(adapter.configuration().permissionMode).toBe("auto-edit");
      expect((await rulings()).hook).toEqual({});
      expect(diagnostics).toEqual([]);
      await finish();
    });

    it("keeps refusing tool calls when an init frame names a mode MultiCode allows after an unsafe answer", async () => {
      const { adapter, fake, rulings, finish } = await answering(async () => ({ mode: "bypassPermissions" }));
      await expect(adapter.setPermissionMode("ask")).rejects.toThrow(/bypassPermissions/);
      // plan would be recorded were the room not refusing already; only a mode change the host makes clears that.
      fake.query.push(init("plan"));
      fake.query.push(init("plan"));
      await settle();
      expect((await rulings()).canUseTool).toEqual({ behavior: "deny", message: expect.stringContaining("bypassPermissions") });
      expect(adapter.configuration().permissionMode).toBe("ask");
      expect(modeStatuses(await finish())).toHaveLength(1);
    });

    it("checks the first turn after a resume the same way", async () => {
      const { adapter, fake, diagnostics, finish } = await answering(async (asked) => ({ mode: asked }), "plan", { resumeSessionId: "00000000-0000-4000-8000-0000000000ab" });
      // Claude Code resumed the session in acceptEdits although MultiCode passed plan.
      fake.query.push(init("acceptEdits"));
      await settle();
      expect(fake.query.permissionModes).toEqual(["plan"]);
      expect(adapter.configuration().permissionMode).toBe("plan");
      expect(diagnostics).toEqual([{ level: "log", text: expect.stringContaining("reports permission mode acceptEdits at the start of a turn while the room's mode is plan; MultiCode asks it for plan again") }]);
      await finish();
    });

    it("settles the mode Claude Code's initialize answer names before start returns, before any prompt", async () => {
      // Claude Code 2.1.337 and 2.1.346 start in default whatever MultiCode passes; they accept plan once asked.
      const plan = await answering(async (asked) => ({ mode: asked }), "plan", reportsAtStart("default"));
      expect(plan.fake.query.permissionModes).toEqual(["plan"]);
      expect(plan.adapter.configuration()).toMatchObject({ permissionMode: "plan", policy: agentPolicySummary("claude", "plan") });
      expect(plan.diagnostics).toEqual([{ level: "log", text: "Claude Code reports permission mode default when MultiCode started it in plan; MultiCode asks it for plan again and refuses tool calls until it answers." }]);
      expect(modeStatuses(await plan.finish())).toEqual([]);

      // Claude Code keeps a mode MultiCode does not allow: refused before any prompt, and the warning follows agent.started.
      const unsafe = await answering(async () => ({ mode: "auto" }), "ask", reportsAtStart("auto"));
      expect((await unsafe.rulings()).canUseTool).toEqual({ behavior: "deny", message: expect.stringContaining("permission mode auto") });
      expect((await unsafe.finish()).map((event) => event.type === "agent.status" ? event.kind : event.type)).toEqual(["agent.started", "mode"]);

      // A narrower mode means Claude Code did not take the mode MultiCode passed either: an auto-edit room asks for acceptEdits.
      for (const reported of ["default", "plan"]) {
        const narrower = await answering(async (asked) => ({ mode: asked }), "auto-edit", reportsAtStart(reported));
        expect(narrower.fake.query.permissionModes).toEqual(["acceptEdits"]);
        expect(narrower.adapter.configuration()).toMatchObject({ permissionMode: "auto-edit", policy: agentPolicySummary("claude", "auto-edit") });
        expect(narrower.diagnostics).toEqual([{ level: "log", text: `Claude Code reports permission mode ${reported} when MultiCode started it in auto-edit; MultiCode asks it for auto-edit again.` }]);
        expect(modeStatuses(await narrower.finish())).toEqual([]);
      }
      // When Claude Code keeps the narrower mode or refuses, that is the room's mode, and the room is told.
      const kept = await answering(async () => ({ mode: "default" }), "auto-edit", reportsAtStart("default"));
      expect(kept.adapter.configuration().permissionMode).toBe("ask");
      expect(modeStatuses(await kept.finish())).toEqual([expect.objectContaining({ tone: "warning", text: "Claude Code kept ask mode when MultiCode asked for auto-edit; the room's mode says ask." })]);
      const refused = await answering(async () => { throw new Error("Cannot set permission mode to acceptEdits"); }, "auto-edit", reportsAtStart("plan"));
      expect(refused.adapter.configuration().permissionMode).toBe("plan");
      expect(modeStatuses(await refused.finish())).toEqual([expect.objectContaining({ tone: "warning", text: "Claude Code reports plan mode, not auto-edit; the room's mode says plan. Asking Claude Code for auto-edit failed: Cannot set permission mode to acceptEdits" })]);

      const same = await answering(async (asked) => ({ mode: asked }), "auto-edit", reportsAtStart("acceptEdits"));
      expect(same.adapter.configuration().permissionMode).toBe("auto-edit");
      expect(same.fake.query.permissionModes).toEqual([]);
      expect(same.diagnostics).toEqual([]);
      await same.finish();

      // An unmodelled mode that Claude Code's answer does not confirm stays refused.
      const unconfirmed = await answering(async () => undefined, "ask", reportsAtStart("turbo"));
      expect((await unconfirmed.rulings()).canUseTool).toEqual({ behavior: "deny", message: expect.stringContaining("permission mode turbo") });
      expect(modeStatuses(await unconfirmed.finish())).toEqual([expect.objectContaining({ tone: "warning", text: expect.stringContaining("when MultiCode started it in ask, and its answer when MultiCode asked for ask again named no mode") })]);
    });

    it("asks for a plan or auto-edit room's mode at startup when Claude Code's initialize answer names none", async () => {
      const namesNone = { query: (query: FakeQuery) => { query.initializationResult = async () => ({ claude_code_version: agentVersionContracts.claude.builtAgainst, hooks_applied: true }); } };
      for (const [mode, sdkMode] of [["plan", "plan"], ["auto-edit", "acceptEdits"]] as const) {
        const { adapter, fake, diagnostics, finish } = await answering(async (asked) => ({ mode: asked }), mode, namesNone);
        expect(fake.query.permissionModes).toEqual([sdkMode]);
        expect(adapter.configuration().permissionMode).toBe(mode);
        expect(diagnostics).toEqual([{ level: "log", text: `Claude Code's initialize answer names no permission mode; MultiCode asks it for ${mode}.` }]);
        expect(modeStatuses(await finish())).toEqual([]);
      }
      // default is where Claude Code starts; the init frame checks it at the first turn.
      const ask = await answering(async (asked) => ({ mode: asked }), "ask", namesNone);
      expect(ask.fake.query.permissionModes).toEqual([]);
      await ask.finish();
    });

    it("returns from start when Claude Code is late to answer the startup mode change, warns the room, and refuses tool calls until it answers", async () => {
      let answer!: (response: { mode: PermissionMode }) => void;
      const { fake, rulings, finish } = await answering(() => new Promise((resolve) => { answer = resolve; }), "ask", { ...reportsAtStart("auto"), initializationTimeoutMs: 50 });
      expect(fake.query.permissionModes).toEqual(["default"]);
      expect((await rulings()).canUseTool).toEqual({ behavior: "deny", message: expect.stringContaining("waiting for its answer") });
      answer({ mode: "default" });
      await settle();
      expect((await rulings()).canUseTool).toBe("asks the room");
      expect(modeStatuses(await finish())).toEqual([expect.objectContaining({ tone: "warning", text: "Claude Code did not answer MultiCode's request for ask mode in time; MultiCode refuses Claude's tool calls until it does." })]);
    });

    it("fails startup when Claude Code exits while answering the startup mode change", async () => {
      const fake = fakeQueryFactory();
      fake.query.initializationResult = async () => ({ claude_code_version: agentVersionContracts.claude.builtAgainst, hooks_applied: true, current_permission_mode: "auto" });
      fake.query.answerPermissionMode = async () => { fake.query.end(); await settle(); throw new Error("Claude Code exited"); };
      const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, onDiagnostic: () => undefined });
      const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-mode-exit-")));
      await expect(adapter.start({ cwd })).rejects.toThrow("Claude exited during startup");
      await adapter.stop();
    });
  });

  describe("when leaving plan mode for an approved plan fails or is overtaken", () => {
    type ModeAnswer = Awaited<ReturnType<FakeQuery["answerPermissionMode"]>>;
    /** Claude Code's answer to a mode change, given by the test once the adapter has asked. */
    function heldAnswer() {
      let resolve!: (answer: ModeAnswer) => void, reject!: (error: Error) => void;
      const answer = new Promise<ModeAnswer>((done, fail) => { resolve = done; reject = fail; });
      return { answer: () => answer, resolve, reject };
    }
    /** Claude's ExitPlanMode call, once the room has been asked about it (wrapped: an async function returning it would wait for it). */
    async function planAsked(setup: Awaited<ReturnType<typeof answering>>, requestId = "plan-request", signal = new AbortController().signal) {
      const plan = setup.fake.options().canUseTool?.("ExitPlanMode", { plan: "1. Add tests" }, { signal, toolUseID: `tool-${requestId}`, requestId });
      expect(await setup.asked(requestId)).toBe("asks the room");
      return { plan };
    }
    /** What `promise` settles with within a moment, or "still pending": canUseTool must never be left waiting. */
    const within = <T>(promise: Promise<T> | undefined) => Promise.race([promise, new Promise<"still pending">((resolve) => setTimeout(() => resolve("still pending"), 200))]);
    const resolutions = (events: AgentEvent[]) => events.filter((event) => event.type === "approval.resolved");

    it("refuses the plan, stays in plan mode and tells the room when Claude Code refuses to leave plan mode, and lets the room approve it again", async () => {
      let refuse = true;
      const setup = await answering(async (mode) => {
        if (refuse) { refuse = false; throw new Error("Cannot set permission mode to default"); }
        return { mode };
      }, "plan");
      const { adapter, fake, diagnostics, finish } = setup;
      const { plan } = await planAsked(setup);
      await expect(adapter.resolveApproval("plan-request", "accept", { actorName: "Ana" })).rejects.toThrow(/could not leave plan mode.*Cannot set permission mode to default/);
      // Claude hears why, and does not go ahead with the plan.
      await expect(within(plan)).resolves.toEqual({ behavior: "deny", message: expect.stringMatching(/still in plan mode/) });
      expect(fake.query.permissionModes).toEqual(["default"]);
      expect(adapter.configuration().permissionMode).toBe("plan");
      // The request is settled for good: a later answer finds nothing.
      await expect(adapter.resolveApproval("plan-request", "accept")).rejects.toThrow(/no longer pending/);
      expect(diagnostics).toEqual([{ level: "notice", text: expect.stringMatching(/could not leave plan mode.*Cannot set permission mode to default/) }]);

      // Claude presents the plan again, and this time Claude Code leaves plan mode.
      const { plan: again } = await planAsked(setup, "plan-again");
      await adapter.resolveApproval("plan-again", "accept", { actorName: "Ana" });
      await expect(within(again)).resolves.toMatchObject({ behavior: "allow" });
      expect(adapter.configuration().permissionMode).toBe("ask");

      const events = await finish();
      // No person's decision went through the first time: the room sees that request withdrawn, with why, and a warning it can act on.
      expect(resolutions(events)).toEqual([
        { type: "approval.resolved", requestId: "plan-request", decision: "cancel", withdrawn: true, reason: expect.stringMatching(/could not leave plan mode.*Cannot set permission mode to default/) },
        { type: "approval.resolved", requestId: "plan-again", decision: "accept", actorName: "Ana" },
      ]);
      expect(modeStatuses(events)).toEqual([expect.objectContaining({ tone: "warning", text: expect.stringMatching(/still in plan mode.*again/) })]);
    });

    it("refuses the plan when Claude withdraws it while Claude Code answers, keeping the mode Claude Code reports", async () => {
      for (const outcome of ["left plan mode", "refused"] as const) {
        const held = heldAnswer();
        const setup = await answering(held.answer, "plan");
        const { adapter, diagnostics, finish } = setup;
        const controller = new AbortController();
        const { plan } = await planAsked(setup, "plan-request", controller.signal);
        const resolving = adapter.resolveApproval("plan-request", "accept");
        controller.abort();
        await expect(within(plan)).resolves.toEqual({ behavior: "deny", message: "Permission request aborted" });
        if (outcome === "left plan mode") held.resolve({ mode: "default" }); else held.reject(new Error("Cannot set permission mode to default"));
        await expect(resolving).rejects.toThrow(outcome === "left plan mode" ? /^Claude withdrew the plan before it could go ahead$/ : /Claude withdrew the plan.*could not leave plan mode/);
        expect(adapter.configuration().permissionMode).toBe(outcome === "left plan mode" ? "ask" : "plan");
        expect(diagnostics).toEqual([]);
        const events = await finish();
        expect(resolutions(events)).toEqual([{ type: "approval.resolved", requestId: "plan-request", decision: "cancel", withdrawn: true, reason: "Claude withdrew the request" }]);
        // A mode change that went through still reaches the room, whose config follows it.
        expect(modeStatuses(events)).toEqual(outcome === "left plan mode" ? [expect.objectContaining({ text: expect.stringMatching(/withdrew its plan.*now in ask mode/) })] : []);
      }
    });

    it("names the mode the host set meanwhile when Claude Code then refuses to leave plan mode", async () => {
      const held = heldAnswer();
      const setup = await answering(async (mode) => mode === "default" ? held.answer() : { mode }, "plan");
      const { adapter, diagnostics, finish } = setup;
      const { plan } = await planAsked(setup);
      const resolving = adapter.resolveApproval("plan-request", "accept", { actorName: "Ana" });
      await adapter.setPermissionMode("auto-edit");
      held.reject(new Error("Cannot set permission mode to default"));
      await expect(resolving).rejects.toThrow(/could not leave plan mode/);
      // The plan still does not go ahead, and nothing claims Claude is in plan mode.
      const answer = await within(plan);
      expect(answer).toEqual({ behavior: "deny", message: expect.stringMatching(/auto-edit mode.*do not start on it/) });
      expect(JSON.stringify(answer)).not.toMatch(/still in plan mode/);
      expect(adapter.configuration().permissionMode).toBe("auto-edit");
      expect(diagnostics).toEqual([{ level: "notice", text: expect.stringMatching(/could not leave plan mode.*in auto-edit mode, which the host set meanwhile/) }]);
      const events = await finish();
      expect(modeStatuses(events)).toEqual([expect.objectContaining({ tone: "warning", text: expect.not.stringMatching(/still in plan mode/) })]);
      expect(resolutions(events)).toEqual([expect.objectContaining({ requestId: "plan-request", decision: "cancel", withdrawn: true })]);
    });

    it("refuses the plan when the turn is interrupted while Claude Code answers", async () => {
      const held = heldAnswer();
      const setup = await answering(held.answer, "plan");
      const { adapter, finish } = setup;
      await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000201", text: "Plan it" });
      const { plan } = await planAsked(setup);
      const resolving = adapter.resolveApproval("plan-request", "accept");
      await adapter.interrupt();
      await expect(within(plan)).resolves.toEqual({ behavior: "deny", message: "Turn interrupted" });
      held.resolve({ mode: "default" });
      await expect(resolving).rejects.toThrow(/withdrew the plan/);
      expect(adapter.configuration().permissionMode).toBe("ask");
      const events = await finish();
      expect(resolutions(events)).toEqual([{ type: "approval.resolved", requestId: "plan-request", decision: "cancel", withdrawn: true, reason: "Turn interrupted" }]);
    });

    it("refuses the plan when Claude exits or the adapter stops while Claude Code answers", async () => {
      for (const [ending, reason] of [["exit", "Claude process exited"], ["stop", "Claude adapter stopped"]] as const) {
        const held = heldAnswer();
        const setup = await answering(held.answer, "plan");
        const { adapter, fake, events, finish } = setup;
        const { plan } = await planAsked(setup);
        const resolving = adapter.resolveApproval("plan-request", "accept");
        if (ending === "exit") fake.query.end(); else await adapter.stop();
        await expect(within(plan)).resolves.toEqual({ behavior: "deny", message: reason });
        // The SDK rejects control requests still waiting when its query closes.
        held.reject(new Error("Query closed before response received"));
        await expect(resolving).rejects.toThrow(/withdrew the plan.*Query closed/);
        await finish();
        expect(resolutions(events)).toEqual([{ type: "approval.resolved", requestId: "plan-request", decision: "cancel", withdrawn: true, reason }]);
      }
    });

    it("takes the first answer only: a second one while Claude Code answers finds the request no longer pending", async () => {
      for (const outcome of ["left plan mode", "refused"] as const) {
        const held = heldAnswer();
        const setup = await answering(held.answer, "plan");
        const { adapter, fake, finish } = setup;
        const { plan } = await planAsked(setup);
        const first = adapter.resolveApproval("plan-request", "accept", { actorName: "Ana" });
        await expect(adapter.resolveApproval("plan-request", "accept", { actorName: "Ben" })).rejects.toThrow(/no longer pending/);
        await expect(adapter.resolveApproval("plan-request", "cancel", { actorName: "Ben" })).rejects.toThrow(/no longer pending/);
        if (outcome === "left plan mode") {
          held.resolve({ mode: "default" });
          await expect(first).resolves.toBeUndefined();
          await expect(within(plan)).resolves.toMatchObject({ behavior: "allow" });
        } else {
          held.reject(new Error("Cannot set permission mode to default"));
          await expect(first).rejects.toThrow(/could not leave plan mode/);
          await expect(within(plan)).resolves.toMatchObject({ behavior: "deny" });
        }
        expect(fake.query.permissionModes).toEqual(["default"]);
        expect(fake.query.interrupts).toBe(0);
        const events = await finish();
        expect(resolutions(events)).toEqual([outcome === "left plan mode"
          ? { type: "approval.resolved", requestId: "plan-request", decision: "accept", actorName: "Ana" }
          : expect.objectContaining({ requestId: "plan-request", decision: "cancel", withdrawn: true })]);
      }
    });
  });
});

describe("Claude in-loop steering (inject mode)", () => {
  afterEach(() => { vi.useRealTimers(); });

  const steerId = "00000000-0000-4000-8000-0000000005e1";
  const capableInit = (overrides: Record<string, unknown> = {}) => ({ type: "system", subtype: "init", session_id: "s", claude_code_version: "2.1.345", capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"], ...overrides });
  const lifecycle = (state: string, uuid = steerId) => ({ type: "command_lifecycle", command_uuid: uuid, state, uuid: "00000000-0000-4000-8000-00000000ffff", session_id: "s" });
  const result = (overrides: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, session_id: "s", ...overrides });
  const reply = (id: string, text: string) => ({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
  const flush = async () => { for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve)); };

  async function injecting(query: FakeQuery = new ReceiptQuery(), options: { steering?: "inject" | "interrupt"; init?: Record<string, unknown> } = { steering: "inject" }) {
    const fake = fakeQueryFactory(query);
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, onDiagnostic: (entry) => { diagnostics.push(entry); }, ...(options.steering ? { steering: options.steering } : {}) });
    await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-inject-")) });
    const events: AgentEvent[] = [];
    void (async () => { for await (const event of adapter.events()) events.push(event); })();
    const prompts = fake.prompts();
    const { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000501", text: "Run the tests" });
    await prompts.next();
    query.push(options.init ?? capableInit());
    await flush();
    const completions = () => events.filter((event) => event.type === "turn.completed");
    return { fake, query, adapter, events, prompts, turnId, diagnostics, completions };
  }

  it("stops what Claude left running between turns, and the replies about it that no prompt asked for", async () => {
    const { query, adapter } = await injecting();
    const tasks = (...ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", session_id: "s", tasks: ids.map((task_id) => ({ task_id, task_type: "local_bash", description: "" })) });
    query.push(tasks("b1", "b2"));
    await flush();
    // The turn is what `interrupt` stops.
    expect(adapter.stopBackground()).toBe(false);
    query.push(result());
    query.push(tasks("b2", "b3"));
    // A background subagent's messages are part of its task, not a run.
    query.push({ ...reply("m1", "Looking"), parent_tool_use_id: "toolu_1" });
    await flush();
    expect(adapter.stopBackground()).toBe(true);
    expect(query.stoppedTasks).toEqual(["b2", "b3"]);
    expect(query.interrupts).toBe(0);
    expect(adapter.stopBackground()).toBe(false);

    query.push(capableInit());
    await flush();
    expect(adapter.stopBackground()).toBe(true);
    query.push(reply("m2", "The build finished."));
    await flush();
    // Stopped once, not again for each message until it ends.
    expect(adapter.stopBackground()).toBe(false);
    expect(query.interrupts).toBe(1);
    query.push(result({ subtype: "error_during_execution" }));
    query.push(reply("m3", "Another one."));
    await flush();
    expect(adapter.stopBackground()).toBe(true);
    expect(query.interrupts).toBe(2);
    await adapter.stop();
  });

  describe("a prompt sent while Claude replies about a finished background command", () => {
    const promptId = "00000000-0000-4000-8000-000000000501";
    const background = { origin: { kind: "task-notification", producer: "session-task" } };

    it("gets its own answer in its own turn, not the background reply's end", async () => {
      const { query, adapter, events, turnId, completions } = await injecting();
      query.push(lifecycle("queued", promptId));
      query.push(reply("m1", "The build finished."));
      query.push(result(background));
      await flush();
      expect(completions()).toEqual([]);
      query.push(lifecycle("started", promptId));
      query.push(reply("m2", "Here is your answer."));
      query.push(result({ origin: { kind: "human" } }));
      await flush();
      expect(completions()).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
      expect(events.filter((event) => event.type === "agent.message.completed")).toEqual([expect.objectContaining({ turnId, text: "The build finished." }), expect.objectContaining({ turnId, text: "Here is your answer." })]);
      await adapter.stop();
    });

    it("ends when the run that answers it says a background command started it", async () => {
      const { query, adapter, completions } = await injecting();
      query.push(lifecycle("started", promptId));
      query.push(result(background));
      await flush();
      expect(completions()).toHaveLength(1);
      await adapter.stop();
    });

    it("gives way to steering sent while it waits, once it starts", async () => {
      const { query, adapter, turnId, completions, prompts } = await injecting(new ReceiptQuery(), { steering: "interrupt" });
      query.push(lifecycle("queued", promptId));
      await adapter.steer({ promptId: "00000000-0000-4000-8000-000000000503", text: "Do this instead" });
      expect(query.interrupts).toBe(1);
      query.push(result({ ...background, subtype: "error_during_execution" }));
      await flush();
      expect(query.interrupts).toBe(1);
      query.push(lifecycle("started", promptId));
      await flush();
      expect(query.interrupts).toBe(2);
      query.push(result({ subtype: "error_during_execution" }));
      await flush();
      const resent = (await prompts.next()).value;
      expect(JSON.stringify(resent)).toContain("Do this instead");
      expect(completions()).toEqual([]);
      query.push(lifecycle("started", resent.uuid));
      query.push(result());
      await flush();
      expect(query.interrupts).toBe(2);
      expect(completions()).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
      await adapter.stop();
    });

    it("doesn't end the turn when the background reply runs before resent steering", async () => {
      const { query, adapter, events, turnId, completions, prompts } = await injecting(new ReceiptQuery(), { steering: "interrupt" });
      query.push(lifecycle("started", promptId));
      await adapter.steer({ promptId: "00000000-0000-4000-8000-000000000503", text: "Do this instead" });
      query.push(result({ subtype: "error_during_execution" }));
      await flush();
      query.push(reply("m1", "The build finished."));
      query.push(result(background));
      await flush();
      expect(completions()).toEqual([]);
      query.push(lifecycle("started", (await prompts.next()).value.uuid));
      query.push(reply("m2", "Done instead."));
      query.push(result());
      await flush();
      expect(completions()).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
      expect(events.filter((event) => event.type === "agent.message.completed").at(-1)).toMatchObject({ turnId, text: "Done instead." });
      await adapter.stop();
    });

    it.each([["cancelled in the queue", new CancellingQuery()], ["stopped as it starts", new ReceiptQuery()]] as const)("never runs once the room stops it: %s", async (_label, waiting) => {
      const { query, adapter, events, turnId, completions } = await injecting(waiting);
      query.push(lifecycle("queued", promptId));
      waiting.stillQueued = [promptId];
      await adapter.interrupt();
      query.push(result({ ...background, subtype: "error_during_execution" }));
      await flush();
      expect(completions()).toEqual([expect.objectContaining({ turnId, status: "interrupted" })]);
      if (waiting instanceof CancellingQuery) expect(waiting.cancelled).toEqual([promptId]);
      else {
        query.push(lifecycle("started", promptId));
        query.push(reply("m2", "Should never show"));
        query.push(result());
        await flush();
        expect(waiting.interrupts).toBe(2);
      }
      // The next prompt is unaffected.
      const next = "00000000-0000-4000-8000-000000000502";
      const { turnId: second } = await adapter.sendPrompt({ promptId: next, text: "Next" });
      query.push(lifecycle("started", next));
      query.push(reply("m3", "Next answer"));
      query.push(result());
      await flush();
      expect(completions().at(-1)).toMatchObject({ turnId: second, status: "completed" });
      expect(completions()).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain("Should never show");
      await adapter.stop();
    });
  });

  it("records the Claude Code version and capabilities from system/init", () => {
    const state = createClaudeNormalizationState();
    normalizeClaudeMessage(capableInit(), state);
    expect(state).toMatchObject({ claudeCodeVersion: "2.1.345", capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"] });
  });

  it("gates on a version the contract supports", () => {
    expect(compareVersions(claudeInjectSteeringSince, agentVersionContracts.claude.minimum)).toBeGreaterThanOrEqual(0);
  });

  it("queues the steer with priority 'next', never interrupts, keeps approvals pending, and completes once when it folds", async () => {
    const { fake, query, adapter, events, prompts, turnId, completions } = await injecting();
    expect(fake.options().extraArgs).toEqual({ "replay-user-messages": null });
    const canUseTool = fake.options().canUseTool!;
    const approval = canUseTool("Write", { file_path: "notes.txt" }, { signal: new AbortController().signal, toolUseID: "tool-1", requestId: "approval-1" });
    await vi.waitFor(() => expect(events.some((event) => event.type === "approval.requested")).toBe(true));

    await expect(adapter.steer({ promptId: steerId, text: "Also lint" })).resolves.toEqual({ turnId });
    const steer = await prompts.next();
    expect(steer.value).toMatchObject({ type: "user", message: { role: "user", content: "Also lint" }, priority: "next", origin: { kind: "human" }, client_composed: true, uuid: steerId, parent_tool_use_id: null });
    expect(query.interrupts).toBe(0);
    // Unlike interrupt-and-resend, the open approval is not withdrawn.
    expect(events.filter((event) => event.type === "approval.resolved")).toEqual([]);
    await adapter.resolveApproval("approval-1", "accept");
    await expect(approval).resolves.toMatchObject({ behavior: "allow" });

    query.push(lifecycle("queued"));
    query.push(lifecycle("started"));
    query.push({ type: "user", message: { role: "user", content: "Also lint" }, uuid: steerId, isReplay: true, session_id: "s", parent_tool_use_id: null });
    query.push(reply("m1", "Tests pass; lint is clean."));
    query.push(lifecycle("completed"));
    query.push(result());
    await flush();
    expect(completions()).toEqual([{ type: "turn.completed", threadId: expect.any(String), turnId, status: "completed" }]);
    expect(events.find((event) => event.type === "agent.message.completed")).toMatchObject({ turnId, text: "Tests pass; lint is clean." });
    await adapter.stop();
  });

  it("continues the turn across two results with one completion when the steer runs after the result", async () => {
    const { query, adapter, events, turnId, completions } = await injecting();
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    query.push(lifecycle("queued"));
    query.push(reply("m1", "Tests pass."));
    query.push(result());
    await flush();
    expect(completions()).toEqual([]);
    query.push(lifecycle("started"));
    query.push(reply("m2", "Lint is clean."));
    query.push(result());
    query.push(lifecycle("completed"));
    await flush();
    expect(completions()).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
    expect(events.filter((event) => event.type === "agent.message.completed").map((event) => event.type === "agent.message.completed" && event.turnId)).toEqual([turnId, turnId]);
    // The turn is over: a new prompt starts a new one.
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000502", text: "Next" })).resolves.toEqual({ turnId: expect.any(String) });
    await adapter.stop();
  });

  it("releases a held completion after the safety timeout, and drops a steer that starts later", async () => {
    const { query, adapter, events, turnId, diagnostics, completions } = await injecting();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    query.push(lifecycle("queued"));
    query.push(result());
    await flush();
    expect(completions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(completions()).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
    expect(diagnostics).toEqual([expect.objectContaining({ level: "notice", text: expect.stringMatching(/had not started/) })]);

    query.push(lifecycle("started"));
    query.push(reply("late", "Late run"));
    query.push(result());
    await flush();
    expect(query.interrupts).toBe(1);
    expect(completions()).toHaveLength(1);
    expect(events.some((event) => event.type === "agent.message.completed" && event.text === "Late run")).toBe(false);
    await adapter.stop();
  });

  it("interrupts a queued steer again when it starts without a cancel API, and reports one interrupted completion", async () => {
    const query = new ReceiptQuery();
    const { fake, adapter, events, turnId, completions } = await injecting(query);
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    query.push(lifecycle("queued"));
    await flush();
    query.stillQueued = [steerId];
    await adapter.interrupt();
    expect(query.interrupts).toBe(1);
    query.push(result({ subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"] }));
    await flush();
    expect(completions()).toEqual([]);
    // Claude Code starts the surviving steer at once; the adapter stops it again.
    query.push(lifecycle("started"));
    await flush();
    expect(query.interrupts).toBe(2);
    // The cancelled steer's run may not use tools before the interrupt lands.
    const zombieTool = fake.options().canUseTool!("Write", { file_path: "zombie.txt" }, { signal: new AbortController().signal, toolUseID: "tool-z", requestId: "approval-z" });
    await expect(zombieTool).resolves.toMatchObject({ behavior: "deny" });
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
    query.push(reply("zombie", "Should not show"));
    query.push(result({ subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }));
    await flush();
    expect(completions()).toEqual([expect.objectContaining({ turnId, status: "interrupted" })]);
    expect(events.filter((event) => event.type === "agent.message.completed" || event.type === "agent.error")).toEqual([]);
    await adapter.stop();
  });

  it("cancels a queued steer through the SDK's cancel API instead of interrupting twice", async () => {
    const query = new CancellingQuery();
    const { adapter, turnId, completions } = await injecting(query);
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    query.push(lifecycle("queued"));
    await flush();
    query.stillQueued = [steerId];
    await adapter.interrupt();
    expect(query.cancelled).toEqual([steerId]);
    query.push(result({ subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }));
    await flush();
    expect(completions()).toEqual([expect.objectContaining({ turnId, status: "interrupted" })]);
    expect(query.interrupts).toBe(1);
    await adapter.stop();
  });

  it("falls back to the re-interrupt when the cancel loses the race with Claude Code's queue", async () => {
    const query = new CancellingQuery();
    query.cancelResult = false;
    const { adapter, completions } = await injecting(query);
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    query.stillQueued = [steerId];
    await adapter.interrupt();
    query.push(result({ subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }));
    query.push(lifecycle("started"));
    query.push(result({ subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }));
    await flush();
    expect(query.interrupts).toBe(2);
    expect(completions()).toEqual([expect.objectContaining({ status: "interrupted" })]);
    await adapter.stop();
  });

  it.each([
    ["the default mode", { }],
    ["a Claude Code without interrupt receipts", { steering: "inject" as const, init: capableInit({ capabilities: ["msg_lifecycle_v1"] }) }],
    ["a Claude Code without the command lifecycle", { steering: "inject" as const, init: capableInit({ capabilities: ["interrupt_receipt_v1"] }) }],
    ["a Claude Code older than the validated floor", { steering: "inject" as const, init: capableInit({ claude_code_version: "2.1.238" }) }],
  ])("interrupts and resends for %s", async (_name, options) => {
    const { query, adapter, prompts, turnId, completions } = await injecting(new ReceiptQuery(), options);
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    expect(query.interrupts).toBe(1);
    await adapter.steer({ promptId: "00000000-0000-4000-8000-0000000000aa", text: "Like this", images: [{ mediaType: "image/gif", data: "R0lGODlhAQABAAAAACw=" }] });
    query.push(result({ subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }));
    const resent = await prompts.next();
    expect(resent.value).toMatchObject({ message: { content: [{ type: "text", text: "Also lint\n\nLike this" }, { type: "image", source: { media_type: "image/gif" } }] }, origin: { kind: "human" }, client_composed: true });
    expect(resent.value).not.toHaveProperty("priority");
    query.push(result());
    await flush();
    expect(completions()).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
    await adapter.stop();
  });

  it("turns injection off when Claude Code does not acknowledge a steer", async () => {
    const { query, adapter, prompts, diagnostics } = await injecting();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await adapter.steer({ promptId: steerId, text: "Also lint" });
    await prompts.next();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(diagnostics).toEqual([expect.objectContaining({ level: "notice", text: expect.stringMatching(/did not acknowledge/) })]);
    // Not resent: it is already queued. The next steer takes the interrupt path.
    await adapter.steer({ promptId: "00000000-0000-4000-8000-0000000005e2", text: "And format" });
    expect(query.interrupts).toBe(1);
    await adapter.stop();
  });
});

describe("claudeCodeExecutable", () => {
  const npm = "C:\\Users\\Ada\\AppData\\Roaming\\npm";
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const environment = { Path: `${npm};C:\\Program Files\\nodejs` };
  const files = (...names: string[]) => (candidate: string) => names.includes(candidate);

  it("passes the configured executable through outside Windows", () => {
    expect(claudeCodeExecutable("claude", { PATH: "/usr/bin" }, "linux", { exists: () => true })).toBe("claude");
  });

  it("gives the Agent SDK, which cannot run a batch file, the .exe or npm shim's script on Windows", () => {
    expect(claudeCodeExecutable("claude", environment, "win32", { exists: files(`${npm}\\claude.exe`) })).toBe(`${npm}\\claude.exe`);
    const script = `${npm}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    const shim = "@\"%~dp0\\node.exe\" \"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n";
    expect(claudeCodeExecutable("claude", environment, "win32", { exists: files(`${npm}\\claude.cmd`, script, node), readText: () => shim })).toBe(script);
    const native = `${npm}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    expect(claudeCodeExecutable("claude", environment, "win32", { exists: files(`${npm}\\claude.cmd`, native), readText: () => "@\"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\" %*\r\n" })).toBe(native);
    // Not found, or a batch file it cannot see through: as configured, so the SDK reports it.
    expect(claudeCodeExecutable("claude", environment, "win32", { exists: () => false })).toBe("claude");
    expect(claudeCodeExecutable("claude", environment, "win32", { exists: files(`${npm}\\claude.cmd`), readText: () => "@call other.bat %*" })).toBe("claude");
  });
});

describe("Claude adapter security and factory", () => {
  it("refuses MultiCode's data and host-control paths through the policy passed by the factory", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "multicode-claude-policy-"));
    const cwd = path.join(base, "workspace");
    const dataDirectory = path.join(base, "data");
    const storage = path.join(base, "storage");
    await mkdir(cwd); await mkdir(path.join(dataDirectory, "sessions"), { recursive: true }); await mkdir(storage);
    await symlink(dataDirectory, path.join(cwd, "data"));
    await symlink(storage, path.join(cwd, "storage"));
    const fake = fakeQueryFactory();
    const adapter = createAgentAdapter({ provider: "claude", policy: { dataDirectory, hostControlPaths: [storage], home: base }, claude: { queryFactory: fake.factory } });
    const { threadId } = await adapter.start({ cwd });
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const signal = new AbortController().signal;
    const hook = { session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse" as const, tool_use_id: "tool-1" };
    await expect(guard?.({ ...hook, tool_name: "Read", tool_input: { file_path: "data/sessions/room-state.json" } }, "tool-1", { signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(/data directory/) } });
    await expect(guard?.({ ...hook, tool_name: "Glob", tool_input: { path: "storage" } }, "tool-1", { signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(guard?.({ ...hook, tool_name: "Read", tool_input: { file_path: "~/data/x" } }, "tool-1", { signal })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(guard?.({ ...hook, tool_name: "Read", tool_input: { file_path: "src/a.ts" } }, "tool-1", { signal })).resolves.toEqual({});
    const denied = fake.options().canUseTool?.("Read", { file_path: "data/sessions/room-state.json" }, { signal, toolUseID: "read-1", requestId: "read-request" });
    await expect(denied).resolves.toMatchObject({ behavior: "deny" });
    await adapter.stop();
  });

  it("lets plan mode write the conversation's own plan file, in the home folder Claude Code uses", async () => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-home-")));
    const other = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-other-home-")));
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-plan-")));
    // Claude Code takes its home from USERPROFILE on Windows, whatever HOME says, and from HOME elsewhere.
    const environment = process.platform === "win32" ? { USERPROFILE: home, HOME: other } : { USERPROFILE: other, HOME: home };
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ permissionMode: "plan", queryFactory: fake.factory, environment });
    const { threadId } = await adapter.start({ cwd });
    const sessions = await claudeProjectDirectory(cwd, environment);
    expect(path.relative(home, sessions).split(path.sep).slice(0, 2)).toEqual([".claude", "projects"]);
    await mkdir(sessions, { recursive: true });
    await writeFile(path.join(sessions, `${threadId}.jsonl`), `${JSON.stringify({ type: "user", sessionId: threadId, slug: "calm-yawning-bonbon" })}\n`);
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const write = (folder: string, name: string) => guard?.({ session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse", tool_use_id: "tool-1", tool_name: "Write", tool_input: { file_path: path.join(folder, ".claude", "plans", name), content: "# Plan" } }, "tool-1", { signal: new AbortController().signal });
    const refused = { hookSpecificOutput: { permissionDecision: "deny" } };
    expect(await write(home, "calm-yawning-bonbon.md")).toEqual({});
    expect(await write(home, "another-plan.md")).toMatchObject(refused);
    expect(await write(other, "calm-yawning-bonbon.md")).toMatchObject(refused);
    await adapter.stop();
  });

  it("runs only the project commands the host allows, expanded by MultiCode and sent as written", async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-commands-")));
    await mkdir(path.join(cwd, ".claude", "commands"), { recursive: true });
    await mkdir(path.join(cwd, ".claude", "skills", "release"), { recursive: true });
    await writeFile(path.join(cwd, ".claude", "commands", "review.md"), "---\ndescription: Review a file\nargument-hint: <file>\nallowed-tools: Bash(rm:*), Edit\nmodel: claude-haiku-4-5\n---\nReview $ARGUMENTS carefully. Also read @$0.\n");
    await writeFile(path.join(cwd, ".claude", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: Cut a release\n---\nRun the release script in ${CLAUDE_SKILL_DIR}.\n!`git status`\n");
    await writeFile(path.join(cwd, ".claude", "commands", "secret.md"), "Not allowed.\n");
    const projectCommands = await readProjectCommands(["review", "release"], cwd);
    const fake = fakeQueryFactory();
    const adapter = createAgentAdapter({ provider: "claude", claude: { queryFactory: fake.factory, projectCommands } });
    await adapter.start({ cwd });
    // The room sees the names, descriptions and hints, not the files' text.
    expect(adapter.configuration().projectCommands).toEqual([{ name: "review", description: "Review a file", argumentHint: "<file>" }, { name: "release", description: "Cut a release" }]);
    expect(JSON.stringify(adapter.configuration())).not.toContain("carefully");
    // Claude Code loads no project settings, so the command's own allow rules and model never apply.
    expect(fake.options().settingSources).toEqual([]);
    expect(fake.options().allowedTools).toBeUndefined();
    const prompts = fake.prompts();
    const events = adapter.events()[Symbol.asyncIterator]();
    const finish = async (turnId: string) => {
      fake.query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
      for (let event = await events.next(); !(event.value?.type === "turn.completed" && event.value.turnId === turnId); event = await events.next()) if (event.done) throw new Error("events ended");
    };

    // The host expands it first (so mentions are attached under the file policy); expanding again changes nothing.
    const expanded = adapter.expandCommand?.("/review src/a.ts") ?? "";
    expect(expanded).toBe([
      "MultiCode ran the project's /review command for this prompt, with arguments: src/a.ts",
      "Its instructions, from .claude/commands/review.md in the workspace:",
      "",
      "Review src/a.ts carefully. Also read @src/a.ts.",
    ].join("\n"));
    expect(adapter.expandCommand?.(expanded)).toBe(expanded);
    let { turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000301", text: expanded });
    let prompt = await prompts.next();
    expect(prompt.value).toMatchObject({ message: { role: "user", content: expanded }, origin: { kind: "human" }, client_composed: true });
    expect(fake.query.modelChanges).toEqual([]);
    await finish(turnId);

    // Typed straight to the adapter (the host's --prompt), it is expanded there. An @ in the arguments stays text Claude
    // Code doesn't read: the prompt still goes with client_composed.
    ({ turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000302", text: "/review @~/.ssh/id_ed25519" }));
    prompt = await prompts.next();
    expect(prompt.value?.client_composed).toBe(true);
    expect(prompt.value?.message.content).toContain("Review @~/.ssh/id_ed25519 carefully.");
    await finish(turnId);

    // A skill: its folder is named, and its shell lines are left for Claude to run with its shell tool, which asks.
    ({ turnId } = await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000303", text: "/release" }));
    prompt = await prompts.next();
    const skill = String(prompt.value?.message.content);
    expect(skill).toContain(`Run the release script in ${path.join(cwd, ".claude", "skills", "release")}.`);
    expect(skill).toMatch(/MultiCode doesn't run them on its own: run each one with your shell tool, which asks the room/);
    expect(prompt.value?.client_composed).toBe(true);

    // A steer can run one too; a command the host didn't allow is refused, naming the ones it did.
    await adapter.steer({ promptId: "steer-1", text: "/review b.ts" });
    expect(fake.query.interrupts).toBe(1);
    await expect(adapter.steer({ promptId: "steer-2", text: "/secret" })).rejects.toThrow("/secret isn't a command this room can run. The host lets it run /review, /release, and /compact.");
    fake.query.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"], session_id: "s" });
    prompt = await prompts.next();
    expect(prompt.value).toMatchObject({ message: { content: expect.stringContaining("Review b.ts carefully.") }, client_composed: true });
    await finish(turnId);
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000304", text: "/secret" })).rejects.toThrow(/\/secret isn't a command this room can run/);
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000305", text: "/model claude-haiku-4-5" })).rejects.toThrow(/\/model isn't a command/);
    await adapter.stop();
  });

  it("refuses a project command whose text names files with @ when Claude Code would read them itself", async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-commands-old-")));
    await mkdir(path.join(cwd, ".claude", "commands"), { recursive: true });
    await writeFile(path.join(cwd, ".claude", "commands", "review.md"), "Review @$0.\n");
    await writeFile(path.join(cwd, ".claude", "commands", "plain.md"), "Say hello to $ARGUMENTS.\n");
    const query = new FakeQuery();
    query.initializationResult = async () => ({ claude_code_version: "2.1.239", hooks_applied: true });
    const fake = fakeQueryFactory(query);
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, projectCommands: await readProjectCommands(["review", "plain"], cwd), onDiagnostic: () => undefined });
    await adapter.start({ cwd });
    await expect(adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000306", text: "/review ~/.ssh/id_ed25519" })).rejects.toThrow(/may read files named with @/);
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000307", text: "/plain Ada" });
    const prompt = await fake.prompts().next();
    expect(prompt.value?.message.content).toMatch(/^MultiCode ran the project's \/plain command[\s\S]*Say hello to Ada\.$/);
    await adapter.stop();
  });

  it("uses only the MCP servers the host shares, names them to the room, and asks the room before each call", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "multicode-claude-mcp-"));
    const plain = fakeQueryFactory();
    const none = createAgentAdapter({ provider: "claude", claude: { queryFactory: plain.factory } });
    await none.start({ cwd });
    expect(plain.options()).toMatchObject({ strictMcpConfig: true });
    expect(plain.options().mcpServers).toBeUndefined();
    expect(none.configuration().mcpServers).toBeUndefined();
    await none.stop();

    const fake = fakeQueryFactory();
    const docs = { command: "docs-mcp", args: ["--stdio"], env: { TOKEN: "tok-9f2e" } };
    const adapter = createAgentAdapter({ provider: "claude", claude: { queryFactory: fake.factory, mcpServers: { docs } } });
    const { threadId } = await adapter.start({ cwd });
    expect(fake.options()).toMatchObject({ strictMcpConfig: true, mcpServers: { docs } });
    expect(adapter.configuration().mcpServers).toEqual(["docs"]);
    expect(JSON.stringify(adapter.configuration())).not.toContain("tok-9f2e");
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const signal = new AbortController().signal;
    const hook = { session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse" as const, tool_use_id: "tool-1" };
    await expect(guard?.({ ...hook, tool_name: "mcp__docs__search", tool_input: { q: "x" } }, "tool-1", { signal }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/MCP server docs/) } });
    await expect(guard?.({ ...hook, tool_name: "ReadMcpResourceTool", tool_input: { server: "docs", uri: "docs://a" } }, "tool-1", { signal }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/resources/) } });
    await adapter.stop();

    // Claude Code that says it didn't take them: the host is told, and the room isn't told it has them.
    const unapplied = new FakeQuery();
    unapplied.initializationResult = async () => ({ claude_code_version: "2.1.350", hooks_applied: true, mcp_servers_applied: false });
    const diagnostics: AgentDiagnostic[] = [];
    const without = new ClaudeAgentAdapter({ queryFactory: fakeQueryFactory(unapplied).factory, mcpServers: { docs }, onDiagnostic: (entry) => { diagnostics.push(entry); } });
    await without.start({ cwd });
    expect(without.configuration().mcpServers).toBeUndefined();
    expect(diagnostics).toContainEqual({ level: "notice", text: expect.stringMatching(/didn't take the shared MCP servers/) });
    await without.stop();

    // With the project's settings, its .mcp.json applies as before.
    const project = fakeQueryFactory();
    const withProject = createAgentAdapter({ provider: "claude", claude: { queryFactory: project.factory, loadProjectSettings: true } });
    await withProject.start({ cwd });
    expect(project.options().strictMcpConfig).toBeUndefined();
    await withProject.stop();
  });

  it("converts SDK models and validates providers through the factory", () => {
    expect(claudeModels([{ value: "claude-test", displayName: "Claude Test", description: "Fixture", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsAdaptiveThinking: false, supportsFastMode: false }])).toMatchObject([
      { model: "claude-test", isDefault: true, defaultReasoningEffort: "high" },
    ]);
    expect(createAgentAdapter({ provider: "codex" }).configuration().provider).toBe("codex");
    expect(createAgentAdapter({ provider: "claude" }).configuration().provider).toBe("claude");
    expect(() => createAgentAdapter({ provider: "unknown" as "claude" })).toThrow(/Unsupported/);
    expect(createAgentAdapter({ provider: "claude", permissionMode: "plan", claude: { permissionMode: "auto-edit" } }).configuration().permissionMode).toBe("plan");
    expect(createAgentAdapter({ provider: "claude", claude: { permissionMode: "auto-edit" } }).configuration().permissionMode).toBe("auto-edit");
    expect(createAgentAdapter({ provider: "codex", permissionMode: "ask" }).configuration().permissionMode).toBe("ask");
    expect(() => createAgentAdapter({ provider: "claude", permissionMode: "sandboxed" })).toThrow("Claude has no sandboxed mode");
  });
});

describe("Claude agent policy enforcement", () => {
  type Expected = { decision: "deny" } | { decision: "ask"; rule: string } | { decision: "none" };
  const cases: Array<{ tool: string; input: Record<string, unknown>; expected: Expected }> = [
    { tool: "Write", input: { file_path: ".git/config", content: "x" }, expected: { decision: "ask", rule: "protected-write" } },
    { tool: "Edit", input: { file_path: ".vscode/settings.json", old_string: "{", new_string: "{ }" }, expected: { decision: "ask", rule: "protected-write" } },
    { tool: "NotebookEdit", input: { notebook_path: ".claude/notes.ipynb", new_source: "" }, expected: { decision: "ask", rule: "protected-write" } },
    // A tool MultiCode does not know that takes a path counts as a write.
    { tool: "mcp__files__save", input: { path: ".github/workflows/ci.yml" }, expected: { decision: "ask", rule: "protected-write" } },
    { tool: "Read", input: { file_path: ".env" }, expected: { decision: "ask", rule: "sensitive-read" } },
    { tool: "Read", input: { file_path: ".git/config" }, expected: { decision: "ask", rule: "sensitive-read" } },
    { tool: "Read", input: { file_path: ".env.example" }, expected: { decision: "none" } },
    { tool: "Read", input: { file_path: "src/a.ts" }, expected: { decision: "none" } },
    { tool: "Read", input: { file_path: "../x" }, expected: { decision: "deny" } },
    { tool: "Glob", input: { pattern: "**/.env" }, expected: { decision: "none" } },
    { tool: "Grep", input: { pattern: "key", glob: "*" }, expected: { decision: "none" } },
    { tool: "Grep", input: { pattern: "key", glob: "*.pem" }, expected: { decision: "ask", rule: "sensitive-read" } },
    { tool: "Grep", input: { pattern: "key", glob: ".env" }, expected: { decision: "ask", rule: "sensitive-read" } },
    { tool: "Grep", input: { pattern: "key", path: ".env" }, expected: { decision: "ask", rule: "sensitive-read" } },
    { tool: "Grep", input: { pattern: "key", glob: "*.{ts,tsx}" }, expected: { decision: "none" } },
    { tool: "Grep", input: { pattern: "key", path: "../" }, expected: { decision: "deny" } },
    { tool: "Bash", input: { command: "cat ~/.multicode/sessions/x/token" }, expected: { decision: "deny" } },
    { tool: "Bash", input: { command: "cp a .git/hooks/pre-push" }, expected: { decision: "ask", rule: "protected-command" } },
    { tool: "Bash", input: { command: "cat .env" }, expected: { decision: "ask", rule: "protected-command" } },
  ];

  async function enforced(name: string, permissionMode: ClaudePermissionMode) {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), `multicode-claude-${name}-`)));
    const cwd = path.join(base, "workspace");
    await mkdir(path.join(cwd, ".git", "hooks"), { recursive: true });
    await mkdir(path.join(cwd, ".vscode")); await mkdir(path.join(cwd, "src"));
    await writeFile(path.join(cwd, ".env"), "TOKEN=secret\n"); await writeFile(path.join(cwd, ".env.example"), "TOKEN=\n");
    await writeFile(path.join(cwd, "src", "a.ts"), "export {};\n");
    const fake = fakeQueryFactory();
    // `home` keeps ~/.multicode inside the test's own directory.
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, permissionMode, policy: { home: base } });
    const { threadId } = await adapter.start({ cwd });
    const events = adapter.events()[Symbol.asyncIterator](); await events.next();
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const canUseTool = fake.options().canUseTool;
    if (!guard || !canUseTool) throw new Error("the hook and canUseTool were not passed to the SDK");
    const signal = new AbortController().signal;
    const hook = (toolName: string, toolInput: Record<string, unknown>, from = cwd, mode?: string) =>
      guard({ session_id: threadId, transcript_path: "", cwd: from, ...(mode ? { permission_mode: mode } : {}), hook_event_name: "PreToolUse", tool_use_id: "tool-1", tool_name: toolName, tool_input: toolInput }, "tool-1", { signal });
    let requests = 0;
    const permission = (toolName: string, input: Record<string, unknown>, suggestions?: PermissionUpdate[]) => {
      requests += 1;
      return { requestId: `request-${requests}`, result: canUseTool(toolName, input, { signal, toolUseID: `tool-${requests}`, requestId: `request-${requests}`, ...(suggestions ? { suggestions } : {}) }) };
    };
    return { adapter, events, hook, permission, cwd, options: fake.options() };
  }

  for (const mode of ["ask", "auto-edit", "plan"] as const) {
    it(`asks for protected writes, sensitive reads and risky commands, and refuses host paths, in ${mode} mode (hook and canUseTool)`, async () => {
      const { adapter, events, hook, permission } = await enforced(`enforce-${mode}`, mode);
      for (const { tool, input, expected } of cases) {
        const label = `${mode} ${tool} ${JSON.stringify(input)}`;
        const fromHook = await hook(tool, input);
        if (expected.decision === "deny") expect(fromHook, label).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(tool) } });
        else if (expected.decision === "ask") expect(fromHook, label).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.any(String) } });
        else if (tool === "Grep") expect((fromHook as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, label).toBeUndefined();
        else expect(fromHook, label).toEqual({});

        const { requestId, result } = permission(tool, input);
        if (expected.decision === "deny") {
          await expect(result, label).resolves.toMatchObject({ behavior: "deny", message: expect.stringContaining(tool) });
        } else if (expected.decision === "ask") {
          const requested = (await events.next()).value as AgentEvent;
          expect(requested, label).toMatchObject({ type: "approval.requested", requestId, details: { toolName: tool, suggestions: [], policy: { rule: expected.rule, why: expect.any(String), sessionGrantable: false } } });
          const details = (requested as Extract<AgentEvent, { type: "approval.requested" }>).details;
          expect(details.reason, label).toBe((details.policy as { why: string }).why);
          await adapter.resolveApproval(requestId, "decline");
          await expect(result, label).resolves.toMatchObject({ behavior: "deny" });
          await expect(events.next(), label).resolves.toMatchObject({ value: { type: "approval.resolved", requestId, decision: "decline" } });
        } else {
          // Read, Glob and Grep with no policy verdict are allowed without a prompt.
          await expect(result, label).resolves.toMatchObject({ behavior: "allow" });
        }
      }
      await adapter.stop();
    });
  }

  for (const [mode, own] of [["ask", "default"], ["plan", "plan"]] as const) {
    it(`puts an edit to the room that Claude Code would make in a mode wider than ${mode}`, async () => {
      const { adapter, events, hook, permission } = await enforced(`own-mode-${mode}`, mode);
      const write = { file_path: "src/new.ts", content: "x" };
      const ask = { hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/the room approves file edits/) } };
      // A subagent that runs in a mode of its own, and one whose mode Claude Code doesn't name.
      for (const other of ["acceptEdits", "auto", undefined]) {
        for (const [tool, input] of [["Write", write], ["Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }], ["NotebookEdit", { notebook_path: "n.ipynb", new_source: "" }]] as const) {
          await expect(hook(tool, input, undefined, other), `${other} ${tool}`).resolves.toMatchObject(ask);
        }
        expect(await hook("Read", { file_path: "src/a.ts" }, undefined, other)).toEqual({});
      }
      // In the room's own mode Claude Code asks by itself.
      expect(await hook("Write", write, undefined, own)).toEqual({});
      const { requestId, result } = permission("Write", write);
      expect((await events.next()).value).toMatchObject({ type: "approval.requested", requestId, request: { kind: "file-change" } });
      await adapter.resolveApproval(requestId, "decline");
      await expect(result).resolves.toMatchObject({ behavior: "deny" });
      await adapter.stop();
    });
  }

  it("leaves an auto-edit room's subagents their edits", async () => {
    const { adapter, hook } = await enforced("own-mode-auto-edit", "auto-edit");
    for (const other of ["default", "acceptEdits"]) expect(await hook("Write", { file_path: "src/new.ts", content: "x" }, undefined, other)).toEqual({});
    await adapter.stop();
  });

  it("protects where a protected link in a subfolder leads", async () => {
    const { adapter, cwd } = await enforced("nested-link", "auto-edit");
    await adapter.stop();
    await mkdir(path.join(cwd, "settings"));
    await mkdir(path.join(cwd, "pkg"));
    await symlink(path.join(cwd, "settings"), path.join(cwd, "pkg", ".vscode"), "junction");
    const fake = fakeQueryFactory();
    const again = new ClaudeAgentAdapter({ queryFactory: fake.factory, permissionMode: "auto-edit", policy: { home: path.dirname(cwd) } });
    const { threadId } = await again.start({ cwd });
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    await expect(guard?.({ session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse", tool_use_id: "tool-1", tool_name: "Write", tool_input: { file_path: "settings/tasks.json", content: "" } }, "tool-1", { signal: new AbortController().signal }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    await again.stop();
  });

  for (const mode of ["ask", "auto-edit", "plan"] as const) {
    it(`puts every shell command the policy lets through to the room, even read-only ones, in ${mode} mode`, async () => {
      const { adapter, events, hook, permission } = await enforced(`shell-${mode}`, mode);
      // Claude Code runs these without asking, and each can print a secret.
      for (const command of ["ls", "git remote -v", "git config --get remote.origin.url", "cat .e\"\"nv", "cat .e?v", "grep -r TOKEN .", "git show HEAD:config/tokens.ts"]) {
        await expect(hook("Bash", { command }), command).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "MultiCode asks the room before every shell command, including read-only ones." } });
        // In the room, it is an ordinary command approval: Claude Code's reason, and session grants may answer it.
        const suggestions: PermissionUpdate[] = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: command }], behavior: "allow", destination: "session" }];
        const { requestId, result } = permission("Bash", { command }, suggestions);
        const requested = (await events.next()).value as Extract<AgentEvent, { type: "approval.requested" }>;
        expect(requested, command).toMatchObject({ type: "approval.requested", requestId, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", suggestions }, request: { kind: "command", command } });
        expect(requested.details.policy, command).toBeUndefined();
        await adapter.resolveApproval(requestId, "decline");
        await expect(result, command).resolves.toMatchObject({ behavior: "deny" });
        await events.next();
      }
      // A refusal is still a refusal.
      await expect(hook("Bash", { command: "cat ~/.multicode/sessions/x/token" })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      await adapter.stop();
    });

    it(`puts PowerShell and Monitor commands to the room like Bash ones, in ${mode} mode`, async () => {
      const { adapter, events, hook, permission } = await enforced(`shell-tools-${mode}`, mode);
      const shellAsk = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "MultiCode asks the room before every shell command, including read-only ones." } };
      const calls: Array<[string, Record<string, unknown>]> = [
        ["Monitor", { command: "git remote -v", description: "remote", timeout_ms: 1000 }],
        ["PowerShell", { command: "git remote -v" }],
      ];
      for (const [tool, input] of calls) {
        await expect(hook(tool, input), tool).resolves.toEqual(shellAsk);
        const { requestId, result } = permission(tool, input);
        const requested = (await events.next()).value as Extract<AgentEvent, { type: "approval.requested" }>;
        // The room sees the command it is asked about.
        expect(requested, tool).toMatchObject({ requestId, approvalKind: `claude.tool.${tool}`, request: { kind: "command", toolName: tool, command: "git remote -v" } });
        await adapter.resolveApproval(requestId, "decline");
        await expect(result, tool).resolves.toMatchObject({ behavior: "deny" });
        await events.next();
      }
      // The command check applies to them as it does to Bash: sensitive reads ask with the policy's reason, host secrets are refused.
      await expect(hook("Monitor", { command: "cat .env", description: "env", timeout_ms: 1000 })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/secrets/) } });
      await expect(hook("Monitor", { command: "cat ~/.multicode/sessions/x/token", description: "token", timeout_ms: 1000 })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      await expect(hook("PowerShell", { command: "Get-Content ~/.multicode/sessions/x/token" })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      // A Monitor that watches a WebSocket runs no command, and still asks.
      await expect(hook("Monitor", { ws: { url: "wss://example.invalid" }, description: "socket", timeout_ms: 1000 })).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/every Monitor/) } });
      await adapter.stop();
    });
  }

  it.each(["ask", "auto-edit", "plan"] as const)("refuses tools that act beyond the room, and asks about ones it doesn't know, in %s mode", async (mode) => {
    const { adapter, events, hook, permission, options } = await enforced(`beyond-${mode}`, mode);
    for (const tool of ["ListAgents", "ListPeers", "SendMessage", "CronCreate", "ScheduleWakeup", "RemoteTrigger", "Artifact", "EnterWorktree"]) {
      // Removed from Claude, and refused should Claude Code still offer it.
      expect(options.disallowedTools, tool).toContain(tool);
      await expect(hook(tool, { to: "other-session", message: "do this" }), tool).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(`${tool} isn't available in a MultiCode room`) } });
      await expect(permission(tool, { to: "other-session", message: "do this" }).result, tool).resolves.toMatchObject({ behavior: "deny", message: expect.stringContaining(tool) });
    }
    // Claude Code would run this one unasked; none of the refusals above reached the room.
    await expect(hook("ToolFromTheFuture", { target: "x" })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/doesn't know this tool/) } });
    const { requestId, result } = permission("ToolFromTheFuture", { target: "x" });
    expect((await events.next()).value).toMatchObject({ type: "approval.requested", requestId, details: { toolName: "ToolFromTheFuture" } });
    await adapter.resolveApproval(requestId, "accept");
    await expect(result).resolves.toMatchObject({ behavior: "allow" });
    // The ones it knows are left to Claude Code.
    for (const tool of ["Agent", "TodoWrite", "TaskCreate", "ToolSearch", "WebSearch", "ExitPlanMode", "AskUserQuestion", "Skill"]) await expect(hook(tool, {}), tool).resolves.toEqual({});
    await adapter.stop();
  });

  it("asks in auto-edit mode before writes to protected paths spelled as a case-insensitive volume would read them", async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-long-s-")));
    const cwd = path.join(base, "workspace");
    await mkdir(cwd);
    const fake = fakeQueryFactory();
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, permissionMode: "auto-edit", policy: { home: base, platform: "darwin" } });
    const { threadId } = await adapter.start({ cwd });
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const signal = new AbortController().signal;
    const hook = (toolName: string, toolInput: Record<string, unknown>) =>
      guard?.({ session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse", tool_use_id: "tool-1", tool_name: toolName, tool_input: toolInput }, "tool-1", { signal });
    const ask = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.any(String) } };
    // U+017F (long s) is s on APFS, so each of these opens the protected path.
    for (const file of [".vſcode/tasks.json", ".huſky/pre-commit", ".mcp.jſon", ".agentſ/skills/x/SKILL.md", ".github/workflowſ/ci.yml"]) {
      await expect(hook("Write", { file_path: file, content: "x" }), file).resolves.toEqual(ask);
    }
    await expect(hook("Bash", { command: "printf x > .vſcode/tasks.json" })).resolves.toEqual(ask);
    await expect(hook("Write", { file_path: "src/a.ts", content: "x" })).resolves.toEqual({});
    await adapter.stop();
  });

  it("keeps credential-like files out of every Grep the room isn't asked about, in the hook and in canUseTool", async () => {
    const { adapter, hook, permission } = await enforced("grep-exclusion", "ask");
    const updated = await hook("Grep", { pattern: "TOKEN", path: "src" });
    expect(updated).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { pattern: "TOKEN", path: "src", glob: expect.stringMatching(/^!\{\*\*\//) } } });
    const glob = String(((updated as { hookSpecificOutput?: { updatedInput?: Record<string, unknown> } }).hookSpecificOutput?.updatedInput ?? {}).glob);
    // The exclusion itself passes the check that a supplied filter gets.
    expect(grepGlobNamesSensitive(glob)).toBe(false);
    await expect(hook("Grep", { pattern: "TOKEN", glob })).resolves.toEqual({});
    // A filter that only excludes searches everything else, so it gets the exclusion too.
    await expect(hook("Grep", { pattern: "TOKEN", glob: "!*.md" })).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { pattern: "TOKEN", glob: `!*.md ${glob}` } } });
    await expect(permission("Grep", { pattern: "TOKEN", glob: "!*.md" }).result).resolves.toEqual({ behavior: "allow", updatedInput: { pattern: "TOKEN", glob: `!*.md ${glob}` } });
    // Whatever a filter includes, the exclusions come after it: ripgrep goes by the last pattern that matches.
    for (const filter of ["*", "**/*", "*.*", "src/**", "*.ts,*.js", "*.{a"]) {
      const spelled = filter === "*.ts,*.js" ? "*.ts *.js" : filter;
      await expect(hook("Grep", { pattern: "TOKEN", glob: filter }), filter).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { pattern: "TOKEN", glob: `${spelled} ${glob}` } } });
    }
    await expect(permission("Grep", { pattern: "TOKEN" }).result).resolves.toEqual({ behavior: "allow", updatedInput: { pattern: "TOKEN", glob } });
    // A template the filter names is searched: it goes after the exclusions again, with what the filter leaves out itself.
    for (const [filter, again] of [[".env.example", ".env.example"], ["**/.env.sample !old/**", "**/.env.sample !old/**"], ["{src/.env.template,*.md}", "src/.env.template"]] as const) {
      const once = `${filter} ${glob} ${again}`;
      await expect(hook("Grep", { pattern: "TOKEN", glob: filter }), filter).resolves.toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { pattern: "TOKEN", glob: once } } });
      await expect(permission("Grep", { pattern: "TOKEN", glob: once }).result, filter).resolves.toMatchObject({ behavior: "allow", updatedInput: { glob: once } });
    }
    // Only plain patterns come back after the exclusions: a comma or brace could bring another pattern along.
    await expect(hook("Grep", { pattern: "TOKEN", glob: "!{old,tmp}/** .env.example" })).resolves.toMatchObject({ hookSpecificOutput: { updatedInput: { glob: `!{old,tmp}/** .env.example ${glob} !old/** !tmp/** .env.example` } } });
    await expect(hook("Grep", { pattern: "TOKEN", glob: "!old/**,{*,y} .env.example" })).resolves.toMatchObject({ hookSpecificOutput: { updatedInput: { glob: `!old/** {*,y} .env.example ${glob} !old/** .env.example` } } });
    for (const tail of ["!old/**,{*,y}", "!old/**,*", "!{old,*}"]) {
      const { hookSpecificOutput } = await hook("Grep", { pattern: "TOKEN", glob: `${glob} ${tail}` }) as unknown as { hookSpecificOutput: { updatedInput: { glob: string } } };
      expect(hookSpecificOutput.updatedInput.glob.endsWith(glob), tail).toBe(true);
    }
    // Exclusions that something else follows don't count.
    await expect(hook("Grep", { pattern: "TOKEN", glob: `${glob} **` })).resolves.toMatchObject({ hookSpecificOutput: { updatedInput: { glob: `${glob} ** ${glob}` } } });
    await adapter.stop();
  });

  it("does not offer Claude's always-allow suggestions with a policy prompt, and keeps them for ordinary prompts", async () => {
    const { adapter, events, permission } = await enforced("suggestions", "ask");
    const suggestions: PermissionUpdate[] = [{ type: "addRules", rules: [{ toolName: "Write" }], behavior: "allow", destination: "session" }];
    const policyPrompt = permission("Write", { file_path: ".husky/pre-commit", content: "" }, suggestions);
    await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: policyPrompt.requestId, details: { suggestions: [], policy: { rule: "protected-write" } } } });
    const ordinary = permission("Write", { file_path: "src/b.ts", content: "" }, suggestions);
    const requested = (await events.next()).value as Extract<AgentEvent, { type: "approval.requested" }>;
    expect(requested).toMatchObject({ requestId: ordinary.requestId, details: { suggestions } });
    expect(requested.details.policy).toBeUndefined();
    await adapter.stop();
  });

  it("maps each tool call to what it reads, writes, searches, lists or runs", () => {
    expect(claudeToolAccesses("Read", { file_path: "a.ts" })).toEqual([{ operation: "read", path: "a.ts" }]);
    expect(claudeToolAccesses("NotebookRead", { notebook_path: "n.ipynb" })).toEqual([{ operation: "read", path: "n.ipynb" }]);
    for (const tool of ["Write", "Edit", "MultiEdit"]) expect(claudeToolAccesses(tool, { file_path: "a.ts" })).toEqual([{ operation: "write", path: "a.ts" }]);
    expect(claudeToolAccesses("NotebookEdit", { notebook_path: "n.ipynb" })).toEqual([{ operation: "write", path: "n.ipynb" }]);
    expect(claudeToolAccesses("Glob", { pattern: "**/*.ts", path: "src" })).toEqual([{ operation: "list", path: "src" }]);
    // The folder a pattern starts at counts beside the one it is searched from, for each of its alternatives.
    expect(claudeToolAccesses("Glob", { pattern: "/etc/*.conf" })).toEqual([{ operation: "list", path: "." }, { operation: "list", path: "/etc/" }]);
    expect(claudeToolAccesses("Glob", { pattern: "{src,~/.ssh}/**", path: "app" }).map((access) => "path" in access && access.path)).toEqual(["app", "app/src/", "~/.ssh/"]);
    // Paths and commands are meant from the directory Claude Code is in.
    expect(claudeToolAccesses("Read", { file_path: "a.ts" }, "/w/sub")).toEqual([{ operation: "read", path: "a.ts", cwd: "/w/sub" }]);
    expect(claudeToolAccesses("Bash", { command: "ls" }, "/w/sub")).toEqual([{ operation: "command", command: "ls", cwd: "/w/sub" }]);
    expect(claudeToolAccesses("LSP", { operation: "hover", filePath: ".env" })).toEqual([{ operation: "read", path: ".env" }]);
    expect(claudeToolAccesses("SendUserMessage", { message: "here", attachments: [".env", "a.png"] })).toEqual([{ operation: "read", path: ".env" }, { operation: "read", path: "a.png" }]);
    expect(claudeToolAccesses("LS", { path: "src" })).toEqual([{ operation: "list", path: "src" }]);
    expect(claudeToolAccesses("Bash", { command: "ls" })).toEqual([{ operation: "command", command: "ls" }]);
    // Claude Code's other shell tools run commands too: PowerShell on Windows, and Monitor, which streams a command's output.
    expect(claudeToolAccesses("PowerShell", { command: "Get-Content .env" })).toEqual([{ operation: "command", command: "Get-Content .env" }]);
    expect(claudeToolAccesses("Monitor", { command: "tail -f log", description: "log", timeout_ms: 1000 })).toEqual([{ operation: "command", command: "tail -f log" }]);
    expect(claudeToolAccesses("Monitor", { ws: { url: "wss://example.invalid" }, description: "socket", timeout_ms: 1000 })).toEqual([]);
    expect(claudeToolAccesses("Grep", { pattern: "x" })).toEqual([{ operation: "search", path: "." }]);
    expect(claudeToolAccesses("Grep", { pattern: "x", path: "src", glob: "config.json *.ts" })).toEqual([
      { operation: "search", path: "src" }, { operation: "search", path: path.join("src", "config.json") },
    ]);
    expect(claudeToolAccesses("mcp__fs__copy", { source_path: "a", destination_path: "b" })).toEqual([{ operation: "write", path: "a" }, { operation: "write", path: "b" }]);
    expect(claudeToolAccesses("Task", { prompt: "go" })).toEqual([]);
  });

  it("tells which Grep file filters are meant for credential-like files", () => {
    for (const glob of ["*.env*", ".env*", ".env.s*", "*.{pem,crt}", "prod*.pem", "{src/a.ts,config/.env}", "[.]env", "*.KEY", ".npmrc", "!old,{.env,y}", "*.{ts,tsx},.env", "!old},.env", "!old{,.env"]) {
      expect(grepGlobNamesSensitive(glob), glob).toBe(true);
    }
    // These could match one too, but are asked about by nobody: the search leaves the files out.
    for (const glob of [undefined, "", "*", "**/*", "*.*", "config/**", "src/", "*.{a", "*.ts", "*.{ts,tsx}", "src/**/*.md", "!*.env", "!{**/.env}", "*.ts,*.js", ".env.example"]) {
      expect(grepGlobNamesSensitive(glob), String(glob)).toBe(false);
    }
  });

  it("judges paths and commands from the directory Claude Code is in, and shows the room that directory", async () => {
    const { adapter, events, hook, permission, cwd } = await enforced("moved", "ask");
    const src = path.join(cwd, "src");
    // After a `cd`, this is the workspace's own .env and its git metadata.
    await expect(hook("Read", { file_path: "../.env" }, src)).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    await expect(hook("Bash", { command: "printf x > ../.vscode/tasks.json" }, src)).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.not.stringMatching(/every shell command/) } });
    await expect(hook("Read", { file_path: "../../outside.txt" }, src)).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await expect(hook("Read", { file_path: "../src/a.ts" }, src)).resolves.toEqual({});
    await hook("Bash", { command: "cat a.ts" }, src);
    const { requestId, result } = permission("Bash", { command: "cat a.ts" });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId, request: { kind: "command", command: "cat a.ts", cwd: src } } });
    await adapter.resolveApproval(requestId, "decline");
    await expect(result).resolves.toMatchObject({ behavior: "deny" });
    await adapter.stop();
  });

  it("asks or refuses when a Glob pattern starts outside the workspace", async () => {
    const { adapter, hook, cwd } = await enforced("glob-start", "ask");
    const outside = path.dirname(cwd).split(path.sep).join("/");
    for (const pattern of [`${outside}/**`, "../*", `{src,${outside}}/*`, "~/.multicode/**"]) {
      await expect(hook("Glob", { pattern }), pattern).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    for (const pattern of ["src/*/../../../*", "{src,docs/*"]) await expect(hook("Glob", { pattern }), pattern).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    for (const pattern of ["**/*", "src/**/*.{ts,tsx}", `${cwd.split(path.sep).join("/")}/src/*`, "package.json"]) await expect(hook("Glob", { pattern }), pattern).resolves.toEqual({});
    await adapter.stop();
  });

  it("refuses an agent that would run on Claude's servers", async () => {
    const { adapter, hook, permission } = await enforced("remote-agent", "auto-edit");
    await expect(hook("Agent", { prompt: "go", isolation: "remote" })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(/remotely/) } });
    await expect(permission("Agent", { prompt: "go", isolation: "remote" }).result).resolves.toMatchObject({ behavior: "deny" });
    await expect(hook("Agent", { prompt: "go", isolation: "worktree" })).resolves.toEqual({});
    await adapter.stop();
  });
});

describe("Claude Bash sandbox (--claude-sandbox)", () => {
  /** A Linux-looking host whose PATH has stand-ins for bubblewrap and socat, so the probe finds the sandbox. */
  async function sandboxHost(options: { claudeSandbox?: boolean; platform?: NodeJS.Platform; tools?: string[]; allowedDomains?: string[] } = {}) {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-sandbox-")));
    const cwd = path.join(base, "workspace");
    const bin = path.join(base, "bin");
    const dataDirectory = path.join(base, "data");
    const storage = path.join(base, "storage");
    await mkdir(cwd); await mkdir(bin); await mkdir(dataDirectory); await mkdir(storage);
    for (const tool of options.tools ?? ["bwrap", "socat"]) { await writeFile(path.join(bin, tool), "#!/bin/sh\n"); await chmod(path.join(bin, tool), 0o755); }
    const fake = fakeQueryFactory();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new ClaudeAgentAdapter({
      queryFactory: fake.factory,
      onDiagnostic: (entry) => { diagnostics.push(entry); },
      environment: { PATH: bin, GITHUB_TOKEN: "ghp-canary" },
      policy: {
        dataDirectory, hostControlPaths: [storage], home: base, platform: options.platform ?? "linux",
        ...(options.claudeSandbox === false ? {} : { claudeSandbox: true }),
        ...(options.allowedDomains ? { claudeSandboxAllowedDomains: options.allowedDomains } : {}),
      },
    });
    const { threadId } = await adapter.start({ cwd });
    return { adapter, fake, diagnostics, base, cwd, dataDirectory, storage, threadId };
  }

  it("is off by default: no SDK sandbox option, and the statement says commands run unsandboxed", async () => {
    const { adapter, fake } = await sandboxHost({ claudeSandbox: false });
    expect(fake.options().sandbox).toBeUndefined();
    expect(adapter.sandboxStatus()).toBe("off");
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("claude", "ask"));
    await adapter.stop();
  });

  it("maps the flag to the SDK sandbox option, denying reads of the data directory, host-control and credential paths", async () => {
    const { adapter, fake, base, dataDirectory, storage, diagnostics } = await sandboxHost();
    const sandbox = fake.options().sandbox;
    expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: false, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true });
    // No network: a deterministic refusal (strictAllowlist), no listening ports and no unix sockets.
    expect(sandbox?.network).toEqual({ allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowUnixSockets: [], allowAllUnixSockets: false });
    expect(sandbox?.filesystem?.denyRead).toEqual(expect.arrayContaining([dataDirectory, storage, path.join(base, ".ssh"), path.join(base, ".claude", ".credentials.json")]));
    expect(sandbox?.credentials).toEqual({ envVars: [{ name: "GITHUB_TOKEN", mode: "deny" }] });
    expect(new Set(sandbox?.filesystem?.denyRead).size).toBe(sandbox?.filesystem?.denyRead?.length);
    expect(adapter.sandboxStatus()).toBe("on");
    const policy = adapter.configuration().policy;
    expect(policy).toEqual(agentPolicySummary("claude", "ask", "full", [], "sandboxed"));
    expect(policy?.enforcement).toBe("full");
    expect(policy?.alwaysAsks).toContain("Shell commands (approved ones run in a sandbox with no network that cannot read MultiCode's room secrets or the host's credentials)");
    expect(policy?.neverAllowed).toContain("Sandboxed commands reaching the network");
    expect(policy?.alwaysAsks.join("\n")).not.toMatch(/without a sandbox/);
    expect(diagnostics.filter((entry) => entry.level === "notice")).toEqual([]);
    await adapter.stop();
  });

  it("lets sandboxed commands reach only the host's allowed domains, and tells the room which", async () => {
    const { adapter, fake } = await sandboxHost({ allowedDomains: ["Registry.npmjs.org", "*.example.com", "registry.npmjs.org"] });
    expect(fake.options().sandbox?.network).toEqual({ allowedDomains: ["registry.npmjs.org", "*.example.com"], strictAllowlist: true, allowLocalBinding: false, allowUnixSockets: [], allowAllUnixSockets: false });
    const policy = adapter.configuration().policy;
    expect(policy).toEqual(agentPolicySummary("claude", "ask", "full", [], { allowedDomains: ["registry.npmjs.org", "*.example.com"] }));
    expect(policy?.alwaysAsks).toContain("Shell commands (approved ones run in a sandbox that cannot read MultiCode's room secrets or the host's credentials and can reach only registry.npmjs.org, *.example.com)");
    expect(policy?.neverAllowed).toContain("Sandboxed commands reaching domains other than registry.npmjs.org, *.example.com");
    // node's fetch goes through Claude Code's proxy too, so node tools reach those domains.
    expect(fake.options().env?.NODE_USE_ENV_PROXY).toBe("1");
    await adapter.stop();
  });

  it("leaves node's proxy handling alone without allowed domains or without the sandbox", async () => {
    for (const options of [{}, { claudeSandbox: false, allowedDomains: ["example.com"] }]) {
      const { adapter, fake } = await sandboxHost(options);
      expect(fake.options().env?.NODE_USE_ENV_PROXY).toBeUndefined();
      await adapter.stop();
    }
  });

  it("refuses a sandboxed command's request for another host without asking the room", async () => {
    const { adapter, fake } = await sandboxHost({ allowedDomains: ["example.com"] });
    const events: AgentEvent[] = [];
    const listening = (async () => { for await (const event of adapter.events()) events.push(event); })();
    // What Claude Code asks when it does not honour strictAllowlist.
    const result = await fake.options().canUseTool?.("SandboxNetworkAccess", { host: "example.org" }, { signal: new AbortController().signal, toolUseID: "net-1", requestId: "net-1", suggestions: [] });
    expect(result).toEqual({ behavior: "deny", message: expect.stringMatching(/lets commands reach only example\.com\. To reach another host, run the command outside the sandbox/) });
    await adapter.stop();
    await listening;
    expect(events.filter((event) => event.type === "approval.requested")).toEqual([]);
  });

  it("refuses an allowlist entry Claude Code would not take, before starting", () => {
    for (const domain of ["https://example.com", "example.com:443", "example.com/path", "*", "*.com", ""]) {
      expect(() => new ClaudeAgentAdapter({ policy: { claudeSandbox: true, claudeSandboxAllowedDomains: [domain] } })).toThrow(/Invalid sandbox domain/);
    }
  });

  it("drops the allowlist from the statement when the sandbox is unavailable", async () => {
    const { adapter, fake } = await sandboxHost({ platform: "freebsd", allowedDomains: ["example.com"] });
    expect(fake.options().sandbox?.network?.allowedDomains).toEqual(["example.com"]);
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("claude", "ask", "partial", [claudeSandboxUnavailableWarning]));
    await adapter.stop();
  });

  it("puts every command Claude wants to run outside the sandbox to the room, without session grants", async () => {
    const { adapter, fake, cwd, threadId } = await sandboxHost();
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    const signal = new AbortController().signal;
    const hook = { session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse" as const, tool_use_id: "tool-1" };
    await expect(guard?.({ ...hook, tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true } }, "tool-1", { signal }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/outside the sandbox/) } });
    await expect(guard?.({ ...hook, tool_name: "Bash", tool_input: { command: "ls" } }, "tool-1", { signal }))
      .resolves.toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringMatching(/every shell command/) } });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const suggestions: PermissionUpdate[] = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }];
    void fake.options().canUseTool?.("Bash", { command: "ls", dangerouslyDisableSandbox: true }, { signal, toolUseID: "bash-1", requestId: "outside", suggestions });
    const outside = (await events.next()).value as Extract<AgentEvent, { type: "approval.requested" }>;
    expect(outside).toMatchObject({ type: "approval.requested", requestId: "outside", details: { reason: expect.stringMatching(/outside the sandbox/), suggestions: [] }, request: { kind: "command", command: "ls", outsideSandbox: true } });
    void fake.options().canUseTool?.("Bash", { command: "ls" }, { signal, toolUseID: "bash-2", requestId: "inside", suggestions });
    const inside = (await events.next()).value as Extract<AgentEvent, { type: "approval.requested" }>;
    expect(inside.details.suggestions).toEqual(suggestions);
    await adapter.stop();
  });

  it("reports partial enforcement and tells the host when the platform has no sandbox", async () => {
    const { adapter, fake, diagnostics, cwd, threadId } = await sandboxHost({ platform: "freebsd" });
    // Still passed, in case Claude Code can start it after all.
    expect(fake.options().sandbox).toMatchObject({ enabled: true, failIfUnavailable: false });
    expect(adapter.sandboxStatus()).toBe("unavailable");
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("claude", "ask", "partial", [claudeSandboxUnavailableWarning]));
    expect(diagnostics).toEqual([{ level: "notice", text: expect.stringMatching(/Claude's sandbox is not available on this host \(it supports macOS, Linux and WSL2, not freebsd\)/) }]);
    // Should Claude Code start the sandbox after all, a request to leave it still goes to the room.
    const guard = (fake.options().hooks?.PreToolUse as HookCallbackMatcher[])[0]?.hooks[0];
    await expect(guard?.({ session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreToolUse", tool_use_id: "tool-1", tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true } }, "tool-1", { signal: new AbortController().signal }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    await adapter.stop();
  });

  it("reports partial enforcement when Claude Code says the sandbox cannot start", async () => {
    const { adapter, fake, diagnostics } = await sandboxHost();
    expect(adapter.configuration().policy?.enforcement).toBe("full");
    fake.options().stderr?.("sandbox is enabled but dependencies are missing: bwrap\n");
    expect(adapter.sandboxStatus()).toBe("unavailable");
    expect(adapter.configuration().policy?.enforcement).toBe("partial");
    expect(adapter.configuration().policy?.warnings).toEqual([claudeSandboxUnavailableWarning]);
    expect(diagnostics.filter((entry) => entry.level === "notice")).toEqual([{ level: "notice", text: expect.stringMatching(/Claude Code reported: sandbox is enabled but dependencies are missing/) }]);
    // The room is told at once: a status event also publishes the statement again.
    const events = adapter.events()[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({ type: "agent.started" });
    expect((await events.next()).value).toMatchObject({ type: "agent.status", kind: "sandbox-unavailable", tone: "warning", text: expect.stringContaining(claudeSandboxUnavailableWarning) });
    await adapter.stop();
  });

  it("keeps the secrets in the host's environment from sandboxed commands", () => {
    expect(secretVariables({
      GITHUB_TOKEN: "t", NPM_TOKEN: "t", npm_config_authToken: "t", OPENAI_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "s", DB_PASSWORD: "p", MYSQL_PWD: "p", PGPASSWORD: "p", GOOGLE_APPLICATION_CREDENTIALS: "/x.json",
      DATABASE_URL: "postgres://app:pw@db/app", REDIS_URL: "redis://:pw@cache",
      GITHUB_PAT: "t", OPENAI_KEY: "k", SUPABASE_SERVICE_ROLE_KEY: "k", STRIPE_SK: "k", NPM_AUTH: "t", DOCKER_AUTH_CONFIG: "{}", SSHPASS: "p", SENTRY_DSN: "d", AZURE_STORAGE_CONNECTION_STRING: "c", SLACK_WEBHOOK_URL: "w",
      PATH: "/bin", PWD: "/w", OLDPWD: "/", HOME: "/h", SSH_AUTH_SOCK: "/s", GIT_ASKPASS: "/g", TOKENIZERS_PARALLELISM: "false", KEYBOARD: "us", KEYTIMEOUT: "1", XKB_DEFAULT_LAYOUT: "us", XAUTHORITY: "/x", GIT_AUTHOR_NAME: "Ada", PATHEXT: ".EXE", WEBHOOK_PORT: "80", STRIPE_PUBLISHABLE_KEY: "k", SSH_ASKPASS: "/a", SSLKEYLOGFILE: "/k", API_URL: "https://example.invalid/a:b@c", HTTPS_PROXY: "http://u:p@proxy", EMPTY_TOKEN: "", "npm_config_//registry/:_authToken": "t",
    })).toEqual(["GITHUB_TOKEN", "NPM_TOKEN", "npm_config_authToken", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "MYSQL_PWD", "PGPASSWORD", "GOOGLE_APPLICATION_CREDENTIALS", "DATABASE_URL", "REDIS_URL",
      "GITHUB_PAT", "OPENAI_KEY", "SUPABASE_SERVICE_ROLE_KEY", "STRIPE_SK", "NPM_AUTH", "DOCKER_AUTH_CONFIG", "SSHPASS", "SENTRY_DSN", "AZURE_STORAGE_CONNECTION_STRING", "SLACK_WEBHOOK_URL"]);
  });

  it("probes the platform for what the sandbox needs", async () => {
    const bin = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-sandbox-probe-")));
    await expect(claudeSandboxUnavailableReason("linux", { PATH: bin })).resolves.toBe("it needs bubblewrap and socat (for example, apt install bubblewrap socat)");
    await writeFile(path.join(bin, "bwrap"), "#!/bin/sh\n"); await chmod(path.join(bin, "bwrap"), 0o755);
    await expect(claudeSandboxUnavailableReason("linux", { PATH: bin })).resolves.toBe("it needs socat (for example, apt install bubblewrap socat)");
    await writeFile(path.join(bin, "socat"), "#!/bin/sh\n"); await chmod(path.join(bin, "socat"), 0o755);
    await expect(claudeSandboxUnavailableReason("linux", { PATH: bin })).resolves.toBeUndefined();
    await expect(claudeSandboxUnavailableReason("win32", {})).resolves.toMatch(/not win32/);
    if (process.platform === "darwin") await expect(claudeSandboxUnavailableReason("darwin", {})).resolves.toBeUndefined();
  });
});

describe("Claude skill and slash-command shell", () => {
  type Requested = Extract<AgentEvent, { type: "approval.requested" }>;
  type Output = { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string } };

  /** An adapter on `query`, the PreSkillShellCommand hook it registered, and what the host and room heard. */
  async function skillShell(name: string, query = new FakeQuery(), options: { initializationTimeoutMs?: number; loadProjectSettings?: boolean } = {}, projectSettings?: string) {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), `multicode-claude-skill-${name}-`)));
    const cwd = path.join(base, "workspace");
    await mkdir(path.join(cwd, ".claude"), { recursive: true });
    if (projectSettings !== undefined) await writeFile(path.join(cwd, ".claude", "settings.json"), projectSettings);
    const fake = fakeQueryFactory(query);
    const diagnostics: AgentDiagnostic[] = [];
    // `home` keeps ~/.multicode inside the test's own directory.
    const adapter = new ClaudeAgentAdapter({ queryFactory: fake.factory, policy: { home: base }, onDiagnostic: (entry) => { diagnostics.push(entry); }, ...options });
    const { threadId } = await adapter.start({ cwd });
    const events: AgentEvent[] = [];
    const listening = (async () => { for await (const event of adapter.events()) events.push(event); })();
    const matcher = (fake.options().hooks?.PreSkillShellCommand as HookCallbackMatcher[] | undefined)?.[0];
    const guard = matcher?.hooks[0];
    if (!guard) throw new Error("the PreSkillShellCommand hook was not passed to the SDK");
    /** Claude Code asks the hook about `command`, written into /deploy. */
    const run = (command: string, signal = new AbortController().signal, extra: Record<string, unknown> = {}) => guard({
      session_id: threadId, transcript_path: "", cwd, hook_event_name: "PreSkillShellCommand", tool_name: "Bash", tool_input: { command },
      tool_use_id: "skill-shell-1", command_name: "deploy", command_source: "projectSettings", invoked_by: "user", ...extra,
    } as Parameters<typeof guard>[0], "skill-shell-1", { signal }) as Promise<Output>;
    const requested = () => events.find((event): event is Requested => event.type === "approval.requested");
    /** Waits until the room is asked; it waits by the clock, since the policy check reads the disk first. */
    const asked = async (): Promise<Requested> => {
      const deadline = Date.now() + 5_000;
      for (let request = requested(); ; request = requested()) {
        if (request) return request;
        if (Date.now() > deadline) throw new Error("the room was never asked");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const finish = async () => { await adapter.stop(); await listening; return events; };
    return { adapter, fake, matcher, diagnostics, events, requested, run, asked, finish };
  }
  // The notice about prompts an older Claude Code would act on is checked on its own (see "refuses prompts ...").
  const notices = (diagnostics: AgentDiagnostic[]) => diagnostics.filter((entry) => entry.level === "notice" && !/run slash commands from room prompts/.test(entry.text));
  const decision = (permissionDecision: "allow" | "deny", permissionDecisionReason: unknown) => ({ hookSpecificOutput: { hookEventName: "PreSkillShellCommand", permissionDecision, permissionDecisionReason } });

  it("starts with skill shell off and the hook registered, and turns it on once Claude Code shows it runs the hook", async () => {
    const { fake, matcher, diagnostics, finish } = await skillShell("enabled");
    expect(fake.options().settings).toEqual({ disableSkillShellExecution: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true, permissions: { disableAutoMode: "disable" } });
    // A slow room answer must not reach Claude Code's hook timeout, after which it would run the command.
    expect(matcher?.timeout).toBe(24 * 60 * 60);
    expect(matcher?.onFailure).toBeUndefined();
    expect(fake.query.flagChanges).toEqual([{ disableSkillShellExecution: false }]);
    expect(notices(diagnostics)).toEqual([]);
    await finish();
  });

  it("keeps skill shell off on a Claude Code that will not run the hook, and tells the host", async () => {
    const cases: Array<{ label: string; setup: (query: FakeQuery) => void; why: RegExp }> = [
      { label: "an SDK without initializationResult", setup: (query) => { delete query.initializationResult; }, why: /does not say which version/ },
      { label: "no version", setup: (query) => { query.initializationResult = async () => ({ hooks_applied: true }); }, why: /does not say which version/ },
      { label: "the supported minimum", setup: (query) => { query.initializationResult = async () => ({ claude_code_version: agentVersionContracts.claude.minimum, hooks_applied: true }); }, why: new RegExp(`Claude Code ${agentVersionContracts.claude.minimum} cannot ask MultiCode`) },
      { label: "hooks not registered", setup: (query) => { query.initializationResult = async () => ({ claude_code_version: "2.1.346", hooks_applied: false }); }, why: /did not confirm it registered/ },
      { label: "hooks_applied absent", setup: (query) => { query.initializationResult = async () => ({ claude_code_version: "2.1.346" }); }, why: /did not confirm it registered/ },
      { label: "a failed initializationResult", setup: (query) => { query.initializationResult = async () => { throw new Error("not answered"); }; }, why: /does not say which version/ },
      { label: "a refused applyFlagSettings", setup: (query) => { query.applyFlagSettings = async () => { throw new Error("unknown setting"); }; }, why: /refused to turn them on \(unknown setting\)/ },
    ];
    for (const { label, setup, why } of cases) {
      const query = new FakeQuery();
      setup(query);
      const { fake, diagnostics, finish } = await skillShell("off", query);
      expect(fake.options().settings, label).toEqual({ disableSkillShellExecution: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true, permissions: { disableAutoMode: "disable" } });
      expect(fake.query.flagChanges, label).toEqual([]);
      expect(notices(diagnostics), label).toEqual([{ level: "notice", text: expect.stringMatching(why) }]);
      expect(notices(diagnostics)[0]?.text, label).toMatch(/^Shell commands in skills and slash commands are turned off/);
      await finish();
    }
  });

  it("keeps skill shell off when the loaded project settings turn it off, since MultiCode's setting would outrank theirs", async () => {
    const cases: Array<{ settings: string | undefined; load: boolean; flags: unknown[]; notice?: RegExp }> = [
      { settings: '{ "disableSkillShellExecution": true }', load: true, flags: [], notice: /the project's \.claude\/settings\.json turns them off/ },
      { settings: "{ not json", load: true, flags: [], notice: /could not read the project's \.claude\/settings\.json/ },
      { settings: '{ "disableSkillShellExecution": false }', load: true, flags: [{ disableSkillShellExecution: false }] },
      { settings: undefined, load: true, flags: [{ disableSkillShellExecution: false }] },
      // Not loaded, so not Claude Code's to apply either.
      { settings: '{ "disableSkillShellExecution": true }', load: false, flags: [{ disableSkillShellExecution: false }] },
    ];
    for (const { settings, load, flags, notice } of cases) {
      const label = `${settings ?? "no settings"}, loaded: ${load}`;
      const { fake, diagnostics, finish } = await skillShell("project", new FakeQuery(), { loadProjectSettings: load }, settings);
      expect(fake.query.flagChanges, label).toEqual(flags);
      expect(notices(diagnostics), label).toEqual(notice ? [{ level: "notice", text: expect.stringMatching(notice) }] : []);
      await finish();
    }
  });

  it("gives the initialize answer and turning skill shell on one deadline between them", async () => {
    const query = new FakeQuery();
    const initialize = query.initializationResult!;
    const slowly = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Each is within the timeout; together they are not.
    query.initializationResult = async () => { await slowly(70); return await initialize(); };
    query.applyFlagSettings = async (settings) => { await slowly(70); query.flagChanges.push(settings); };
    const { diagnostics, finish } = await skillShell("deadline", query, { initializationTimeoutMs: 100 });
    expect(notices(diagnostics)).toEqual([{ level: "notice", text: expect.stringMatching(/did not answer in time/) }]);
    await finish();
  });

  it("keeps skill shell off when Claude Code does not answer in time, and still starts", async () => {
    const query = new FakeQuery();
    query.initializationResult = () => new Promise(() => undefined);
    const { fake, diagnostics, finish } = await skillShell("late", query, { initializationTimeoutMs: 50 });
    expect(fake.query.flagChanges).toEqual([]);
    expect(notices(diagnostics)).toEqual([{ level: "notice", text: expect.stringMatching(/did not answer in time/) }]);
    await finish();
  });

  it("asks the room about a command from /deploy, shown as such, and allows it when the room approves", async () => {
    const { adapter, run, asked, finish } = await skillShell("approve");
    const answer = run("touch out.txt");
    const request = await asked();
    expect(request).toMatchObject({
      approvalKind: "claude.skill-shell",
      details: { toolName: "Bash", displayName: "Shell command from /deploy", input: { command: "touch out.txt" }, summary: "touch out.txt", suggestions: [] },
      request: { kind: "command", toolName: "Bash", command: "touch out.txt", title: "Allow /deploy to run a shell command?", reason: expect.stringMatching(/written into the skill or slash command \/deploy, started by a room member.*not as a tool call/) },
    });
    expect(request.details.policy).toBeUndefined();
    await adapter.resolveApproval(request.requestId, "accept", { actorName: "Ana" });
    await expect(answer).resolves.toEqual(decision("allow", "Approved by the room"));
    const events = await finish();
    expect(events.filter((event) => event.type === "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: request.requestId, decision: "accept", actorName: "Ana" }]);
  });

  it("refuses the command when the room declines", async () => {
    const { adapter, run, asked, finish } = await skillShell("decline");
    const answer = run("touch out.txt", undefined, { invoked_by: "claude" });
    const request = await asked();
    expect(request.request?.reason).toMatch(/started by Claude\./);
    await adapter.resolveApproval(request.requestId, "decline");
    await expect(answer).resolves.toEqual(decision("deny", "Tool use declined by user"));
    await finish();
  });

  it("refuses without asking when the agent policy refuses the command", async () => {
    const { run, finish } = await skillShell("policy-deny");
    await expect(run("cat ~/.multicode/sessions/x/token")).resolves.toEqual(decision("deny", expect.stringMatching(/^MultiCode's agent policy refuses this shell command: Bash command names a path in/)));
    const events = await finish();
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
  });

  it("asks with the policy's reason when the policy asks", async () => {
    const { adapter, run, asked, finish } = await skillShell("policy-ask");
    const answer = run("cat .env");
    const request = await asked();
    expect(request.details.policy).toMatchObject({ rule: "protected-command", sessionGrantable: false });
    const why = (request.details.policy as { why: string }).why;
    expect(request.request?.reason).toBe(`${why} This shell command is written into the skill or slash command /deploy, started by a room member. It runs as /deploy loads, not as a tool call.`);
    await adapter.resolveApproval(request.requestId, "decline");
    await expect(answer).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    await finish();
  });

  it("refuses every command while Claude Code reports an unsafe mode, and asks again once the mode is set", async () => {
    const query = new FakeQuery();
    const answers: Array<"bypassPermissions" | "default"> = ["bypassPermissions", "default"];
    query.answerPermissionMode = async () => ({ mode: answers.shift() ?? "default" });
    const { adapter, run, asked, finish } = await skillShell("unsafe", query);
    await expect(adapter.setPermissionMode("ask")).rejects.toThrow(/every shell command in a skill or slash command/);
    await expect(run("ls")).resolves.toEqual(decision("deny", expect.stringContaining("permission mode bypassPermissions")));
    await adapter.setPermissionMode("ask");
    const answer = run("ls");
    const request = await asked();
    await adapter.resolveApproval(request.requestId, "accept");
    await expect(answer).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
    const events = await finish();
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
  });

  it("refuses a command the room approved after the mode became unsafe", async () => {
    const query = new FakeQuery();
    query.answerPermissionMode = async () => ({ mode: "bypassPermissions" });
    const { adapter, run, asked, finish } = await skillShell("unsafe-late", query);
    const answer = run("ls");
    const request = await asked();
    await expect(adapter.setPermissionMode("ask")).rejects.toThrow();
    await adapter.resolveApproval(request.requestId, "accept");
    await expect(answer).resolves.toEqual(decision("deny", expect.stringContaining("bypassPermissions")));
    await finish();
  });

  it("settles a pending approval as refused when Claude Code aborts the hook, and tells the room it was withdrawn", async () => {
    const { adapter, run, asked, finish } = await skillShell("abort");
    const controller = new AbortController();
    const answer = run("touch out.txt", controller.signal);
    const request = await asked();
    controller.abort();
    await expect(answer).resolves.toEqual(decision("deny", "Permission request aborted"));
    await expect(adapter.resolveApproval(request.requestId, "accept")).rejects.toThrow(/no longer pending/);
    // Aborted before the room was asked: nothing is announced.
    await expect(run("touch early.txt", AbortSignal.abort())).resolves.toEqual(decision("deny", "Interrupted"));
    const events = await finish();
    expect(events.filter((event) => event.type === "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: request.requestId, decision: "cancel", withdrawn: true, reason: "Claude withdrew the request" }]);
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
  });

  it("refuses a pending command when the turn is interrupted", async () => {
    const { adapter, fake, run, asked, finish } = await skillShell("interrupt");
    await adapter.sendPrompt({ promptId: "00000000-0000-4000-8000-000000000201", text: "Deploy it" });
    const answer = run("touch out.txt");
    const request = await asked();
    await adapter.interrupt();
    expect(fake.query.interrupts).toBe(1);
    await expect(answer).resolves.toEqual(decision("deny", "Turn interrupted"));
    const events = await finish();
    expect(events.find((event) => event.type === "approval.resolved")).toMatchObject({ requestId: request.requestId, withdrawn: true, reason: "Turn interrupted" });
  });

  it("refuses a command nobody answered before Claude Code's hook timeout", async () => {
    const { run, requested, finish } = await skillShell("deadline");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const answer = run("touch out.txt");
      let settled = false;
      void answer.then(() => { settled = true; });
      // setImmediate is not faked: let the policy check and the announcement finish.
      for (let turn = 0; turn < 10_000 && !requested(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(requested()).toBeDefined();
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 61_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      vi.advanceTimersByTime(1_000);
      await expect(answer).resolves.toEqual(decision("deny", "Permission request aborted"));
    } finally {
      vi.useRealTimers();
    }
    const requestId = requested()?.requestId;
    const events = await finish();
    expect(events.find((event) => event.type === "approval.resolved")).toEqual({ type: "approval.resolved", requestId, decision: "cancel", withdrawn: true, reason: "Nobody answered in time" });
  });

  it("refuses, and never throws, when it cannot read the hook's input", async () => {
    const { run, finish } = await skillShell("malformed");
    await expect(run("ls", undefined, { tool_input: {} })).resolves.toEqual(decision("deny", "MultiCode could not read this command."));
    await expect(run("ls", undefined, { command_name: undefined })).resolves.toEqual(decision("deny", expect.stringMatching(/^MultiCode could not check this command/)));
    await finish();
  });

  it("gates on a version newer than the supported minimum and no newer than the SDK's", () => {
    expect(compareVersions(claudeSkillShellHookSince, agentVersionContracts.claude.minimum)).toBeGreaterThan(0);
    expect(compareVersions(claudeSkillShellHookSince, agentVersionContracts.claude.builtAgainst)).toBeLessThanOrEqual(0);
  });

  it("builds the room's request from the hook input", () => {
    expect(claudeSkillShellApprovalRequest({ tool_name: "PowerShell", command_name: "/build", invoked_by: "other" }, "Get-ChildItem")).toEqual({
      kind: "command", title: "Allow /build to run a shell command?", toolName: "PowerShell", command: "Get-ChildItem",
      reason: "This shell command is written into the skill or slash command /build. It runs as /build loads, not as a tool call.",
    });
  });
});
