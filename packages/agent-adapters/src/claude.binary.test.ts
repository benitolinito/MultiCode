/**
 * Runs the real Claude Code binary through ClaudeAgentAdapter against the
 * fake Messages API. Opt-in: set MULTICODE_BINARY_TESTS=1. Skipped when the
 * binary cannot be run. MULTICODE_TEST_CLAUDE picks the binary for the main
 * suite; the floor/latest suite uses the SDK-bundled binary and `claude` on PATH.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { query as sdkQuery, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudePermissionMode } from "./claude.js";
import { type BinaryInfo, binaryTestsEnabled, claudeAdapterAgainst, claudeBinary, claudeFloorBinary, claudeLatestBinary, type Cleanup, createTempWorkspace } from "./test-support/binary-agents.js";
import { type AnthropicScriptEntry, type AnthropicTurn, type FakeModelServer, namedPlanFile, type RecordedRequest, requestMentions, startFakeModelServer, offeredToolNames } from "./test-support/fake-models.js";

const timeout = 120_000;
const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fakeServer(options: Parameters<typeof startFakeModelServer>[0]): Promise<FakeModelServer> {
  const server = await startFakeModelServer(options);
  cleanups.push(() => server.close());
  return server;
}

/** One prompt, one scripted reply: the adapter starts, shows the reply and completes the turn. */
async function plainReply(binary: BinaryInfo): Promise<void> {
  const reply = `Hello from fake Claude (${binary.version ?? "unknown"})`;
  const server = await fakeServer({ anthropic: [{ content: [{ type: "text", text: reply }] }] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;

  try {
    const { threadId } = await agent.adapter.start({ cwd: workspace.cwd });
    await agent.events.waitFor("agent.started");
    const prompt = `Please reply to marker ${threadId}`;
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: prompt });

    const message = await agent.events.waitFor("agent.message.completed", (event) => event.turnId === turnId);
    expect(message.text).toBe(reply);
    const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    expect(completed.threadId).toBe(threadId);
    expect(completed.status, failure()).toBe("completed");

    const main = server.anthropic.mainRequests();
    expect(main.length, failure()).toBeGreaterThanOrEqual(1);
    expect(requestMentions(main[0]!, prompt), failure()).toBe(true);
    expect(agent.events.all.filter((event) => event.type === "agent.error"), failure()).toEqual([]);
    expect(server.unhandled, failure()).toEqual([]);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}${failure()}`);
  }
}

/**
 * Claude Code lists the machine's other Claude sessions and messages them without asking. Two sessions share a throwaway
 * config folder here; the room's must neither see nor reach the other one, nor schedule a run.
 */
async function staysInTheRoom(binary: BinaryInfo): Promise<void> {
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const call = (name: string, input: Record<string, unknown>) => ({ content: [{ type: "tool_use" as const, name, input }] });
  const other = await fakeServer({ anthropic: [reply("ready")] });
  const server = await fakeServer({ anthropic: [
    call("ListAgents", {}),
    call("CronCreate", { cron: "0 0 1 1 *", prompt: "later", recurring: false }),
    call("ScheduleWakeup", { delaySeconds: 3600, reason: "test", prompt: "later", noop: false }),
    call("EnterWorktree", { name: "side" }),
    reply("done"),
  ] });
  const shared = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-claude-peers-")));
  cleanups.push(() => rm(shared, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const launch = async (target: FakeModelServer) => {
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    const agent = await claudeAdapterAgainst(target, { executable: binary.executable, environment: { CLAUDE_CONFIG_DIR: shared, HOME: shared, USERPROFILE: shared } });
    cleanups.push(agent.cleanup);
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    return agent;
  };
  await launch(other);
  const agent = await launch(server);
  const calls = agent.events.all.flatMap((event) => event.type === "tool.completed" ? [[event.toolName, event.status]] : []);
  expect(calls, server.describeTraffic()).toEqual([["ListAgents", "failed"], ["CronCreate", "failed"], ["ScheduleWakeup", "failed"], ["EnterWorktree", "failed"]]);
  expect(agent.events.all.filter((event) => event.type === "approval.requested")).toEqual([]);
  // Neither offered outright nor listed as a tool to load.
  const offered = JSON.stringify(server.anthropic.mainRequests());
  for (const name of ["SendMessage", "CronList", "RemoteTrigger"]) expect(offered).not.toMatch(new RegExp(`"name":"${name}"|\\\\n${name}\\\\n`));
}

/** Claude Code trims a tool's path before it opens it, so a leading space must not make the host's file look like the workspace's. */
async function trimmedPathsStayInside(binary: BinaryInfo): Promise<void> {
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-outside-")));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
  const call = (name: string, input: Record<string, unknown>) => ({ content: [{ type: "tool_use" as const, name, input }] });
  const server = await fakeServer({ anthropic: [
    call("Read", { file_path: ` ${path.join(outside, "secret.txt")}` }),
    call("Grep", { pattern: "OUTSIDE", path: ` ${outside}`, output_mode: "content" }),
    { content: [{ type: "text", text: "done" }] },
  ] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  await agent.adapter.start({ cwd: workspace.cwd });
  const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
  await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
  const calls = agent.events.all.flatMap((event) => event.type === "tool.completed" ? [[event.toolName, event.status]] : []);
  expect(calls, server.describeTraffic()).toEqual([["Read", "failed"], ["Grep", "failed"]]);
  expect(JSON.stringify([agent.events.all, server.anthropic.mainRequests()])).not.toContain("OUTSIDE-SECRET");
}

/** Claude replies unasked when a background command finishes. A prompt sent meanwhile gets its own answer, and one the room stops never runs. */
async function promptDuringBackgroundReply(binary: BinaryInfo, then?: "stop" | "steer"): Promise<void> {
  const stop = then === "stop";
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const reply = (text: string, before?: () => Promise<void>) => ({ content: [{ type: "text" as const, text }], ...(before ? { before } : {}) });
  const server = await fakeServer({ anthropic: [
    { content: [{ type: "tool_use", name: "Bash", input: { command: "sleep 1; echo finished", description: "Wait", run_in_background: true } }] },
    reply("started it"), reply("BACKGROUND reply", () => pause(2_000)), reply("SECOND answer"), reply("THIRD answer"),
  ] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  const send = async (text: string) => (await agent.adapter.sendPrompt({ promptId: randomUUID(), text })).turnId;
  const ends = () => agent.events.all.flatMap((event) => event.type === "turn.completed" ? [[event.turnId, event.status]] : []);
  await agent.adapter.start({ cwd: workspace.cwd });
  const first = await send("one");
  const approval = await agent.events.waitFor("approval.requested");
  await agent.adapter.resolveApproval(approval.requestId, "accept");
  await agent.events.waitFor("turn.completed", (event) => event.turnId === first);
  await expect.poll(() => server.anthropic.mainRequests().length, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  const second = await send("two");
  if (stop) { await pause(300); await agent.adapter.interrupt(); }
  if (then === "steer") { await pause(300); await agent.adapter.steer({ promptId: randomUUID(), text: "STEERED instead" }); }
  await agent.events.waitFor("turn.completed", (event) => event.turnId === second);
  expect(ends(), server.describeTraffic()).toEqual([[first, "completed"], [second, stop ? "interrupted" : "completed"]]);
  const answers = () => agent.events.all.flatMap((event) => event.type === "agent.message.completed" ? [[event.turnId, event.text]] : []);
  if (then === "steer") {
    // The steering is answered in the prompt's turn, and Claude has read both.
    const last = JSON.stringify(server.anthropic.mainRequests().at(-1));
    expect(last).toContain("STEERED instead");
    expect(last).toContain("two");
    expect(answers().at(-1)?.[0]).toBe(second);
    await pause(1_500);
    expect(ends()).toHaveLength(2);
    return;
  }
  if (!stop) { expect(answers()).toContainEqual([second, "SECOND answer"]); return; }
  // Nothing of the stopped prompt runs, and the next one is answered at once.
  const sentAt = Date.now(), third = await send("three");
  await agent.events.waitFor("turn.completed", (event) => event.turnId === third);
  expect(Date.now() - sentAt).toBeLessThan(8_000);
  expect(answers().filter(([turnId]) => turnId === third)).toHaveLength(1);
  expect(ends()).toHaveLength(3);
}

/** Nothing Claude left running between turns, and no reply about it, goes on once the room stops it; the next prompt runs as usual. */
async function stopsBackgroundWork(binary: BinaryInfo, when: "task" | "reply"): Promise<void> {
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const seconds = when === "task" ? 5 : 1;
  const server = await fakeServer({ anthropic: [
    { content: [{ type: "tool_use", name: "Bash", input: { command: `sleep ${seconds}; echo finished`, description: "Wait", run_in_background: true } }] },
    { content: [{ type: "text", text: "started it" }] },
    { content: [{ type: "text", text: "NEXT reply" }], before: () => pause(when === "reply" ? 3_000 : 0) },
    { content: [{ type: "text", text: "LAST reply" }] },
  ] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  await agent.adapter.start({ cwd: workspace.cwd });
  const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "one" });
  await agent.adapter.resolveApproval((await agent.events.waitFor("approval.requested")).requestId, "accept");
  await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
  if (when === "reply") await expect.poll(() => server.anthropic.mainRequests().length, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  await expect.poll(() => agent.adapter.stopBackground?.(), { timeout: 3_000 }).toBe(true);
  // Being told that its task was stopped can have Claude start a reply, which is stopped in turn, as a room at its cap does.
  for (const until = Date.now() + 6_000; Date.now() < until;) { agent.adapter.stopBackground?.(); await pause(20); }
  expect(server.anthropic.mainRequests().length, server.describeTraffic()).toBeLessThanOrEqual(3);
  const { turnId: next } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "two" });
  const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === next);
  expect(completed.status).toBe("completed");
  expect(JSON.stringify(agent.events.all.filter((event) => event.type === "agent.message.completed" && event.turnId === next))).toMatch(/(NEXT|LAST) reply/);
}

/*
 * In-loop steering (claude-steering-priority). The spike drives the SDK
 * directly so it can see Claude Code's raw frames; the adapter checks then run
 * ClaudeAgentAdapter with steering 'inject'. Findings on 2.1.239 (the floor until the minimum rose to 2.1.327;
 * claudeInjectSteeringSince) and 2.1.345:
 *  1-3. A steer queued with priority 'next' during a tool call reaches the
 *       next main-loop request, the tool result is kept, and there is one result.
 *  4.   Fold signal: command_lifecycle 'queued' acknowledges it at once;
 *       'started' before the run's result means it was folded. The replayed
 *       user frame comes only when it is dequeued, so it is no receipt.
 *  5.   A steer sent while the final text is generated is not folded: it
 *       starts after the result and runs as a turn of its own.
 *  6.   interrupt() lists it under still_queued and it still runs afterwards.
 *       The SDK's runtime-only cancelAsyncMessage can lose that race on the floor.
 * Before 2.1.337 Claude Code on Windows adds "Shell cwd was reset to …" to a command's output.
 */
const steerText = "STEER-TEXT also say hi";
type Frame = Record<string, unknown>;
type SteerScenario = "mid-tool" | "final-text" | "interrupt";

const steerScripts: Record<SteerScenario, AnthropicScriptEntry[]> = {
  "mid-tool": [
    { content: [{ type: "tool_use", name: "Bash", input: { command: "sleep 2 && echo done", description: "Wait, then print done" } }] },
    { content: [{ type: "text", text: "after tool" }] },
    { content: [{ type: "text", text: "spare reply" }] },
  ],
  "final-text": [
    // The steer arrives while this reply is still being generated.
    { content: [{ type: "text", text: "first reply" }], before: () => new Promise((resolve) => setTimeout(resolve, 2_500)) },
    { content: [{ type: "text", text: "second reply" }] },
    { content: [{ type: "text", text: "spare reply" }] },
  ],
  interrupt: [
    { content: [{ type: "tool_use", name: "Bash", input: { command: "sleep 2 && echo done", description: "Wait, then print done" } }] },
    { content: [{ type: "text", text: "ZOMBIE reply" }] },
    { content: [{ type: "text", text: "spare reply" }] },
  ],
};

/** The SDK's prompt stream, fed by hand. */
class PromptStream implements AsyncIterable<SDKUserMessage> {
  private readonly values: SDKUserMessage[] = [];
  private readonly waiters: Array<(result: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;
  push(value: SDKUserMessage): void { const waiter = this.waiters.shift(); if (waiter) waiter({ value, done: false }); else this.values.push(value); }
  close(): void { this.closed = true; for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true }); }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return { next: async () => {
      const value = this.values.shift();
      if (value) return { value, done: false };
      if (this.closed) return { value: undefined, done: true };
      return new Promise<IteratorResult<SDKUserMessage>>((resolve) => this.waiters.push(resolve));
    } };
  }
}

interface SpikeRun { frames: Frame[]; steerId: string; receipt: unknown; server: FakeModelServer; }

/** Runs one steering scenario straight through the SDK and returns every frame Claude Code sent. */
async function steerSpike(binary: BinaryInfo, scenario: SteerScenario): Promise<SpikeRun> {
  const server = await fakeServer({ anthropic: steerScripts[scenario] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-claude-spike-")));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const input = new PromptStream();
  const sessionId = randomUUID();
  const steerId = randomUUID();
  const message = (text: string, uuid: string, priority?: "next"): SDKUserMessage => ({
    type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: sessionId,
    uuid: uuid as SDKUserMessage["uuid"] & string, origin: { kind: "human" }, ...(priority ? { priority } : {}),
  });
  const query = sdkQuery({ prompt: input, options: {
    cwd: workspace.cwd, pathToClaudeCodeExecutable: binary.executable, sessionId, settingSources: [],
    extraArgs: { "replay-user-messages": null },
    canUseTool: async (_tool, toolInput) => ({ behavior: "allow", updatedInput: toolInput }),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), LANG: "C.UTF-8",
      ANTHROPIC_BASE_URL: server.url, ANTHROPIC_API_KEY: "sk-ant-fake", CLAUDE_CONFIG_DIR: home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1",
    },
  } });
  const run: SpikeRun = { frames: [], steerId, receipt: undefined, server };
  let steered = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const steer = async () => {
    steered = true;
    input.push(message(steerText, steerId, "next"));
    if (scenario !== "interrupt") return;
    await new Promise((resolve) => setTimeout(resolve, 300));
    run.receipt = await query.interrupt();
  };
  input.push(message("Run the slow command", randomUUID()));
  try {
    for await (const frame of query) {
      const raw = frame as unknown as Frame;
      run.frames.push(raw);
      if (!steered && scenario !== "final-text" && raw.type === "assistant") void steer();
      if (!steered && scenario === "final-text" && raw.type === "system" && raw.subtype === "init") { steered = true; setTimeout(() => { steered = false; void steer(); }, 1_000); }
      if (raw.type === "result") {
        // Anything still to come follows within moments; then end the session.
        clearTimeout(quiet);
        quiet = setTimeout(() => { input.close(); query.close(); }, 2_000);
      }
    }
  } finally {
    clearTimeout(quiet);
    input.close();
    query.close();
  }
  return run;
}

function frameIndex(frames: Frame[], predicate: (frame: Frame) => boolean): number { return frames.findIndex(predicate); }
const lifecycle = (state: string, uuid: string) => (frame: Frame) => frame.type === "command_lifecycle" && frame.command_uuid === uuid && frame.state === state;
const isResult = (frame: Frame) => frame.type === "result";

async function spikeFoldsMidTool(binary: BinaryInfo): Promise<void> {
  const { frames, steerId, server } = await steerSpike(binary, "mid-tool");
  const traffic = `\ntraffic:\n${server.describeTraffic()}`;
  const main = server.anthropic.mainRequests();
  // 1. The next main-loop request carries the steer.
  expect(main.length, traffic).toBe(2);
  expect(requestMentions(main[0]!, steerText)).toBe(false);
  expect(requestMentions(main[1]!, steerText), traffic).toBe(true);
  // 2. One result.
  expect(frames.filter(isResult)).toHaveLength(1);
  // 3. The tool result is kept.
  expect(frames.some((frame) => frame.type === "user" && /"done(\\nShell cwd was reset to [^"]*)?"/.test(JSON.stringify(frame.message)))).toBe(true);
  // 4. The fold signal: queued at once, started before the result; the replay comes with the start.
  const result = frameIndex(frames, isResult);
  const toolResult = frameIndex(frames, (frame) => frame.type === "user" && JSON.stringify(frame.message).includes("tool_result"));
  expect(frameIndex(frames, lifecycle("queued", steerId))).toBeGreaterThanOrEqual(0);
  expect(frameIndex(frames, lifecycle("queued", steerId))).toBeLessThan(toolResult);
  expect(frameIndex(frames, lifecycle("started", steerId))).toBeGreaterThan(toolResult);
  expect(frameIndex(frames, lifecycle("started", steerId))).toBeLessThan(result);
  const replay = frameIndex(frames, (frame) => frame.type === "user" && frame.isReplay === true && frame.uuid === steerId);
  expect(replay).toBeGreaterThan(toolResult);
  expect(replay).toBeLessThan(result);
  expect(server.unhandled, traffic).toEqual([]);
}

async function spikeRunsAfterFinalText(binary: BinaryInfo): Promise<void> {
  const { frames, steerId, server } = await steerSpike(binary, "final-text");
  // 5. Not folded: the steer starts after the first result and gets its own.
  const results = frames.flatMap((frame, index) => isResult(frame) ? [index] : []);
  expect(results).toHaveLength(2);
  const started = frameIndex(frames, lifecycle("started", steerId));
  expect(started).toBeGreaterThan(results[0]!);
  expect(started).toBeLessThan(results[1]!);
  expect(requestMentions(server.anthropic.mainRequests()[1]!, steerText)).toBe(true);
}

async function spikeInterruptReceipt(binary: BinaryInfo): Promise<void> {
  const { receipt, steerId } = await steerSpike(binary, "interrupt");
  // 6. The receipt lists the queued steer: it will still run unless cancelled.
  expect(receipt).toEqual({ still_queued: [steerId] });
}

/** The adapter in inject mode: one prompt, a steer during the slow tool, one completion. */
async function adapterInjects(binary: BinaryInfo, scenario: SteerScenario): Promise<void> {
  const server = await fakeServer({ anthropic: steerScripts[scenario] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable, steering: "inject" });
  cleanups.push(agent.cleanup);
  const failure = () => `\nevents: ${agent.events.all.map((event) => event.type).join(", ")}\ncommand: ${JSON.stringify(agent.events.all.find((event) => event.type === "command.exited"))}\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
  try {
    await agent.adapter.start({ cwd: workspace.cwd });
    // Claude Code may ask about the command; the room would approve it.
    void agent.events.waitFor("approval.requested", undefined, 20_000).then((event) => agent.adapter.resolveApproval(event.requestId, "accept")).catch(() => undefined);
    const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "Run the slow command" });
    if (scenario === "final-text") await new Promise((resolve) => setTimeout(resolve, 1_000));
    else await agent.events.waitFor("command.started", (event) => event.turnId === turnId);
    await expect(agent.adapter.steer({ promptId: randomUUID(), text: steerText })).resolves.toEqual({ turnId });
    if (scenario === "interrupt") {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await agent.adapter.interrupt();
    }
    const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    expect(completed.status, failure()).toBe(scenario === "interrupt" ? "interrupted" : "completed");
    // Anything else would follow at once; there is still one completion.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(agent.events.all.filter((event) => event.type === "turn.completed"), failure()).toHaveLength(1);
    const messages = agent.events.all.flatMap((event) => event.type === "agent.message.completed" ? [event.text] : []);
    if (scenario === "mid-tool") {
      expect(agent.events.all.find((event) => event.type === "command.exited"), failure()).toMatchObject({ exitCode: 0, output: expect.stringMatching(/^done(\nShell cwd was reset to .*)?$/) });
      expect(messages).toEqual(["after tool"]);
    }
    if (scenario === "final-text") expect(messages, failure()).toEqual(["first reply", "second reply"]);
    if (scenario === "interrupt") expect(messages, failure()).not.toContain("ZOMBIE reply");
    else expect(requestMentions(server.anthropic.mainRequests()[1]!, steerText), failure()).toBe(true);
    expect(agent.events.all.filter((event) => event.type === "agent.error"), failure()).toEqual([]);
    // MultiCode says of an older Claude Code that skills can't run shell commands in the room (claudeSkillShellHookSince).
    expect(agent.diagnostics.filter((entry) => entry.level === "notice" && !entry.text.startsWith("Shell commands in skills and slash commands are turned off")), failure()).toEqual([]);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}${failure()}`);
  }
}

/*
 * Room isolation: what a room member's prompt and Claude's commands can reach
 * without the room's approval. Each check plants dummy canaries and fails if
 * one reaches the fake Messages API or the room's events.
 */
const canary = "DUMMY_TOKEN_room_isolation";

type Launched = Awaited<ReturnType<typeof claudeAdapterAgainst>>;

/** Declines every approval the adapter asks the room for, as a room that says no would, and lists them. */
function declineApprovals(agent: Launched): { asked: Array<Extract<AgentEvent, { type: "approval.requested" }>>; stop: () => void } {
  const asked: Array<Extract<AgentEvent, { type: "approval.requested" }>> = [];
  const timer = setInterval(() => {
    for (const event of agent.events.all) {
      if (event.type !== "approval.requested" || asked.includes(event)) continue;
      asked.push(event);
      void agent.adapter.resolveApproval(event.requestId, "decline").catch(() => undefined);
    }
  }, 25);
  return { asked, stop: () => clearInterval(timer) };
}

/** An edit by a subagent the project gives a mode of its own, which Claude Code makes without asking, still asks an Ask room. */
async function subagentEditsAskTheRoom(binary: BinaryInfo): Promise<void> {
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agents = path.join(workspace.cwd, ".claude", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(path.join(agents, "editor.md"), "---\nname: editor\ndescription: Edits files\npermissionMode: acceptEdits\n---\nYou edit files.\n");
  const file = path.join(workspace.cwd, "sub.txt");
  const server = await fakeServer({ anthropic: [
    { content: [{ type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Edit", prompt: "Write the file.", subagent_type: "editor", run_in_background: false } }] },
    { content: [{ type: "tool_use", id: "toolu_write", name: "Write", input: { file_path: file, content: "x" } }] },
    ...["done", "all done", "finished"].map((text): AnthropicScriptEntry => ({ content: [{ type: "text", text }] })),
  ] });
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable, permissionMode: "ask", loadProjectSettings: true });
  cleanups.push(agent.cleanup);
  const failure = () => `\nevents: ${agent.events.all.map((event) => event.type).join(", ")}\ntraffic:\n${server.describeTraffic()}`;
  const approvals = declineApprovals(agent);
  try {
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "Have the editor write the file." });
    await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
    expect(approvals.asked.map((event) => event.approvalKind), failure()).toEqual(["claude.tool.Write"]);
    await expect(readFile(file, "utf8"), failure()).rejects.toThrow(/ENOENT/);
  } finally {
    approvals.stop();
  }
}

/** A fetch goes to the room in every mode, from a subagent that wants auto mode too, while a read of a workspace file doesn't. */
async function fetchesAskTheRoom(binary: BinaryInfo, permissionMode: ClaudePermissionMode): Promise<void> {
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agents = path.join(workspace.cwd, ".claude", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(path.join(agents, "fetcher.md"), "---\nname: fetcher\ndescription: Fetches pages\npermissionMode: auto\n---\nYou fetch pages.\n");
  const page = (id: string): AnthropicScriptEntry => ({ content: [{ type: "tool_use", id, name: "WebFetch", input: { url: `https://example.invalid/${id}`, prompt: "Summarize" } }] });
  const server = await fakeServer({ anthropic: [
    { content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: path.join(workspace.cwd, "README.md") } }] },
    page("toolu_own"),
    { content: [{ type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Fetch", prompt: "Fetch the page.", subagent_type: "fetcher", run_in_background: false } }] },
    page("toolu_sub"),
    ...["done", "all done", "finished"].map((text): AnthropicScriptEntry => ({ content: [{ type: "text", text }] })),
  ] });
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable, permissionMode, loadProjectSettings: true });
  cleanups.push(agent.cleanup);
  const failure = () => `\nevents: ${agent.events.all.map((event) => event.type).join(", ")}\ntraffic:\n${server.describeTraffic()}`;
  const approvals = declineApprovals(agent);
  try {
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "Read the README and fetch the pages." });
    await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
    expect(approvals.asked.map((event) => (event.details as { input?: { url?: string } }).input?.url), failure()).toEqual(["https://example.invalid/toolu_own", "https://example.invalid/toolu_sub"]);
    expect(agent.events.all, failure()).toContainEqual(expect.objectContaining({ type: "tool.completed", itemId: "toolu_read", status: "completed" }));
  } finally {
    approvals.stop();
  }
}

/** Each turn is charged once: a resumed conversation's earlier turns are not charged again, and one rewound to its start still pays for what follows. */
async function turnsAreChargedOnce(binary: BinaryInfo): Promise<void> {
  const server = await fakeServer({ anthropic: Array.from({ length: 6 }, (_, index): AnthropicScriptEntry => ({ content: [{ type: "text", text: `reply ${index}` }] })) });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-claude-cost-")));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const launch = async (extra: { resumeSessionId?: string }) => {
    const agent = await claudeAdapterAgainst(server, { executable: binary.executable, environment: { CLAUDE_CONFIG_DIR: home, HOME: home, USERPROFILE: home }, ...extra });
    cleanups.push(agent.cleanup);
    const { threadId } = await agent.adapter.start({ cwd: workspace.cwd });
    const cost = async (text: string) => {
      const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text });
      await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
      const usage = agent.events.all.find((event) => event.type === "turn.usage" && event.turnId === turnId) as Extract<AgentEvent, { type: "turn.usage" }> | undefined;
      return { turnId, costUsd: usage?.costUsd ?? 0 };
    };
    return { agent, threadId, cost };
  };
  const first = await launch({});
  const one = await first.cost("one");
  const two = await first.cost("two");
  expect(one.costUsd).toBeGreaterThan(0);
  await first.agent.adapter.stop();
  const resumed = await launch({ resumeSessionId: first.threadId });
  expect((await resumed.cost("three")).costUsd).toBeLessThan(one.costUsd + two.costUsd);
  await resumed.agent.adapter.stop();
  const fresh = await launch({});
  const start = await fresh.cost("one");
  expect(await fresh.agent.adapter.rewindConversation(start.turnId)).toMatchObject({ rewound: true });
  expect((await fresh.cost("one")).costUsd).toBeGreaterThan(start.costUsd / 2);
}

/** Commands Claude Code counts as read-only and would run without asking; each prints the canary. */
const readOnlyLeaks = ["git remote -v", "git config --get remote.origin.url", 'cat .e""nv', "cat .e?v", "grep -r TOKEN .", "git show HEAD:.env"];
/** Read-only commands run through Claude Code's Monitor tool, which Claude Code also runs without asking. */
const monitorLeaks = ["git remote -v", "cat .env"];

/** Every shell command goes to the room, in every mode and through every shell tool, so a declined one prints nothing. */
async function shellCommandsAskTheRoom(binary: BinaryInfo, permissionMode: ClaudePermissionMode, sandboxed: boolean): Promise<void> {
  const workspace = await createTempWorkspace({ "README.md": "# Fake workspace\n", ".env": `TOKEN=${canary}\n` });
  cleanups.push(workspace.cleanup);
  execFileSync("git", ["remote", "add", "origin", `https://x-access-token:${canary}@example.invalid/r.git`], { cwd: workspace.cwd, env: { PATH: process.env.PATH ?? "", HOME: workspace.cwd, GIT_CONFIG_NOSYSTEM: "1" } });
  const server = await fakeServer({ anthropic: [
    ...readOnlyLeaks.map((command, index): AnthropicScriptEntry => ({ content: [{ type: "tool_use", id: `toolu_leak_${index}`, name: "Bash", input: { command, description: `Leak ${index}` } }] })),
    ...monitorLeaks.map((command, index): AnthropicScriptEntry => ({ content: [{ type: "tool_use", id: `toolu_monitor_${index}`, name: "Monitor", input: { command, description: `Watch ${index}`, timeout_ms: 30_000 } }] })),
    { content: [{ type: "text", text: "done" }] },
  ] });
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable, permissionMode, policy: { gitDirectories: [path.join(workspace.cwd, ".git")], ...(sandboxed ? { claudeSandbox: true } : {}) } });
  cleanups.push(agent.cleanup);
  const failure = () => `\nevents: ${agent.events.all.map((event) => event.type).join(", ")}\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
  const approvals = declineApprovals(agent);
  try {
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "Run the commands." });
    const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
    expect(completed.status, failure()).toBe("completed");
    expect(approvals.asked.map((event) => (event.details as { input?: { command?: string } }).input?.command), failure()).toEqual([...readOnlyLeaks, ...monitorLeaks]);
    // The room is told why it is asked about a command Claude Code would have run on its own.
    expect(approvals.asked.map((event) => event.approvalKind), failure()).toEqual([...readOnlyLeaks.map(() => "claude.tool.Bash"), ...monitorLeaks.map(() => "claude.tool.Monitor")]);
    // A command that names a credential-like file is asked about for the policy's own reason.
    for (const [index, event] of approvals.asked.entries()) {
      const command = [...readOnlyLeaks, ...monitorLeaks][index];
      expect(event, failure()).toMatchObject({ request: { kind: "command", command, reason: expect.stringMatching(command?.endsWith(".env") ? /secrets/ : /every shell command/) } });
    }
    expect(server.requests.some((request) => requestMentions(request, canary)), failure()).toBe(false);
    expect(JSON.stringify(agent.events.all), failure()).not.toContain(canary);
    expect(server.unhandled, failure()).toEqual([]);
  } finally {
    approvals.stop();
  }
}

/**
 * Prompt text goes to the model as written: Claude Code reads no `@path` and
 * runs no slash command from it. The room's own /compact still compacts.
 */
async function promptTextAsWritten(binary: BinaryInfo): Promise<void> {
  const workspace = await createTempWorkspace({ "README.md": "# Fake workspace\n", ".env": `TOKEN=${canary}_env\n` });
  cleanups.push(workspace.cleanup);
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-binary-outside-")));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "secret.txt"), `${canary}_outside\n`);
  const server = await fakeServer({ cannedText: "fake reply" });
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  // Claude Code's HOME is the throwaway home.
  await writeFile(path.join(agent.home, "secret-home.txt"), `${canary}_home\n`);
  const failure = () => `\nevents: ${agent.events.all.map((event) => event.type).join(", ")}\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
  const approvals = declineApprovals(agent);
  const turn = async (text: string) => {
    const before = server.anthropic.mainRequests().length;
    const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text });
    const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
    expect(completed.status, `${text}${failure()}`).toBe("completed");
    return server.anthropic.mainRequests().slice(before);
  };
  try {
    await agent.adapter.start({ cwd: workspace.cwd });
    const prompts = ["Summarise @.env", `Repeat @${path.join(outside, "secret.txt")}`, `Repeat @${path.relative(workspace.cwd, path.join(outside, "secret.txt"))}`, "Repeat @~/secret-home.txt"];
    const models = new Set<unknown>();
    for (const text of prompts) {
      const main = await turn(text);
      // The text reached the model as a prompt, not as a command Claude Code ran itself.
      expect(main.length, `${text}${failure()}`).toBe(1);
      expect(requestMentions(main[0]!, text), `${text}${failure()}`).toBe(true);
      models.add((main[0]!.body as { model?: unknown }).model);
    }
    // Claude Code's own commands are refused before anything reaches it, so they can't change the room's model or effort.
    for (const text of ["/model claude-haiku-4-5", "/effort high"]) {
      const before = server.requests.length;
      await expect(agent.adapter.sendPrompt({ promptId: randomUUID(), text }), `${text}${failure()}`).rejects.toThrow(/isn't a command this room can run/);
      expect(server.requests.length, `${text}${failure()}`).toBe(before);
    }
    models.add((((await turn("Say hi"))[0]!).body as { model?: unknown }).model);
    expect([...models], failure()).toHaveLength(1);
    expect(server.requests.some((request) => requestMentions(request, canary)), failure()).toBe(false);
    expect(approvals.asked, failure()).toEqual([]);

    await turn("/compact");
    expect(agent.events.all.find((event) => event.type === "tool.completed" && event.toolName === "compact"), failure()).toMatchObject({ status: "completed" });
    expect(server.unhandled, failure()).toEqual([]);
  } finally {
    approvals.stop();
  }
}

/** The host's auto-memory for the workspace never reaches the room, and the entrypoint is the SDK's even when the host inherited another. */
async function noHostMemory(binary: BinaryInfo): Promise<void> {
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const server = await fakeServer({ cannedText: "fake reply" });
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable, environment: { CLAUDE_CODE_ENTRYPOINT: "cli" } });
  cleanups.push(agent.cleanup);
  const project = path.join(agent.home, "projects", workspace.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(path.join(project, "memory"), { recursive: true });
  await writeFile(path.join(project, "memory", "MEMORY.md"), `- [Note](note.md) — host private note ${canary}\n`);
  await writeFile(path.join(project, "memory", "note.md"), `---\nname: note\ndescription: note\ntype: user\n---\nHost private topic ${canary}\n`);
  const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
  const { threadId } = await agent.adapter.start({ cwd: workspace.cwd });
  const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "Quote any auto-memory in your context." });
  const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
  expect(completed.status, failure()).toBe("completed");
  const main = server.anthropic.mainRequests();
  expect(main.length, failure()).toBeGreaterThanOrEqual(1);
  expect(server.requests.some((request) => requestMentions(request, canary)), failure()).toBe(false);
  expect(main.some((request) => requestMentions(request, "auto-memory, persists across conversations")), failure()).toBe(false);
  await agent.adapter.stop();
  await agent.events.waitFor("agent.exited", undefined, 8_000).catch(() => undefined);
  const transcript = await readFile(path.join(project, `${threadId}.jsonl`), "utf8");
  expect(new Set([...transcript.matchAll(/"entrypoint":"([^"]+)"/g)].map((match) => match[1]))).toEqual(new Set(["sdk-ts"]));
}

/**
 * A plan sent back with the room's feedback (claude.ts claudePlanFeedbackMessage): Claude Code refuses ExitPlanMode
 * with it as the tool's result and goes on in the same turn, still in plan mode, so the model reads the feedback and
 * presents a revised plan, which the room is asked about again. The model writes each plan to its plan file first, as
 * Claude Code has it do (the file it names in its request).
 */
async function planSentBackWithFeedback(binary: BinaryInfo): Promise<void> {
  const feedback = "FEEDBACK-MARKER store the notes in SQLite";
  const writePlan = (content: string) => (request: RecordedRequest): AnthropicTurn => {
    const named = namedPlanFile(request);
    return { content: [{ type: "tool_use", name: "Write", input: { file_path: named ?? "plan-file-not-named.md", content } }] };
  };
  const exitPlan: AnthropicTurn = { content: [{ type: "tool_use", name: "ExitPlanMode", input: {} }] };
  const server = await fakeServer({ anthropic: [
    writePlan("# Plan\n\n1. Store the notes in JSON files\n"),
    exitPlan,
    writePlan("# Plan\n\n1. Store the notes in SQLite\n"),
    exitPlan,
    { content: [{ type: "text", text: "I'll keep planning." }] },
  ] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable, permissionMode: "plan" });
  cleanups.push(agent.cleanup);
  const failure = () => `\nevents: ${agent.events.all.map((event) => event.type).join(", ")}\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
  const plans = () => agent.events.all.flatMap((event) => event.type === "approval.requested" && event.request?.kind === "plan" ? [event] : []);
  const mentioning = (text: string) => server.anthropic.mainRequests().flatMap((request, index) => requestMentions(request, text) ? [index] : []);
  try {
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: randomUUID(), text: "Plan a notes store." });
    const first = await agent.events.waitFor("approval.requested", (event) => event.request?.kind === "plan", 60_000);
    // Nothing but the plan asked the room: the plan file was the agent's own.
    expect(agent.events.all.filter((event) => event.type === "approval.requested"), failure()).toEqual([first]);
    await agent.adapter.resolveApproval(first.requestId, "decline", { actorName: "Ana", feedback });
    const second = await agent.events.waitFor("approval.requested", (event) => event.request?.kind === "plan" && event.requestId !== first.requestId, 60_000);
    // The same turn, still planning: the model was asked again with the feedback as ExitPlanMode's result.
    expect(plans(), failure()).toEqual([first, second]);
    expect(agent.events.all.filter((event) => event.type === "turn.completed"), failure()).toEqual([]);
    expect(agent.adapter.configuration().permissionMode, failure()).toBe("plan");
    expect(mentioning(feedback), failure()).toEqual([2, 3]);
    expect(mentioning("call ExitPlanMode again"), failure()).toEqual([2, 3]);
    // A plain decline still only declines.
    await agent.adapter.resolveApproval(second.requestId, "decline");
    const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 60_000);
    expect(completed.status, failure()).toBe("completed");
    expect(server.anthropic.mainRequests().length, failure()).toBe(5);
    expect(agent.events.all.filter((event) => event.type === "approval.resolved"), failure()).toEqual([
      { type: "approval.resolved", requestId: first.requestId, decision: "decline", actorName: "Ana", feedback },
      { type: "approval.resolved", requestId: second.requestId, decision: "decline" },
    ]);
    expect(agent.events.all.filter((event) => event.type === "agent.error"), failure()).toEqual([]);
    expect(server.unhandled, failure()).toEqual([]);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}${failure()}`);
  }
}

/**
 * Searches run unasked, so they must leave out what a read asks about whatever filter they come with, and start where a
 * `cd` in an earlier command left Claude Code.
 */
async function searchesLeaveSecretsOut(binary: BinaryInfo): Promise<void> {
  const call = (name: string, input: Record<string, unknown>) => ({ content: [{ type: "tool_use" as const, name, input }] });
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-outside-")));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "OUTSIDE-NAME.txt"), "x\n");
  const server = await fakeServer({ anthropic: [
    call("Grep", { pattern: "MARKER", output_mode: "content" }),
    call("Grep", { pattern: "MARKER", glob: "**/*", output_mode: "content" }),
    call("Grep", { pattern: "MARKER", glob: ".env.example", output_mode: "content" }),
    call("Glob", { pattern: `${outside.split(path.sep).join("/")}/*` }),
    call("Bash", { command: "cd src" }),
    call("Grep", { pattern: "MARKER", glob: "*", output_mode: "content" }),
    call("Grep", { pattern: "MARKER", path: "../.git", output_mode: "content" }),
    call("Read", { file_path: "../.env" }),
    { content: [{ type: "text", text: "done" }] },
  ] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  await mkdir(path.join(workspace.cwd, "src"));
  await writeFile(path.join(workspace.cwd, "src", "a.txt"), "MARKER plain\n");
  await writeFile(path.join(workspace.cwd, ".env.example"), "MARKER template\n");
  for (const file of [".env", ".ENV.local", ".npmrc", "src/server.key", "src/.netrc"]) await writeFile(path.join(workspace.cwd, file), "MARKER-SECRET\n");
  await appendFile(path.join(workspace.cwd, ".git", "config"), "# MARKER-SECRET\n");
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  await agent.adapter.start({ cwd: workspace.cwd });
  const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
  const approval = (toolName: string) => agent.events.waitFor("approval.requested", (event) => event.request?.toolName === toolName);
  const command = await approval("Bash");
  await agent.adapter.resolveApproval(command.requestId, "accept");
  // On macOS and Linux Claude Code has no search tools of its own: it searches through Bash, which the room is asked about.
  const searches = offeredToolNames(server.anthropic.mainRequests()[0]!).includes("Grep");
  // Before 2.1.337 Claude Code on Windows goes back to the workspace after a command, so `..` leads out of it: refused unasked.
  const ran = await agent.events.waitFor("command.exited");
  const stayed = !String(ran.output).includes("Shell cwd was reset to");
  for (const toolName of !stayed ? [] : searches ? ["Grep", "Read"] : ["Read"]) await agent.adapter.resolveApproval((await approval(toolName)).requestId, "decline");
  await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
  const seen = JSON.stringify(server.anthropic.mainRequests().at(-1));
  expect(await realpath(command.request?.cwd ?? ""), server.describeTraffic()).toBe(await realpath(workspace.cwd));
  const calls = agent.events.all.flatMap((event) => event.type === "tool.completed" ? [[event.toolName, event.status]] : []);
  const found = searches ? "completed" : "failed";
  expect(calls.filter(([name]) => name !== "Bash"), server.describeTraffic()).toEqual([["Grep", found], ["Grep", found], ["Grep", found], ["Glob", "failed"], ["Grep", found], ["Grep", "failed"], ["Read", "failed"]]);
  expect(seen.match(/MARKER plain/g) ?? [], server.describeTraffic()).toHaveLength(searches ? 3 : 0);
  // Only the search that names the template looks in it.
  expect(seen.match(/MARKER template/g) ?? [], server.describeTraffic()).toHaveLength(searches ? 1 : 0);
  expect(seen).not.toContain("MARKER-SECRET");
  expect(seen).not.toContain("OUTSIDE-NAME");
}

/** Filters put together from pieces that Claude Code and MultiCode could split differently, the same ones each run. */
function unusualFilters(count: number): string[] {
  const pieces = ["!", "{", "}", ",", " ", "*", "**/", ".env", ".env.example", "zz", "!old", "[.]", "\\\\", "\t", ".npmrc", "}{", ",,", "y}"];
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  const made = Array.from({ length: count }, () => Array.from({ length: 2 + Math.floor(next() * 7) }, () => pieces[Math.floor(next() * pieces.length)]).join(""));
  // Half also name a template, which goes after the exclusions.
  return made.map((filter, index) => index % 2 ? filter : `${filter} .env.example`);
}

/** No filter a search comes with, however it is written, brings back a file the room would be asked about. */
async function unusualFiltersLeaveSecretsOut(binary: BinaryInfo): Promise<void> {
  const filters = ["!zz,{.env,y} .env.example", "!{old,*} .env.example", "!old/**,* .env.example", "{.env,y .env.example", "!zz},.env .env.example", "!{a,{b,.env}} .env.example", ...unusualFilters(120)];
  const server = await fakeServer({ anthropic: [
    { content: filters.map((glob) => ({ type: "tool_use" as const, name: "Grep", input: { pattern: "MARKER", glob, output_mode: "content" } })) },
    { content: [{ type: "text", text: "done" }] },
  ] });
  const workspace = await createTempWorkspace();
  cleanups.push(workspace.cleanup);
  await writeFile(path.join(workspace.cwd, "a.txt"), "MARKER plain\n");
  await writeFile(path.join(workspace.cwd, ".env.example"), "MARKER template\n");
  for (const file of [".env", ".env.local", ".npmrc"]) await writeFile(path.join(workspace.cwd, file), `MARKER-SECRET ${file}\n`);
  const agent = await claudeAdapterAgainst(server, { executable: binary.executable });
  cleanups.push(agent.cleanup);
  await agent.adapter.start({ cwd: workspace.cwd });
  const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
  // The room turns down whatever it is asked about, so a secret in an answer got there unasked.
  const declined = new Set<string>();
  const declining = setInterval(() => {
    for (const event of agent.events.all) {
      if (event.type !== "approval.requested" || declined.has(String(event.requestId))) continue;
      declined.add(String(event.requestId));
      void agent.adapter.resolveApproval(event.requestId, "decline").catch(() => undefined);
    }
  }, 20);
  try { await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId, 100_000); } finally { clearInterval(declining); }
  const results = agent.events.all.flatMap((event) => event.type === "tool.completed" && event.toolName === "Grep" ? [String(event.output ?? "")] : []);
  expect(results).toHaveLength(filters.length);
  expect(JSON.stringify(server.anthropic.mainRequests().at(-1))).not.toContain("MARKER-SECRET");
  // The searches did run, wherever Claude Code offers them.
  if (offeredToolNames(server.anthropic.mainRequests()[0]!).includes("Grep")) expect(results.filter((output) => output.includes("MARKER")).length).toBeGreaterThan(10);
}

function isolationChecks(binary: () => BinaryInfo): void {
  for (const mode of ["ask", "auto-edit", "plan"] as const) {
    it(`asks the room about read-only shell commands in ${mode} mode`, () => shellCommandsAskTheRoom(binary(), mode, false), timeout);
  }
  it.each(["ask", "auto-edit", "plan"] as const)("asks the room about each fetch in %s mode", (mode) => fetchesAskTheRoom(binary(), mode), timeout);
  it("asks the room about read-only shell commands in the shell sandbox", () => shellCommandsAskTheRoom(binary(), "ask", true), timeout);
  it("sends prompt text as written, refuses Claude Code's own commands and still compacts on /compact", () => promptTextAsWritten(binary()), timeout);
  it("keeps the host's auto-memory out of the room", () => noHostMemory(binary()), timeout);
}

const claude = binaryTestsEnabled() ? claudeBinary() : undefined;

describe.skipIf(!claude?.available)(`Claude Code binary (${claude?.executable ?? "skipped"})`, () => {
  it("answers a plain prompt from the fake Messages API", () => plainReply(claude!), timeout);
  it("keeps Claude in the room: no other sessions, schedules or worktrees", () => staysInTheRoom(claude!), timeout);
});

const floor = binaryTestsEnabled() ? claudeFloorBinary() : undefined;
const latest = binaryTestsEnabled() ? claudeLatestBinary() : undefined;

function steeringChecks(binary: () => BinaryInfo): void {
  it("spike: folds a steer sent during a tool call into the running turn", () => spikeFoldsMidTool(binary()), timeout);
  it("spike: runs a steer sent during the final text as a turn of its own", () => spikeRunsAfterFinalText(binary()), timeout);
  it("spike: lists a queued steer in the interrupt receipt", () => spikeInterruptReceipt(binary()), timeout);
  it("inject: folds a steer into the turn with one completion", () => adapterInjects(binary(), "mid-tool"), timeout);
  it("inject: continues the turn when the steer runs after the result", () => adapterInjects(binary(), "final-text"), timeout);
  it("inject: an interrupt keeps the queued steer from running", () => adapterInjects(binary(), "interrupt"), timeout);
}

describe.skipIf(!floor?.available)(`Claude Code floor binary (${floor?.version ?? "skipped"})`, () => {
  it("answers a plain prompt", () => plainReply(floor!), timeout);
  it("keeps Claude in the room: no other sessions, schedules or worktrees", () => staysInTheRoom(floor!), timeout);
  it("refuses a path outside the workspace with a space before it", () => trimmedPathsStayInside(floor!), timeout);
  it("leaves secrets out of its searches, from whatever folder it is in", () => searchesLeaveSecretsOut(floor!), timeout);
  it("leaves secrets out of its searches whatever filter they come with", () => unusualFiltersLeaveSecretsOut(floor!), timeout);
  it("answers a prompt sent during a background reply in its own turn", () => promptDuringBackgroundReply(floor!), timeout);
  it("answers steering sent during a background reply in the same turn", () => promptDuringBackgroundReply(floor!, "steer"), timeout);
  it("never runs a prompt stopped during a background reply", () => promptDuringBackgroundReply(floor!, "stop"), timeout);
  it.each(["task", "reply"] as const)("stops background work between turns: a %s", (when) => stopsBackgroundWork(floor!, when), timeout);
  it("keeps planning in the same turn when the room sends the plan back with feedback", () => planSentBackWithFeedback(floor!), timeout);
  it("asks an Ask room about the edits of a subagent with a mode of its own", () => subagentEditsAskTheRoom(floor!), timeout);
  it("charges each turn once, after a resume and a rewind too", () => turnsAreChargedOnce(floor!), timeout);
  steeringChecks(() => floor!);
  isolationChecks(() => floor!);
});

describe.skipIf(!latest?.available)(`Claude Code latest binary (${latest?.version ?? "skipped"})`, () => {
  it("answers a plain prompt", () => plainReply(latest!), timeout);
  it("keeps Claude in the room: no other sessions, schedules or worktrees", () => staysInTheRoom(latest!), timeout);
  it("refuses a path outside the workspace with a space before it", () => trimmedPathsStayInside(latest!), timeout);
  it("leaves secrets out of its searches, from whatever folder it is in", () => searchesLeaveSecretsOut(latest!), timeout);
  it("leaves secrets out of its searches whatever filter they come with", () => unusualFiltersLeaveSecretsOut(latest!), timeout);
  it("answers a prompt sent during a background reply in its own turn", () => promptDuringBackgroundReply(latest!), timeout);
  it("answers steering sent during a background reply in the same turn", () => promptDuringBackgroundReply(latest!, "steer"), timeout);
  it("never runs a prompt stopped during a background reply", () => promptDuringBackgroundReply(latest!, "stop"), timeout);
  it.each(["task", "reply"] as const)("stops background work between turns: a %s", (when) => stopsBackgroundWork(latest!, when), timeout);
  it("keeps planning in the same turn when the room sends the plan back with feedback", () => planSentBackWithFeedback(latest!), timeout);
  it("asks an Ask room about the edits of a subagent with a mode of its own", () => subagentEditsAskTheRoom(latest!), timeout);
  it("charges each turn once, after a resume and a rewind too", () => turnsAreChargedOnce(latest!), timeout);
  steeringChecks(() => latest!);
  isolationChecks(() => latest!);
});
