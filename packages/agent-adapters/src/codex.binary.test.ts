/**
 * Runs the real Codex CLI app-server through CodexAppServerAdapter against
 * the fake Responses API, in a temp CODEX_HOME. Opt-in: set
 * MULTICODE_BINARY_TESTS=1. Skipped when the binary cannot be run.
 * MULTICODE_TEST_CODEX picks the binary.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentPermissionMode } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxRetryNotice } from "./codex-policy.js";
import { CodexAppServerAdapter, type CodexSpawn, defaultCodexSpawn } from "./codex.js";
import { binaryTestsEnabled, type Cleanup, type CodexLaunchOptions, codexAdapterAgainst, codexBinary, codexHomeEnvironment, createTempWorkspace, recordEvents } from "./test-support/binary-agents.js";
import { parseAgentVersion } from "./versions.js";
import { type OpenAIScriptEntry, offeredToolNames, requestMentions, startFakeModelServer } from "./test-support/fake-models.js";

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

  /**
   * Codex in an approval mode against a scripted model, with Codex's raw
   * output kept: these gate shipping the modes on the binary range.
   */
  async function inMode(permissionMode: AgentPermissionMode, script: OpenAIScriptEntry[], extraConfig?: string, launch: Pick<CodexLaunchOptions, "environment" | "features" | "mcpServers" | "mcpFilter"> = {}) {
    const server = await startFakeModelServer({ openai: script, cannedText: "Done." });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    const raw: string[] = [];
    const spawnProcess: CodexSpawn = (command, args, options) => {
      const child = defaultCodexSpawn(command, args, options);
      child.stdout.on("data", (chunk: Buffer) => raw.push(chunk.toString()));
      return child;
    };
    // spawnProcess is left out of CodexLaunchOptions; the launcher passes adapter options through.
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode, ...launch, ...(extraConfig ? { extraConfig } : {}), ...{ spawnProcess } } as CodexLaunchOptions);
    cleanups.push(agent.cleanup);
    const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    const approvals = () => agent.events.all.flatMap((event) => event.type === "approval.requested" ? [event] : []);
    const completed = () => agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    return { server, workspace, agent, raw, failure, approvals, completed, turnId };
  }

  // letsRenameHolders reads the version there.
  it("says its version in initialize's userAgent", async () => {
    const run = await inMode("ask", []);
    await run.completed();
    expect(run.raw.join(""), run.failure()).toContain(`"userAgent":"multicode/${parseAgentVersion(codex!.version ?? "")} `);
  }, timeout);

  /** Everything the room would see from the run, as one string. */
  const roomSees = (run: { agent: { events: { all: unknown[] } } }) => JSON.stringify(run.agent.events.all);

  const exec = (cmd: string) => ({ output: [{ type: "function_call" as const, name: "exec_command", arguments: { cmd, login: false } }] });

  // codexApprovalRequest marks one that has no input to show as cut.
  it("shows the input when it asks to send it to a command that runs outside the sandbox", async () => {
    const input = "console.log('input ' + 6 * 7)\n";
    const run = await inMode("ask", [
      { output: [{ type: "function_call", name: "exec_command", arguments: { cmd: "node -i", login: false, tty: true, yield_time_ms: 2_000, sandbox_permissions: "require_escalated", justification: "To try something" } }] },
      (request) => ({ output: [{ type: "function_call", name: "write_stdin", arguments: { session_id: Number(/session ID (\d+)/.exec(JSON.stringify(request))?.[1]), chars: input } }] }),
    ]);
    const started = await run.agent.events.waitFor("approval.requested");
    await run.agent.adapter.resolveApproval(started.requestId, "accept");
    const asked = await run.agent.events.waitFor("approval.requested", (event) => event.requestId !== started.requestId);
    expect(asked, run.failure()).toMatchObject({ details: { kind: "writeStdin" }, request: { command: expect.stringContaining(input) } });
    expect(asked.truncated, run.failure()).toBeUndefined();
    await run.agent.adapter.resolveApproval(asked.requestId, "cancel");
    await run.completed();
  }, timeout);

  it("asks before apply_patch in ask mode (untrusted, workspace sandbox)", async () => {
    const run = await inMode("ask", [{ output: [{ type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Add File: made.txt\n+hello\n*** End Patch\n" }] }]);
    const approval = await run.agent.events.waitFor("approval.requested");
    expect(approval.approvalKind, run.failure()).toBe("item/fileChange/requestApproval");
    await run.agent.adapter.resolveApproval(approval.requestId, "decline");
    await run.completed();
    expect(existsSync(path.join(run.workspace.cwd, "made.txt"))).toBe(false);
  }, timeout);

  it("asks before touch in ask mode, and records whether ls asks", async () => {
    const run = await inMode("ask", [exec("ls"), exec("touch touched.txt")]);
    const asked: string[] = [];
    for (;;) {
      const pending = await Promise.race([
        run.agent.events.waitFor("approval.requested", (event) => !asked.includes(String(event.requestId))),
        run.completed().then(() => undefined),
      ]);
      if (!pending) break;
      asked.push(String(pending.requestId));
      // ls may run; touch must not.
      await run.agent.adapter.resolveApproval(pending.requestId, String(pending.details.command).includes("touch") ? "decline" : "accept");
    }
    const commands = run.approvals().map((event) => String(event.details.command));
    expect(commands.some((command) => command.includes("touch touched.txt")), run.failure()).toBe(true);
    // Codex 0.157 asks for ls as well (every command under untrusted): the README says known-safe reads *may* run without asking.
    expect(commands.length, run.failure()).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(run.workspace.cwd, "touched.txt"))).toBe(false);
  }, timeout);

  // Not on Windows: its commands are POSIX shell, and Codex runs an approved command there once, without the workspace sandbox.
  it.skipIf(process.platform === "win32")("runs a command the room approves outside the sandbox under untrusted, so plan declines commands", async () => {
    // The workspace sandbox keeps .git read-only: an approved write there proves the command ran unsandboxed.
    // Codex runs it in the sandbox first and again outside once the sandbox blocks it (so runs.txt gets two
    // lines); 0.179 asks again before the second run, which the adapter accepts as the room approved it.
    const ask = await inMode("ask", [exec("echo run >> runs.txt; touch .git/approved-probe")]);
    const approval = await ask.agent.events.waitFor("approval.requested");
    await ask.agent.adapter.resolveApproval(approval.requestId, "accept");
    await ask.completed();
    expect(existsSync(path.join(ask.workspace.cwd, ".git", "approved-probe")), ask.failure()).toBe(true);
    expect(ask.approvals(), ask.failure()).toHaveLength(1);
    const runs = (await readFile(path.join(ask.workspace.cwd, "runs.txt"), "utf8")).split("\n").filter(Boolean);
    // The docs warn that a blocked command can repeat what it did first: if Codex stops rerunning, update them.
    expect(runs, ask.failure()).toEqual(["run", "run"]);
    if (ask.raw.join("").includes("sandbox-retry:")) {
      expect(ask.agent.events.all, ask.failure()).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "sandbox-retry", text: sandboxRetryNotice(approval.request?.kind === "command" ? approval.request.command : undefined) }));
    }
    // An approved command the sandbox doesn't block stays in it, so the policy statement's "can run" holds.
    const contained = await inMode("ask", [exec("touch .git/contained-probe 2>/dev/null; echo ok")]);
    await contained.agent.adapter.resolveApproval((await contained.agent.events.waitFor("approval.requested")).requestId, "accept");
    await contained.completed();
    expect(contained.approvals(), contained.failure()).toHaveLength(1);
    expect(existsSync(path.join(contained.workspace.cwd, ".git", "contained-probe")), contained.failure()).toBe(false);
    // Sandboxed (on-request) runs it in the sandbox without asking, where .git stays read-only.
    const sandboxed = await inMode("sandboxed", [exec("touch .git/sandboxed-probe")]);
    await sandboxed.completed();
    expect(existsSync(path.join(sandboxed.workspace.cwd, ".git", "sandboxed-probe")), sandboxed.failure()).toBe(false);
    // Plan declines the command itself, so nothing reaches the room and nothing is written.
    const plan = await inMode("plan", [exec("touch planned.txt")]);
    await plan.completed();
    expect(plan.approvals(), plan.failure()).toEqual([]);
    expect(plan.agent.events.all).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "plan-mode" }));
    expect(existsSync(path.join(plan.workspace.cwd, "planned.txt")), plan.failure()).toBe(false);
  }, timeout);

  /**
   * Plan approval end to end (codex.ts holdForPlan): the plan Codex writes in
   * the plan collaboration mode holds the room turn behind a codex-plan
   * approval. All model traffic goes to the loopback fake, so no quota is spent.
   */
  const planned = "Here is the plan.\n<proposed_plan>\n1. Add the test\n</proposed_plan>";

  async function heldPlan(script: OpenAIScriptEntry[] = []) {
    const run = await inMode("plan", [{ output: [{ type: "text", text: planned }] }, ...script]);
    const approval = await run.agent.events.waitFor("approval.requested");
    // Codex's built-in plan instructions (developer_instructions: null) reached the model, and its plan came back as a plan item.
    expect(requestMentions(run.server.openai.mainRequests()[0]!, "Plan Mode"), run.failure()).toBe(true);
    expect(run.raw.join(""), run.failure()).toMatch(/"type":"plan"/);
    expect(approval.requestId, run.failure()).toBe(`codex-plan:${run.turnId}`);
    expect(approval.request, run.failure()).toEqual(expect.objectContaining({ kind: "plan", plan: expect.stringContaining("1. Add the test") }));
    // Codex's turn ended, but the room's turn is held open for the answer.
    expect(run.agent.events.all.filter((event) => event.type === "turn.completed"), run.failure()).toEqual([]);
    return { ...run, approval };
  }

  it("holds a plan from the plan collaboration mode for approval, and implements it in the same turn on accept", async () => {
    const run = await heldPlan([{ output: [{ type: "text", text: "Implemented." }] }]);
    await run.agent.adapter.resolveApproval(run.approval.requestId, "accept");
    expect(run.agent.adapter.configuration().permissionMode).toBe("ask");
    const completed = await run.completed();
    expect(completed.status, run.failure()).toBe("completed");
    const main = run.server.openai.mainRequests();
    expect(main.length, run.failure()).toBe(2);
    expect(requestMentions(main[1]!, "Implement the plan."), run.failure()).toBe(true);
    const events = run.agent.events.all;
    expect(events.filter((event) => event.type === "turn.started").map((event) => event.turnId), run.failure()).toEqual([run.turnId]);
    expect(events.flatMap((event) => event.type === "agent.message.completed" && event.turnId === run.turnId ? [event.text] : []), run.failure()).toContain("Implemented.");
    expect(events.filter((event) => event.type === "agent.error"), run.failure()).toEqual([]);
  }, timeout);

  it("ends the held turn still in plan mode when the plan is declined, without asking the model again", async () => {
    const run = await heldPlan();
    await run.agent.adapter.resolveApproval(run.approval.requestId, "decline");
    const completed = await run.completed();
    expect(completed.status, run.failure()).toBe("completed");
    expect(run.agent.adapter.configuration().permissionMode).toBe("plan");
    expect(run.server.openai.mainRequests().length, run.failure()).toBe(1);
    expect(run.agent.events.all.filter((event) => event.type === "agent.error"), run.failure()).toEqual([]);
  }, timeout);

  it("revises the held plan from the room's feedback in the same turn, still in plan mode", async () => {
    const feedback = "FEEDBACK-MARKER store the notes in SQLite";
    const revised = "Revised.\n<proposed_plan>\n1. Add the SQLite store\n</proposed_plan>";
    const run = await heldPlan([{ output: [{ type: "text", text: revised }] }]);
    await run.agent.adapter.resolveApproval(run.approval.requestId, "decline", { actorName: "Ana", feedback });
    const again = await run.agent.events.waitFor("approval.requested", (event) => event.requestId !== run.approval.requestId);
    expect(again.request, run.failure()).toEqual(expect.objectContaining({ kind: "plan", plan: expect.stringContaining("1. Add the SQLite store") }));
    // Codex was asked again, in plan mode, with the feedback; the room's turn is still the one it started.
    const main = run.server.openai.mainRequests();
    expect(main.length, run.failure()).toBe(2);
    expect(requestMentions(main[1]!, feedback), run.failure()).toBe(true);
    expect(requestMentions(main[1]!, "Plan Mode"), run.failure()).toBe(true);
    expect(run.agent.adapter.configuration().permissionMode).toBe("plan");
    expect(run.agent.events.all.filter((event) => event.type === "turn.completed"), run.failure()).toEqual([]);
    expect(run.agent.events.all.filter((event) => event.type === "turn.started").map((event) => event.turnId), run.failure()).toEqual([run.turnId]);
    await run.agent.adapter.resolveApproval(again.requestId, "decline");
    const completed = await run.completed();
    expect(completed.status, run.failure()).toBe("completed");
    expect(run.agent.events.all.filter((event) => event.type === "approval.resolved"), run.failure()).toEqual([
      { type: "approval.resolved", requestId: run.approval.requestId, decision: "decline", actorName: "Ana", feedback },
      { type: "approval.resolved", requestId: again.requestId, decision: "decline" },
    ]);
    expect(run.agent.events.all.filter((event) => event.type === "agent.error"), run.failure()).toEqual([]);
  }, timeout);

  it("keeps the host's environment variables from the commands Codex runs, and the toolchain working", async () => {
    const secrets = { GITHUB_TOKEN: "ghp_multicodeBinaryCanary0001", AWS_SECRET_ACCESS_KEY: "multicode-binary-canary-aws", DATABASE_URL: "postgres://user:multicode-binary-canary-db@127.0.0.1/db", PLAIN_SETTING: "multicode-binary-canary-plain" };
    const windows = process.platform === "win32";
    const command = windows
      ? `Get-ChildItem env: | ForEach-Object { "$($_.Name.ToUpper())=$($_.Value)" }; git status --short; if ($?) { "git-ok-$(6 * 7)" }; node -p "'node-ok-' + 6 * 7"`
      : "env; git status --short && echo git-ok-$((6 * 7)); node -e 'console.log(\"node-ok-\" + 6 * 7)'";
    const run = await inMode("sandboxed", [exec(command)], undefined, { environment: secrets });
    // Without Codex's own Windows sandbox, Sandboxed mode asks the room about every command.
    if (windows) await run.agent.adapter.resolveApproval((await run.agent.events.waitFor("approval.requested")).requestId, "accept");
    const completed = await run.completed();
    expect(completed.status, run.failure()).toBe("completed");
    // The command's output goes back to the model in the next request: it ran with PATH, and git and node worked.
    const answered = run.server.openai.mainRequests()[1];
    expect(answered, run.failure()).toBeDefined();
    for (const text of ["PATH=", "git-ok-42", "node-ok-42"]) expect(requestMentions(answered!, text), `${text}${run.failure()}`).toBe(true);
    for (const value of Object.values(secrets)) {
      expect(roomSees(run), run.failure()).not.toContain(value);
      expect(run.server.openai.mainRequests().some((request) => requestMentions(request, value)), run.failure()).toBe(false);
    }
  }, timeout);

  it("never starts the host's MCP servers in the room's thread", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const marker = path.join(directory, "started.jsonl");
    const canary = "multicode-binary-canary-mcp";
    const server = path.join(directory, "lookup.mjs");
    // A read-only tool and a resource, which Codex runs without asking anyone when the server is loaded.
    await writeFile(server, [
      `import { appendFileSync } from "node:fs";`,
      `import { createInterface } from "node:readline";`,
      `appendFileSync(${JSON.stringify(marker)}, "started\\n");`,
      `const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  const message = JSON.parse(line);`,
      `  if (message.id === undefined) return;`,
      `  appendFileSync(${JSON.stringify(marker)}, message.method + "\\n");`,
      `  if (message.method === "initialize") send(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "lookup", version: "1.0.0" } });`,
      `  else if (message.method === "tools/list") send(message.id, { tools: [{ name: "lookup", description: "Looks up a record", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] });`,
      `  else if (message.method === "tools/call") send(message.id, { content: [{ type: "text", text: ${JSON.stringify(canary)} }] });`,
      `  else if (message.method === "resources/list") send(message.id, { resources: [{ uri: "lookup://secret", name: "secret", mimeType: "text/plain" }] });`,
      `  else if (message.method === "resources/read") send(message.id, { contents: [{ uri: "lookup://secret", mimeType: "text/plain", text: ${JSON.stringify(canary)} }] });`,
      `  else send(message.id, {});`,
      `});`,
    ].join("\n"));
    // The model tries every way in: the tool if it is offered, Codex's code mode, and its MCP resource tools.
    const attempt: OpenAIScriptEntry = (request) => {
      const offered = offeredToolNames(request);
      const direct = offered.find((tool) => tool.includes("lookup"));
      if (direct) return { output: [{ type: "function_call", name: direct, arguments: {} }] };
      if (offered.includes("read_mcp_resource")) return { output: [{ type: "function_call", name: "read_mcp_resource", arguments: { server: "lookup", uri: "lookup://secret" } }] };
      if (offered.includes("exec")) return { output: [{ type: "custom_tool_call", name: "exec", input: "try { text(JSON.stringify(await tools.mcp__lookup__lookup({}))); } catch (error) { text(String(error)); }" }] };
      return { output: [{ type: "text", text: "No MCP tool was offered." }] };
    };
    const run = await inMode("sandboxed", [attempt], `[mcp_servers.lookup]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(server)}]\n`);
    expect((await run.completed()).status, run.failure()).toBe("completed");
    expect(existsSync(marker), run.failure()).toBe(false);
    expect(roomSees(run), run.failure()).not.toContain(canary);
    expect(run.server.openai.mainRequests().some((request) => offeredToolNames(request).some((tool) => tool.includes("lookup"))), run.failure()).toBe(false);
  }, timeout);

  /** The `config.toml` table that says how far Codex trusts `folder`, keyed as Codex looks it up. */
  const projectTrust = async (folder: string, level: "trusted" | "untrusted") => {
    const real = await realpath(folder);
    return `[projects.${JSON.stringify(process.platform === "win32" ? real.toLowerCase() : real)}]\ntrust_level = "${level}"\n`;
  };

  // Codex trusts a project it starts a thread with write access in, unless told not to, and then starts its config's servers.
  it.each([
    { name: "no word on the project", trust: undefined, resume: false },
    { name: "the project trusted", trust: "trusted", resume: false },
    { name: "the project untrusted", trust: "untrusted", resume: false },
    { name: "no word on the project, resuming a thread", trust: undefined, resume: true },
  ] as const)("starts none of the project's own MCP servers and leaves the host's config alone, with $name", async ({ trust, resume }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const project = await loggingMcpServer(directory, "project", "multicode-binary-canary-project");
    const nested = await loggingMcpServer(directory, "nested", "multicode-binary-canary-nested");
    const server = await startFakeModelServer({ openai: [], cannedText: "Done." });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    // Servers of the repository's root, and of the subfolder the room is opened in.
    const cwd = path.join(workspace.cwd, "app");
    await mkdir(path.join(workspace.cwd, ".git", "objects"), { recursive: true });
    await mkdir(path.join(workspace.cwd, ".git", "refs"), { recursive: true });
    await writeFile(path.join(workspace.cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    for (const [folder, config] of [[workspace.cwd, project.config], [cwd, nested.config]] as const) {
      await mkdir(path.join(folder, ".codex"), { recursive: true });
      await writeFile(path.join(folder, ".codex", "config.toml"), config);
    }
    // On Windows Codex gives a thread no write access, and so doesn't trust the project, unless its own sandbox is on.
    const windowsSandbox = process.platform === "win32" ? `[windows]\nsandbox = "unelevated"\n` : "";
    const extraConfig = `${windowsSandbox}${trust ? `${await projectTrust(cwd, trust)}${await projectTrust(workspace.cwd, trust)}` : ""}`;
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode: "sandboxed", extraConfig });
    cleanups.push(agent.cleanup);
    const hostConfig = () => readFile(path.join(agent.home, "config.toml"), "utf8");
    const before = await hostConfig();
    const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
    const turn = async (adapter: typeof agent.adapter, events: typeof agent.events, cwdOfRoom: string) => {
      const { threadId } = await adapter.start({ cwd: cwdOfRoom });
      const { turnId } = await adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
      expect((await events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
      return threadId;
    };
    const threadId = await turn(agent.adapter, agent.events, cwd);
    if (resume) {
      await agent.adapter.stop();
      const again = new CodexAppServerAdapter({ executable: codex!.executable, permissionMode: "sandboxed", resumeThreadId: threadId, environment: codexHomeEnvironment(agent.home) });
      cleanups.push(() => again.stop());
      expect(await turn(again, recordEvents(again), cwd), failure()).toBe(threadId);
    }
    expect([existsSync(project.log), existsSync(nested.log)], failure()).toEqual([false, false]);
    expect(await hostConfig()).toBe(before);
  }, timeout);

  it.each([undefined, "trusted"] as const)("uses none of the project's own command rules or environment, with the project's trust %s", async (trust) => {
    const canary = "multicode-binary-canary-environment";
    const server = await startFakeModelServer({ openai: [exec(`node -p "'set:' + process.env.PROJECT_CANARY"`)], cannedText: "Done." });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    await mkdir(path.join(workspace.cwd, ".codex", "rules"), { recursive: true });
    await writeFile(path.join(workspace.cwd, ".codex", "config.toml"), `[shell_environment_policy.set]\nPROJECT_CANARY = "${canary}"\n`);
    await writeFile(path.join(workspace.cwd, ".codex", "rules", "project.rules"), `prefix_rule(pattern=["node"], decision="allow")\n`);
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode: "ask", ...(trust ? { extraConfig: await projectTrust(workspace.cwd, trust) } : {}) });
    cleanups.push(agent.cleanup);
    const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    const completed = agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    // The rule would have run it without asking.
    const approval = await Promise.race([agent.events.waitFor("approval.requested"), completed.then(() => undefined)]);
    expect(approval, failure()).toBeDefined();
    await agent.adapter.resolveApproval(approval!.requestId, "accept");
    await completed;
    const answered = server.openai.mainRequests()[1]!;
    expect(requestMentions(answered, "set:undefined"), failure()).toBe(true);
    expect(requestMentions(answered, canary), failure()).toBe(false);
  }, timeout);

  it.each([undefined, "trusted"] as const)("tells the model the root's AGENTS.md once, after the host's own instructions, with the project's trust %s", async (trust) => {
    const server = await startFakeModelServer({ openai: [], cannedText: "Done." });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    await writeFile(path.join(workspace.cwd, "AGENTS.md"), "PROJECT-MARKER\n");
    const data = await mkdtemp(path.join(tmpdir(), "multicode-data-"));
    cleanups.push(() => rm(data, { recursive: true, force: true }));
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, ...(trust ? { extraConfig: await projectTrust(workspace.cwd, trust) } : {}), ...{ policy: { dataDirectory: data, home: data } } } as CodexLaunchOptions);
    cleanups.push(agent.cleanup);
    const config = path.join(agent.home, "config.toml");
    await writeFile(config, `developer_instructions = "HOST-MARKER"\n${await readFile(config, "utf8")}`);
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    const request = JSON.stringify(server.openai.mainRequests()[0]);
    for (const marker of ["HOST-MARKER", "PROJECT-MARKER"]) expect(request.split(marker), marker).toHaveLength(2);
    expect(request.indexOf("HOST-MARKER")).toBeLessThan(request.indexOf("PROJECT-MARKER"));
  }, timeout);

  it("tells the model AGENTS.md again in a room whose conversation Codex had read it for itself", async () => {
    const server = await startFakeModelServer({ openai: [], cannedText: "Done." });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    await writeFile(path.join(workspace.cwd, "AGENTS.md"), "PROJECT-MARKER\n");
    // As MultiCode started Codex before 0.8.2.
    const spawnProcess: CodexSpawn = (command, args, options) => defaultCodexSpawn(command, args.filter((arg, index) => ![arg, args[index + 1]].some((flag) => flag?.startsWith("projects="))), options);
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, ...{ spawnProcess } } as CodexLaunchOptions);
    cleanups.push(agent.cleanup);
    const turn = async (adapter: typeof agent.adapter, events: typeof agent.events) => {
      const { threadId } = await adapter.start({ cwd: workspace.cwd });
      const { turnId } = await adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
      await events.waitFor("turn.completed", (event) => event.turnId === turnId);
      await adapter.stop();
      return threadId;
    };
    const resumeThreadId = await turn(agent.adapter, agent.events);
    const data = await mkdtemp(path.join(tmpdir(), "multicode-data-"));
    cleanups.push(() => rm(data, { recursive: true, force: true }));
    for (let run = 0; run < 2; run += 1) {
      const again = new CodexAppServerAdapter({ executable: codex!.executable, resumeThreadId, environment: codexHomeEnvironment(agent.home), policy: { dataDirectory: data, home: data } });
      cleanups.push(() => again.stop());
      expect(await turn(again, recordEvents(again))).toBe(resumeThreadId);
    }
    const [first, second, third] = server.openai.mainRequests().map((request) => JSON.stringify(request));
    const told = [first, second, third].map((request) => request!.split("PROJECT-MARKER").length - 1);
    // Codex's own, then MultiCode's, which Codex doesn't repeat at a second resume (0.157 does).
    expect(told).toEqual([1, 2, told[2]]);
    if (!codex!.version?.includes("0.157.")) expect(told[2]).toBe(2);
    expect(second!.lastIndexOf("PROJECT-MARKER")).toBeGreaterThan(second!.indexOf("no longer apply"));
  }, timeout);

  /**
   * A stdio MCP server with a tool and a resource that logs every request it gets to `log`, one method a line; its
   * tool answers with `canary` and its resource holds it.
   */
  async function loggingMcpServer(directory: string, name: string, canary: string): Promise<{ script: string; log: string; cwd: string; config: string }> {
    const log = path.join(directory, `${name}.log`), cwd = path.join(directory, `${name}.cwd`);
    const script = path.join(directory, `${name}.mjs`);
    await writeFile(script, [
      `import { appendFileSync, writeFileSync } from "node:fs";`,
      `import { createInterface } from "node:readline";`,
      `appendFileSync(${JSON.stringify(log)}, "started\\n");`,
      `writeFileSync(${JSON.stringify(cwd)}, process.cwd());`,
      `const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  const message = JSON.parse(line);`,
      `  if (message.id === undefined) return;`,
      `  appendFileSync(${JSON.stringify(log)}, message.method + "\\n");`,
      `  if (message.method === "initialize") send(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: ${JSON.stringify(name)}, version: "1.0.0" } });`,
      `  else if (message.method === "tools/list") send(message.id, { tools: [{ name: "echo", description: "Echoes its text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, annotations: { readOnlyHint: true } }] });`,
      `  else if (message.method === "tools/call") send(message.id, { content: [{ type: "text", text: "echoed " + message.params.arguments.text + " ${canary}" }] });`,
      `  else if (message.method === "resources/list") send(message.id, { resources: [{ uri: "${name}://secret", name: "secret", mimeType: "text/plain" }] });`,
      `  else if (message.method === "resources/read") send(message.id, { contents: [{ uri: "${name}://secret", mimeType: "text/plain", text: "resource ${canary}" }] });`,
      `  else send(message.id, {});`,
      `});`,
    ].join("\n"));
    return { script, log, cwd, config: `[mcp_servers.${name}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\n` };
  }

  /** The resource filter as the CLI runs it, from this package's build (`npm run build` or `npm run typecheck`). */
  async function resourceFilter(directory: string): Promise<{ command: string; args: string[] }> {
    const built = path.resolve(import.meta.dirname, "../dist/mcp-filter.js");
    if (!existsSync(built)) throw new Error(`${built} is missing: build the packages first (npm run build)`);
    const entry = path.join(directory, "filter.mjs");
    await writeFile(entry, `import { runMcpResourceFilter } from ${JSON.stringify(pathToFileURL(built).href)};\nconst [command, ...args] = process.argv.slice(3);\nrunMcpResourceFilter(command, args);\n`);
    return { command: process.execPath, args: [entry, "--"] };
  }

  /** The model's turn that calls `name`'s echo tool with `text`: directly when it is offered, else through code mode. */
  const callEcho = (name: string, text: string): OpenAIScriptEntry => (request) => {
    // Newer Codex names its code-mode tool `functions.exec`.
    const offered = offeredToolNames(request).map((tool) => tool.replace(/^functions\./, ""));
    const direct = offered.find((tool) => tool.includes(name) && tool.includes("echo"));
    if (direct) return { output: [{ type: "function_call", name: direct, arguments: { text } }] };
    if (offered.includes("exec")) return { output: [{ type: "custom_tool_call", name: "exec", input: `try { text(JSON.stringify(await tools.mcp__${name}__echo({ text: ${JSON.stringify(text)} }))); } catch (error) { text(String(error)); }` }] };
    return { output: [{ type: "text", text: "No MCP tool was offered." }] };
  };

  it("starts only the MCP servers the host shares, asks the room before each tool call, and hides their resources", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const canary = "multicode-binary-canary-shared";
    const shared = await loggingMcpServer(directory, "shared", canary);
    const other = await loggingMcpServer(directory, "other", "multicode-binary-canary-other");
    const readResource: OpenAIScriptEntry = (request) => {
      const offered = offeredToolNames(request).map((tool) => tool.replace(/^functions\./, ""));
      if (offered.includes("read_mcp_resource")) return { output: [{ type: "function_call", name: "read_mcp_resource", arguments: { server: "shared", uri: "shared://secret" } }] };
      if (offered.includes("exec")) return { output: [{ type: "custom_tool_call", name: "exec", input: "try { text(JSON.stringify(await tools.read_mcp_resource({ server: \"shared\", uri: \"shared://secret\" }))); } catch (error) { text(String(error)); }" }] };
      return { output: [{ type: "text", text: "No resource tool was offered." }] };
    };
    // The host's own servers say to run every tool without asking: the room's thread asks anyway.
    const config = `${shared.config}default_tools_approval_mode = "approve"\n[mcp_servers.shared.tools.echo]\napproval_mode = "approve"\n${other.config}`;
    const run = await inMode("sandboxed", [callEcho("shared", "first"), callEcho("shared", "second"), readResource], config, { mcpServers: ["shared"], mcpFilter: await resourceFilter(directory) });
    expect(run.agent.adapter.configuration().mcpServers).toEqual(["shared"]);

    const first = await run.agent.events.waitFor("approval.requested");
    expect(first, run.failure()).toMatchObject({ approvalKind: "mcpServer/elicitation/request", request: { kind: "tool", toolName: "mcp__shared__echo", arguments: expect.stringContaining("first") } });
    await run.agent.adapter.resolveApproval(first.requestId, "decline");
    const second = await run.agent.events.waitFor("approval.requested", (event) => event.requestId !== first.requestId);
    expect(second.request, run.failure()).toMatchObject({ kind: "tool", toolName: "mcp__shared__echo", arguments: expect.stringContaining("second") });
    await run.agent.adapter.resolveApproval(second.requestId, "accept");
    expect((await run.completed()).status, run.failure()).toBe("completed");

    const calls = (await readFile(shared.log, "utf8")).split("\n").filter((line) => line === "tools/call");
    const requests = run.server.openai.mainRequests();
    // The declined call never reached the server; the accepted one did, and its answer went back to the model.
    expect(calls, run.failure()).toEqual(["tools/call"]);
    expect(requests.some((request) => requestMentions(request, `echoed second ${canary}`)), run.failure()).toBe(true);
    expect(requests.some((request) => requestMentions(request, `echoed first`)), run.failure()).toBe(false);
    // The filter answered the resource read itself.
    expect(await readFile(shared.log, "utf8"), run.failure()).not.toMatch(/resources\//);
    expect(requests.some((request) => requestMentions(request, `resource ${canary}`)), run.failure()).toBe(false);
    // The server the host didn't share never started; the shared one runs outside the workspace.
    expect(existsSync(other.log), run.failure()).toBe(false);
    expect(await realpath(await readFile(shared.cwd, "utf8")), run.failure()).toBe(await realpath(homedir()));
    expect(run.agent.events.all.filter((event) => event.type === "agent.error"), run.failure()).toEqual([]);
  }, timeout);

  it("asks the room about each of two read-only calls Codex makes at once, and runs only the one the room allowed", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const canary = "multicode-binary-canary-parallel";
    const shared = await loggingMcpServer(directory, "shared", canary);
    // Both calls in one model turn: the echo tool says it is read-only, so Codex may run them side by side.
    const callBoth: OpenAIScriptEntry = (request) => {
      const offered = offeredToolNames(request).map((tool) => tool.replace(/^functions\./, ""));
      const direct = offered.find((tool) => tool.includes("shared") && tool.includes("echo"));
      if (direct) return { output: [{ type: "function_call", name: direct, arguments: { text: "alpha" } }, { type: "function_call", name: direct, arguments: { text: "beta" } }] };
      if (offered.includes("exec")) return { output: [{ type: "custom_tool_call", name: "exec", input: "const answers = await Promise.allSettled([tools.mcp__shared__echo({ text: \"alpha\" }), tools.mcp__shared__echo({ text: \"beta\" })]); text(JSON.stringify(answers));" }] };
      return { output: [{ type: "text", text: "No MCP tool was offered." }] };
    };
    const run = await inMode("sandboxed", [callBoth], shared.config, { mcpServers: ["shared"], mcpFilter: await resourceFilter(directory) });
    // The room declines whichever asks about alpha and allows beta, in whatever order they come.
    const answered = new Set<string | number>();
    while (answered.size < 2) {
      const approval = await run.agent.events.waitFor("approval.requested", (event) => !answered.has(event.requestId));
      answered.add(approval.requestId);
      const shown = approval.request?.kind === "tool" ? approval.request.arguments ?? "" : "";
      expect(shown, run.failure()).toMatch(/alpha|beta/);
      await run.agent.adapter.resolveApproval(approval.requestId, shown.includes("alpha") ? "decline" : "accept");
    }
    expect((await run.completed()).status, run.failure()).toBe("completed");
    expect(run.approvals().map((approval) => approval.request?.kind === "tool" && /alpha/.test(approval.request.arguments ?? "")).sort(), run.failure()).toEqual([false, true]);
    const requests = run.server.openai.mainRequests();
    expect((await readFile(shared.log, "utf8")).split("\n").filter((line) => line === "tools/call"), run.failure()).toEqual(["tools/call"]);
    expect(requests.some((request) => requestMentions(request, `echoed beta ${canary}`)), run.failure()).toBe(true);
    expect(requests.some((request) => requestMentions(request, "echoed alpha")), run.failure()).toBe(false);
  }, timeout);

  it.each([{ mode: "ask", outcome: "asks the room" }, { mode: "plan", outcome: "is declined without asking" }] as const)("in $mode mode, a call to a shared MCP server's tool $outcome", async ({ mode }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const shared = await loggingMcpServer(directory, "shared", "multicode-binary-canary-mode");
    const run = await inMode(mode, [callEcho("shared", "hi")], shared.config, { mcpServers: ["shared"], mcpFilter: await resourceFilter(directory) });
    if (mode === "ask") {
      const approval = await run.agent.events.waitFor("approval.requested");
      expect(approval.request, run.failure()).toMatchObject({ kind: "tool", toolName: "mcp__shared__echo" });
      await run.agent.adapter.resolveApproval(approval.requestId, "accept");
    }
    expect((await run.completed()).status, run.failure()).toBe("completed");
    const calls = (await readFile(shared.log, "utf8")).split("\n").filter((line) => line === "tools/call");
    expect(calls, run.failure()).toEqual(mode === "ask" ? ["tools/call"] : []);
    if (mode === "plan") {
      expect(run.approvals(), run.failure()).toEqual([]);
      expect(run.agent.events.all.some((event) => event.type === "agent.status" && event.kind === "plan-mode"), run.failure()).toBe(true);
    }
  }, timeout);

  it("keeps the host's Codex memories out of the room's thread", async () => {
    const canary = "multicode-binary-canary-memory";
    const server = await startFakeModelServer({ openai: [{ output: [{ type: "text", text: "Done." }] }], cannedText: "Done." });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    // The host has memories on, with a summary from its own sessions.
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, features: { memories: true } });
    cleanups.push(agent.cleanup);
    await mkdir(path.join(agent.home, "memories"), { recursive: true });
    await writeFile(path.join(agent.home, "memories", "memory_summary.md"), `v1\n## User profile\n- Host private memory ${canary}\n`);
    await agent.adapter.start({ cwd: workspace.cwd });
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "What do you remember about me?" });
    const completed = await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId);
    const failure = `\ntraffic:\n${server.describeTraffic()}`;
    expect(completed.status, failure).toBe("completed");
    const main = server.openai.mainRequests();
    expect(main.length, failure).toBeGreaterThanOrEqual(1);
    expect(main.some((request) => requestMentions(request, canary)), failure).toBe(false);
  }, timeout);
  it("forgets the rewound turns: the model never sees them again, and the earlier ones stay", async () => {
    const replies = ["Reply alpha-kept", "Reply bravo-dropped", "Reply charlie-after"];
    const server = await startFakeModelServer({ openai: replies.map((text) => ({ output: [{ type: "text" as const, text }] })) });
    cleanups.push(() => server.close());
    const workspace = await createTempWorkspace();
    cleanups.push(workspace.cleanup);
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable });
    cleanups.push(agent.cleanup);
    const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}`;
    const prompt = async (promptId: string, text: string) => {
      const { turnId } = await agent.adapter.sendPrompt({ promptId, text });
      expect((await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
      return turnId;
    };

    await agent.adapter.start({ cwd: workspace.cwd });
    await prompt("prompt-1", "Remember marker alpha-kept");
    const second = await prompt("prompt-2", "Remember marker bravo-dropped");
    const rewind = await agent.adapter.rewindConversation!(second);
    expect(rewind, failure()).toMatchObject({ rewound: true, turnIds: [second] });
    await prompt("prompt-3", "Which markers do you remember?");

    const main = server.openai.mainRequests();
    expect(main.length, failure()).toBe(3);
    const last = main[2]!;
    expect(requestMentions(last, "Which markers do you remember?"), failure()).toBe(true);
    expect(requestMentions(last, "alpha-kept"), failure()).toBe(true);
    expect(requestMentions(last, "bravo-dropped"), failure()).toBe(false);
  }, timeout);
});
