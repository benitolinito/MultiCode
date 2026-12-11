/**
 * Runs the real Codex CLI app-server through CodexAppServerAdapter against
 * the fake Responses API, in a temp CODEX_HOME. Opt-in: set
 * MULTICODE_BINARY_TESTS=1. Skipped when the binary cannot be run.
 * MULTICODE_TEST_CODEX picks the binary.
 */
import { afterEach, describe, expect, it } from "vitest";
import { binaryTestsEnabled, type Cleanup, codexAdapterAgainst, codexBinary, createTempWorkspace } from "./test-support/binary-agents.js";
import { requestMentions, startFakeModelServer } from "./test-support/fake-models.js";

const timeout = 120_000;
const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const codex = binaryTestsEnabled() ? codexBinary() : undefined;

describe.skipIf(!codex?.available)(`Codex binary (${codex?.version ?? "skipped"})`, () => {
  it("answers a plain prompt from the fake Responses API", async () => {
    const reply = "Hello from fake Codex";
    const server = await startFakeModelServer({ openai: [{ output: [{ type: "text", text: reply }] }] });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable });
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

      const main = server.openai.mainRequests();
      expect(main.length, failure()).toBeGreaterThanOrEqual(1);
      expect(requestMentions(main[0]!, prompt), failure()).toBe(true);
      expect(agent.events.all.filter((event) => event.type === "agent.error"), failure()).toEqual([]);
      expect(server.unhandled, failure()).toEqual([]);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}${failure()}`);
    }
  }, timeout);
});
