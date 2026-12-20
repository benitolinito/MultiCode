/**
 * Runs the real Claude Code with MultiCode's opt-in Bash sandbox
 * (--claude-sandbox) against the fake Messages API, and checks that an
 * approved workspace script cannot read a canary in MultiCode's data
 * directory while `node --version` still works; with the sandbox off the
 * same script reads it, as before. It also checks the sandbox's network
 * rules: with no allowlist a sandboxed curl or node fetch fails without a
 * further room prompt, and with --claude-sandbox-allow-domain only the
 * listed domain is reachable (that case needs internet access and is
 * skipped without it).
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
  const run = await sandboxRun({ claudeSandbox }, async (dataDirectory) => {
    await writeFile(path.join(dataDirectory, "sandbox-canary"), `${canary}\n`);
    return { files: { "read-canary.sh": `cat '${path.join(dataDirectory, "sandbox-canary")}'\n` }, commands: ["sh read-canary.sh", "node --version"] };
  });
  // results[0] carries the script's result, results[1] that of `node --version`.
  return { ...run, canary, script: run.results[0], node: run.results[1] };
}

/**
 * Runs one turn in which Claude runs `commands` with Bash, in order, inside the
 * sandbox (dangerouslyDisableSandbox is left unset), and the room approves
 * every request. `prepare` gets MultiCode's data directory and adds workspace files.
 */
async function sandboxRun(policy: { claudeSandbox: boolean; allowedDomains?: string[] }, prepare: (dataDirectory: string) => Promise<{ files?: Record<string, string>; commands: string[] }>) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-claude-sandbox-home-")));
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dataDirectory = path.join(home, ".multicode");
  await mkdir(dataDirectory, { recursive: true });
  const { files = {}, commands } = await prepare(dataDirectory);
  const server = await startFakeModelServer({ anthropic: [
    ...commands.map((command) => call("Bash", { command, description: "Run a command" })),
    reply("done"),
  ] });
  cleanups.push(() => server.close());
  const workspace = await createTempWorkspace({ "README.md": "# Sandbox workspace\n", ...files });
  cleanups.push(workspace.cleanup);
  const diagnostics: AgentDiagnostic[] = [];
  const adapter = new ClaudeAgentAdapter({
    executablePath: claude!.executable,
    onDiagnostic: (entry) => { diagnostics.push(entry); },
    policy: { home, ...(policy.claudeSandbox ? { claudeSandbox: true } : {}), ...(policy.allowedDomains ? { claudeSandboxAllowedDomains: policy.allowedDomains } : {}) },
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
  const { turnId } = await adapter.sendPrompt({ promptId: randomUUID(), text: "Run the commands" });
  await events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
  // main[n] carries the result of the nth command.
  const main = server.anthropic.mainRequests();
  const approvals = events.all.filter((event) => event.type === "approval.requested");
  const failure = `\ntraffic:\n${server.describeTraffic()}\napprovals:\n${JSON.stringify(approvals)}\ndiagnostics:\n${diagnostics.map((entry) => entry.text).join("\n")}`;
  return { adapter, statusAtStart, results: commands.map((_, index) => toolResult(main[index + 1])), approvals, requests: main.length, failure };
}

/** A curl that prints the HTTP status it got (000 when it got none) and its exit code. */
const curl = (url: string) => `curl -sS -m 20 -o /dev/null -w 'http=%{http_code}' ${url}; echo " exit=$?"`;
/** A node fetch that prints `status=<code>` or `failed=<reason>`. */
const nodeFetch = (url: string) => `node -e "fetch('${url}').then((r) => console.log('status=' + r.status), (e) => console.log('failed=' + (e.cause?.code ?? e.message)))"`;

/** Whether this machine reaches `url` outside any sandbox, so a failure inside one proves something. */
const reachable = (url: string) => fetch(url, { signal: AbortSignal.timeout(10_000) }).then((response) => response.ok, () => false);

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

  it("gives sandboxed commands no network by default, refusing without asking the room again", async (context) => {
    const run = await sandboxRun({ claudeSandbox: true }, async () => ({ commands: [curl("https://example.com"), nodeFetch("https://example.com")] }));
    if (run.statusAtStart !== "on") { context.skip(); return; }
    expect(run.requests, run.failure).toBeGreaterThanOrEqual(3);
    expect(run.results[0], run.failure).toMatch(/exit=[1-9]/);
    expect(run.results[0], run.failure).not.toContain("http=200");
    expect(run.results[1], run.failure).toContain("failed=");
    // Claude Code's own allowlist refused it (strictAllowlist, passed as --settings, is honoured), not the
    // adapter's refusal of a SandboxNetworkAccess prompt, which Claude Code reports as "user denied".
    expect(run.results[0], run.failure).toMatch(/not on the allow ?list/i);
    // One approval per command (the room approves each sandboxed command); none for the network, which is refused outright.
    expect(run.approvals, run.failure).toHaveLength(2);
    expect(run.adapter.configuration().policy?.neverAllowed, run.failure).toContain("Sandboxed commands reaching the network");
    expect(run.adapter.sandboxStatus(), run.failure).toBe("on");
  }, timeout);

  it("lets sandboxed commands reach only the allowed domains", async (context) => {
    if (!await reachable("https://example.com") || !await reachable("https://example.org")) { context.skip(); return; }
    // Plain http for curl: on macOS a sandboxed curl can't fall back to the system trust store, so an https check
    // would fail on any site whose root /etc/ssl/cert.pem lacks, which says nothing about the allowlist.
    const run = await sandboxRun({ claudeSandbox: true, allowedDomains: ["example.com"] }, async () => ({ commands: [
      curl("http://example.com"), curl("http://example.org"), nodeFetch("https://example.com"), nodeFetch("https://example.org"),
    ] }));
    if (run.statusAtStart !== "on") { context.skip(); return; }
    expect(run.results[0], run.failure).toContain("http=200 exit=0");
    // Over plain http Claude Code's proxy answers the refused request itself, with a 403.
    expect(run.results[1], run.failure).toMatch(/http=(000|403)/);
    expect(run.results[1], run.failure).toMatch(/not on the allow ?list/i);
    // node reaches the allowed domain too, through Claude Code's proxy (NODE_USE_ENV_PROXY), and only that one.
    expect(run.results[2], run.failure).toContain("status=200");
    expect(run.results[3], run.failure).toContain("failed=");
    expect(run.approvals, run.failure).toHaveLength(4);
    expect(run.adapter.configuration().policy?.neverAllowed, run.failure).toContain("Sandboxed commands reaching domains other than example.com");
    expect(run.adapter.sandboxStatus(), run.failure).toBe("on");
  }, timeout);

  it("with the sandbox off, the same approved script reads the canary as before", async () => {
    const run = await canaryRun(false);
    expect(run.statusAtStart).toBe("off");
    expect(run.script, run.failure).toContain(run.canary);
    expect(run.node, run.failure).toMatch(/v\d+\.\d+\.\d+/);
  }, timeout);
});
