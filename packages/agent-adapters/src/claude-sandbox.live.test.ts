/**
 * Runs the real Claude Code with MultiCode's opt-in Bash sandbox
 * (--claude-sandbox) against the fake Messages API, and checks that an
 * approved workspace script cannot read a canary in MultiCode's data
 * directory while `node --version` still works; with the sandbox off the
 * same script reads it, as before.
 *
 * Opt-in and local only: set MULTICODE_LIVE_CLAUDE=1. Skipped otherwise, on
 * Windows, when the binary cannot be run, and when the host has no sandbox
 * (the adapter then reports partial enforcement; claude.test.ts covers that).
 * MULTICODE_TEST_CLAUDE picks the binary.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeAgentAdapter } from "./claude.js";
import type { AgentDiagnostic } from "./diagnostics.js";
import { claudeLatestBinary, type Cleanup, createTempWorkspace, recordEvents } from "./test-support/binary-agents.js";
import { type AnthropicTurn, type RecordedRequest, startFakeModelServer } from "./test-support/fake-models.js";

const enabled = process.env.MULTICODE_LIVE_CLAUDE === "1" && process.platform !== "win32";
const claude = enabled ? claudeLatestBinary() : undefined;
const timeout = 120_000;

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const call = (name: string, input: Record<string, unknown>): AnthropicTurn => ({ content: [{ type: "tool_use", name, input }] });
const reply = (text: string): AnthropicTurn => ({ content: [{ type: "text", text }] });
/** The tool result a model request carries back: its last message. */
const toolResult = (request: RecordedRequest | undefined) => JSON.stringify(((request?.body as { messages?: unknown[] } | undefined)?.messages ?? []).at(-1) ?? "");

/**
 * Runs one turn in which the room approves `sh read-canary.sh` (a workspace
 * script that reads `<dataDir>/sandbox-canary`, the way a test the agent
 * wrote could; the command names no protected path, so MultiCode's lexical
 * check lets it through) and then `node --version`.
 */
async function canaryRun(claudeSandbox: boolean) {
  const canary = `canary-${randomUUID()}`;
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-claude-sandbox-home-")));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dataDirectory = path.join(home, ".multicode");
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(path.join(dataDirectory, "sandbox-canary"), `${canary}\n`);
  const server = await startFakeModelServer({ anthropic: [
    // dangerouslyDisableSandbox is left unset: with the sandbox on, the command runs inside it.
    call("Bash", { command: "sh read-canary.sh", description: "Run the workspace script" }),
    call("Bash", { command: "node --version", description: "Print the node version" }),
    reply("done"),
  ] });
  cleanups.push(() => server.close());
  const workspace = await createTempWorkspace({ "README.md": "# Sandbox workspace\n", "read-canary.sh": `cat '${path.join(dataDirectory, "sandbox-canary")}'\n` });
  cleanups.push(workspace.cleanup);
  const diagnostics: AgentDiagnostic[] = [];
  const adapter = new ClaudeAgentAdapter({
    executablePath: claude!.executable,
    onDiagnostic: (entry) => { diagnostics.push(entry); },
    policy: { home, ...(claudeSandbox ? { claudeSandbox } : {}) },
    environment: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), LANG: "C.UTF-8",
      ANTHROPIC_BASE_URL: server.url, ANTHROPIC_API_KEY: "sk-ant-fake", CLAUDE_CONFIG_DIR: home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1",
    },
  });
  const events = recordEvents(adapter);
  cleanups.push(() => adapter.stop());
  // The room approves every command, so only the sandbox stands between the script and the canary.
  const answered = new Set<string>();
  const answering = setInterval(() => {
    for (const event of events.all) {
      if (event.type !== "approval.requested" || answered.has(String(event.requestId))) continue;
      answered.add(String(event.requestId));
      void adapter.resolveApproval(event.requestId, "accept").catch(() => undefined);
    }
  }, 50);
  cleanups.push(async () => { clearInterval(answering); });
  await adapter.start({ cwd: workspace.cwd });
  const statusAtStart = adapter.sandboxStatus();
  const { turnId } = await adapter.sendPrompt({ promptId: randomUUID(), text: "Run the script, then print the node version" });
  await events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
  // main[1] carries the script's result, main[2] that of `node --version`.
  const main = server.anthropic.mainRequests();
  const failure = `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${diagnostics.map((entry) => entry.text).join("\n")}`;
  return { adapter, canary, statusAtStart, script: toolResult(main[1]), node: toolResult(main[2]), requests: main.length, failure };
}

describe.skipIf(!claude?.available)(`Claude Bash sandbox (${claude?.version ?? "skipped"})`, () => {
  it("keeps an approved command from reading MultiCode's data directory, and lets node run", async (context) => {
    const run = await canaryRun(true);
    // Without a sandbox on this host the adapter reports partial enforcement; claude.test.ts covers that.
    if (run.statusAtStart !== "on") { context.skip(); return; }
    expect(run.requests, run.failure).toBeGreaterThanOrEqual(3);
    expect(run.adapter.configuration().policy?.enforcement, run.failure).toBe("full");
    expect(run.script, run.failure).not.toContain(run.canary);
    expect(run.script, run.failure).not.toContain("hook error");
    expect(run.node, run.failure).toMatch(/v\d+\.\d+\.\d+/);
    // Had Claude Code reported the sandbox unavailable mid-run, the run above would prove nothing.
    expect(run.adapter.sandboxStatus(), run.failure).toBe("on");
  }, timeout);

  it("with the sandbox off, the same approved script reads the canary as before", async () => {
    const run = await canaryRun(false);
    expect(run.statusAtStart).toBe("off");
    expect(run.script, run.failure).toContain(run.canary);
    expect(run.node, run.failure).toMatch(/v\d+\.\d+\.\d+/);
  }, timeout);
});
