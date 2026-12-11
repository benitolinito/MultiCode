/**
 * Runs the real Claude Code binary through ClaudeAgentAdapter against the
 * fake Messages API. Opt-in: set MULTICODE_BINARY_TESTS=1. Skipped when the
 * binary cannot be run. MULTICODE_TEST_CLAUDE picks the binary for the main
 * suite; the floor/latest suite uses the SDK-bundled binary and `claude` on PATH.
 */
import { afterEach, describe, expect, it } from "vitest";
import { type BinaryInfo, binaryTestsEnabled, claudeAdapterAgainst, claudeBinary, claudeFloorBinary, claudeLatestBinary, type Cleanup, createTempWorkspace } from "./test-support/binary-agents.js";
import { type FakeModelServer, requestMentions, startFakeModelServer } from "./test-support/fake-models.js";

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

const claude = binaryTestsEnabled() ? claudeBinary() : undefined;

describe.skipIf(!claude?.available)(`Claude Code binary (${claude?.executable ?? "skipped"})`, () => {
  it("answers a plain prompt from the fake Messages API", () => plainReply(claude!), timeout);
});

const floor = binaryTestsEnabled() ? claudeFloorBinary() : undefined;
const latest = binaryTestsEnabled() ? claudeLatestBinary() : undefined;

describe.skipIf(!floor?.available)(`Claude Code floor binary (${floor?.version ?? "skipped"})`, () => {
  it("answers a plain prompt", () => plainReply(floor!), timeout);
});

describe.skipIf(!latest?.available)(`Claude Code latest binary (${latest?.version ?? "skipped"})`, () => {
  it("answers a plain prompt", () => plainReply(latest!), timeout);
});
