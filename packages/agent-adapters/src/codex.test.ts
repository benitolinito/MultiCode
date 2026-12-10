import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CodexAppServerAdapter, codexContextUsage, codexModels, codexTokenUsage, normalizeCodexMessage } from "./codex.js";

describe("normalizeCodexMessage", () => {
  it("turns Codex plan updates into a checklist", () => {
    expect(normalizeCodexMessage({ method: "turn/plan/updated", params: { threadId: "t", turnId: "u", explanation: "Two steps", plan: [
      { step: "Find the bug", status: "completed" },
      { step: "Patch it", status: "inProgress" },
      { step: "Test", status: "pending" },
      { step: "", status: "pending" },
    ] } })).toEqual({ type: "plan.updated", threadId: "t", turnId: "u", explanation: "Two steps", items: [
      { text: "Find the bug", status: "completed" },
      { text: "Patch it", status: "in_progress" },
      { text: "Test", status: "pending" },
    ] });
  });

  it("reads the cached Codex model catalog shape used when refresh fails", () => {
    expect(codexModels({
      models: [{
        slug: "gpt-5.6-sol",
        display_name: "GPT-5.6-Sol",
        description: "Frontier model",
        default_reasoning_level: "low",
        supported_reasoning_levels: [{ effort: "low", description: "Fast" }, { effort: "high", description: "Deep" }],
      }],
    })).toEqual([{
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      description: "Frontier model",
      isDefault: false,
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }, { reasoningEffort: "high", description: "Deep" }],
    }]);
  });

  it("normalizes agent message deltas", () => {
    expect(
      normalizeCodexMessage({
        method: "item/agentMessage/delta",
        params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1", delta: "hello" },
      }),
    ).toEqual({
      type: "agent.message.delta",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "item_1",
      text: "hello",
    });
  });

  it("preserves approval request IDs for a later response", () => {
    expect(
      normalizeCodexMessage({
        id: 91,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_1", command: "npm test" },
      }),
    ).toEqual({
      type: "approval.requested",
      requestId: 91,
      approvalKind: "item/commandExecution/requestApproval",
      details: { threadId: "thr_1", command: "npm test" },
    });
  });

  it("responds to a pending approval once and publishes its resolution", async () => {
    const writes: string[] = [];
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (value: string) => void } };
      handleLine: (line: string) => void;
    };
    internals.process = { stdin: { writable: true, write: (value) => { writes.push(value); } } };
    internals.handleLine(JSON.stringify({
      id: 91,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_1", command: "npm test" },
    }));

    const events = adapter.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: 91 } });
    await adapter.resolveApproval(91, "accept");

    expect(JSON.parse(writes[0] as string)).toEqual({ id: 91, result: { decision: "accept" } });
    await expect(events.next()).resolves.toEqual({ value: { type: "approval.resolved", requestId: 91, decision: "accept" }, done: false });
    await expect(adapter.resolveApproval(91, "decline")).rejects.toThrow("no longer pending");
  });

  it("answers a permissions request with a grant, not a decision", async () => {
    const writes: string[] = [];
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (value: string) => void } };
      handleLine: (line: string) => void;
    };
    internals.process = { stdin: { writable: true, write: (value) => { writes.push(value); } } };
    const permissions = { network: { enabled: true } };
    const request = (id: number) => internals.handleLine(JSON.stringify({
      id,
      method: "item/permissions/requestApproval",
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1", cwd: "/w", startedAtMs: 0, permissions },
    }));
    request(7);
    request(8);
    await adapter.resolveApproval(7, "accept");
    await adapter.resolveApproval(8, "decline");
    expect(writes.map((line) => JSON.parse(line))).toEqual([
      { id: 7, result: { permissions, scope: "turn" } },
      { id: 8, result: { permissions: {} } },
    ]);
  });

  it("replies to server requests it cannot route instead of leaving Codex waiting", async () => {
    const writes: string[] = [];
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (value: string) => void } };
      handleLine: (line: string) => void;
    };
    internals.process = { stdin: { writable: true, write: (value) => { writes.push(value); } } };
    internals.handleLine(JSON.stringify({ id: 3, method: "mcpServer/elicitation/request", params: { threadId: "thr_1" } }));
    internals.handleLine(JSON.stringify({ id: 4, method: "item/tool/requestUserInput", params: { threadId: "thr_1" } }));
    expect(writes.map((line) => JSON.parse(line))).toEqual([
      { id: 3, result: { action: "decline" } },
      { id: 4, error: { code: -32601, message: "MultiCode does not support item/tool/requestUserInput" } },
    ]);
    const events = adapter.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.error", message: expect.stringContaining("mcpServer/elicitation/request") } });
    await expect(adapter.resolveApproval(3, "accept")).rejects.toThrow("no longer pending");
  });

  it("normalizes streamed Codex reasoning summaries", () => {
    expect(
      normalizeCodexMessage({
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: "thr_1", turnId: "turn_1", itemId: "reason_1", delta: "Inspecting the code" },
      }),
    ).toEqual({
      type: "agent.reasoning.delta",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "reason_1",
      text: "Inspecting the code",
    });
  });

  it("normalizes completed Codex reasoning summaries", () => {
    expect(
      normalizeCodexMessage({
        method: "item/completed",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          item: { type: "reasoning", id: "reason_1", summary: ["Inspecting", "Implementing"] },
        },
      }),
    ).toEqual({
      type: "agent.reasoning.completed",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "reason_1",
      text: "Inspecting\nImplementing",
    });
  });

  it("passes per-turn model and reasoning overrides to Codex", async () => {
    const writes: string[] = [];
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (value: string) => void } };
      threadId: string;
      handleLine: (line: string) => void;
    };
    internals.process = { stdin: { writable: true, write: (value) => { writes.push(value); } } };
    internals.threadId = "thr_1";

    const result = adapter.sendPrompt({
      promptId: "prompt_1",
      text: "Fix the test",
      model: "gpt-5.6-terra",
      effort: "high",
    });
    const request = JSON.parse(writes[0] as string);
    expect(request).toMatchObject({
      method: "turn/start",
      params: { threadId: "thr_1", model: "gpt-5.6-terra", effort: "high" },
    });
    internals.handleLine(JSON.stringify({ id: request.id, result: { turn: { id: "turn_1" } } }));
    await expect(result).resolves.toEqual({ turnId: "turn_1" });
  });

  it("steers the active turn without starting a new turn", async () => {
    const writes: string[] = [];
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (value: string) => void } };
      threadId: string;
      activeTurnId: string;
      handleLine: (line: string) => void;
    };
    internals.process = { stdin: { writable: true, write: (value) => { writes.push(value); } } };
    internals.threadId = "thr_1";
    internals.activeTurnId = "turn_1";

    const result = adapter.steer({ promptId: "prompt_2", text: "Focus on the failing test" });
    const request = JSON.parse(writes[0] as string);
    expect(request).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thr_1",
        expectedTurnId: "turn_1",
        input: [{ type: "text", text: "Focus on the failing test" }],
      },
    });
    internals.handleLine(JSON.stringify({ id: request.id, result: { turnId: "turn_1" } }));
    await expect(result).resolves.toEqual({ turnId: "turn_1" });
  });

  it("compacts with thread/compact/start and runs the turn Codex opens for it", async () => {
    const writes: string[] = [];
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (value: string) => void } };
      threadId: string;
      activeTurnId: string | undefined;
      handleLine: (line: string) => void;
    };
    internals.process = { stdin: { writable: true, write: (value) => { writes.push(value); } } };
    internals.threadId = "thr_1";

    const result = adapter.sendPrompt({ promptId: "prompt_3", text: " /compact " });
    const request = JSON.parse(writes[0] as string);
    expect(request).toMatchObject({ method: "thread/compact/start", params: { threadId: "thr_1" } });
    // Codex announces the compaction turn as the request returns, in either order.
    internals.handleLine(JSON.stringify({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_9", status: "inProgress" } } }));
    internals.handleLine(JSON.stringify({ id: request.id, result: {} }));
    await expect(result).resolves.toEqual({ turnId: "turn_9" });
    expect(internals.activeTurnId).toBe("turn_9");

    // A compaction that starts and finishes before the request returns leaves no turn marked active.
    internals.activeTurnId = undefined;
    const quick = adapter.sendPrompt({ promptId: "prompt_4", text: "/compact" });
    const second = JSON.parse(writes[1] as string);
    internals.handleLine(JSON.stringify({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_10" } } }));
    internals.handleLine(JSON.stringify({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_10", status: "failed" } } }));
    internals.handleLine(JSON.stringify({ id: second.id, result: {} }));
    await expect(quick).resolves.toEqual({ turnId: "turn_10" });
    expect(internals.activeTurnId).toBeUndefined();
  });

  it("continues a previous thread, and starts a new one when Codex no longer has it", async () => {
    // A stand-in app-server that knows one thread.
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-fake-codex-"));
    const executable = path.join(directory, "codex");
    await writeFile(executable, `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n");
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  // The room's policy, never whatever the host's own Codex config says.
  if ((method === "thread/resume" || method === "thread/start") && (params.approvalPolicy !== "on-request" || params.sandbox !== "workspace-write" || params.approvalsReviewer !== "user")) {
    return process.stdout.write(JSON.stringify({ id, error: { message: "missing room policy" } }) + "\\n");
  }
  if (method === "thread/resume") {
    if (params.threadId !== "thr_known" || params.excludeTurns !== true) return process.stdout.write(JSON.stringify({ id, error: { message: "no rollout found" } }) + "\\n");
    return reply(id, { thread: { id: "thr_known" }, model: "gpt-x", reasoningEffort: "low" });
  }
  if (method === "thread/start") return reply(id, { thread: { id: "thr_new" }, model: "gpt-x", reasoningEffort: "high" });
  reply(id, {});
});
`);
    await chmod(executable, 0o755);

    const resumed = new CodexAppServerAdapter(executable, undefined, "thr_known");
    await expect(resumed.start({ cwd: directory })).resolves.toEqual({ threadId: "thr_known" });
    expect(resumed.configuration()).toMatchObject({ model: "gpt-x", effort: "low" });
    await resumed.stop();

    const gone = new CodexAppServerAdapter(executable, undefined, "thr_gone");
    await expect(gone.start({ cwd: directory })).resolves.toEqual({ threadId: "thr_new" });
    const events = gone.events()[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({ type: "agent.error", message: expect.stringMatching(/starts a new one/) });
    await gone.stop();
  });

  it("shows a Codex compaction as a step", () => {
    const params = { threadId: "thr_1", turnId: "turn_9", item: { type: "contextCompaction", id: "c1" } };
    expect(normalizeCodexMessage({ method: "item/started", params })).toMatchObject({ type: "tool.started", toolName: "compact", displayName: "Compact", itemId: "c1" });
    expect(normalizeCodexMessage({ method: "item/completed", params })).toMatchObject({ type: "tool.completed", status: "completed" });
  });
});

describe("codexContextUsage", () => {
  it("measures the context from the latest call against the model's window", () => {
    expect(codexContextUsage({ threadId: "t", tokenUsage: { total: { totalTokens: 900_000 }, last: { totalTokens: 64_000 }, modelContextWindow: 272_000 } })).toEqual({ type: "context.usage", threadId: "t", usedTokens: 64_000, windowTokens: 272_000 });
    expect(codexContextUsage({ threadId: "t", tokenUsage: { last: { totalTokens: 10 }, modelContextWindow: null } })).toBeUndefined();
  });
});

describe("codexTokenUsage", () => {
  it("turns running thread totals into per-update usage, without charging resumed history", () => {
    const totals = new Map<string, number>();
    const update = (total: number, last: number, turnId = "u1") => codexTokenUsage({ threadId: "t", turnId, tokenUsage: { total: { totalTokens: total }, last: { totalTokens: last } } }, totals);
    expect(update(50_000, 1_200)).toEqual({ type: "turn.usage", threadId: "t", turnId: "u1", tokens: 1_200 });
    expect(update(52_000, 2_000)).toEqual({ type: "turn.usage", threadId: "t", turnId: "u1", tokens: 2_000 });
    expect(update(52_000, 2_000)).toBeUndefined();
    expect(update(53_000, 1_000, "u2")).toMatchObject({ turnId: "u2", tokens: 1_000 });
    expect(codexTokenUsage({ threadId: "t" }, totals)).toBeUndefined();
  });
});
