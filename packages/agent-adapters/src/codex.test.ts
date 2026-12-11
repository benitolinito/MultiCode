import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentEvent } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { CodexAppServerAdapter, codexContextUsage, codexModels, codexTokenUsage, normalizeCodexMessage, serverRequestRoute, serverRequestRouteFor } from "./codex.js";
import type { AgentDiagnostic } from "./diagnostics.js";
import { scriptedCodex, startScripted } from "./testing/fake-codex.js";

/** Every event until the adapter's stream ends. */
async function drain(adapter: CodexAppServerAdapter): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const event of adapter.events()) seen.push(event);
  return seen;
}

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
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const events = adapter.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.started" } });
    fake.send({
      id: 91,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_1", command: "npm test" },
    });

    await expect(events.next()).resolves.toMatchObject({ value: { type: "approval.requested", requestId: 91 } });
    await adapter.resolveApproval(91, "accept");

    expect(await fake.nextWrite()).toEqual({ id: 91, result: { decision: "accept" } });
    await expect(events.next()).resolves.toEqual({ value: { type: "approval.resolved", requestId: 91, decision: "accept" }, done: false });
    await expect(adapter.resolveApproval(91, "decline")).rejects.toThrow("no longer pending");
    await adapter.stop();
  });

  it("answers a permissions request with a grant, not a decision", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const permissions = { network: { enabled: true } };
    const request = (id: number) => fake.send({
      id,
      method: "item/permissions/requestApproval",
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "item_1", cwd: "/w", startedAtMs: 0, permissions },
    });
    request(7);
    request(8);
    await fake.flush();
    await adapter.resolveApproval(7, "accept");
    await adapter.resolveApproval(8, "decline");
    expect([await fake.nextWrite(), await fake.nextWrite()]).toEqual([
      { id: 7, result: { permissions, scope: "turn" } },
      { id: 8, result: { permissions: {} } },
    ]);
    await adapter.stop();
  });

  it("replies to server requests it cannot route instead of leaving Codex waiting", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    fake.send({ id: 3, method: "mcpServer/elicitation/request", params: { threadId: "thr_1" } });
    fake.send({ id: 4, method: "item/tool/requestUserInput", params: { threadId: "thr_1" } });
    expect([await fake.nextWrite(), await fake.nextWrite()]).toEqual([
      { id: 3, result: { action: "decline" } },
      { id: 4, error: { code: -32601, message: "MultiCode does not support item/tool/requestUserInput" } },
    ]);
    const events = adapter.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.started" } });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.error", message: expect.stringContaining("mcpServer/elicitation/request") } });
    await expect(adapter.resolveApproval(3, "accept")).rejects.toThrow("no longer pending");
    await adapter.stop();
  });

  it("answers every server request method by its route", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const methods = Object.keys(serverRequestRoute) as Array<keyof typeof serverRequestRoute>;
    methods.forEach((method, index) => fake.send({ id: 100 + index, method, params: { threadId: "thr_1" } }));
    await fake.flush();
    const replies = new Map(fake.written().filter((message) => typeof message.id === "number" && message.id >= 100).map((message) => [message.id, message]));
    for (const [index, method] of methods.entries()) {
      const reply = replies.get(100 + index);
      const route = serverRequestRoute[method];
      if (route === "approval") expect(reply, method).toBeUndefined();
      else if (route === "decline") expect(reply, method).toEqual({ id: 100 + index, result: { action: "decline" } });
      else expect(reply, method).toEqual({ id: 100 + index, error: { code: -32601, message: `MultiCode does not support ${method}` } });
    }
    await adapter.stop();
  });

  it("routes server requests newer than the vendored schema as before", () => {
    expect(serverRequestRouteFor("item/future/requestApproval")).toBe("approval");
    expect(serverRequestRouteFor("future/request")).toBe("unsupported");
    expect(serverRequestRouteFor("toString")).toBe("unsupported");
    expect(normalizeCodexMessage({ id: 9, method: "item/future/requestApproval", params: { threadId: "t" } })).toMatchObject({ type: "approval.requested", requestId: 9 });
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
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);

    const result = adapter.sendPrompt({
      promptId: "prompt_1",
      text: "Fix the test",
      model: "gpt-5.6-terra",
      effort: "high",
    });
    const request = await fake.nextWrite();
    expect(request).toMatchObject({
      method: "turn/start",
      params: { threadId: "thr_1", model: "gpt-5.6-terra", effort: "high" },
    });
    fake.send({ id: request.id as number, result: { turn: { id: "turn_1" } } });
    await expect(result).resolves.toEqual({ turnId: "turn_1" });
    await adapter.stop();
  });

  it("steers the active turn without starting a new turn", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    await expect(adapter.steer({ promptId: "prompt_0", text: "Too early" })).rejects.toThrow(/no active Codex turn/);
    const started = adapter.sendPrompt({ promptId: "prompt_1", text: "Fix it" });
    fake.send({ id: (await fake.nextWrite()).id as number, result: { turn: { id: "turn_1" } } });
    await started;

    const result = adapter.steer({ promptId: "prompt_2", text: "Focus on the failing test" });
    const request = await fake.nextWrite();
    expect(request).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thr_1",
        expectedTurnId: "turn_1",
        input: [{ type: "text", text: "Focus on the failing test" }],
      },
    });
    fake.send({ id: request.id as number, result: { turnId: "turn_1" } });
    await expect(result).resolves.toEqual({ turnId: "turn_1" });
    await adapter.stop();
  });

  it("compacts with thread/compact/start and runs the turn Codex opens for it", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    // Whether a turn is active shows in whether steering is accepted.
    const steerable = async (): Promise<string | undefined> => {
      const steer = adapter.steer({ promptId: "probe", text: "probe" });
      const idle = await Promise.race([steer.then(() => false, () => true), fake.flush().then(() => false)]);
      if (idle) return undefined;
      const request = await fake.nextWrite();
      expect(request).toMatchObject({ method: "turn/steer" });
      fake.send({ id: request.id as number, result: { turnId: (request.params as { expectedTurnId: string }).expectedTurnId } });
      return (await steer).turnId;
    };

    const result = adapter.sendPrompt({ promptId: "prompt_3", text: " /compact " });
    const request = await fake.nextWrite();
    expect(request).toMatchObject({ method: "thread/compact/start", params: { threadId: "thr_1" } });
    // Codex announces the compaction turn as the request returns, in either order.
    fake.send({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_9", status: "inProgress" } } });
    fake.send({ id: request.id as number, result: {} });
    await expect(result).resolves.toEqual({ turnId: "turn_9" });
    await expect(steerable()).resolves.toBe("turn_9");
    fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_9", status: "completed" } } });
    await fake.flush();
    await expect(steerable()).resolves.toBeUndefined();

    // A compaction that starts and finishes before the request returns leaves no turn marked active.
    const quick = adapter.sendPrompt({ promptId: "prompt_4", text: "/compact" });
    const second = await fake.nextWrite();
    expect(second).toMatchObject({ method: "thread/compact/start" });
    fake.send({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_10" } } });
    fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_10", status: "failed" } } });
    fake.send({ id: second.id as number, result: {} });
    await expect(quick).resolves.toEqual({ turnId: "turn_10" });
    await expect(steerable()).resolves.toBeUndefined();
    await adapter.stop();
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

    // No models from the stand-in, so the adapter falls back to the cache in this CODEX_HOME, never the developer's.
    const environment = { ...process.env, CODEX_HOME: directory };
    const resumed = new CodexAppServerAdapter({ executable, environment, resumeThreadId: "thr_known" });
    await expect(resumed.start({ cwd: directory })).resolves.toEqual({ threadId: "thr_known" });
    expect(resumed.configuration()).toMatchObject({ model: "gpt-x", effort: "low" });
    await resumed.stop();

    const gone = new CodexAppServerAdapter({ executable, environment, resumeThreadId: "thr_gone" });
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

describe("CodexAppServerAdapter process seam", () => {
  it("reports a closed stdin and rejects requests in flight", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const turn = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    await fake.nextWrite();
    fake.stdinError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await expect(turn).rejects.toThrow("write EPIPE");
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.error", message: "Codex input closed: write EPIPE" } });
    await adapter.stop();
  });

  it("rejects a pending turn when Codex exits, tells the room without its output, and ends the stream", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { onDiagnostic: (entry) => diagnostics.push(entry), environment: { OPENAI_API_KEY: "sk-openai-room-secret-value" } });
    const turn = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    await fake.nextWrite();
    fake.stderr("panic: config at /Users/x/.codex/config.toml key sk-openai-room-secret-value\n");
    fake.exit(1);
    await expect(turn).rejects.toThrow("Codex exited with code 1");
    const events = await drain(adapter);
    expect(events).toEqual([
      { type: "agent.started", threadId: "thr_1" },
      { type: "agent.error", message: "Codex exited with code 1. Details are in the host's MultiCode log." },
      { type: "agent.exited", exitCode: 1, signal: null },
    ]);
    expect(JSON.stringify(events)).not.toContain("config.toml");
    // The host sees why it died, redacted.
    const notice = diagnostics.find((entry) => entry.level === "notice");
    expect(notice?.text).toContain("panic: config at /Users/x/.codex/config.toml key [REDACTED]");
    expect(JSON.stringify(diagnostics)).not.toContain("sk-openai-room-secret-value");
  });

  it("kills Codex once on stop and reports the exit without an error", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    await adapter.stop();
    await adapter.stop();
    expect(fake.killed).toEqual(["SIGTERM"]);
    expect(await drain(adapter)).toEqual([
      { type: "agent.started", threadId: "thr_1" },
      { type: "agent.exited", exitCode: null, signal: "SIGTERM" },
    ]);
  });

  it("reads the cached model catalog from the adapter's CODEX_HOME when model/list is empty", async () => {
    const codexHome = await mkdtemp(path.join(tmpdir(), "multicode-codex-home-"));
    await writeFile(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "cached-model", display_name: "Cached", default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }] }] }));
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, environment: { CODEX_HOME: codexHome } });
    const started = adapter.start({ cwd: codexHome });
    fake.send({ id: (await fake.nextWrite()).id as number, result: {} });
    await fake.nextWrite();
    fake.send({ id: (await fake.nextWrite()).id as number, result: { data: [] } });
    fake.send({ id: (await fake.nextWrite()).id as number, result: { thread: { id: "thr_c" } } });
    await expect(started).resolves.toEqual({ threadId: "thr_c" });
    expect(fake.spawned).toEqual([{ command: "codex", args: ["app-server", "--stdio"], cwd: codexHome, env: { CODEX_HOME: codexHome } }]);
    expect(adapter.configuration().models).toMatchObject([{ model: "cached-model", displayName: "Cached" }]);
    await adapter.stop();
  });

  it("sends Codex stderr to the host log, cleaned and redacted, and never to the room", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { onDiagnostic: (entry) => diagnostics.push(entry), environment: { OPENAI_API_KEY: "openai-env-secret-1234" } });
    fake.stderr("\u001b[33mWARN\u001b[0m codex_core: retrying with openai-env-secret-1234\nsecond line\n");
    await fake.flush();
    expect(diagnostics).toEqual([
      { level: "log", text: "WARN codex_core: retrying with [REDACTED]" },
      { level: "log", text: "second line" },
    ]);
    expect(adapter.stderrTail()).toEqual(["WARN codex_core: retrying with [REDACTED]", "second line"]);
    await adapter.stop();
    expect((await drain(adapter)).map((event) => event.type)).toEqual(["agent.started", "agent.exited"]);
  });

  it("sends non-JSON stdout to the host log instead of the room", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { onDiagnostic: (entry) => diagnostics.push(entry), environment: { CODEX_API_KEY: "codex-env-secret-5678" } });
    fake.sendLine("debug: token codex-env-secret-5678");
    fake.sendLine("");
    await fake.flush();
    expect(diagnostics).toEqual([
      { level: "notice", text: "Invalid JSON from Codex (34 bytes)" },
      { level: "log", text: "debug: token [REDACTED]" },
    ]);
    await adapter.stop();
    expect((await drain(adapter)).map((event) => event.type)).toEqual(["agent.started", "agent.exited"]);
  });

  it("includes what Codex printed when it fails before the thread starts", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, onDiagnostic: (entry) => diagnostics.push(entry) });
    const started = adapter.start({ cwd: process.cwd() });
    await fake.nextWrite();
    for (let line = 1; line <= 12; line += 1) fake.stderr(`line ${line}\n`);
    // Written just before the exit; still in the error.
    fake.stderr("Error: unknown field `sandbox_mod` in config.toml");
    fake.exit(1);
    const error = await started.then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toMatch(/^Codex exited with code 1\nCodex output:\n/);
    expect(error?.message).toContain("Error: unknown field `sandbox_mod` in config.toml");
    expect(error?.message).toContain("line 4");
    expect(error?.message).not.toContain("line 3\n");
    // A start failure is the host's to print; the room gets no error for it.
    expect((await drain(adapter)).map((event) => event.type)).toEqual(["agent.exited"]);
    expect(diagnostics.filter((entry) => entry.level === "notice")).toEqual([]);
  });

  it("keeps a thread/start failure host-local, with the output tail", async () => {
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, onDiagnostic: () => undefined });
    const started = adapter.start({ cwd: process.cwd() });
    fake.send({ id: (await fake.nextWrite()).id as number, result: {} });
    await fake.nextWrite();
    fake.send({ id: (await fake.nextWrite()).id as number, result: { data: [] } });
    fake.stderr("auth: not logged in\n");
    await fake.flush();
    fake.send({ id: (await fake.nextWrite()).id as number, error: { message: "unauthorized" } });
    await expect(started).rejects.toThrow("unauthorized\nCodex output:\nauth: not logged in");
    await adapter.stop();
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
