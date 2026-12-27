import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentEvent } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeAgentAdapter } from "../claude.js";
import { CodexAppServerAdapter, type JsonRpcMessage } from "../codex.js";
import { playClaude } from "./claude-player.js";
import { playCodex } from "./codex-player.js";
import { fakeQueryFactory } from "./fake-claude.js";
import { scriptedCodex, scriptedCodexModels } from "./fake-codex.js";
import { assertEventInvariants } from "./invariants.js";
import { recordScenario } from "./record.js";
import { teeClaudeQueryFactory, teeCodexSpawn } from "./recorders.js";
import { runScenario, type Scenario, scenarios, step } from "./scenarios.js";
import { createScrubContext, findLeaks, scrubberVersion, scrubEntry, scrubTimeline } from "./scrub.js";
import { syntheticFixtures } from "./synthetic/scenario-fixtures.js";
import {
  type ClaudeEntry,
  type ClaudeTimeline,
  type CodexEntry,
  type CodexTimeline,
  expandPlaceholders,
  normalizeEvents,
  parseTimeline,
  type ReplayDirectories,
  replayDirectories,
  serializeTimeline,
  type Timeline,
} from "./timeline.js";

const quiet = () => undefined;
const directories: ReplayDirectories[] = [];
async function workspace(): Promise<ReplayDirectories> {
  const created = await replayDirectories();
  directories.push(created);
  return created;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((created) => created.cleanup()));
});

function codexTimeline(entries: CodexEntry[], scenario = "reply"): CodexTimeline {
  return { meta: { k: "meta", provider: "codex", agentVersion: "0.157.0", scenario, recordedAt: "2026-01-01T00:00:00.000Z", model: "gpt-test", scrubbed: true }, entries };
}

function claudeTimeline(entries: ClaudeEntry[], scenario = "reply"): ClaudeTimeline {
  return { meta: { k: "meta", provider: "claude", agentVersion: "2.1.239", sdkVersion: "0.3.239", scenario, recordedAt: "2026-01-01T00:00:00.000Z", model: "claude-test", scrubbed: true }, entries };
}

const thread = "thr_1";
const out = (msg: JsonRpcMessage): CodexEntry => ({ k: "out", msg });
const sent = (msg: JsonRpcMessage): CodexEntry => ({ k: "in", msg });
const notification = (method: string, params: Record<string, unknown>): CodexEntry => out({ method, params });

/** Recorded request ids start at 11, unlike the live adapter's, so every reply exercises the id mapping. */
function codexHandshake(start: "thread/start" | "thread/resume" = "thread/start"): CodexEntry[] {
  return [
    sent({ id: 11, method: "initialize", params: {} }),
    out({ id: 11, result: { userAgent: "codex/0.157.0", codexHome: "{{home}}/.codex" } }),
    sent({ method: "initialized", params: {} }),
    sent({ id: 12, method: "model/list", params: {} }),
    out({ id: 12, result: { data: scriptedCodexModels } }),
    sent({ id: 13, method: "config/read", params: {} }),
    out({ id: 13, result: { config: { mcp_servers: {} } } }),
    sent({ id: 14, method: start, params: { cwd: "{{workspace}}" } }),
    out({ id: 14, result: { thread: { id: thread }, model: "gpt-test" } }),
  ];
}

function codexTurnStart(turn: string, requestId = 15): CodexEntry[] {
  return [
    sent({ id: requestId, method: "turn/start", params: {} }),
    out({ id: requestId, result: { turn: { id: turn } } }),
    notification("turn/started", { threadId: thread, turn: { id: turn } }),
  ];
}

const turnCompleted = (turn: string, status = "completed") => notification("turn/completed", { threadId: thread, turn: { id: turn, status } });
const killed: CodexEntry = { k: "exit", code: null, signal: "SIGTERM" };

function codexReply(): CodexTimeline {
  return codexTimeline([
    ...codexHandshake(),
    ...codexTurnStart("turn_1"),
    notification("item/agentMessage/delta", { threadId: thread, turnId: "turn_1", itemId: "msg_1", delta: "po" }),
    notification("item/completed", { threadId: thread, turnId: "turn_1", item: { type: "agentMessage", id: "msg_1", text: "pong" } }),
    turnCompleted("turn_1"),
    killed,
  ]);
}

function codexApproval(recorded: "accept" | "decline"): CodexTimeline {
  return codexTimeline([
    ...codexHandshake(),
    ...codexTurnStart("turn_1"),
    out({ id: 0, method: "item/commandExecution/requestApproval", params: { threadId: thread, turnId: "turn_1", itemId: "cmd_1", command: "touch ../outside/x", cwd: "{{workspace}}" } }),
    sent({ id: 0, result: { decision: recorded } }),
    turnCompleted("turn_1"),
    killed,
  ], `command-${recorded === "accept" ? "approved" : "declined"}`);
}

function codexAdapter(player: ReturnType<typeof playCodex>): CodexAppServerAdapter {
  return new CodexAppServerAdapter({ spawnProcess: player.spawn, onDiagnostic: quiet });
}

const contextUsage = { totalTokens: 1_200, maxTokens: 190_000, rawMaxTokens: 200_000 };
const claudeModel = { value: "claude-test", displayName: "Claude Test", description: "Fixture", supportsEffort: true, supportedEffortLevels: ["low", "high"] };
const prompt = (content: string): ClaudeEntry => ({ k: "prompt", message: { type: "user", message: { role: "user", content }, parent_tool_use_id: null, origin: { kind: "human" } } });
const frame = (value: Record<string, unknown>): ClaudeEntry => ({ k: "frame", frame: { session_id: "recorded-session", ...value } });
const success = frame({ type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: 2 }, total_cost_usd: 0.0012345678 });

function claudeAdapter(player: ReturnType<typeof playClaude>): ClaudeAgentAdapter {
  return new ClaudeAgentAdapter({ queryFactory: player.queryFactory, onDiagnostic: quiet, environment: {} });
}

/** An Edit of `file` that Claude first checks with the PreToolUse hooks and then asks the room about. */
function claudeEdit(file: string, hookDecision: Record<string, unknown>, permission: Record<string, unknown>): ClaudeEntry[] {
  const input = { file_path: file, old_string: "a", new_string: "b" };
  return [
    { k: "hook", id: "hook_1", input: { hook_event_name: "PreToolUse", session_id: "recorded-session", permission_mode: "default", transcript_path: "{{home}}/session.jsonl", cwd: "{{workspace}}", tool_name: "Edit", tool_input: input, tool_use_id: "toolu_1" } },
    { k: "hook.result", id: "hook_1", result: hookDecision },
    { k: "permission", id: "perm_1", toolName: "Edit", input, options: { toolUseID: "toolu_1", requestId: "perm_1" } },
    { k: "permission.result", id: "perm_1", result: permission },
  ];
}

const editScenario = (decision: "accept" | "decline"): Scenario => ({
  name: "edit",
  providers: ["claude"],
  prompts: ["Change a to b in a.txt"],
  steps: [step.start(), step.prompt(), step.approve(decision), step.waitFor("turn.completed"), step.stop()],
  expect: () => undefined,
});

describe("timeline format", () => {
  it("round-trips through JSONL and names the line of a malformed entry", () => {
    const timeline = codexReply();
    expect(parseTimeline(serializeTimeline(timeline))).toEqual(timeline);
    expect(() => parseTimeline('{"k":"out"}\n')).toThrow(/line 1 must be the meta line/);
    const meta = JSON.stringify(timeline.meta);
    expect(() => parseTimeline(`${meta}\n{"k":"frame","frame":{}}\n`)).toThrow(/line 2 has entry kind frame, which codex timelines do not use/);
    expect(() => parseTimeline(`${meta}\n\nnot json\n`)).toThrow(/line 3 is not JSON/);
  });

  it("expands placeholders in every string", () => {
    expect(expandPlaceholders({ a: ["{{workspace}}/x", "{{home}}/.codex"], b: { c: "{{tmp}}/{{tmp}}" }, n: 1 }, { workspace: "/w", home: "/h", tmp: "/t" }))
      .toEqual({ a: ["/w/x", "/h/.codex"], b: { c: "/t//t" }, n: 1 });
  });

  it("normalizes run-specific ids, durations and costs", () => {
    const events: AgentEvent[] = [
      { type: "turn.started", threadId: "a1b2", turnId: "x" },
      { type: "tool.completed", threadId: "a1b2", turnId: "x", itemId: "i", toolName: "Read", displayName: "Read file", status: "completed", durationMs: 37 },
      { type: "turn.usage", threadId: "a1b2", turnId: "x", tokens: 5, costUsd: 0.12345678 },
      { type: "input.requested", requestId: "r-9", toolUseId: "toolu", questions: [{ id: "r-9:0", header: "H", question: "Q?", options: [], multiSelect: false, allowFreeform: true }] },
      { type: "turn.started", threadId: "a1b2", turnId: "y" },
      { type: "turn.completed", threadId: "a1b2", turnId: "" },
    ];
    expect(normalizeEvents(events)).toEqual([
      { type: "turn.started", threadId: "<thread#1>", turnId: "<turn#1>" },
      { type: "tool.completed", threadId: "<thread#1>", turnId: "<turn#1>", itemId: "<item#1>", toolName: "Read", displayName: "Read file", status: "completed" },
      { type: "turn.usage", threadId: "<thread#1>", turnId: "<turn#1>", tokens: 5, costUsd: 0.123457 },
      { type: "input.requested", requestId: "<request#1>", toolUseId: "<toolUse#1>", questions: [{ id: "<request#1>:0", header: "H", question: "Q?", options: [], multiSelect: false, allowFreeform: true }] },
      { type: "turn.started", threadId: "<thread#1>", turnId: "<turn#2>" },
      { type: "turn.completed", threadId: "<thread#1>", turnId: "" },
    ]);
  });
});

describe("playCodex", () => {
  it("replays a reply, mapping recorded request ids to live ones", async () => {
    const { workspace: cwd } = await workspace();
    const player = playCodex(codexReply(), { workspace: cwd });
    const events = await runScenario(codexAdapter(player), scenarios.reply, { provider: "codex", cwd, player });
    player.assertConsumed();
    assertEventInvariants(events, { stderrErrors: player.stderrTexts() });
    scenarios.reply.expect(events);
    expect(normalizeEvents(events).map((event) => event.type)).toEqual(["agent.started", "turn.started", "agent.message.delta", "agent.message.completed", "turn.completed", "agent.exited"]);
  });

  it("throws with the entry index when the adapter writes something else", async () => {
    const { workspace: cwd } = await workspace();
    const player = playCodex(codexTimeline([...codexHandshake("thread/resume"), killed]), { workspace: cwd });
    const adapter = codexAdapter(player);
    await expect(runScenario(adapter, scenarios.reply, { provider: "codex", cwd, player }))
      .rejects.toThrow(/step 1 start; player at entry 7 of 10[\s\S]*Timeline mismatch at entry 7: adapter sent thread\/start request 4, expected thread\/resume request 14/);
    expect(() => player.assertConsumed()).toThrow(/Timeline mismatch at entry 7/);
    expect(player.failure()?.message).toMatch(/Preceding entries:\n {2}#2 in initialized notification[\s\S]*#6 out response to 13/);
    await adapter.stop();
  });

  it("fails when the adapter answers an approval differently", async () => {
    const { workspace: cwd } = await workspace();
    const accepted = playCodex(codexApproval("accept"), { workspace: cwd });
    const events = await runScenario(codexAdapter(accepted), scenarios["command-approved"], { provider: "codex", cwd, player: accepted });
    accepted.assertConsumed();
    assertEventInvariants(events);

    const player = playCodex(codexApproval("accept"), { workspace: cwd });
    const adapter = codexAdapter(player);
    await expect(runScenario(adapter, scenarios["command-declined"], { provider: "codex", cwd, player }))
      .rejects.toThrow(/Timeline mismatch at entry 13: adapter sent response to 0: \{"decision":"decline"\}, expected response to 0: \{"decision":"accept"\}/);
    await adapter.stop();
  });

  it("reports the step, the player cursor and the last events on a timeout", async () => {
    const { workspace: cwd } = await workspace();
    const player = playCodex(codexTimeline([...codexHandshake(), ...codexTurnStart("turn_1")]), { workspace: cwd });
    const adapter = codexAdapter(player);
    const failure = await runScenario(adapter, scenarios.reply, { provider: "codex", cwd, player, waitTimeoutMs: 100 }).then(() => new Error("expected a timeout"), (error: unknown) => error as Error);
    expect(failure.message).toMatch(/Scenario reply \(codex\) step 3 waitFor\(turn\.completed\); player at entry 12 of 12; last events:\n {2}\{"type":"agent\.started"[\s\S]*"turn\.started"[\s\S]*timed out after 100 ms/);
    await adapter.stop();
  });

  it("delivers stderr and lets invariants accept errors that quote it", async () => {
    const { workspace: cwd } = await workspace();
    // Before the thread starts, so it is played before the scenario stops Codex.
    const handshake = codexHandshake();
    const player = playCodex(codexTimeline([...handshake.slice(0, 2), { k: "stderr", text: "warning: rate limited\n" }, ...handshake.slice(2), killed]), { workspace: cwd });
    const adapter = codexAdapter(player);
    const run = runScenario(adapter, { ...scenarios.reply, steps: [step.start(), step.stop()] }, { provider: "codex", cwd, player });
    const events = await run;
    player.assertConsumed();
    expect(player.stderrTexts()).toEqual(["warning: rate limited\n"]);
    const legacy: AgentEvent[] = [...events.slice(0, 1), { type: "agent.error", message: "warning: rate limited" }];
    expect(() => assertEventInvariants(legacy)).toThrow(/no agent\.error/);
    assertEventInvariants(legacy, { stderrErrors: player.stderrTexts() });
  });
});

describe("playClaude", () => {
  it("answers getContextUsage out of order, from its recorded result", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      // Recorded first, but asked for only after the turn completes.
      { k: "call", method: "getContextUsage", result: contextUsage },
      { k: "call", method: "supportedModels", result: [claudeModel] },
      frame({ type: "system", subtype: "init" }),
      prompt("Reply with exactly the word pong and nothing else."),
      frame({ type: "assistant", parent_tool_use_id: null, message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "pong" }] } }),
      success,
      { k: "call", method: "close" },
    ]), { workspace: cwd });
    const scenario: Scenario = { ...scenarios.reply, steps: [step.start(), step.prompt(), step.waitFor("turn.completed"), step.waitFor("context.usage"), step.stop()] };
    const events = await runScenario(claudeAdapter(player), scenario, { provider: "claude", cwd, player });
    player.assertConsumed();
    assertEventInvariants(events);
    scenarios.reply.expect(events);
    expect(events).toContainEqual({ type: "context.usage", threadId: expect.any(String), usedTokens: 1_200, windowTokens: 200_000 });
    expect(normalizeEvents(events)).toContainEqual({ type: "turn.usage", threadId: "<thread#1>", turnId: "<turn#1>", tokens: 12, costUsd: 0.001235 });
    expect(player.options().settingSources).toEqual([]);
  });

  it("answers initializationResult from its recording, so skill shell is turned on in the recorded order", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      { k: "call", method: "initializationResult", result: { claude_code_version: "2.1.346", hooks_applied: true } },
      { k: "call", method: "applyFlagSettings", args: [{ disableSkillShellExecution: false }] },
      frame({ type: "system", subtype: "init" }),
      prompt("Reply with exactly the word pong and nothing else."),
      frame({ type: "assistant", parent_tool_use_id: null, message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "pong" }] } }),
      success,
      { k: "call", method: "close" },
    ]), { workspace: cwd });
    const events = await runScenario(claudeAdapter(player), scenarios.reply, { provider: "claude", cwd, player });
    player.assertConsumed();
    scenarios.reply.expect(events);
    expect(player.options().settings).toEqual({ disableSkillShellExecution: true, autoMemoryEnabled: false, disableClaudeAiConnectors: true, permissions: { disableAutoMode: "disable" } });
  });

  it("expands {{workspace}} so a recorded Edit inside it passes the real workspace guard", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      prompt("Change a to b in a.txt"),
      ...claudeEdit("{{workspace}}/a.txt", {}, { behavior: "allow" }),
      success,
      { k: "call", method: "close" },
    ]), { workspace: cwd });
    const events = await runScenario(claudeAdapter(player), editScenario("accept"), { provider: "claude", cwd, player });
    player.assertConsumed();
    assertEventInvariants(events);
    expect(events).toContainEqual(expect.objectContaining({ type: "approval.requested", requestId: "perm_1", details: expect.objectContaining({ input: expect.objectContaining({ file_path: `${cwd}/a.txt` }) }) }));
    expect(events).toContainEqual({ type: "approval.resolved", requestId: "perm_1", decision: "accept" });
  });

  it("fails when a recorded path no longer means the same place", async () => {
    const { workspace: cwd } = await workspace();
    // A literal path, as an unscrubbed fixture would hold, is outside the replay's workspace and denied.
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      prompt("Change a to b in a.txt"),
      ...claudeEdit("/workspace/a.txt", {}, { behavior: "allow" }),
    ]), { workspace: cwd });
    const adapter = claudeAdapter(player);
    await expect(runScenario(adapter, editScenario("accept"), { provider: "claude", cwd, player }))
      .rejects.toThrow(/Timeline mismatch at entry 3: adapter sent hook output \{"hookSpecificOutput":\{"hookEventName":"PreToolUse","permissionDecision":"deny"/);
    await adapter.stop();
  });

  it("fails when the adapter answers a permission differently", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      prompt("Change a to b in a.txt"),
      ...claudeEdit("{{workspace}}/a.txt", {}, { behavior: "allow" }),
      success,
      { k: "call", method: "close" },
    ]), { workspace: cwd });
    const adapter = claudeAdapter(player);
    await expect(runScenario(adapter, editScenario("decline"), { provider: "claude", cwd, player }))
      .rejects.toThrow(/Timeline mismatch at entry 5: adapter sent permission perm_1 answered \{"behavior":"deny"\}, expected permission.result perm_1/);
    await adapter.stop();
  });

  it("checks ordered calls and the prompt's origin", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      { k: "call", method: "interrupt" },
      prompt("hello"),
    ]), { workspace: cwd });
    const adapter = claudeAdapter(player);
    const scenario: Scenario = { name: "hello", providers: ["claude"], prompts: ["hello"], steps: [step.start(), step.prompt(), step.waitFor("turn.completed")], expect: () => undefined };
    await expect(runScenario(adapter, scenario, { provider: "claude", cwd, player }))
      .rejects.toThrow(/Timeline mismatch at entry 1: adapter sent prompt "hello", expected call interrupt/);
    await adapter.stop();

    const unattributed = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      { k: "prompt", message: { type: "user", message: { role: "user", content: "hello" }, parent_tool_use_id: null } },
    ]), { workspace: cwd });
    const second = claudeAdapter(unattributed);
    await expect(runScenario(second, scenario, { provider: "claude", cwd, player: unattributed }))
      .rejects.toThrow(/adapter sent prompt "hello" with origin \{"kind":"human"\}, expected prompt "hello" with origin undefined/);
    await second.stop();
  });

  it("returns a recorded mode answer, so the adapter records the mode Claude Code reported", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      { k: "call", method: "setPermissionMode", args: ["acceptEdits"], result: { mode: "plan" } },
      { k: "call", method: "setPermissionMode", args: ["default"] },
    ]), { workspace: cwd });
    const adapter = claudeAdapter(player);
    await adapter.start({ cwd });
    await adapter.setPermissionMode("auto-edit");
    expect(adapter.configuration().permissionMode).toBe("plan");
    // A recorded call without a result is an answer that names no mode.
    await adapter.setPermissionMode("ask");
    expect(adapter.configuration().permissionMode).toBe("ask");
    player.assertConsumed();
    await adapter.stop();
  });

  it("ends the stream on an end entry, so an exit mid-turn completes the turn", async () => {
    const { workspace: cwd } = await workspace();
    const player = playClaude(claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      prompt("hello"),
      { k: "end", error: "Claude Code process exited with code 1" },
    ]), { workspace: cwd });
    const scenario: Scenario = { name: "exit", providers: ["claude"], prompts: ["hello"], steps: [step.start(), step.prompt(), step.waitFor("agent.exited")], expect: () => undefined };
    const events = await runScenario(claudeAdapter(player), scenario, { provider: "claude", cwd, player });
    player.assertConsumed();
    expect(events.map((event) => event.type)).toEqual(["agent.started", "turn.started", "agent.error", "turn.completed", "agent.exited"]);
    assertEventInvariants(events, { allowErrors: true });
  });
});

describe("assertEventInvariants", () => {
  const started = (turnId: string): AgentEvent => ({ type: "turn.started", threadId: "t", turnId });
  const completed = (turnId: string): AgentEvent => ({ type: "turn.completed", threadId: "t", turnId, status: "completed" });
  const requested: AgentEvent = { type: "approval.requested", requestId: 7, approvalKind: "x", details: {} };
  const asked: AgentEvent = { type: "input.requested", requestId: "q", toolUseId: "u", questions: [] };

  it("accepts a well-formed stream", () => {
    assertEventInvariants([
      { type: "agent.started", threadId: "t" }, started("a"),
      { type: "agent.message.delta", threadId: "t", turnId: "a", itemId: "m", text: "h" },
      { type: "agent.message.completed", threadId: "t", turnId: "a", itemId: "m", text: "hi" },
      requested, { type: "approval.resolved", requestId: "7", decision: "accept" },
      asked, { type: "input.answered", requestId: "q", answers: {} },
      { type: "turn.usage", threadId: "t", turnId: "a", tokens: 0, costUsd: 0 },
      completed("a"), { type: "context.usage", threadId: "t", usedTokens: 10, windowTokens: 10 },
      started("b"), completed("b"), { type: "agent.exited", exitCode: 0, signal: null },
    ]);
  });

  it.each<[string, AgentEvent[], RegExp]>([
    ["two open turns", [started("a"), started("b")], /"at most one open turn" broken at event 1.*turn a is still open/],
    ["a completion without a start", [completed("a")], /"turn.completed matches an open turn.started" broken at event 0.*no turn is open/],
    ["a completion of another turn", [started("a"), completed("b")], /"turn.completed matches an open turn.started" broken at event 1.*the open turn is a/],
    ["a delta after its item completed", [
      { type: "agent.reasoning.completed", threadId: "t", turnId: "a", itemId: "r", text: "x" },
      { type: "agent.reasoning.delta", threadId: "t", turnId: "a", itemId: "r", text: "y" },
    ], /"deltas precede their completed item" broken at event 1.*item r completed at event 0/],
    ["command output after the command exited", [
      { type: "command.exited", threadId: "t", turnId: "a", itemId: "c", exitCode: 0 },
      { type: "command.output", threadId: "t", turnId: "a", itemId: "c", text: "late" },
    ], /"deltas precede their completed item" broken at event 1/],
    ["a resolution of an unknown approval", [{ type: "approval.resolved", requestId: 3, decision: "accept" }], /"every resolution refers to a request, exactly once" broken at event 0.*approval 3 was never requested/],
    ["a second resolution", [requested, { type: "approval.resolved", requestId: 7, decision: "accept" }, { type: "approval.resolved", requestId: 7, decision: "cancel" }], /exactly once" broken at event 2.*approval 7 was already resolved/],
    ["an answer and a cancel", [asked, { type: "input.answered", requestId: "q", answers: {} }, { type: "input.cancelled", requestId: "q" }], /exactly once" broken at event 2.*input q was already answered or cancelled/],
    ["a cancel of an unknown question", [{ type: "input.cancelled", requestId: "z" }], /exactly once" broken at event 0.*input z was never requested/],
    ["a repeated request", [requested, requested], /"approval and input ids are requested once" broken at event 1/],
    ["an event after agent.exited", [{ type: "agent.exited", exitCode: null, signal: "SIGTERM" }, { type: "agent.started", threadId: "t" }], /"no events after agent.exited" broken at event 1/],
    ["an agent.error", [{ type: "agent.error", message: "boom" }], /"no agent.error" broken at event 0.*boom/],
    ["negative tokens", [{ type: "turn.usage", threadId: "t", turnId: "a", tokens: -1 }], /"usage is not negative" broken at event 0/],
    ["a negative cost", [{ type: "turn.usage", threadId: "t", turnId: "a", tokens: 1, costUsd: -0.5 }], /"usage is not negative" broken at event 0/],
    ["negative context", [{ type: "context.usage", threadId: "t", usedTokens: -1, windowTokens: 10 }], /"usage is not negative" broken at event 0/],
    ["more context than the window", [{ type: "context.usage", threadId: "t", usedTokens: 11, windowTokens: 10 }], /"context used fits the window" broken at event 0.*11 > 10/],
  ])("rejects %s", (_name, events, message) => {
    expect(() => assertEventInvariants(events)).toThrow(message);
  });

  it("accepts errors when allowed", () => {
    assertEventInvariants([{ type: "agent.error", message: "boom" }], { allowErrors: true });
  });
});

describe("scenarios", () => {
  it("defines every scenario the recorder needs, each ending in stop", () => {
    expect(Object.keys(scenarios).sort()).toEqual(["approval-then-interrupt", "command-approved", "command-declined", "compact", "interrupt-running-command", "question", "reply", "resume", "steer"]);
    for (const [name, scenario] of Object.entries(scenarios) as Array<[string, Scenario]>) {
      expect(scenario.name).toBe(name);
      expect(scenario.steps[0]).toEqual({ step: "start" });
      expect(scenario.steps.at(-1)).toEqual({ step: "stop" });
      const texts = scenario.steps.filter((current) => current.step === "prompt" || current.step === "steer").length;
      expect(scenario.prompts).toHaveLength(texts);
    }
    expect(scenarios.question.providers).toEqual(["claude"]);
  });

  it("refuses a provider the scenario is not for", async () => {
    const { workspace: cwd } = await workspace();
    const player = playCodex(codexReply(), { workspace: cwd });
    await expect(runScenario(codexAdapter(player), scenarios.question, { provider: "codex", cwd, player })).rejects.toThrow(/does not run on codex/);
  });
});

describe("scrubber", () => {
  const alice = (cwd: string, root: string) => createScrubContext({ workspace: cwd, home: "/Users/alice", tmp: root, username: "alice", hostname: "alice-mbp.local" });
  const text = (value: unknown) => JSON.stringify(value);

  it("turns paths into placeholders and redacts secrets, emails and machine names", async () => {
    const { workspace: cwd, root } = await workspace();
    // The workspace as the recorder may have been given it, before realpath (/var/... rather than /private/var/... on macOS).
    const given = path.join(tmpdir(), path.basename(root), "workspace");
    const output = [
      `cat /Users/alice/.ssh/config in ${cwd} and ${given}/src/a.ts, scratch ${root}/x`,
      "mail alice@corp.io, keep fixture@example.com",
      "sk-ant-api03-SECRETSECRETSECRET sk-proj-ABCDEFGHIJKLMNOPQRST",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl Authorization: Bearer abcdefghijklmnop",
      "built on alice-mbp.local by alice; a benefit of aliceville stays",
    ].join("\n");
    const entry: CodexEntry = out({ method: "item/completed", params: { threadId: thread, turnId: "turn_1", item: { type: "commandExecution", id: "cmd_1", command: "cat /Users/alice/.ssh/config", cwd, aggregatedOutput: output } } });
    const scrubbed = scrubEntry(entry, createScrubContext({ workspace: given, home: "/Users/alice", tmp: root, username: "alice", hostname: "alice-mbp.local" }));
    const item = (scrubbed.k === "out" ? scrubbed.msg.params : undefined) as { item: { cwd: string; aggregatedOutput: string; command: string } };
    expect(item.item.cwd).toBe("{{workspace}}");
    expect(item.item.command).toBe("cat {{home}}/.ssh/config");
    expect(item.item.aggregatedOutput.split("\n")).toEqual([
      "cat {{home}}/.ssh/config in {{workspace}} and {{workspace}}/src/a.ts, scratch {{tmp}}/x",
      "mail [REDACTED], keep fixture@example.com",
      "[REDACTED] [REDACTED]",
      "[REDACTED] Authorization: Bearer [REDACTED]",
      "built on host by user; a benefit of aliceville stays",
    ]);
    expect(findLeaks(text(scrubbed))).toEqual([]);
    expect(findLeaks(text(entry))).toEqual(expect.arrayContaining(["alice@corp.io", "/Users/alice", "sk-proj-ABCDEFGHIJKLMNOPQRST"]));
  });

  it("blanks account notifications, account answers and rate limits", async () => {
    const { workspace: cwd, root } = await workspace();
    const context = alice(cwd, root);
    expect(scrubEntry(out({ method: "account/updated", params: { authMode: "chatgpt", planType: "pro", email: "alice@corp.io" } }), context))
      .toEqual(out({ method: "account/updated", params: {} }));
    expect(scrubEntry(out({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 40 } } } }), context))
      .toEqual(out({ method: "account/rateLimits/updated", params: {} }));
    expect(scrubEntry(sent({ id: 9, method: "account/read", params: { refreshToken: true } }), context)).toEqual(sent({ id: 9, method: "account/read", params: {} }));
    expect(scrubEntry(out({ id: 9, result: { account: { type: "chatgpt", email: "alice@corp.io", planType: "pro" } } }), context)).toEqual(out({ id: 9, result: {} }));
    expect(scrubEntry(out({ id: 10, result: { ok: true, rateLimitsByLimitId: { codex: { usedPercent: 1 } } } }), context))
      .toEqual(out({ id: 10, result: { ok: true, rateLimitsByLimitId: {} } }));
  });

  it("reduces the initialize answer and numbers MCP servers", async () => {
    const { workspace: cwd, root } = await workspace();
    const context = alice(cwd, root);
    expect(scrubEntry(out({ id: 1, result: { userAgent: "codex_cli_rs/0.157.0 (Mac OS 26.3.0; arm64) iTerm.app/3.5 (multicode; 0.1.0)", codexHome: "/opt/codex-home", platformOs: "macos" } }), context))
      .toEqual(out({ id: 1, result: { userAgent: "codex_cli_rs/0.157.0", codexHome: "{{home}}/.codex", platformOs: "macos" } }));
    expect(scrubEntry(out({ method: "mcpServer/startupStatus/updated", params: { threadId: null, name: "acme-internal", status: "ready", error: null } }), context))
      .toEqual(out({ method: "mcpServer/startupStatus/updated", params: { threadId: null, name: "mcp-1", status: "ready", error: null } }));
    const call = scrubEntry(notification("item/started", { item: { type: "mcpToolCall", id: "t1", server: "acme-internal", tool: "deploy" } }), context);
    const other = scrubEntry(notification("item/started", { item: { type: "mcpToolCall", id: "t2", server: "billing", tool: "charge" } }), context);
    expect(text(call)).toContain('"server":"mcp-1"');
    expect(text(other)).toContain('"server":"mcp-2"');
  });

  it("neutralizes the Claude metadata MultiCode never reads", async () => {
    const { workspace: cwd, root } = await workspace();
    const context = alice(cwd, root);
    const init = scrubEntry(frame({
      type: "system",
      subtype: "init",
      apiKeySource: "ANTHROPIC_API_KEY",
      claude_code_version: "2.1.341",
      cwd,
      tools: ["Bash", "Edit", "mcp__acme-internal__deploy"],
      mcp_servers: [{ name: "acme-internal", status: "connected" }],
      plugins: [{ name: "secret-plugin", path: "/Users/alice/.claude/plugins/secret-plugin" }],
      skills: ["alice-notes"],
      slash_commands: ["compact", "acme:deploy"],
      agents: ["reviewer"],
      model: "claude-test",
    }), context);
    expect(init).toEqual(frame({
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      claude_code_version: "2.1.341",
      cwd: "{{workspace}}",
      tools: ["Bash", "Edit"],
      mcp_servers: [],
      plugins: [],
      skills: [],
      slash_commands: [],
      agents: [],
      model: "claude-test",
    }));
    const toolUse = scrubEntry(frame({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "u", name: "mcp__acme-internal__deploy", input: {} }] } }), context);
    expect(text(toolUse)).toContain('"name":"mcp__mcp-1__deploy"');
    expect(scrubEntry({ k: "call", method: "getContextUsage", result: { ...contextUsage, memoryFiles: [{ path: "/Users/alice/CLAUDE.md" }], mcpTools: [{ name: "x" }] } }, context))
      .toEqual({ k: "call", method: "getContextUsage", result: contextUsage });
    expect(scrubEntry({ k: "call", method: "initializationResult", result: { claude_code_version: "2.1.346", hooks_applied: true, account: { email: "alice@example.com" }, commands: [{ name: "deploy" }] } }, context))
      .toEqual({ k: "call", method: "initializationResult", result: { claude_code_version: "2.1.346", hooks_applied: true } });
    const hook = scrubEntry({ k: "hook", id: "h", input: { hook_event_name: "PreToolUse", transcript_path: "/Users/alice/.claude/projects/-private-var-folders-x/abc.jsonl", cwd } }, context);
    expect(hook).toEqual({ k: "hook", id: "h", input: { hook_event_name: "PreToolUse", transcript_path: "{{home}}/.claude/projects/workspace/transcript.jsonl", cwd: "{{workspace}}" } });
  });

  it("marks a scrubbed timeline with the scrubber version", async () => {
    const { workspace: cwd, root } = await workspace();
    const raw = codexTimeline(codexReply().entries);
    const scrubbed = scrubTimeline({ ...raw, meta: { ...raw.meta, scrubbed: false } }, alice(cwd, root));
    expect(scrubbed.meta).toMatchObject({ scrubbed: true, scrubberVersion });
  });
});

describe("recorder", () => {
  const synthetic = (provider: "codex" | "claude", scenario: string) => {
    const found = syntheticFixtures().find((fixture) => fixture.timeline.meta.provider === provider && fixture.scenario === scenario);
    if (!found) throw new Error(`no synthetic ${provider} ${scenario}`);
    return found;
  };

  /** Records `timeline` by playing it to the real adapter through the tees, in a workspace of its own. */
  async function recordFromPlayer(timeline: Timeline, scenario: Scenario, from?: ReplayDirectories): Promise<{ recorded: Timeline; events: AgentEvent[]; from: ReplayDirectories }> {
    from ??= await workspace();
    const scrub = createScrubContext({ workspace: from.workspace, home: from.home, tmp: from.root, username: "user", hostname: "host" });
    if (timeline.meta.provider === "codex") {
      const player = playCodex(timeline as CodexTimeline, from);
      const recording = await recordScenario({ transport: { provider: "codex", spawn: player.spawn, options: { onDiagnostic: quiet } }, scenario, workspace: from.workspace, scrub, waitTimeoutMs: 2_000 });
      player.assertConsumed();
      return { recorded: recording.timeline, events: recording.events, from };
    }
    const player = playClaude(timeline as ClaudeTimeline, from);
    const recording = await recordScenario({ transport: { provider: "claude", queryFactory: player.queryFactory, options: { onDiagnostic: quiet, environment: {} } }, scenario, workspace: from.workspace, scrub, waitTimeoutMs: 2_000, sdkVersion: "0.3.239" });
    player.assertConsumed();
    return { recorded: recording.timeline, events: recording.events, from };
  }

  /** Replays a recorded timeline, after a trip through JSONL, in a different workspace. */
  async function replayElsewhere(recorded: Timeline, scenario: Scenario): Promise<AgentEvent[]> {
    const { workspace: cwd } = await workspace();
    const timeline = parseTimeline(serializeTimeline(recorded));
    const player = timeline.meta.provider === "codex" ? playCodex(timeline as CodexTimeline, { workspace: cwd }) : playClaude(timeline as ClaudeTimeline, { workspace: cwd });
    const adapter = "spawn" in player ? codexAdapter(player) : claudeAdapter(player);
    const events = await runScenario(adapter, scenario, { provider: timeline.meta.provider, cwd, player });
    await new Promise((resolve) => setImmediate(resolve));
    player.assertConsumed();
    assertEventInvariants(events, { stderrErrors: player.stderrTexts() });
    return events;
  }

  it.each([["codex", "command-approved"], ["claude", "command-approved"], ["claude", "question"], ["codex", "compact"]] as const)(
    "records a %s %s session through the tees that replays cleanly elsewhere",
    async (provider, name) => {
      const fixture = synthetic(provider, name);
      const scenario = scenarios[fixture.scenario];
      const { recorded, events, from } = await recordFromPlayer(fixture.timeline, scenario);
      expect(recorded.meta).toMatchObject({ provider, scenario: name, agentVersion: fixture.timeline.meta.agentVersion, scrubbed: true, scrubberVersion });
      const serialized = serializeTimeline(recorded);
      expect(serialized).not.toContain(from.root);
      expect(serialized).toContain("{{workspace}}");
      expect(findLeaks(serialized)).toEqual([]);
      const replayed = await replayElsewhere(recorded, scenario);
      scenario.expect(replayed);
      expect(normalizeEvents(replayed).map((event) => event.type)).toEqual(normalizeEvents(events).map((event) => event.type));
    },
  );

  it("turns a recorded Edit inside the workspace into {{workspace}}, so it replays as allow through the real guard", async () => {
    const edit = (cwd: string): ClaudeTimeline => claudeTimeline([
      { k: "call", method: "supportedModels", result: [claudeModel] },
      prompt("Change a to b in a.txt"),
      frame({ type: "system", subtype: "init", claude_code_version: "2.1.341", cwd }),
      ...expandPlaceholders(claudeEdit("{{workspace}}/a.txt", {}, { behavior: "allow" }), { workspace: cwd, home: cwd, tmp: cwd }),
      success,
      { k: "call", method: "close" },
    ], "edit");
    // Played with the recording machine's real path, as a live session would be.
    const from = await workspace();
    const { recorded } = await recordFromPlayer(edit(from.workspace), editScenario("accept"), from);
    const permission = recorded.entries.find((entry) => entry.k === "permission");
    expect(permission).toMatchObject({ k: "permission", toolName: "Edit", input: { file_path: "{{workspace}}/a.txt" } });
    expect(recorded.entries).toContainEqual(expect.objectContaining({ k: "permission.result", result: expect.objectContaining({ behavior: "allow" }) }));
    const replayed = await replayElsewhere(recorded, editScenario("accept"));
    expect(replayed).toContainEqual(expect.objectContaining({ type: "approval.resolved", decision: "accept" }));
  });

  it("records a kill as the adapter's signal, skips stdout noise, and records stderr", async () => {
    const fake = scriptedCodex();
    const entries: CodexEntry[] = [];
    const spawn = teeCodexSpawn(fake.spawn, (entry) => entries.push(entry));
    const child = spawn("codex", ["app-server"], { cwd: "/" });
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.write(`${JSON.stringify({ id: 1, method: "initialize", params: {} })}\n`);
    fake.send({ id: 1, result: { userAgent: "codex_cli_rs/0.157.0" } });
    fake.sendLine("not json");
    fake.stderr("warning: something\n");
    await fake.flush();
    child.kill("SIGTERM");
    // Codex traps SIGTERM and exits cleanly; replay must still wait for the kill.
    fake.exit(0, null);
    await fake.flush();
    expect(entries).toEqual([
      { k: "in", msg: { id: 1, method: "initialize", params: {} } },
      { k: "out", msg: { id: 1, result: { userAgent: "codex_cli_rs/0.157.0" } } },
      { k: "stderr", text: "warning: something\n" },
      { k: "exit", code: null, signal: "SIGTERM" },
    ]);
    expect(() => spawn("codex", [], { cwd: "/" })).toThrow(/records one Codex process/);
  });

  it("records Claude prompts without their ids, permission aborts, and calls in order", async () => {
    const fake = fakeQueryFactory();
    const entries: ClaudeEntry[] = [];
    const factory = teeClaudeQueryFactory(fake.factory, (entry) => entries.push(entry));
    const user = { type: "user" as const, message: { role: "user" as const, content: "hi" }, parent_tool_use_id: null, uuid: "00000000-0000-4000-8000-000000000001" as const, session_id: "s" };
    const query = factory({
      prompt: (async function* () { yield user; })(),
      options: { canUseTool: () => new Promise(() => undefined) },
    });
    const prompts = fake.prompts();
    await prompts.next();
    const controller = new AbortController();
    void fake.options().canUseTool?.("Bash", { command: "ls" }, { signal: controller.signal, toolUseID: "toolu_1", requestId: "perm_1" });
    controller.abort();
    await query.setModel("claude-test");
    fake.query.answerPermissionMode = async () => ({ mode: "plan" });
    await expect(query.setPermissionMode("acceptEdits")).resolves.toEqual({ mode: "plan" });
    await query.interrupt();
    query.close();
    expect(entries).toEqual([
      { k: "prompt", message: { type: "user", message: { role: "user", content: "hi" }, parent_tool_use_id: null } },
      { k: "permission", id: "perm_1", toolName: "Bash", input: { command: "ls" }, options: { toolUseID: "toolu_1", requestId: "perm_1" } },
      { k: "abort", id: "perm_1" },
      { k: "call", method: "setModel", args: ["claude-test"] },
      // The answer names the mode Claude Code reports in effect.
      { k: "call", method: "setPermissionMode", args: ["acceptEdits"], result: { mode: "plan" } },
      { k: "call", method: "interrupt" },
      { k: "call", method: "close" },
    ]);
  });
});
