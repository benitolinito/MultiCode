import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { type AgentEvent, type AgentPermissionMode, productVersion, PromptNotSentError } from "@multicode/protocol";
import { describe, expect, it, vi } from "vitest";
import { CodexAppServerAdapter, type CodexPathContext, type CodexSpawn, codexApprovalRequest, codexRoomLaunchFlags, codexRoomThreadConfig, codexTurnPolicy, refusedThreadPolicy, codexContextUsage, codexModels, codexTokenUsage, createCodexNormalizationState, normalizeCodexMessage, resolvedPermissions, serverRequestRoute, serverRequestRouteFor } from "./codex.js";
import { revisePlanText, sandboxRetryNotice, untrustedProjects } from "./codex-policy.js";
import { letsRenameHolders } from "./codex-profile.js";
import { renamableHoldersWarning } from "./codex-sandbox.js";
import type { AgentDiagnostic } from "./diagnostics.js";
import { agentPolicySummary } from "./policy.js";
import { WindowsCommandLineTooLong } from "./windows-spawn.js";
import { type ScriptedCodex, scriptedCodex, scriptedCodexConfig, scriptedCodexModels, startScripted } from "./testing/fake-codex.js";

/** Every event until the adapter's stream ends. */
async function drain(adapter: CodexAppServerAdapter): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for await (const event of adapter.events()) seen.push(event);
  return seen;
}

/**
 * A stand-in Codex CLI running `source` with Node, installed as npm installs Codex: on POSIX an executable
 * `codex` script, on Windows a `codex.cmd` shim passing `%*` on, which the adapter must find from the bare name
 * and run through cmd.exe. Returns the bare `codex` path, as a host would configure it.
 */
async function writeFakeCodex(directory: string, source: string): Promise<string> {
  const executable = path.join(directory, "codex");
  if (process.platform === "win32") {
    await writeFile(path.join(directory, "codex.js"), source);
    await writeFile(`${executable}.cmd`, `@"${process.execPath}" "%~dp0codex.js" %*\r\n`);
  } else {
    await writeFile(executable, `#!/usr/bin/env node\n${source}`);
    await chmod(executable, 0o755);
  }
  return executable;
}

describe("normalizeCodexMessage", () => {
  it("turns Codex plan updates into a checklist", () => {
    expect(normalizeCodexMessage({ method: "turn/plan/updated", params: { threadId: "t", turnId: "u", explanation: "Two steps", plan: [
      { step: "Find the bug", status: "completed" },
      { step: "Patch it", status: "inProgress" },
      { step: "Test", status: "pending" },
      { step: "", status: "pending" },
    ] } })).toEqual([{ type: "plan.updated", threadId: "t", turnId: "u", explanation: "Two steps", items: [
      { text: "Find the bug", status: "completed" },
      { text: "Patch it", status: "in_progress" },
      { text: "Test", status: "pending" },
    ] }]);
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
    ).toEqual([{
      type: "agent.message.delta",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "item_1",
      text: "hello",
    }]);
  });

  it("preserves approval request IDs for a later response", () => {
    expect(
      normalizeCodexMessage({
        id: 91,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_1", command: "npm test" },
      }),
    ).toEqual([{
      type: "approval.requested",
      requestId: 91,
      approvalKind: "item/commandExecution/requestApproval",
      details: { threadId: "thr_1", command: "npm test" },
      request: { kind: "command", title: "Allow Codex to run a command?", command: "npm test" },
    }]);
  });

  it("never forwards acceptForSession, even when Codex offers it", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const events = adapter.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.started" } });
    fake.send({ id: 92, method: "item/commandExecution/requestApproval", params: { threadId: "thr_1", command: "ls", availableDecisions: ["accept", "acceptForSession", "decline", "cancel"] } });
    const requested = await events.next();
    expect(requested.value).toMatchObject({ type: "approval.requested", requestId: 92 });
    expect((requested.value as { request?: { options?: unknown } }).request?.options).toBeUndefined();
    await adapter.resolveApproval(92, "accept");
    expect(await fake.nextWrite()).toEqual({ id: 92, result: { decision: "accept" } });
    await adapter.stop();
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

  describe("Codex asking again to run an approved command outside its sandbox", () => {
    const first = { threadId: "thr_1", turnId: "turn_1", itemId: "cmd_1", startedAtMs: 1, environmentId: "local", command: "/bin/zsh -c 'touch .git/x'", cwd: "/work", proposedExecpolicyAmendment: ["touch", ".git/x"] };
    const retry = (id: number, changes: Record<string, unknown> = {}) => ({ id, method: "item/commandExecution/requestApproval", params: { ...first, startedAtMs: 2, approvalId: `sandbox-retry:${id}`, reason: "command failed; retry without sandbox?", ...changes } });

    it("accepts the retry as the room approved the command, once, and tells the room", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send({ id: 101, method: "item/commandExecution/requestApproval", params: first });
      await fake.flush();
      await adapter.resolveApproval(101, "accept", { actorName: "Ana" });
      fake.send(retry(102));
      await fake.flush();
      // A second retry of the same run is not one the room approved.
      fake.send(retry(103));
      await fake.flush();
      const answers = fake.written().filter((message) => message.id !== undefined && "result" in message);
      expect(answers).toEqual([{ id: 101, result: { decision: "accept" } }, { id: 102, result: { decision: "accept" } }]);
      await adapter.stop();
      const events = await drain(adapter);
      expect(events.filter((event) => event.type === "approval.requested").map((event) => event.requestId)).toEqual([101, 103]);
      expect(events).toContainEqual({ type: "agent.status", threadId: "thr_1", turnId: "turn_1", kind: "sandbox-retry", text: sandboxRetryNotice(first.command), tone: "warning" });
      expect(sandboxRetryNotice(first.command)).toContain("`/bin/zsh -c 'touch .git/x'`");
    });

    /** Accepts the first approval, does `between`, then sends a retry: "asked" when it went to the room, else Codex's answer. */
    async function retryOutcome(between: (fake: ScriptedCodex, adapter: CodexAppServerAdapter) => Promise<void>, changes: Record<string, unknown> = {}): Promise<unknown> {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send({ id: 101, method: "item/commandExecution/requestApproval", params: first });
      await fake.flush();
      await adapter.resolveApproval(101, "accept");
      await between(fake, adapter);
      fake.send(retry(102, changes));
      await fake.flush();
      const answer = fake.written().find((message) => "result" in message && message.id === 102);
      await adapter.stop();
      const asked = (await drain(adapter)).some((event) => event.type === "approval.requested" && event.requestId === 102);
      return asked ? "asked" : (answer?.result as { decision?: unknown } | undefined)?.decision;
    }

    it("forgets an approval when its turn ends and past the newest 32, and plan mode still declines", async () => {
      expect(await retryOutcome(async () => {})).toBe("accept");
      expect(await retryOutcome(async (fake) => { fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } } }); await fake.flush(); })).toBe("asked");
      expect(await retryOutcome(async (_fake, adapter) => { await adapter.setPermissionMode("plan"); })).toBe("decline");
      expect(await retryOutcome(async (fake, adapter) => {
        for (let id = 200; id < 232; id++) {
          fake.send({ id, method: "item/commandExecution/requestApproval", params: { ...first, itemId: `cmd_${id}` } });
          await fake.flush();
          await adapter.resolveApproval(id, "accept");
        }
      })).toBe("asked");
    });

    it("never lets a retry the room accepted answer a later one", async () => {
      // A retry of a command that ran without asking goes to the room; accepting it approves that ask only.
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(retry(160, { itemId: "cmd_other" }));
      await fake.flush();
      await adapter.resolveApproval(160, "accept");
      fake.send(retry(161, { itemId: "cmd_other" }));
      await fake.flush();
      expect(fake.written().some((message) => "result" in message && message.id === 161)).toBe(false);
      await adapter.stop();
    });

    it.each([
      ["a different command (a sub-command of the approved script)", { command: "/bin/zsh -c 'rm -rf .git'" }],
      ["another folder", { cwd: "/elsewhere" }],
      ["another turn", { turnId: "turn_2" }],
      ["more access", { additionalPermissions: { fileSystem: { write: ["/etc"] } } }],
      ["input to the running command", { kind: "writeStdin" }],
      ["no callback id of its own", { approvalId: null }],
      ["another thread", { threadId: "thr_2" }],
      ["another environment", { environmentId: "remote" }],
      ["network access", { networkApprovalContext: { host: "example.com", protocol: "https" } }],
    ])("asks the room when the retry asks for %s", async (_label, changes) => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send({ id: 101, method: "item/commandExecution/requestApproval", params: first });
      await fake.flush();
      await adapter.resolveApproval(101, "accept");
      fake.send(retry(102, changes));
      await fake.flush();
      expect(fake.written().some((message) => "result" in message && message.id === 102)).toBe(false);
      await adapter.stop();
      expect((await drain(adapter)).filter((event) => event.type === "approval.requested").map((event) => event.requestId)).toEqual([101, 102]);
    });

    it("asks the room when it declined the command, or never saw it", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send({ id: 101, method: "item/commandExecution/requestApproval", params: first });
      await fake.flush();
      await adapter.resolveApproval(101, "decline");
      fake.send(retry(102));
      // A command that ran in the sandbox without asking, then was blocked.
      fake.send(retry(103, { itemId: "cmd_unasked" }));
      await fake.flush();
      expect(fake.written().some((message) => "result" in message && (message.id === 102 || message.id === 103))).toBe(false);
      await adapter.stop();
      expect((await drain(adapter)).filter((event) => event.type === "approval.requested").map((event) => event.requestId)).toEqual([101, 102, 103]);
    });
  });

  it("tells the host how to let bubblewrap run, and the room that sandboxed commands fail, on a Linux host that blocks it", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { linuxSandboxCheck: async () => ({ kind: "blocked", apparmor: true, detail: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" }), onDiagnostic: (entry) => { diagnostics.push(entry); } });
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text.startsWith("Codex's sandbox runs on bubblewrap") && entry.text.includes("AppArmor"))).toBe(true);
    await adapter.stop();
    expect(await drain(adapter)).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "sandbox-unavailable", tone: "warning" }));

    // Codex's own bubblewrap runs where nothing blocks it, so a missing system one says nothing.
    const quiet = scriptedCodex();
    const quietDiagnostics: AgentDiagnostic[] = [];
    const other = await startScripted(quiet, { linuxSandboxCheck: async () => ({ kind: "missing", apparmor: false }), onDiagnostic: (entry) => { quietDiagnostics.push(entry); } });
    await other.stop();
    expect(quietDiagnostics.filter((entry) => entry.text.includes("bubblewrap"))).toEqual([]);
    expect((await drain(other)).filter((event) => event.type === "agent.status" && event.kind === "sandbox-unavailable")).toEqual([]);
  });

  it("reports the product version as clientInfo", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    expect(fake.written().find((message) => message.method === "initialize")?.params).toMatchObject({
      clientInfo: { name: "multicode", version: productVersion },
    });
    await adapter.stop();
  });

  it("reads a message whole when its text has a Unicode line separator", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { onDiagnostic: (entry) => { diagnostics.push(entry); } });
    const command = "echo a\u2028b\u2029c";
    fake.send({ method: "item/started", params: { threadId: "thr_1", turnId: "turn_1", item: { type: "commandExecution", id: "cmd_1", command } } });
    fake.send({ id: 91, method: "item/commandExecution/requestApproval", params: { threadId: "thr_1", turnId: "turn_1", itemId: "cmd_1", command } });
    await fake.flush();
    await adapter.stop();
    const events = await drain(adapter);
    expect(events).toContainEqual(expect.objectContaining({ type: "command.started", command }));
    expect(events).toContainEqual(expect.objectContaining({ type: "approval.requested", requestId: 91 }));
    expect(diagnostics.filter((entry) => entry.text.includes("Invalid JSON"))).toEqual([]);
  });

  describe("withdrawing approvals nobody answered", () => {
    const approval = (id: number, turnId = "turn_1") => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr_1", turnId, command: "npm test" } });

    it("marks an approval withdrawn when Codex resolves it itself, and refuses a late answer", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(approval(91));
      fake.send({ method: "serverRequest/resolved", params: { threadId: "thr_1", requestId: 91 } });
      await fake.flush();
      await expect(adapter.resolveApproval(91, "accept")).rejects.toThrow("no longer pending");
      await adapter.stop();
      expect((await drain(adapter)).filter((event) => event.type.startsWith("approval."))).toEqual([
        expect.objectContaining({ type: "approval.requested", requestId: 91 }),
        { type: "approval.resolved", requestId: 91, decision: "cancel", withdrawn: true, reason: "Codex withdrew the request" },
      ]);
    });

    it("names who decided, and only the call that settles the request", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(approval(96));
      await fake.flush();
      const results = await Promise.allSettled([adapter.resolveApproval(96, "accept", { actorName: "Ana" }), adapter.resolveApproval(96, "decline", { actorName: "Ben" })]);
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
      expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/no longer pending/) });
      fake.send(approval(97));
      fake.send({ method: "serverRequest/resolved", params: { threadId: "thr_1", requestId: 97 } });
      await fake.flush();
      await adapter.stop();
      expect((await drain(adapter)).filter((event) => event.type === "approval.resolved")).toEqual([
        { type: "approval.resolved", requestId: 96, decision: "accept", actorName: "Ana" },
        // Withdrawn: nobody decided, so no name.
        { type: "approval.resolved", requestId: 97, decision: "cancel", withdrawn: true, reason: "Codex withdrew the request" },
      ]);
    });

    it("reports an answered approval once when Codex then confirms it resolved", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(approval(92));
      await fake.flush();
      await adapter.resolveApproval(92, "accept");
      fake.send({ method: "serverRequest/resolved", params: { threadId: "thr_1", requestId: 92 } });
      await fake.flush();
      await adapter.stop();
      expect((await drain(adapter)).filter((event) => event.type === "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: 92, decision: "accept" }]);
    });

    it("withdraws the turn's open approvals before reporting the turn completed", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(approval(93));
      fake.send(approval(94, "turn_2"));
      fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } } });
      await fake.flush();
      await adapter.stop();
      const events = (await drain(adapter)).filter((event) => event.type.startsWith("approval.") || event.type === "turn.completed");
      expect(events.map((event) => [event.type, "requestId" in event ? event.requestId : undefined])).toEqual([
        ["approval.requested", 93],
        ["approval.requested", 94],
        ["approval.resolved", 93],
        ["turn.completed", undefined],
        // Another turn's request stayed open until Codex exited.
        ["approval.resolved", 94],
      ]);
      expect(events[2]).toMatchObject({ withdrawn: true, reason: "Turn ended before the request was answered" });
      expect(events[4]).toMatchObject({ withdrawn: true, reason: "Codex exited" });
    });

    it("withdraws open approvals before reporting that Codex exited", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(approval(95));
      await fake.flush();
      fake.exit(1);
      const events = await drain(adapter);
      expect(events.map((event) => event.type)).toEqual(["agent.started", "approval.requested", "agent.error", "approval.resolved", "agent.exited"]);
      expect(events[3]).toEqual({ type: "approval.resolved", requestId: 95, decision: "cancel", withdrawn: true, reason: "Codex exited" });
    });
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
    // Feedback is for a plan only: refused here, and the request stays open.
    await expect(adapter.resolveApproval(8, "decline", { feedback: "Ask for less" })).rejects.toThrow("Only a plan that is declined");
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
    fake.send({ id: 4, method: "item/tool/call", params: { threadId: "thr_1" } });
    expect([await fake.nextWrite(), await fake.nextWrite()]).toEqual([
      { id: 3, result: { action: "decline" } },
      { id: 4, error: { code: -32601, message: "MultiCode does not support item/tool/call" } },
    ]);
    const events = adapter.events()[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.started" } });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "agent.status", kind: "warning", tone: "warning", text: expect.stringContaining("mcpServer/elicitation/request") } });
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
      // A request with no questions has nothing to ask the room.
      else if (route === "input") expect(reply, method).toEqual({ id: 100 + index, result: { answers: {} } });
      else expect(reply, method).toEqual({ id: 100 + index, error: { code: -32601, message: `MultiCode does not support ${method}` } });
    }
    await adapter.stop();
  });

  describe("Codex questions (item/tool/requestUserInput)", () => {
    const ask = (id: number, questions: unknown[], turnId = "turn_1") => ({ id, method: "item/tool/requestUserInput", params: { threadId: "thr_1", turnId, itemId: `item_${id}`, isBlocking: true, questions } });
    const pick = { id: "db", header: "Database choice", question: "Which database?", isOther: false, isSecret: false, options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }] };
    const open = { id: "name", header: "", question: "What should the table be called?", isOther: false, isSecret: false, options: null };
    const inputEvents = (events: AgentEvent[]) => events.filter((event) => event.type.startsWith("input."));

    it("asks the room, with Codex's questions mapped to the room's shape", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(5, [{ ...pick, isOther: true }, open, { id: "blank", header: "x", question: "  ", isOther: false, isSecret: false, options: null }]));
      await fake.flush();
      await adapter.stop();
      expect(inputEvents(await drain(adapter))[0]).toEqual({ type: "input.requested", requestId: "codex:5", toolUseId: "item_5", questions: [
        { id: "db", header: "Database cho", question: "Which database?", options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite", description: "" }], multiSelect: false, allowFreeform: true },
        { id: "name", header: "Question 2", question: "What should the table be called?", options: [], multiSelect: false, allowFreeform: true },
      ] });
      expect(fake.written().some((message) => message.id === 5)).toBe(false);
      expect(adapter.configuration().capabilities.structuredQuestions).toBe(true);
    });

    it("declines a request with a secret question at once and never shows it to the room", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(6, [pick, { ...open, id: "token", header: "API token", isSecret: true }]));
      expect(await fake.nextWrite()).toEqual({ id: 6, result: { answers: {} } });
      await adapter.stop();
      const events = await drain(adapter);
      expect(inputEvents(events)).toEqual([]);
      const status = events.find((event) => event.type === "agent.status");
      expect(status).toMatchObject({ kind: "warning", tone: "warning", text: "Codex asked for a secret (“API token”). MultiCode doesn't collect secrets in a shared room, so the question was skipped." });
      expect(status).not.toHaveProperty("transient");
      await expect(adapter.resolveInput("codex:6", { token: "x" })).rejects.toThrow("no longer pending");
    });

    it("replies with the room's answers in Codex's shape, then reports them answered", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(7, [pick, open]));
      await fake.flush();
      await adapter.resolveInput("codex:7", { db: "Postgres", name: ["users"], other: "ignored" });
      expect(await fake.nextWrite()).toEqual({ id: 7, result: { answers: { db: { answers: ["Postgres"] }, name: { answers: ["users"] } } } });
      await expect(adapter.resolveInput("codex:7", { db: "SQLite" })).rejects.toThrow("no longer pending");
      await adapter.stop();
      expect(inputEvents(await drain(adapter)).slice(1)).toEqual([{ type: "input.answered", requestId: "codex:7", answers: { db: "Postgres", name: ["users"], other: "ignored" } }]);
    });

    it("skips with empty answers when the room cancels", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(8, [pick]));
      await fake.flush();
      await adapter.resolveInput("codex:8", null);
      expect(await fake.nextWrite()).toEqual({ id: 8, result: { answers: {} } });
      await adapter.stop();
      expect(inputEvents(await drain(adapter)).slice(1)).toEqual([{ type: "input.cancelled", requestId: "codex:8", reason: "Skipped" }]);
    });

    it("names who answered or skipped a question", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(12, [pick]));
      fake.send(ask(13, [pick]));
      await fake.flush();
      await adapter.resolveInput("codex:12", { db: "Postgres" }, { actorName: "Ana" });
      await adapter.resolveInput("codex:13", null, { actorName: "Ben" });
      await adapter.stop();
      expect(inputEvents(await drain(adapter)).slice(2)).toEqual([
        { type: "input.answered", requestId: "codex:12", answers: { db: "Postgres" }, actorName: "Ana" },
        { type: "input.cancelled", requestId: "codex:13", reason: "Skipped", actorName: "Ben" },
      ]);
    });

    it("withdraws a question Codex resolved itself", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(9, [pick]));
      fake.send({ method: "serverRequest/resolved", params: { threadId: "thr_1", requestId: 9 } });
      await fake.flush();
      await expect(adapter.resolveInput("codex:9", { db: "Postgres" })).rejects.toThrow("no longer pending");
      await adapter.stop();
      expect(inputEvents(await drain(adapter)).slice(1)).toEqual([{ type: "input.cancelled", requestId: "codex:9", reason: "Codex continued without an answer", withdrawn: true }]);
    });

    it("withdraws the turn's open questions when it completes, and the rest when Codex exits", async () => {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.send(ask(10, [pick]));
      fake.send(ask(11, [pick], "turn_2"));
      fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } } });
      await fake.flush();
      await adapter.stop();
      const events = (await drain(adapter)).filter((event) => event.type.startsWith("input.") || event.type === "turn.completed");
      expect(events.slice(2)).toEqual([
        { type: "input.cancelled", requestId: "codex:10", reason: "Turn ended before the question was answered", withdrawn: true },
        expect.objectContaining({ type: "turn.completed" }),
        { type: "input.cancelled", requestId: "codex:11", reason: "Codex exited", withdrawn: true },
      ]);
    });
  });

  it("routes server requests newer than the vendored schema as before", () => {
    expect(serverRequestRouteFor("item/future/requestApproval")).toBe("approval");
    expect(serverRequestRouteFor("future/request")).toBe("unsupported");
    expect(serverRequestRouteFor("toString")).toBe("unsupported");
    expect(normalizeCodexMessage({ id: 9, method: "item/future/requestApproval", params: { threadId: "t" } })).toMatchObject([{ type: "approval.requested", requestId: 9 }]);
  });

  it("normalizes streamed Codex reasoning summaries", () => {
    expect(
      normalizeCodexMessage({
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: "thr_1", turnId: "turn_1", itemId: "reason_1", delta: "Inspecting the code" },
      }),
    ).toEqual([{
      type: "agent.reasoning.delta",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "reason_1",
      text: "Inspecting the code",
    }]);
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
    ).toEqual([{
      type: "agent.reasoning.completed",
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "reason_1",
      text: "Inspecting\nImplementing",
    }]);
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

  it("accepts the next prompt when a turn completes before turn/start's reply is handled", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const first = adapter.sendPrompt({ promptId: "prompt_1", text: "Quick" });
    const request = await fake.nextWrite();
    // Both lines reach the adapter before sendPrompt's await resumes.
    fake.send({ id: request.id as number, result: { turn: { id: "turn_1" } } });
    fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } } });
    await expect(first).resolves.toEqual({ turnId: "turn_1" });
    await fake.flush();

    const second = adapter.sendPrompt({ promptId: "prompt_2", text: "Next" });
    const next = await fake.nextWrite();
    expect(next).toMatchObject({ method: "turn/start" });
    fake.send({ id: next.id as number, result: { turn: { id: "turn_2" } } });
    await expect(second).resolves.toEqual({ turnId: "turn_2" });
    await adapter.stop();
  });

  it("steers the active turn without starting a new turn", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    await expect(adapter.steer({ promptId: "prompt_0", text: "Too early" })).rejects.toThrow(/no active Codex turn/);
    const started = adapter.sendPrompt({ promptId: "prompt_1", text: "Fix it" });
    fake.send({ id: (await fake.nextWrite()).id as number, result: { turn: { id: "turn_1" } } });
    await started;

    const result = adapter.steer({ promptId: "prompt_2", text: "Focus on the failing test", images: [{ mediaType: "image/jpeg", data: "/9j/4AAQSkZJRg==" }] });
    const request = await fake.nextWrite();
    expect(request).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thr_1",
        expectedTurnId: "turn_1",
        input: [{ type: "text", text: "Focus on the failing test" }, { type: "image", url: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" }],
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

  it("rewinds its conversation with thread/revert, and keeps it when Codex can't", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    expect(adapter.configuration().capabilities.conversationRewind).toBe(true);
    const turnIds: string[] = [];
    for (const n of [1, 2, 3]) {
      const sent = adapter.sendPrompt({ promptId: `prompt_${n}`, text: `step ${n}` });
      const request = await fake.nextWrite();
      fake.send({ id: request.id as number, result: { turn: { id: `turn_${n}`, status: "inProgress" } } });
      turnIds.push((await sent).turnId);
      if (n === 3) {
        await expect(adapter.rewindConversation("turn_2")).resolves.toEqual({ rewound: false, reason: "a turn started before Codex's conversation could be rewound" });
      }
      fake.send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: `turn_${n}`, status: "completed" } } });
      await fake.flush();
    }

    const rewound = adapter.rewindConversation("turn_2");
    const request = await fake.nextWrite();
    expect(request).toMatchObject({ method: "thread/revert", params: { threadId: "thr_1", beforeTurnId: "turn_2" } });
    fake.send({ id: request.id as number, result: { thread: { id: "thr_1" }, turnsBackwardsCursor: null, itemsBackwardsCursor: null } });
    await expect(rewound).resolves.toEqual({ rewound: true, threadId: "thr_1", turnIds: ["turn_2", "turn_3"] });

    // A Codex from before thread/revert answers that it does not know the method.
    const older = adapter.rewindConversation("turn_1");
    const refused = await fake.nextWrite();
    fake.send({ id: refused.id as number, error: { code: -32600, message: "Invalid request: unknown variant `thread/revert`" } });
    await expect(older).resolves.toEqual({ rewound: false, reason: "this Codex can't rewind its conversation" });
    await adapter.stop();
  });

  it("continues a previous thread, and starts a new one when Codex no longer has it", async () => {
    // A stand-in app-server that knows one thread.
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-fake-codex-"));
    const executable = await writeFakeCodex(directory, `const lines = require("node:readline").createInterface({ input: process.stdin });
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
  if (method === "config/read") return reply(id, { config: { mcp_servers: {} } });
  reply(id, {});
});
`);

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
    expect(normalizeCodexMessage({ method: "item/started", params })).toMatchObject([{ type: "tool.started", toolName: "compact", displayName: "Compact", itemId: "c1" }]);
    expect(normalizeCodexMessage({ method: "item/completed", params })).toMatchObject([{ type: "tool.completed", status: "completed" }]);
  });
});

describe("normalizeCodexMessage status", () => {
  const notify = (method: string, params: Record<string, unknown>) => ({ method, params });

  it("shows a retried error on the working line and clears it when Codex moves on", () => {
    const state = createCodexNormalizationState();
    expect(normalizeCodexMessage(notify("error", { threadId: "thr", turnId: "t1", willRetry: true, error: { message: "stream disconnected", codexErrorInfo: null, additionalDetails: null } }), state)).toEqual([
      { type: "agent.status", threadId: "thr", turnId: "t1", kind: "retrying", text: "Codex error: stream disconnected", transient: true },
    ]);
    const next = normalizeCodexMessage(notify("item/agentMessage/delta", { threadId: "thr", turnId: "t1", itemId: "m", delta: "Hi" }), state);
    expect(next).toEqual([
      { type: "agent.status", threadId: "thr", turnId: "t1", kind: "retrying", text: "", transient: true },
      { type: "agent.message.delta", threadId: "thr", turnId: "t1", itemId: "m", text: "Hi" },
    ]);
    expect(normalizeCodexMessage(notify("item/agentMessage/delta", { threadId: "thr", turnId: "t1", itemId: "m", delta: "!" }), state)).toHaveLength(1);
  });

  it("marks a usage-limit error rate-limited, with the reset Codex last reported, so the room pauses its queue", () => {
    const state = createCodexNormalizationState();
    const resetsAt = Math.floor(Date.now() / 1000) + 3_600;
    expect(normalizeCodexMessage(notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: resetsAt - 60 }, secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt } } }), state)).toEqual([]);
    expect(normalizeCodexMessage(notify("error", { threadId: "thr", turnId: "t1", willRetry: false, error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null } }), state)).toEqual([
      { type: "agent.error", message: "You've hit your usage limit." },
      { type: "agent.status", threadId: "thr", turnId: "t1", kind: "rate-limited", text: "Codex usage limit reached", transient: true, tone: "warning", until: resetsAt * 1000 },
    ]);
    // A spend limit has no reset: no `until`, so the host resumes the queue.
    const other = createCodexNormalizationState();
    expect(normalizeCodexMessage(notify("error", { threadId: "thr", turnId: "t2", willRetry: false, error: { message: "Spend limit reached", codexErrorInfo: "projectSpendLimitExceeded" } }), other)[1]).toEqual(
      { type: "agent.status", threadId: "thr", turnId: "t2", kind: "rate-limited", text: "Codex usage limit reached", transient: true, tone: "warning" },
    );
  });

  it("reports a final error once, whether it comes as an error notification or only as a failed turn", () => {
    const state = createCodexNormalizationState();
    const failed = (turnId: string) => notify("turn/completed", { threadId: "thr", turn: { id: turnId, status: "failed", error: { message: "Quota exceeded" } } });
    expect(normalizeCodexMessage(notify("error", { threadId: "thr", turnId: "t1", willRetry: false, error: { message: "Quota exceeded" } }), state)).toEqual([{ type: "agent.error", message: "Quota exceeded" }]);
    expect(normalizeCodexMessage(failed("t1"), state)).toEqual([{ type: "turn.completed", threadId: "thr", turnId: "t1", status: "failed" }]);
    expect(normalizeCodexMessage(failed("t2"), state)).toEqual([
      { type: "agent.error", message: "Quota exceeded" },
      { type: "turn.completed", threadId: "thr", turnId: "t2", status: "failed" },
    ]);
  });

  it("keeps warnings, guardian warnings and reroutes as persistent statuses", () => {
    const state = createCodexNormalizationState();
    expect(normalizeCodexMessage(notify("warning", { threadId: null, message: "Low disk" }), state)).toEqual([
      { type: "agent.status", threadId: "", kind: "warning", text: "Low disk", tone: "warning" },
    ]);
    expect(normalizeCodexMessage(notify("guardianWarning", { threadId: "thr", message: "Risky command" }), state)).toEqual([
      { type: "agent.status", threadId: "thr", kind: "warning", text: "Risky command", tone: "warning" },
    ]);
    expect(normalizeCodexMessage(notify("model/rerouted", { threadId: "thr", turnId: "t1", fromModel: "gpt-a", toModel: "gpt-b", reason: "highRiskCyberActivity" }), state)).toEqual([
      { type: "agent.status", threadId: "thr", turnId: "t1", kind: "model-rerouted", text: "Codex switched from gpt-a to gpt-b" },
    ]);
    expect(normalizeCodexMessage(notify("configWarning", { summary: "x", details: null }), state)).toEqual([]);
    expect(normalizeCodexMessage(notify("deprecationNotice", { summary: "x", details: null }), state)).toEqual([]);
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

  it("forgets a request it could not write, so Codex's exit leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", record);
    try {
      const fake = scriptedCodex();
      const adapter = await startScripted(fake);
      fake.stdinError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      await fake.flush();
      await expect(adapter.sendPrompt({ promptId: "prompt_1", text: "Go" })).rejects.toThrow("Codex app-server is not writable");
      fake.exit(1);
      await fake.flush();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      await adapter.stop();
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("reports Codex's exit and output, not the EPIPE, when Codex exits as start writes to it", async () => {
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, onDiagnostic: () => undefined });
    const started = adapter.start({ cwd: process.cwd() });
    await fake.nextWrite();
    // As on Linux, where the write's EPIPE can arrive before the exit.
    fake.stdinError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await fake.flush();
    fake.stderr("error: failed to load config.toml\n");
    fake.exit(1);
    await expect(started).rejects.toThrow(/^Codex exited with code 1\nCodex output:\nerror: failed to load config.toml$/);
    expect((await drain(adapter)).map((event) => event.type)).toEqual(["agent.exited"]);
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

  it("waits for Codex to exit on stop, and kills one that ignores SIGTERM", async () => {
    const fake = scriptedCodex();
    const signals: NodeJS.Signals[] = [];
    let exited = false;
    const stubborn: ScriptedCodex = {
      ...fake,
      spawn: (command, args, options) => {
        const child = fake.spawn(command, args, options);
        child.onExit(() => { exited = true; });
        return { ...child, kill: (signal = "SIGTERM") => { signals.push(signal); if (signal === "SIGKILL") child.kill(signal); } };
      },
    };
    const adapter = await startScripted(stubborn);
    const events = drain(adapter);
    await adapter.stop();
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(exited).toBe(true);
    expect(await events).toEqual([
      { type: "agent.started", threadId: "thr_1" },
      { type: "agent.exited", exitCode: null, signal: "SIGKILL" },
    ]);
  });

  it("stops at once when Codex could not be started", async () => {
    const adapter = new CodexAppServerAdapter({ executable: path.join(tmpdir(), "multicode-missing-codex", "codex"), onDiagnostic: () => undefined });
    await expect(adapter.start({ cwd: tmpdir() })).rejects.toThrow();
    const started = Date.now();
    await adapter.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it.skipIf(process.platform === "win32")("stops what Codex started in its process group along with it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-fake-codex-"));
    const marker = path.join(directory, "late.txt");
    const helperPid = path.join(directory, "helper.pid");
    // A stand-in app-server that leaves a helper running which ignores SIGTERM and writes into the workspace later.
    const executable = await writeFakeCodex(directory, `const { spawn } = require("node:child_process");
const helper = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 3; echo late > " + ${JSON.stringify(JSON.stringify(marker))}], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(helperPid)}, String(helper.pid));
const lines = require("node:readline").createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n");
lines.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "thread/start") return reply(id, { thread: { id: "thr_1" }, model: "gpt-x" });
  if (method === "config/read") return reply(id, { config: { mcp_servers: {} } });
  reply(id, {});
});
`);
    const adapter = new CodexAppServerAdapter({ executable, environment: { ...process.env, CODEX_HOME: directory }, onDiagnostic: () => undefined });
    await adapter.start({ cwd: directory });
    const pid = Number(await readFile(helperPid, "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    await adapter.stop();
    // Killed, then reaped by init, within moments of Codex exiting.
    for (let waited = 0; alive() && waited < 1_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  it("reads the cached model catalog from the adapter's CODEX_HOME when model/list is empty", async () => {
    const codexHome = await mkdtemp(path.join(tmpdir(), "multicode-codex-home-"));
    await writeFile(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "cached-model", display_name: "Cached", default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }] }] }));
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, environment: { CODEX_HOME: codexHome } });
    expect(adapter.provider).toBe("codex");
    expect("setPermissionMode" in adapter).toBe(true);
    const started = adapter.start({ cwd: codexHome });
    fake.send({ id: (await fake.nextWrite()).id as number, result: {} });
    await fake.nextWrite();
    fake.send({ id: (await fake.nextWrite()).id as number, result: { data: [] } });
    fake.send({ id: (await fake.nextWrite()).id as number, result: scriptedCodexConfig });
    fake.send({ id: (await fake.nextWrite()).id as number, result: { thread: { id: "thr_c" } } });
    await expect(started).resolves.toEqual({ threadId: "thr_c" });
    expect(fake.spawned).toEqual([{ command: "codex", args: ["app-server", ...codexRoomLaunchFlags({ CODEX_HOME: codexHome }, codexHome), "--stdio"], cwd: codexHome, env: { CODEX_HOME: codexHome } }]);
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

  it("sends config warnings and deprecation notices to the host log only", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { onDiagnostic: (entry) => diagnostics.push(entry) });
    fake.send({ method: "configWarning", params: { summary: "Unknown key", details: "in /home/host/.codex/config.toml", path: "/home/host/.codex/config.toml" } });
    fake.send({ method: "deprecationNotice", params: { summary: "approval_policy is deprecated", details: null } });
    await fake.flush();
    expect(diagnostics).toEqual([
      { level: "notice", text: "Codex config warning: Unknown key (in /home/host/.codex/config.toml)" },
      { level: "notice", text: "Codex deprecation notice: approval_policy is deprecated" },
    ]);
    await adapter.stop();
    expect((await drain(adapter)).map((event) => event.type)).toEqual(["agent.started", "agent.exited"]);
  });

  it("redacts the host's secrets from a request Codex refuses, since the room sees why a prompt failed", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake, { environment: { OPENAI_API_KEY: "openai-env-secret-4242" } });
    const result = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    const request = await fake.nextWrite();
    fake.send({ id: request.id as number, error: { code: -32000, message: "bad key openai-env-secret-4242" } });
    await expect(result).rejects.toThrow("bad key [REDACTED]");
    await adapter.stop();
  });

  it("redacts the host's secrets from Codex errors and warnings before they reach the room", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake, { environment: { OPENAI_API_KEY: "openai-env-secret-9999" } });
    fake.send({ method: "warning", params: { threadId: "thr_1", message: "key openai-env-secret-9999 is near its limit" } });
    fake.send({ method: "error", params: { threadId: "thr_1", turnId: "t1", willRetry: false, error: { message: "401 for openai-env-secret-9999, url: https://gw.example/v1/responses?api-key=abc" } } });
    await fake.flush();
    await adapter.stop();
    const events = await drain(adapter);
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.status", text: "key [REDACTED] is near its limit" }));
    expect(events).toContainEqual({ type: "agent.error", message: "401 for [REDACTED], url: https://gw.example/v1/responses?api-key=[REDACTED]" });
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

  it("treats stdout JSON that is not an object as output, not a message", async () => {
    const fake = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = await startScripted(fake, { onDiagnostic: (entry) => diagnostics.push(entry) });
    fake.sendLine("null");
    fake.sendLine("42");
    await fake.flush();
    expect(diagnostics).toEqual([
      { level: "notice", text: "Invalid JSON from Codex (4 bytes)" },
      { level: "log", text: "null" },
      { level: "notice", text: "Invalid JSON from Codex (2 bytes)" },
      { level: "log", text: "42" },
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
    fake.send({ id: (await fake.nextWrite()).id as number, result: scriptedCodexConfig });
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

describe("CodexAppServerAdapter permission profile", () => {
  interface ProfileFixture {
    workspace: string;
    home: string;
    dataDirectory: string;
    policy: { dataDirectory: string; home: string };
  }

  async function profileFixture(): Promise<ProfileFixture> {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-codex-profile-")));
    const workspace = path.join(base, "workspace");
    const home = path.join(base, "home");
    const dataDirectory = path.join(home, ".multicode");
    await mkdir(path.join(workspace, ".git"), { recursive: true });
    await mkdir(path.join(dataDirectory, "sessions"), { recursive: true });
    return { workspace, home, dataDirectory, policy: { dataDirectory, home } };
  }

  /** Whether a command/exec is the self-test's first command, which says that it started and then reads the canary. */
  const readsCanary = (params: Record<string, unknown> | undefined) => (params?.command as string[] | undefined)?.[2] === "echo started; cat \"$1\"";

  type Reply = { result: Record<string, unknown> } | { error: { code?: number; message: string } } | null;
  type Handlers = Record<string, (params: Record<string, unknown>) => Reply | Promise<Reply>>;

  const profileListed = { result: { data: [{ id: ":workspace", description: null, allowed: true }, { id: "multicode-room", description: null, allowed: true }], nextCursor: null } };
  const applied = { id: "multicode-room", extends: ":workspace" };
  const defaultHandlers: Handlers = {
    initialize: () => ({ result: {} }),
    "permissionProfile/list": () => profileListed,
    "command/exec": (params) => ({ result: { exitCode: 1, stdout: readsCanary(params) ? "started\n" : "", stderr: "Operation not permitted" } }),
    "model/list": () => ({ result: { data: scriptedCodexModels } }),
    "config/read": () => ({ result: scriptedCodexConfig }),
    "thread/start": () => ({ result: { thread: { id: "thr_p" }, model: "gpt-test", activePermissionProfile: applied } }),
    "thread/resume": (params) => ({ result: { thread: { id: params.threadId }, model: "gpt-test", activePermissionProfile: applied } }),
  };

  /**
   * Answers the adapter's requests by method until `threads` thread/start or thread/resume requests are
   * answered, and after each the config/read that follows, and after a resumed thread its thread/memoryMode/set.
   */
  async function answer(fake: ScriptedCodex, handlers: Handlers, threads = 1): Promise<void> {
    let answered = 0;
    let resumed = false;
    let opened = false;
    while (answered < threads || resumed || opened) {
      const message = await fake.nextWrite();
      if (message.id === undefined || !message.method) continue;
      const handler = handlers[message.method] ?? defaultHandlers[message.method];
      const reply = handler ? await handler((message.params ?? {}) as Record<string, unknown>) : { result: {} };
      // Whatever the handler lets a command do, it did start; 101 stands for a sandbox that couldn't.
      if (reply && "result" in reply && readsCanary(message.params) && reply.result.stdout !== "started\n" && reply.result.exitCode !== 101) reply.result = { ...reply.result, stdout: `started\n${String(reply.result.stdout)}` };
      if (reply) fake.send({ id: message.id, ...reply });
      if (message.method === "thread/start" || message.method === "thread/resume") answered += 1;
      if (message.method === "thread/resume") resumed = reply !== null && "result" in reply;
      if (message.method === "thread/start" || message.method === "thread/resume") opened = reply !== null && "result" in reply;
      if (message.method === "config/read") opened = false;
      if (message.method === "thread/memoryMode/set") resumed = false;
    }
  }

  async function startProfiled(paths: ProfileFixture, options: { handlers?: Handlers; threads?: number; resumeThreadId?: string; spawnProcess?: CodexSpawn; fake?: ScriptedCodex; probeTimeoutMs?: number; permissionMode?: AgentPermissionMode; platform?: NodeJS.Platform; environment?: NodeJS.ProcessEnv; workspaceScanLimits?: { maxEntries?: number; now?: () => number }; scanned?: { sensitiveFiles: string[]; nestedProtected: string[] } } = {}) {
    const fake = options.fake ?? scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const adapter = new CodexAppServerAdapter({
      spawnProcess: options.spawnProcess ?? fake.spawn,
      // The fake answers the self-test's POSIX commands, so it runs on every OS; Windows' own rule has its test.
      policy: { ...paths.policy, platform: options.platform ?? "linux" },
      onDiagnostic: (entry) => diagnostics.push(entry),
      ...(options.probeTimeoutMs ? { sandboxProbeTimeoutMs: options.probeTimeoutMs } : {}),
      ...(options.resumeThreadId ? { resumeThreadId: options.resumeThreadId } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.workspaceScanLimits ? { workspaceScanLimits: options.workspaceScanLimits } : {}),
      ...options.scanned,
    });
    const started = adapter.start({ cwd: paths.workspace });
    await answer(fake, options.handlers ?? {}, options.threads);
    await started;
    return { adapter, fake, diagnostics };
  }

  const sent = (fake: ScriptedCodex, method: string) => fake.written().filter((message) => message.method === method);
  /** The profile's `filesystem` table in the config of the thread the adapter opened. */
  const threadFilesystem = (fake: ScriptedCodex) => ((sent(fake, "thread/start")[0]?.params?.config ?? {}) as Record<string, unknown>)["permissions.multicode-room.filesystem"] as Record<string, unknown>;

  it("runs Codex under the MultiCode profile when the probe lists it", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const args = fake.spawned[0]?.args ?? [];
    expect(args[0]).toBe("app-server");
    expect(args.at(-1)).toBe("--stdio");
    expect(args).toContain("default_permissions=\"multicode-room\"");
    expect(args).toContain("permissions.multicode-room.extends=\":workspace\"");
    const filesystem = args.find((arg) => arg.startsWith("permissions.multicode-room.filesystem="));
    expect(filesystem).toContain(`${JSON.stringify(paths.dataDirectory)} = "none"`);
    expect(filesystem).toContain(`${JSON.stringify(path.join(paths.workspace, ".git"))} = "read"`);
    expect(sent(fake, "permissionProfile/list")[0]?.params).toEqual({ cwd: paths.workspace });
    const [start] = sent(fake, "thread/start");
    expect(start?.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", permissions: "multicode-room" });
    expect(start?.params).not.toHaveProperty("sandbox");
    // The self-test ran under the profile and left nothing behind.
    const execs = sent(fake, "command/exec");
    expect(execs.map((message) => message.params?.permissionProfile)).toEqual(["multicode-room", "multicode-room", "multicode-room", "multicode-room"]);
    expect(readsCanary(execs[0]?.params)).toBe(true);
    const canary = ((execs[0]?.params?.command ?? []) as string[])[4];
    expect(path.dirname(canary ?? "")).toBe(paths.dataDirectory);
    expect(path.basename(canary ?? "")).toMatch(/^sandbox-canary-[0-9a-f]{12}$/);
    // The subfolder check runs in a throwaway directory of its own, which is gone afterwards.
    const [mkdirCommand, nested] = (execs[2]?.params?.command ?? []) as string[];
    expect(mkdirCommand).toBe("mkdir");
    expect(path.basename(nested ?? "")).toBe(".git");
    expect(execs[2]?.params?.cwd).toBe(path.dirname(path.dirname(nested ?? "")));
    expect(path.basename(String(execs[2]?.params?.cwd))).toMatch(/^multicode-sandbox-probe-/);
    await expect(readdir(String(execs[2]?.params?.cwd))).rejects.toThrow();
    // So does the credential check: it reads a .key file it was given and makes another, in the same folder.
    const [, , script, , held, made] = (execs[3]?.params?.command ?? []) as string[];
    expect(script).toBe("cat \"$1\"; echo x > \"$2\"");
    expect(path.basename(held ?? "")).toMatch(/^multicode-probe-[0-9a-f]{12}-held\.key$/);
    expect(path.basename(made ?? "")).toMatch(/^multicode-probe-[0-9a-f]{12}-made\.key$/);
    expect(execs[3]?.params?.cwd).toBe(execs[2]?.params?.cwd);
    expect(await readdir(paths.dataDirectory)).toEqual(["sessions"]);
    expect(await readdir(path.join(paths.workspace, ".git"))).toEqual([]);
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "full", warnings: [] });
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("codex", undefined, "full"));
    await adapter.stop();
  });

  it("falls back to the legacy policy, partial, when the thread does not report the profile", async () => {
    const paths = await profileFixture();
    const { adapter, fake, diagnostics } = await startProfiled(paths, {
      handlers: { "thread/start": () => ({ result: { thread: { id: "thr_old" }, activePermissionProfile: { id: ":workspace", extends: null } } }) },
      threads: 2,
    });
    const [first, second] = sent(fake, "thread/start");
    expect(first?.params).toMatchObject({ permissions: "multicode-room" });
    expect(second?.params).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "on-request" });
    expect(second?.params).not.toHaveProperty("permissions");
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "thread-mismatch" });
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text.startsWith("Sandbox partial:"))).toBe(true);
    await adapter.stop();
  });

  it("uses the legacy policy when Codex has no permissionProfile/list", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, {
      handlers: { "permissionProfile/list": () => ({ error: { code: -32601, message: "Method not found" } }) },
    });
    expect(sent(fake, "command/exec")).toEqual([]);
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ sandbox: "workspace-write" });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "unsupported" });
    // The room is told, through the policy statement's warning.
    expect(adapter.configuration().policy).toMatchObject({ enforcement: "partial", warnings: [expect.stringContaining("an older Codex needs an update")] });
    expect(adapter.sandboxStatus().reason).toMatch(/\(this Codex has no permission profiles: update Codex to restore the read sandbox\)$/);
    await adapter.stop();
  });

  it("publishes no policy statement before start or without a policy", async () => {
    expect(new CodexAppServerAdapter({ policy: { home: "/nonexistent" } }).configuration().policy).toBeUndefined();
  });

  it("uses the legacy policy when the profile is listed but not allowed", async () => {
    const paths = await profileFixture();
    const { adapter } = await startProfiled(paths, {
      handlers: { "permissionProfile/list": () => ({ result: { data: [{ id: "multicode-room", description: null, allowed: false }], nextCursor: null } }) },
    });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "unsupported" });
    await adapter.stop();
  });

  it("starts Codex again without the flags when it exits before initialize answers", async () => {
    const paths = await profileFixture();
    const first = scriptedCodex();
    const second = scriptedCodex();
    const spawned: Array<readonly string[]> = [];
    const spawnProcess: CodexSpawn = (command, args, options) => {
      spawned.push(args);
      return (spawned.length === 1 ? first : second).spawn(command, args, options);
    };
    const rejecting = answer(first, {
      initialize: () => {
        first.stderr("Error: unknown field `default_permissions`\n");
        first.exit(1);
        return null;
      },
    }).catch(() => undefined);
    const { adapter, diagnostics } = await startProfiled(paths, { fake: second, spawnProcess });
    void rejecting;
    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toContain("default_permissions=\"multicode-room\"");
    expect(spawned[1]).toEqual(["app-server", ...codexRoomLaunchFlags(process.env, paths.workspace), "--stdio"]);
    expect(sent(second, "permissionProfile/list")).toEqual([]);
    expect(sent(second, "thread/start")[0]?.params).toMatchObject({ sandbox: "workspace-write" });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "rejected" });
    expect(diagnostics).toContainEqual({ level: "log", text: "Error: unknown field `default_permissions`" });
    expect(diagnostics.filter((entry) => entry.level === "notice").map((entry) => entry.text)).toEqual([expect.stringMatching(/^Sandbox partial: Codex did not start with MultiCode's permission profile/)]);
    await adapter.stop();
    // The first process's exit is not the room's business.
    expect((await drain(adapter)).map((event) => event.type)).toEqual(["agent.started", "agent.exited"]);
  });

  it("starts Codex with the profile's paths on the thread alone when Windows would refuse them on the command line", async () => {
    const paths = await profileFixture();
    const fake = scriptedCodex();
    const spawned: Array<readonly string[]> = [];
    const spawnProcess: CodexSpawn = (command, args, options) => {
      spawned.push(args);
      if (spawned.length === 1) throw new WindowsCommandLineTooLong("C:\\npm\\codex.cmd", 9_300, 8_191, true);
      return fake.spawn(command, args, options);
    };
    const { adapter, diagnostics } = await startProfiled(paths, { fake, spawnProcess });
    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toContain("default_permissions=\"multicode-room\"");
    expect(spawned[1]?.join(" ").length).toBeLessThan(spawned[0]?.join(" ").length ?? 0);
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ permissions: "multicode-room" });
    expect(threadFilesystem(fake)).toMatchObject({ [paths.dataDirectory]: "none", [path.join(paths.workspace, ".git")]: "read" });
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "full", warnings: [] });
    expect(diagnostics.filter((entry) => entry.level === "notice")).toEqual([]);
    await adapter.stop();
  });

  it("doesn't take a check of globs that don't reach the throwaway folder for a result", async () => {
    const paths = await profileFixture();
    const workspace = path.join(path.dirname(paths.workspace), "work [2024]");
    await mkdir(path.join(workspace, ".git"), { recursive: true });
    const { adapter, fake } = await startProfiled({ ...paths, workspace: await realpath(workspace) }, { platform: "darwin" });
    // The host's canary and .git are still checked.
    expect(sent(fake, "command/exec")).toHaveLength(2);
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "full", warnings: [expect.stringContaining("can't be checked for a workspace whose path has *, ?, [, ], { or } in it, or a backslash")] });
    await adapter.stop();
  });

  it("opens the room with a read-only workspace when Codex refuses what the workspace adds to the profile", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, "sub", ".husky"), { recursive: true });
    const { adapter, fake, diagnostics } = await startProfiled(paths, { threads: 2, handlers: { "thread/start": (params) => (params.config as Record<string, unknown>)["permissions.multicode-room.extends"] === ":read-only"
      ? { result: { thread: { id: "thr_p" }, model: "gpt-test", activePermissionProfile: applied } }
      : { error: { code: -32600, message: "filesystem glob path only supports `none` access" } } } });
    const [first, second, ...more] = sent(fake, "thread/start");
    expect(more).toEqual([]);
    expect(JSON.stringify(first?.params?.config)).toContain(".husky");
    expect((second?.params?.config as Record<string, unknown>)["permissions.multicode-room.filesystem"]).toMatchObject({ [paths.dataDirectory]: "none" });
    expect(JSON.stringify(second?.params?.config)).not.toContain(".husky");
    expect(adapter.sandboxStatus().warnings).toEqual([expect.stringContaining("can't change anything in the workspace without asking")]);
    expect(diagnostics.filter((entry) => entry.level === "notice")).toHaveLength(1);
    await adapter.stop();
  });

  it("starts Codex without the flags, and says why, when Windows would refuse even a short profile's command line", async () => {
    const paths = await profileFixture();
    const fake = scriptedCodex();
    const spawned: Array<readonly string[]> = [];
    const spawnProcess: CodexSpawn = (command, args, options) => {
      spawned.push(args);
      if (spawned.length <= 2) throw new WindowsCommandLineTooLong("C:\\npm\\codex.cmd", 9_300, 8_191, true);
      return fake.spawn(command, args, options);
    };
    const { adapter, diagnostics } = await startProfiled(paths, { fake, spawnProcess });
    expect(spawned).toHaveLength(3);
    expect(spawned[2]).toEqual(["app-server", ...codexRoomLaunchFlags(process.env, paths.workspace), "--stdio"]);
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ sandbox: "workspace-write" });
    const status = adapter.sandboxStatus();
    expect(status).toMatchObject({ enforcement: "partial", cause: "command-line-too-long" });
    expect(status.reason).toMatch(/^Codex could not be started with MultiCode's permission profile because the command line would be longer than Windows allows.*\(The command line to start C:\\npm\\codex\.cmd through cmd\.exe is 9300 characters, and cmd\.exe allows 8191\./);
    expect(status.reason).not.toMatch(/update Codex/i);
    expect(adapter.configuration().policy?.warnings).toEqual([expect.stringContaining("is longer than Windows allows, so Codex runs without it")]);
    expect(diagnostics.filter((entry) => entry.level === "notice").map((entry) => entry.text)).toEqual([expect.stringMatching(/^Sandbox partial: Codex could not be started/)]);
    await adapter.stop();
  });

  it("starts Codex again without the flags when initialize fails on a config error", async () => {
    const paths = await profileFixture();
    const first = scriptedCodex();
    const second = scriptedCodex();
    let spawns = 0;
    const spawnProcess: CodexSpawn = (command, args, options) => (++spawns === 1 ? first : second).spawn(command, args, options);
    void answer(first, {
      initialize: () => {
        first.stderr("Error: invalid type: string \"oops\", expected struct FilesystemPermissionsToml\nin `permissions`\n");
        return { error: { message: "config error" } };
      },
    }).catch(() => undefined);
    const { adapter } = await startProfiled(paths, { fake: second, spawnProcess });
    expect(first.killed).toEqual(["SIGTERM"]);
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "rejected" });
    await adapter.stop();
  });

  it("resumes a thread under the profile", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { resumeThreadId: "thr_saved" });
    const [resume] = sent(fake, "thread/resume");
    expect(resume?.params).toMatchObject({ threadId: "thr_saved", permissions: "multicode-room", excludeTurns: true });
    expect(resume?.params).not.toHaveProperty("sandbox");
    expect(adapter.sandboxStatus().enforcement).toBe("full");
    await adapter.stop();
  });

  /** The flags but for the one that names the project's folders, which has its own test. */
  const environmentFlags = (environment: NodeJS.ProcessEnv) => codexRoomLaunchFlags(environment, "/w").slice(0, -2);

  it("starts every Codex with the room's launch flags: core environment and operational variables only, no memories", async () => {
    expect(environmentFlags({ PATH: "/bin", GITHUB_TOKEN: "ghp_x", HTTPS_PROXY: "http://u:p@proxy:1", NPM_TOKEN: "npm_x", GOPROXY: "https://u:p@proxy" })).toEqual([
      "-c", "shell_environment_policy.inherit=\"core\"",
      "-c", "memories.use_memories=false",
      "-c", "memories.generate_memories=false",
    ]);
    // Variables that hold no secret and that commands need are copied in, as TOML strings; Windows names keep their case.
    expect(environmentFlags({ LANG: "en_US.UTF-8", LC_ALL: "C", SSH_AUTH_SOCK: "/tmp/agent \"x\"", SystemRoot: "C:\\Windows", "ProgramFiles(x86)": "C:\\P", lc_weird: "x", GITHUB_TOKEN: "ghp_x" })).toEqual([
      "-c", "shell_environment_policy.inherit=\"core\"",
      "-c", "shell_environment_policy.set.LANG=\"en_US.UTF-8\"",
      "-c", "shell_environment_policy.set.LC_ALL=\"C\"",
      "-c", "shell_environment_policy.set.SSH_AUTH_SOCK=\"/tmp/agent \\\"x\\\"\"",
      "-c", "shell_environment_policy.set.SystemRoot=\"C:\\\\Windows\"",
      "-c", "shell_environment_policy.set.lc_weird=\"x\"",
      "-c", "memories.use_memories=false",
      "-c", "memories.generate_memories=false",
    ]);
    // Where toolchains and their caches live: a sandboxed build can't download them again.
    const toolchain = { CARGO_HOME: "/opt/cargo", RUSTUP_HOME: "/opt/rustup", GOPATH: "/opt/go", GOMODCACHE: "/opt/go/mod", JAVA_HOME: "/opt/java", VIRTUAL_ENV: "/w/.venv", XDG_CACHE_HOME: "/c", TERM: "xterm-256color" };
    expect(environmentFlags(toolchain)).toEqual([
      "-c", "shell_environment_policy.inherit=\"core\"",
      ...Object.entries(toolchain).flatMap(([name, value]) => ["-c", `shell_environment_policy.set.${name}=${JSON.stringify(value)}`]),
      "-c", "memories.use_memories=false",
      "-c", "memories.generate_memories=false",
    ]);
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const args = fake.spawned[0]?.args ?? [];
    const flags = codexRoomLaunchFlags(process.env, paths.workspace);
    expect(args.slice(0, flags.length + 1)).toEqual(["app-server", ...flags]);
    expect(args).toContain("default_permissions=\"multicode-room\"");
    await adapter.stop();
    // A Codex without permission profiles keeps them too.
    const unsupported = await startProfiled(await profileFixture(), { handlers: { "permissionProfile/list": () => ({ error: { code: -32601, message: "Method not found" } }) } });
    expect(unsupported.adapter.sandboxStatus()).toMatchObject({ cause: "unsupported" });
    expect(unsupported.fake.spawned[0]?.args.slice(0, flags.length - 1)).toEqual(["app-server", ...flags.slice(0, -2)]);
    expect(unsupported.fake.spawned[0]?.args[flags.length]).toMatch(/^projects=.*trust_level = "untrusted"/);
    await unsupported.adapter.stop();
  });

  it("keeps the project untrusted by every folder Codex may look it up by", async () => {
    const { workspace } = await profileFixture();
    const link = path.join(path.dirname(workspace), "link");
    await symlink(workspace, link, "junction");
    const cwd = path.join(link, "app");
    await mkdir(cwd);
    const projects = untrustedProjects(cwd);
    const key = (folder: string) => process.platform === "win32" ? folder.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : folder;
    // The room's folder and those above it, by its real path and by the one given.
    for (const folder of [path.join(workspace, "app"), workspace, path.dirname(workspace), path.parse(workspace).root, cwd, link]) expect(projects[key(folder)]).toEqual({ trust_level: "untrusted" });
    // Codex has a drive's paths in lower case under WSL.
    if (process.platform !== "win32") {
      expect(Object.keys(untrustedProjects("/mnt/d/Work/App", "linux"))).toEqual(expect.arrayContaining(["/mnt/d/Work/App", "/mnt/d/work/app", "/mnt/d/work"]));
      expect(untrustedProjects("/mnt/d/Work/App", "darwin")).not.toHaveProperty(["/mnt/d/work/app"]);
      expect(untrustedProjects("/mnt/d/\u00dcBER/App", "linux")).toHaveProperty(["/mnt/d/\u00dcber/app"]);
    } else {
      // It leaves other capitals as they are.
      expect(untrustedProjects(path.join(workspace, "\u00dcBER"))).toHaveProperty([path.join(key(workspace), "\u00dcber")]);
    }
  });

  it("does not open the room when Codex loads the project's .codex folder all the same", async () => {
    const paths = await profileFixture();
    const layer = (disabledReason?: string) => ({ name: { type: "project", dotCodexFolder: path.join(paths.workspace, ".codex") }, version: "1", config: {}, ...(disabledReason ? { disabledReason } : {}) });
    const configRead = (disabledReason?: string) => () => ({ result: { ...scriptedCodexConfig, layers: [{ name: { type: "user", file: "/home/ana/.codex/config.toml" }, version: "1", config: {} }, layer(disabledReason)] } });
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, policy: { ...paths.policy, platform: "linux" }, onDiagnostic: () => undefined });
    const started = adapter.start({ cwd: paths.workspace });
    void answer(fake, { "config/read": configRead() }).catch(() => undefined);
    await expect(started).rejects.toThrow(/^Codex loads the project's .*\.codex although MultiCode told it not to/);
    expect(sent(fake, "thread/start")).toEqual([]);
    await adapter.stop();
    // Nor when it does so only once the thread is open.
    let reads = 0;
    const later = scriptedCodex();
    const opened = new CodexAppServerAdapter({ spawnProcess: later.spawn, policy: { ...paths.policy, platform: "linux" }, onDiagnostic: () => undefined });
    const opening = opened.start({ cwd: paths.workspace });
    void answer(later, { "config/read": () => configRead((reads += 1) === 1 ? "marked as untrusted" : undefined)() }).catch(() => undefined);
    await expect(opening).rejects.toThrow(/^Codex loads the project's .*\.codex although MultiCode told it not to/);
    expect(sent(later, "thread/start")).toHaveLength(1);
    await opened.stop();
    const untrusted = await startProfiled(await profileFixture(), { handlers: { "config/read": configRead("marked as untrusted") } });
    expect(sent(untrusted.fake, "thread/start")).toHaveLength(1);
    await untrusted.adapter.stop();
  });

  describe("AGENTS.md, which Codex leaves out for an untrusted project", () => {
    const configured = (config: Record<string, unknown>): Handlers => ({ "config/read": () => ({ result: { ...scriptedCodexConfig, config: { ...scriptedCodexConfig.config, ...config } } }) });
    const instructions = async (files: Record<string, string>, config: Record<string, unknown> = {}) => {
      const paths = await profileFixture();
      for (const [name, text] of Object.entries(files)) await writeFile(path.join(paths.workspace, name), text);
      const { adapter, fake } = await startProfiled(paths, { handlers: configured(config) });
      await adapter.stop();
      return sent(fake, "thread/start")[0]?.params?.developerInstructions;
    };
    const told = (name: string, text: string) => `Project instructions from ${name} in the workspace root:\n\n${text}`;

    it("goes to the model after the host's own instructions", async () => {
      expect(await instructions({ "AGENTS.md": "Use tabs." })).toBe(told("AGENTS.md", "Use tabs."));
      expect(await instructions({ "AGENTS.md": "Use tabs." }, { developer_instructions: "Be brief." })).toBe(`Be brief.\n\n${told("AGENTS.md", "Use tabs.")}`);
      // Without one Codex has the host's own from its config.
      expect(await instructions({}, { developer_instructions: "Be brief." })).toBeUndefined();
    });

    it("follows Codex's order and settings", async () => {
      expect(await instructions({ "AGENTS.md": "a", "AGENTS.override.md": "b" })).toBe(told("AGENTS.override.md", "b"));
      expect(await instructions({ "GUIDE.md": "g" }, { project_doc_fallback_filenames: ["../secret", "GUIDE.md"] })).toBe(told("GUIDE.md", "g"));
      expect(await instructions({ "AGENTS.md": "12345678" }, { project_doc_max_bytes: 4 })).toBe("Project instructions from AGENTS.md in the workspace root (truncated):\n\n1234");
      expect(await instructions({ "AGENTS.md": "a" }, { project_doc_max_bytes: 0 })).toBeUndefined();
    });

    it.skipIf(process.platform === "win32")("is left out when it links to a file the room may not read, or isn't a file", async () => {
      for (const make of [
        (file: string) => symlink(".env", file),
        (file: string) => symlink("../home/notes", file),
        (file: string) => mkdir(file),
      ]) {
        const paths = await profileFixture();
        await writeFile(path.join(paths.workspace, ".env"), "TOKEN=canary");
        await writeFile(path.join(paths.home, "notes"), "canary");
        await make(path.join(paths.workspace, "AGENTS.md"));
        const { adapter, fake } = await startProfiled(paths);
        expect(sent(fake, "thread/start")[0]?.params).not.toHaveProperty("developerInstructions");
        await adapter.stop();
      }
    });

    it("goes with a resumed conversation's first turn", async () => {
      const paths = await profileFixture();
      await writeFile(path.join(paths.workspace, "AGENTS.md"), "Use tabs.");
      const { adapter, fake } = await startProfiled(paths, { resumeThreadId: "thr_saved" });
      expect(sent(fake, "thread/resume")[0]?.params).toMatchObject({ developerInstructions: told("AGENTS.md", "Use tabs.") });
      const turn = async (turnId: string) => {
        const prompted = adapter.sendPrompt({ promptId: turnId, text: "Go" });
        let request = await fake.nextWrite();
        while (request.method !== "turn/start") {
          if (request.id !== undefined) fake.send({ id: request.id, result: {} });
          request = await fake.nextWrite();
        }
        fake.send({ id: request.id!, result: { turn: { id: turnId } } });
        await prompted;
        fake.send({ method: "turn/completed", params: { threadId: "thr_saved", turn: { id: turnId, status: "completed" } } });
        return request.params;
      };
      expect(await turn("t1")).toMatchObject({ additionalContext: { project_instructions: { value: told("AGENTS.md", "Use tabs."), kind: "application" } } });
      await vi.waitFor(async () => { expect(await turn("t2")).not.toHaveProperty("additionalContext"); });
      await adapter.stop();
    });
  });

  it("turns off the host's MCP servers, ChatGPT apps and plugins in the room's thread", async () => {
    const paths = await profileFixture();
    const configRead = { result: { config: { mcp_servers: { payroll: { command: "node", args: ["payroll.mjs"], enabled: true }, "docs.search": { url: "https://mcp.example.invalid", enabled: false } } }, origins: {}, layers: null } };
    const { adapter, fake } = await startProfiled(paths, { handlers: { "config/read": () => configRead } });
    // Once before the thread opens and once after, when Codex could have loaded the project's own.
    expect(sent(fake, "config/read").map((message) => message.params)).toEqual(Array(2).fill({ includeLayers: true, cwd: paths.workspace }));
    const config = { mcp_servers: { payroll: { enabled: false }, "docs.search": { enabled: false } }, features: { apps: false, plugins: false, write_stdin_approval: true } };
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ permissions: "multicode-room", config });
    // config/read comes before the thread opens, after the sandbox checks.
    const methods = fake.written().flatMap((message) => message.method ? [message.method] : []);
    expect(methods.indexOf("config/read")).toBeLessThan(methods.indexOf("thread/start"));
    await adapter.stop();

    const resumed = await startProfiled(await profileFixture(), { resumeThreadId: "thr_saved", handlers: { "config/read": () => configRead } });
    expect(sent(resumed.fake, "thread/resume")[0]?.params).toMatchObject({ threadId: "thr_saved", config });
    await resumed.adapter.stop();
  });

  it("builds the thread config from config/read, and refuses one it cannot read", () => {
    expect(codexRoomThreadConfig({ config: { mcp_servers: null } })).toEqual({ mcp_servers: {}, features: { apps: false, plugins: false, write_stdin_approval: true } });
    expect(codexRoomThreadConfig({ config: {} })).toEqual({ mcp_servers: {}, features: { apps: false, plugins: false, write_stdin_approval: true } });
    expect(() => codexRoomThreadConfig({})).toThrow(/can't turn off the host's MCP servers/);
    expect(() => codexRoomThreadConfig({ config: { mcp_servers: ["payroll"] } })).toThrow(/can't read/);
  });

  it.each([
    ["an error", () => ({ error: { code: -32600, message: "unknown variant `config/read`" } })],
    ["no config", () => ({ result: {} })],
  ])("does not open the room's thread when config/read gives %s", async (_name, handler) => {
    const paths = await profileFixture();
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, policy: { ...paths.policy, platform: "linux" }, onDiagnostic: () => undefined });
    const started = adapter.start({ cwd: paths.workspace });
    void answer(fake, { "config/read": handler }).catch(() => undefined);
    await expect(started).rejects.toThrow(/^Codex did not report its configuration.*, so MultiCode can't turn off the host's MCP servers for the room/);
    expect(sent(fake, "thread/start")).toEqual([]);
    expect(sent(fake, "thread/resume")).toEqual([]);
    await adapter.stop();
  });

  describe("when a protected path leads elsewhere during the room (Linux)", () => {
    /** A room whose CLAUDE.md links to AGENTS.md, and what it is told. */
    async function linkedRoom(options: { platform?: NodeJS.Platform; spawnProcess?: (fake: ScriptedCodex) => CodexSpawn; permissionMode?: AgentPermissionMode } = {}) {
      const paths = await profileFixture();
      const claude = path.join(paths.workspace, "CLAUDE.md"), agents = path.join(paths.workspace, "AGENTS.md");
      await writeFile(agents, "rules\n");
      await symlink("AGENTS.md", claude);
      const fake = scriptedCodex();
      const { adapter, diagnostics } = await startProfiled(paths, { fake, ...(options.platform ? { platform: options.platform } : {}), ...(options.spawnProcess ? { spawnProcess: options.spawnProcess(fake) } : {}), ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}) });
      const events: AgentEvent[] = [];
      const ended = (async () => { for await (const event of adapter.events()) events.push(event); })();
      const told = () => events.filter((event) => event.type === "agent.status" && event.kind === "warning" && event.text.includes("lead elsewhere"));
      const exits = () => events.filter((event) => event.type === "agent.exited");
      /** A command replaces the link with a file of its own. */
      const move = async () => { await rm(claude); await writeFile(claude, "a command's\n"); };
      const prompt = async (turnId: string) => {
        const sending = adapter.sendPrompt({ promptId: turnId, text: "Go" });
        for (;;) {
          const message = await fake.nextWrite();
          if (message.method === "turn/start") { fake.send({ id: message.id!, result: { turn: { id: turnId } } }); break; }
          if (message.id !== undefined && message.method) fake.send({ id: message.id, result: message.method === "collaborationMode/list" ? { data: [{ name: "Plan", mode: "plan" }, { name: "Default", mode: "default" }] } : {} });
        }
        return sending;
      };
      const endTurn = async (turnId: string) => { fake.send({ method: "turn/completed", params: { threadId: "thr_p", turn: { id: turnId, status: "completed" } } }); await fake.flush(); };
      return { paths, claude, agents, fake, adapter, diagnostics, events, ended, told, exits, move, prompt, endTurn };
    }

    it("tells the room once, lets the turn finish, then ends the agent", async () => {
      const room = await linkedRoom();
      expect(threadFilesystem(room.fake)).toMatchObject({ [room.agents]: "read" });
      expect(threadFilesystem(room.fake)).not.toHaveProperty([room.claude]);
      await room.prompt("turn_1");
      await room.move();
      const command = (id: string) => room.fake.send({ method: "item/completed", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "commandExecution", id, command: "x", cwd: room.paths.workspace, status: "completed", exitCode: 0, aggregatedOutput: "" } } });
      command("cmd_1");
      await vi.waitFor(() => expect(room.told()).toHaveLength(1));
      // What the host does comes before the paths, which can be long enough to be cut off.
      expect(room.told()[0]).toMatchObject({ turnId: "turn_1", tone: "warning", text: expect.stringMatching(/a link was added, changed or removed, or a folder above them renamed or replaced\), so MultiCode stops Codex as soon as no turn is running\. .*the host checks them and restarts the room: reloading the VS Code window keeps this room; from the terminal, .*\. Check: CLAUDE\.md$/) });
      command("cmd_2");
      await room.fake.flush();
      expect(room.fake.killed).toEqual([]);

      await room.endTurn("turn_1");
      await room.ended;
      expect(room.fake.killed).toEqual(["SIGTERM"]);
      expect(room.told()).toHaveLength(1);
      expect(room.events.slice(-2)).toMatchObject([{ type: "turn.completed", turnId: "turn_1", status: "completed" }, { type: "agent.exited", signal: "SIGTERM" }]);
      expect(room.exits()).toHaveLength(1);
      expect(room.events.some((event) => event.type === "agent.error")).toBe(false);
      await expect(room.adapter.sendPrompt({ promptId: "late", text: "Go" })).rejects.toBeInstanceOf(PromptNotSentError);
      expect(room.fake.spawned).toHaveLength(1);
    });

    it("ends the agent instead of starting a turn when a path moved between turns", async () => {
      const room = await linkedRoom();
      await room.prompt("turn_1");
      await room.endTurn("turn_1");
      expect(room.fake.killed).toEqual([]);
      await room.move();
      for (const text of ["Go", "/compact"]) await expect(room.adapter.sendPrompt({ promptId: text, text })).rejects.toBeInstanceOf(PromptNotSentError);
      await room.ended;
      expect(sent(room.fake, "turn/start")).toHaveLength(1);
      expect(sent(room.fake, "thread/compact/start")).toEqual([]);
      expect(room.told()).toHaveLength(1);
      expect(room.exits()).toHaveLength(1);
    });

    it("looks for new nested names once Codex is gone, before the room is told", async () => {
      const git = (room: { paths: ProfileFixture }) => path.join(room.paths.workspace, "pkg", ".git");
      // Moved in while Codex stops: what was there when the room began doesn't cover it.
      const room = await linkedRoom({ spawnProcess: (fake) => (...args) => {
        const child = fake.spawn(...args);
        return { ...child, kill: (signal) => { void mkdir(git(room), { recursive: true }).then(() => child.kill(signal)); } };
      } });
      await room.move();
      await expect(room.adapter.sendPrompt({ promptId: "p", text: "Go" })).rejects.toBeInstanceOf(PromptNotSentError);
      await room.ended;
      expect(await readdir(path.dirname(git(room)))).toEqual([expect.stringMatching(/^\.git\.multicode-quarantined-/)]);
      expect(room.events.slice(-2)).toMatchObject([{ type: "agent.status", text: expect.stringContaining("MultiCode renamed them") }, { type: "agent.exited" }]);
    });

    it("says that the agent is gone once, even when Codex can't be stopped, and has the host's own stop wait for it", async () => {
      const signals: Array<NodeJS.Signals | undefined> = [];
      const room = await linkedRoom({ spawnProcess: (fake) => (...args) => ({ ...fake.spawn(...args), kill: (signal) => { signals.push(signal); } }) });
      await room.move();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const sending = room.adapter.sendPrompt({ promptId: "p", text: "Go" }).catch((error: unknown) => error);
        await vi.waitFor(() => expect(signals).toEqual(["SIGTERM"]), { interval: 5 });
        let stopped = false;
        const stopping = room.adapter.stop().then(() => { stopped = true; });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stopped).toBe(false);
        await vi.advanceTimersByTimeAsync(60_000);
        await stopping;
        expect(await sending).toBeInstanceOf(PromptNotSentError);
      } finally {
        vi.useRealTimers();
      }
      await room.ended;
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(room.exits()).toHaveLength(1);
      // It goes at last: the room has been told.
      room.fake.exit(null, "SIGKILL");
      await room.fake.flush();
      expect(room.exits()).toHaveLength(1);
    });

    it("starts nothing more for a plan either: a steer is refused, and an accepted plan ends with the agent", async () => {
      for (const answer of ["steer", "accept"] as const) {
        const room = await linkedRoom({ permissionMode: "plan" });
        await room.prompt("turn_1");
        room.fake.send({ method: "item/completed", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "plan", id: "plan_1", text: "1. Fix it" } } });
        await room.endTurn("turn_1");
        await vi.waitFor(() => expect(room.events.some((event) => event.type === "approval.requested")).toBe(true));
        await room.move();
        if (answer === "steer") await expect(room.adapter.steer({ promptId: "s", text: "Also the docs" })).rejects.toBeInstanceOf(PromptNotSentError);
        else await room.adapter.resolveApproval("codex-plan:turn_1", "accept");
        await room.ended;
        expect(sent(room.fake, "turn/start")).toHaveLength(1);
        expect(room.events.filter((event) => event.type === "turn.completed" || event.type === "agent.exited")).toMatchObject([{ turnId: "turn_1", status: "process-exited" }, { type: "agent.exited" }]);
      }
    });

    it("changes nothing on macOS, where the profile names the link itself", async () => {
      const room = await linkedRoom({ platform: "darwin" });
      expect(threadFilesystem(room.fake)).toMatchObject({ [room.claude]: "read" });
      await rm(room.claude);
      await room.prompt("turn_1");
      await room.endTurn("turn_1");
      await room.prompt("turn_2");
      expect(room.told()).toEqual([]);
      await room.adapter.stop();
    });
  });

  describe("when a command renames a folder that holds a protected path", () => {
    it("knows which Codex lets it", () => {
      const agent = (version: string) => `multicode/${version} (Ubuntu 24.4.0; x86_64) dumb (multicode; 0.8.2)`;
      expect(["0.157.0", "0.177.0", "0.178.0-alpha.1"].map((version) => letsRenameHolders("linux", agent(version)))).toEqual([true, true, true]);
      expect(["0.178.0", "0.180.0", "1.0.0"].map((version) => letsRenameHolders("linux", agent(version)))).toEqual([false, false, false]);
      expect([letsRenameHolders("darwin", agent("0.157.0")), letsRenameHolders("linux", undefined)]).toEqual([false, false]);
    });

    async function nestedRoom(version: string) {
      const paths = await profileFixture();
      const at = (...parts: string[]) => path.join(paths.workspace, ...parts);
      await mkdir(at("pkg", "lib", ".git"), { recursive: true });
      const fake = scriptedCodex();
      const { adapter } = await startProfiled(paths, { fake, handlers: { initialize: () => ({ result: { userAgent: `multicode/${version} (test)` } }) } });
      const events: AgentEvent[] = [];
      void (async () => { for await (const event of adapter.events()) events.push(event); })();
      const sending = adapter.sendPrompt({ promptId: "p", text: "Go" });
      for (;;) {
        const message = await fake.nextWrite();
        if (message.id !== undefined && message.method) fake.send({ id: message.id, result: message.method === "turn/start" ? { turn: { id: "turn_1" } } : {} });
        if (message.method === "turn/start") break;
      }
      await sending;
      const command = () => fake.send({ method: "item/completed", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "commandExecution", id: "c", command: "x", cwd: paths.workspace, status: "completed", exitCode: 0, aggregatedOutput: "" } } });
      const told = () => events.filter((event) => event.type === "agent.status" && event.text.includes("lead elsewhere"));
      return { at, fake, adapter, command, told };
    }

    it("warns, and stops the turn once one is renamed or replaced, with a Codex that can't refuse it", async () => {
      const room = await nestedRoom("0.177.0");
      expect(room.adapter.sandboxStatus().warnings).toContain(renamableHoldersWarning);
      // What a folder holds may change.
      await writeFile(room.at("pkg", "lib", "made"), "x");
      room.command();
      await vi.waitFor(() => expect(sent(room.fake, "command/exec").length).toBeGreaterThan(0));
      expect(room.told()).toEqual([]);
      await rename(room.at("pkg"), room.at("elsewhere"));
      await mkdir(room.at("pkg", "lib", ".git"), { recursive: true });
      room.command();
      await vi.waitFor(() => expect(sent(room.fake, "turn/interrupt")).toHaveLength(1));
      expect(room.told()).toMatchObject([{ text: expect.stringContaining(path.join("pkg", "lib", ".git")) }]);
      await room.adapter.stop();
    });

    it("leaves it to the sandbox of a newer one", async () => {
      const room = await nestedRoom("0.178.0");
      expect(room.adapter.sandboxStatus().warnings).not.toContain(renamableHoldersWarning);
      await rename(room.at("pkg"), room.at("elsewhere"));
      room.command();
      await room.adapter.stop();
      expect(room.told()).toEqual([]);
    });
  });

  it("doesn't start Codex again without the profile once the agent was stopped", async () => {
    const paths = await profileFixture();
    const fake = scriptedCodex();
    const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, policy: { ...paths.policy, platform: "linux" }, onDiagnostic: () => undefined });
    const starting = adapter.start({ cwd: paths.workspace }).catch((error: unknown) => error);
    await fake.nextWrite();
    fake.stderr("error loading config\n");
    await fake.flush();
    await adapter.stop();
    expect(await starting).toBeInstanceOf(Error);
    expect(fake.spawned).toHaveLength(1);
  });

  it("turns memories off for a resumed thread, and still opens when Codex cannot", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { resumeThreadId: "thr_saved" });
    await fake.flush();
    expect(sent(fake, "thread/memoryMode/set").map((message) => message.params)).toEqual([{ threadId: "thr_saved", mode: "disabled" }]);
    await adapter.stop();

    // A new thread already starts with memories off, from the launch flags.
    const fresh = await startProfiled(await profileFixture());
    expect(sent(fresh.fake, "thread/memoryMode/set")).toEqual([]);
    await fresh.adapter.stop();

    const older = scriptedCodex();
    const diagnostics: AgentDiagnostic[] = [];
    const resumed = new CodexAppServerAdapter({ spawnProcess: older.spawn, resumeThreadId: "thr_saved", onDiagnostic: (entry) => diagnostics.push(entry) });
    const started = resumed.start({ cwd: paths.workspace });
    void answer(older, { "thread/memoryMode/set": () => ({ error: { code: -32600, message: "unknown variant `thread/memoryMode/set`" } }) }, 1).catch(() => undefined);
    await expect(started).resolves.toEqual({ threadId: "thr_saved" });
    expect(diagnostics).toContainEqual({ level: "log", text: expect.stringContaining("Codex did not turn off memories for the resumed conversation") });
    await resumed.stop();
  });

  it("reports partial when the self-test can read the canary", async () => {
    const paths = await profileFixture();
    const { adapter } = await startProfiled(paths, {
      handlers: {
        "command/exec": async (params) => {
          const command = params.command as string[];
          if (readsCanary(params)) return { result: { exitCode: 0, stdout: await readFile(command[4] as string, "utf8"), stderr: "" } };
          return { result: { exitCode: 1, stdout: "", stderr: "denied" } };
        },
      },
    });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "self-test", reason: expect.stringMatching(/^Codex can't keep commands from reading MultiCode's room secrets or changing protected files on this system \(a sandboxed command read MultiCode's data directory\)$/) });
    expect(await readdir(paths.dataDirectory)).toEqual(["sessions"]);
    await adapter.stop();
  });

  it("reports partial, under the profile, when a sandboxed command can't run at all", async () => {
    const paths = await profileFixture();
    const { adapter, fake, diagnostics } = await startProfiled(paths, {
      handlers: { "command/exec": () => ({ result: { exitCode: 101, stdout: "", stderr: "error building bubblewrap command: cannot enforce sandbox read-only path" } }) },
    });
    // Nothing was checked, so nothing passed; Codex's older sandbox, which lets commands read more, is no way out.
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "self-test", reason: expect.stringContaining("a sandboxed command could not run at all: error building bubblewrap command") });
    expect(sent(fake, "command/exec")).toHaveLength(1);
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ permissions: "multicode-room" });
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text.includes("could not run at all"))).toBe(true);
    await adapter.stop();
  });

  it("reports partial and removes the probe when the self-test can write to .git", async () => {
    const paths = await profileFixture();
    const { adapter } = await startProfiled(paths, {
      handlers: {
        "command/exec": async (params) => {
          const command = params.command as string[];
          if (command[2]?.startsWith("echo x")) { await writeFile(command[4] as string, "x\n"); return { result: { exitCode: 0, stdout: "", stderr: "" } }; }
          return { result: { exitCode: 1, stdout: "", stderr: "denied" } };
        },
      },
    });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "self-test", reason: expect.stringContaining("wrote to .git") });
    expect(await readdir(path.join(paths.workspace, ".git"))).toEqual([]);
    await adapter.stop();
  });

  it("warns but keeps full enforcement when only a sandboxed command creating .git in a subfolder gets through", async () => {
    const paths = await profileFixture();
    let probe: string | undefined;
    const { adapter, fake, diagnostics } = await startProfiled(paths, {
      handlers: {
        "command/exec": async (params) => {
          const command = params.command as string[];
          if (command[0] === "mkdir") { probe = command[1]; await mkdir(command[1] as string); return { result: { exitCode: 0, stdout: "", stderr: "" } }; }
          return { result: { exitCode: 1, stdout: "", stderr: "denied" } };
        },
      },
    });
    // Reads are enforced, so the room is not told that commands can read its secrets; it is told about this gap.
    const warning = "Codex's sandbox did not stop a command from creating a protected name such as .git in a subfolder on this system (a sandboxed command created .git in a subfolder), so sandboxed commands may create them without asking; MultiCode renames any new one it finds after each command, and the existing ones stay read-only";
    // None is blocked then, so the statement names them all.
    const unblocked = [".git", ".claude", ".codex", ".agents", ".vscode", ".envrc", ".gitattributes"];
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "full", warnings: [warning], nestedUnblocked: unblocked });
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ permissions: "multicode-room" });
    expect(adapter.configuration().policy).toEqual(agentPolicySummary("codex", undefined, "full", [warning], "unsandboxed", undefined, unblocked));
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text.includes("created .git in a subfolder"))).toBe(true);
    await expect(readdir(path.dirname(path.dirname(probe ?? "")))).rejects.toThrow();
    await adapter.stop();
  });

  it("warns when a protected name already exists in a subfolder, and checks another name", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, "vendor", "lib", ".git"), { recursive: true });
    const { adapter, fake } = await startProfiled(paths);
    const filesystem = fake.spawned[0]?.args.find((arg) => arg.startsWith("permissions.multicode-room.filesystem=")) ?? "";
    expect(threadFilesystem(fake)).toMatchObject({ [path.join(paths.workspace, "vendor", "lib", ".git")]: "read" });
    expect(filesystem).not.toContain(`"*/**/.git"`);
    expect(filesystem).toContain(`"*/**/.vscode" = "none"`);
    const nested = (sent(fake, "command/exec")[2]?.params?.command ?? []) as string[];
    expect(nested[0]).toBe("mkdir");
    expect(path.basename(nested[1] ?? "")).toBe(".claude");
    const warning = "The workspace already has .git in subfolders that Codex's sandbox can't tell apart from new ones on this system, so sandboxed commands can create new ones in other folders without asking; MultiCode renames any new one it finds after each command, and the existing ones stay read-only";
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "full", warnings: [warning], nestedUnblocked: [".git"] });
    expect(adapter.configuration().policy).toMatchObject({ enforcement: "full", warnings: [warning] });
    expect(adapter.configuration().policy?.withoutApproval).toContain("Sandboxed commands creating new .git in subfolders (Codex's sandbox can't block that on this host)");
    await adapter.stop();
  });

  /** Answers command/exec as Codex's bubblewrap sandbox on Linux does: what exists at the start is hidden, new paths are not. */
  const linuxLikeExec = (readable = false) => async (params: Record<string, unknown>): Promise<Reply> => {
    const command = params.command as string[];
    if (command[0] === "mkdir") { await mkdir(command[1] as string); return { result: { exitCode: 0, stdout: "", stderr: "" } }; }
    if (command[0] === "sh" && command[2]?.startsWith("cat ")) {
      await writeFile(command[5] as string, "x\n");
      return { result: { exitCode: readable ? 0 : 1, stdout: readable ? await readFile(command[4] as string, "utf8") : "", stderr: readable ? "" : "Permission denied" } };
    }
    return { result: { exitCode: 1, stdout: "", stderr: "Permission denied" } };
  };

  it("names every protected name the statement can't promise, and the credential gap, where the sandbox hides only what exists (Linux)", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, "vendor", "lib", ".git"), { recursive: true });
    const { adapter, fake, diagnostics } = await startProfiled(paths, { handlers: { "command/exec": linuxLikeExec() } });
    const filesystem = fake.spawned[0]?.args.find((arg) => arg.startsWith("permissions.multicode-room.filesystem=")) ?? "";
    // The whole tree is walked, without Codex's warning about each `**` glob.
    expect(filesystem).toMatch(/^permissions\.multicode-room\.filesystem=\{ glob_scan_max_depth = 4096, /);
    const nested = "Codex's sandbox did not stop a command from creating a protected name such as .git in a subfolder on this system (a sandboxed command created .claude in a subfolder), so sandboxed commands may create them without asking; MultiCode renames any new one it finds after each command, and the existing ones stay read-only";
    const credentials = "On this system Codex's sandbox hides credential-like files such as .env or *.key only if they are in the workspace when a command starts, so a command still running can read one added meanwhile; later commands can't";
    const unblocked = [".git", ".claude", ".codex", ".agents", ".vscode", ".envrc", ".gitattributes"];
    // The warning about the existing .git is folded into the wider one.
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "full", warnings: [nested, credentials], nestedUnblocked: unblocked });
    const statement = adapter.configuration().policy;
    expect(statement).toEqual(agentPolicySummary("codex", undefined, "full", [nested, credentials], "unsandboxed", undefined, unblocked));
    expect(statement?.withoutApproval).toContain("Sandboxed commands creating new .git, .claude, .codex, .agents, .vscode, .envrc, .gitattributes in subfolders (Codex's sandbox can't block that on this host)");
    expect(statement?.alwaysAsks.at(-1)).toMatch(/^Edits to \.git, .* \(but not new \.git, .*, \.gitattributes that sandboxed commands make in subfolders\)$/);
    // Reads are still enforced, so the room keeps the full statement's promises about secrets.
    expect(statement?.neverAllowed).toContain("Sandboxed commands reading MultiCode's room secrets or the host's credentials");
    expect(diagnostics.filter((entry) => entry.level === "notice").map((entry) => entry.text)).toEqual(expect.arrayContaining([`${nested}.`, `${credentials}.`]));
    // The throwaway folder, with the .key files, is gone.
    await expect(readdir(String(sent(fake, "command/exec")[3]?.params?.cwd))).rejects.toThrow();
    await adapter.stop();
  });

  it("warns when a sandboxed command reads a credential-like file that was there as it started", async () => {
    const paths = await profileFixture();
    const { adapter } = await startProfiled(paths, { handlers: { "command/exec": linuxLikeExec(true) } });
    const status = adapter.sandboxStatus();
    expect(status.enforcement).toBe("full");
    expect(status.warnings).toContain("Codex's sandbox did not keep a command from reading a credential-like file such as .env or *.key in the workspace on this system (a sandboxed command read a .key file), so sandboxed commands may read them");
    // That warning already says more than the one about files added meanwhile.
    expect(status.warnings.some((warning) => warning.includes("added meanwhile"))).toBe(false);
    await adapter.stop();
  });

  it("leaves the statement's protected names whole when enforcement is partial", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, "vendor", "lib", ".git"), { recursive: true });
    const { adapter } = await startProfiled(paths, { handlers: { "command/exec": () => ({ result: { exitCode: 0, stdout: "", stderr: "" } }) } });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "self-test" });
    expect(adapter.sandboxStatus()).not.toHaveProperty("nestedUnblocked");
    await adapter.stop();
  });

  it("on macOS keeps new nested repositories blocked beside the existing ones, without a warning", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, "vendor", "lib", ".git"), { recursive: true });
    const { adapter, fake } = await startProfiled(paths, { platform: "darwin" });
    const filesystem = fake.spawned[0]?.args.find((arg) => arg.startsWith("permissions.multicode-room.filesystem=")) ?? "";
    expect(threadFilesystem(fake)).toMatchObject({ [path.join(paths.workspace, "vendor", "lib", ".git")]: "read" });
    expect(filesystem).not.toContain(`"*/**/.git"`);
    expect(filesystem).toContain(`"{[!Vv],v[!Ee],`);
    // The self-test's subfolder is one the workspace can't already have a copy in, which the globs would leave out.
    const nested = (sent(fake, "command/exec")[2]?.params?.command ?? []) as string[];
    expect(path.basename(nested[1] ?? "")).toBe(".git");
    expect(path.basename(path.dirname(nested[1] ?? ""))).toMatch(/^multicode-probe-[0-9a-f]{12}$/);
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "full", warnings: [] });
    await adapter.stop();
  });

  /** How a notice names a protected name MultiCode renamed, such as `moved/.vscode (now .vscode.multicode-quarantined-1a2b3c4d)`. */
  const renamedPattern = (file: string) => {
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|: )${escape(file)} \\(now ${escape(path.basename(file))}\\.multicode-quarantined-[0-9a-f]{8}\\)$`);
  };

  it("renames a protected name a command moved into a subfolder and tells the room, leaving the ones from launch", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, "vendor", "lib", ".git"), { recursive: true });
    await mkdir(path.join(paths.workspace, "pkg", ".idea"), { recursive: true });
    const { adapter, fake, diagnostics } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const exited = (id: string) => ({ method: "item/completed", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "commandExecution", id, command: "mv", cwd: paths.workspace, status: "completed", exitCode: 0 } } });
    // What `mv $TMPDIR/built moved` leaves: the glob stops `mkdir moved/.vscode`, not a folder that arrives with one.
    await mkdir(path.join(paths.workspace, "moved", ".vscode"), { recursive: true });
    await mkdir(path.join(paths.workspace, "nestedrepo", ".git"), { recursive: true });
    await mkdir(path.join(paths.workspace, "other", ".idea"), { recursive: true });
    fake.send(exited("cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status).toMatchObject({ type: "agent.status", threadId: "thr_p", turnId: "turn_1", kind: "warning", tone: "warning" });
    // The existing nested .git and names that packages ship (.idea) are not news, and stay where they are.
    expect(status.text).toMatch(/MultiCode renamed them so that git and VS Code don't use them/);
    const named = status.text.split(": ").at(-1)?.split(", ").sort() ?? [];
    expect(named).toEqual([expect.stringMatching(renamedPattern(path.join("moved", ".vscode"))), expect.stringMatching(renamedPattern(path.join("nestedrepo", ".git")))]);
    for (const file of [path.join("moved", ".vscode"), path.join("nestedrepo", ".git")]) {
      const [renamed, ...others] = await readdir(path.join(paths.workspace, path.dirname(file)));
      expect(others).toEqual([]);
      expect(renamed?.startsWith(`${path.basename(file)}.multicode-quarantined-`)).toBe(true);
    }
    expect(await readdir(path.join(paths.workspace, "vendor", "lib"))).toEqual([".git"]);
    expect(await readdir(path.join(paths.workspace, "other"))).toEqual([".idea"]);
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text === status.text)).toBe(true);
    // Each arrival once: the next command finds nothing new.
    fake.send(exited("cmd_2"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_2" });
    // The same path arriving again is renamed again.
    await mkdir(path.join(paths.workspace, "nestedrepo", ".git"), { recursive: true });
    fake.send(exited("cmd_3"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_3" });
    expect(((await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>).text).toMatch(renamedPattern(path.join("nestedrepo", ".git")));
    expect((await readdir(path.join(paths.workspace, "nestedrepo"))).filter((entry) => entry.startsWith(".git.multicode-quarantined-"))).toHaveLength(2);
    fake.send({ method: "turn/completed", params: { threadId: "thr_p", turn: { id: "turn_1", status: "completed" } } });
    expect((await events.next()).value).toMatchObject({ type: "turn.completed" });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
  });

  /** What `git init --bare` leaves in `folder`, with a config that makes it a working repository VS Code would open. */
  const bareRepository = async (folder: string) => {
    for (const entry of ["objects", "refs"]) await mkdir(path.join(folder, entry), { recursive: true });
    await writeFile(path.join(folder, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(folder, "config"), "[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = ./x.sh\n");
  };

  it("renames the HEAD of a folder made a repository without a .git, and of each .git it renames", async () => {
    const paths = await profileFixture();
    const remote = path.join(paths.workspace, "fixtures", "remote.git");
    await bareRepository(remote);
    const { adapter, fake } = await startProfiled(paths);
    // One there at launch is read-only, as a nested .git is.
    expect(threadFilesystem(fake)).toMatchObject({ [remote]: "read" });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    // `git init --bare sub` and core.worktree: nothing is named .git, yet git and VS Code take sub for a repository.
    await bareRepository(path.join(paths.workspace, "sub"));
    await bareRepository(path.join(paths.workspace, "nestedrepo", ".git"));
    await bareRepository(path.join(paths.workspace, "moved", ".vscode", "inner"));
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status.text).toMatch(/MultiCode renamed them so that git and VS Code don't use them/);
    const named = status.text.split(": ").at(-1)?.split(", ") ?? [];
    expect(named).toContainEqual(expect.stringMatching(renamedPattern(path.join("sub", "HEAD"))));
    expect(named).toContainEqual(expect.stringMatching(renamedPattern(path.join("nestedrepo", ".git"))));
    // All that sub held stays, but without a HEAD git no longer takes it for a repository.
    expect((await readdir(path.join(paths.workspace, "sub"))).sort()).toEqual([expect.stringMatching(/^HEAD\.multicode-quarantined-[0-9a-f]{8}$/), "config", "objects", "refs"]);
    // A renamed .git is still a repository to git run inside it, so its HEAD goes too.
    const [git] = await readdir(path.join(paths.workspace, "nestedrepo"));
    expect(await readdir(path.join(paths.workspace, "nestedrepo", git ?? ""))).not.toContain("HEAD");
    // One inside a renamed name is found where the rename put it.
    const [vscode] = await readdir(path.join(paths.workspace, "moved"));
    expect(await readdir(path.join(paths.workspace, "moved", vscode ?? "", "inner"))).not.toContain("HEAD");
    expect(await readdir(remote)).toContain("HEAD");
    fake.send(commandExited(paths, "cmd_2"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_2" });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
  });

  it("stops a sandboxed turn and switches to ask mode when a command makes the workspace too large to keep checking", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { workspaceScanLimits: { maxEntries: 40 } });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const sending = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    for (;;) {
      const message = await fake.nextWrite();
      if (message.id === undefined || !message.method) continue;
      fake.send({ id: message.id, result: message.method === "turn/start" ? { turn: { id: "turn_1" } } : {} });
      if (message.method === "turn/start") break;
    }
    await sending;
    // The command's first part makes files past the walk's cap, which would otherwise end checking for the rest of the room.
    await mkdir(path.join(paths.workspace, "junk"), { recursive: true });
    for (let index = 0; index < 60; index += 1) await writeFile(path.join(paths.workspace, "junk", `f${index}`), "");
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    let interrupting = await fake.nextWrite();
    while (interrupting.method !== "turn/interrupt") interrupting = await fake.nextWrite();
    expect(interrupting).toMatchObject({ params: { threadId: "thr_p", turnId: "turn_1" } });
    fake.send({ id: interrupting.id ?? 0, result: {} });
    const stopped = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(stopped).toMatchObject({ type: "agent.status", kind: "warning", tone: "warning" });
    expect(stopped.text).toMatch(/MultiCode stopped Codex's turn and switched the room to ask mode, where Codex asks the room before it runs a command or changes a file\. Check new folders .*, and before you change the mode back$/);
    // Already ask mode when the notice arrives, which is when the host republishes the mode.
    expect(adapter.configuration().permissionMode).toBe("ask");
    await adapter.stop();
  });

  it("stops an auto-edit turn and switches to ask mode when the workspace grows too large to keep checking, since its patches could build a repository unseen", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit", workspaceScanLimits: { maxEntries: 40 } });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const sending = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    for (;;) {
      const message = await fake.nextWrite();
      if (message.id === undefined || !message.method) continue;
      fake.send({ id: message.id, result: message.method === "turn/start" ? { turn: { id: "turn_1" } } : {} });
      if (message.method === "turn/start") break;
    }
    await sending;
    // Auto-edit accepts in-workspace patches without the room, so a patch can make files past the walk's cap and then
    // write a HEAD, objects and refs, which have no protected name.
    await mkdir(path.join(paths.workspace, "junk"), { recursive: true });
    for (let index = 0; index < 60; index += 1) await writeFile(path.join(paths.workspace, "junk", `f${index}`), "");
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    let interrupting = await fake.nextWrite();
    while (interrupting.method !== "turn/interrupt") interrupting = await fake.nextWrite();
    expect(interrupting).toMatchObject({ params: { threadId: "thr_p", turnId: "turn_1" } });
    fake.send({ id: interrupting.id ?? 0, result: {} });
    const stopped = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(stopped).toMatchObject({ type: "agent.status", kind: "warning", tone: "warning" });
    expect(stopped.text).toMatch(/MultiCode stopped Codex's turn and switched the room to ask mode, where Codex asks the room before it runs a command or changes a file\./);
    expect(adapter.configuration().permissionMode).toBe("ask");
    await adapter.stop();
  });

  it("leaves an ask room's mode and turn alone when the workspace grows too large to keep checking", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { permissionMode: "ask", workspaceScanLimits: { maxEntries: 40 } });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    await mkdir(path.join(paths.workspace, "junk"), { recursive: true });
    for (let index = 0; index < 60; index += 1) await writeFile(path.join(paths.workspace, "junk", `f${index}`), "");
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const stopped = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(stopped.text).toMatch(/^MultiCode could not finish checking the workspace/);
    expect(stopped.text).not.toContain("switched the room to ask mode");
    expect(adapter.configuration().permissionMode).toBe("ask");
    await adapter.stop();
  });

  // Root lists any folder, and Windows has no such mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("names a new folder it can't look in, switches to ask mode if a command may have left it, and goes on checking", async () => {
    const paths = await profileFixture();
    const before = path.join(paths.workspace, "before");
    const after = path.join(paths.workspace, "after");
    const database = path.join(paths.workspace, "database");
    for (const folder of [before, after, database]) await mkdir(path.join(folder, ".git"), { recursive: true });
    await chmod(before, 0o311);
    try {
      const { adapter, fake } = await startProfiled(paths);
      expect(adapter.sandboxStatus().warnings.join("\n")).toMatch(/can't look inside some folders .*: before$/m);
      const events = adapter.events()[Symbol.asyncIterator]();
      await events.next();
      fake.send(commandExited(paths, "cmd_1"));
      expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
      const says = async (itemId: string) => {
        fake.send(commandExited(paths, itemId));
        expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId });
        return ((await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>).text;
      };
      // One of another user, such as a container's database, isn't a command's doing.
      const owner = vi.spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
      await chmod(database, 0o311);
      const foreign = await says("cmd_2");
      owner.mockRestore();
      expect(foreign).toMatch(/^MultiCode can't look inside new folders in the workspace.*: database$/);
      expect(foreign).not.toContain("ask mode");
      expect(adapter.configuration().permissionMode).toBe("sandboxed");
      await chmod(after, 0o311);
      expect(await says("cmd_3")).toMatch(/^MultiCode can't look inside new folders in the workspace.*switched the room to ask mode.*: after$/);
      expect(adapter.configuration().permissionMode).toBe("ask");
      // What arrives later is still found.
      await mkdir(path.join(paths.workspace, "late", ".vscode"), { recursive: true });
      expect(await says("cmd_4")).toMatch(renamedPattern(path.join("late", ".vscode")));
      await adapter.stop();
    } finally {
      for (const folder of [before, after, database]) await chmod(folder, 0o755);
    }
  });

  it("warns once about a new link to a repository outside the workspace", async () => {
    const paths = await profileFixture();
    const elsewhere = path.join(paths.workspace, "..", "elsewhere");
    await mkdir(path.join(elsewhere, ".git"), { recursive: true });
    await symlink(elsewhere, path.join(paths.workspace, "known"), "junction");
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    await symlink(elsewhere, path.join(paths.workspace, "sub"), "junction");
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status.text).toMatch(/^New links to a git repository outside the workspace appeared .*: sub$/);
    fake.send(commandExited(paths, "cmd_2"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_2" });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
  });

  it("reports a protected name moved in under a look-alike spelling the scan folds, such as .v\u017fcode", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    // U+017F (long s) folds to s: APFS opens `.v\u017fcode` as `.vscode`.
    await mkdir(path.join(paths.workspace, "moved", ".v\u017fcode"), { recursive: true });
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status).toMatchObject({ type: "agent.status", kind: "warning" });
    expect(status.text).toContain(path.join("moved", ".v\u017fcode"));
    await adapter.stop();
  });

  const commandExited = (paths: ProfileFixture, id: string) => ({ method: "item/completed", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "commandExecution", id, command: "mv", cwd: paths.workspace, status: "completed", exitCode: 0 } } });

  it.skipIf(process.platform === "win32")("reports a moved-in protected name it can't rename once, and leaves it", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const locked = path.join(paths.workspace, "locked");
    await mkdir(path.join(locked, ".git"), { recursive: true });
    // A folder the host can't write to, so the rename fails.
    await chmod(locked, 0o555);
    try {
      fake.send(commandExited(paths, "cmd_1"));
      expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
      const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
      expect(status.text).toMatch(/and MultiCode could not rename them\. Check them before you open those folders or run git there: locked[\\/]\.git$/);
      expect(await readdir(locked)).toEqual([".git"]);
      fake.send(commandExited(paths, "cmd_2"));
      expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_2" });
      await adapter.stop();
      expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it("says when the workspace grew too large to keep checking for moved-in protected names, and stops checking", async () => {
    const paths = await profileFixture();
    const { adapter, fake, diagnostics } = await startProfiled(paths, { workspaceScanLimits: { maxEntries: 40 } });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    // A command fills the workspace past the walk's cap, then moves in a repository the walk reaches only after it.
    await mkdir(path.join(paths.workspace, "build", "out"), { recursive: true });
    for (let index = 0; index < 60; index += 1) await writeFile(path.join(paths.workspace, "build", "out", `f${index}`), "");
    await mkdir(path.join(paths.workspace, "moved", ".vscode"), { recursive: true });
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    // What the partial walk found still reaches the room, and then that checking stopped.
    const found = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(found).toMatchObject({ type: "agent.status", kind: "warning", tone: "warning", text: expect.stringMatching(renamedPattern(path.join("moved", ".vscode"))) });
    const stopped = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(stopped).toMatchObject({ type: "agent.status", turnId: "turn_1", kind: "warning", tone: "warning" });
    expect(stopped.text).toMatch(/^MultiCode could not finish checking the workspace \(too many files, too slow, or an error\), so it has stopped looking for protected names such as \.git/);
    expect(diagnostics.filter((entry) => entry.level === "notice").map((entry) => entry.text)).toEqual(expect.arrayContaining([found.text, stopped.text]));
    // Sandboxed commands could now bring a repository in unseen, so they ask from here on.
    expect(adapter.configuration().permissionMode).toBe("ask");
    // Told once: later commands are not checked, so a repository moved in now goes unreported rather than half-checked.
    await mkdir(path.join(paths.workspace, "later", ".git"), { recursive: true });
    fake.send(commandExited(paths, "cmd_2"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_2" });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
  });

  it("says at start when the workspace is too large to look for moved-in protected names", async () => {
    const paths = await profileFixture();
    for (let index = 0; index < 60; index += 1) await writeFile(path.join(paths.workspace, `f${index}`), "");
    const { adapter, fake, diagnostics } = await startProfiled(paths, { workspaceScanLimits: { maxEntries: 40 } });
    const [warning] = adapter.sandboxStatus().warnings;
    expect(warning).toMatch(/^MultiCode could not finish checking the workspace \(too many files, too slow, or an error\), so some credential-like files .*, and it won't look for protected names such as \.git that Codex's commands move into subfolders/);
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text === `${warning}.`)).toBe(true);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    await mkdir(path.join(paths.workspace, "moved", ".git"), { recursive: true });
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
  });

  it("looks again when the turn ends, for a folder a background process moved in after its command returned", async () => {
    const paths = await profileFixture();
    const { adapter, fake, diagnostics } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    await mkdir(path.join(paths.workspace, "late", ".git"), { recursive: true });
    fake.send({ method: "turn/completed", params: { threadId: "thr_p", turn: { id: "turn_1", status: "completed" } } });
    expect((await events.next()).value).toMatchObject({ type: "turn.completed" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status).toMatchObject({ type: "agent.status", turnId: "turn_1", kind: "warning", text: expect.stringMatching(renamedPattern(path.join("late", ".git"))) });
    expect(diagnostics.some((entry) => entry.level === "notice" && entry.text === status.text)).toBe(true);
    await adapter.stop();
  });

  it("watches a folder with a credential-like name for moved-in protected names, without reporting the ones already there", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, ".env.d", ".git"), { recursive: true });
    const { adapter, fake } = await startProfiled(paths);
    // The folder is denied whole, so its .git costs the rest of the workspace nothing.
    expect(adapter.sandboxStatus().warnings.some((warning) => /already has/.test(warning))).toBe(false);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    await mkdir(path.join(paths.workspace, ".env.backup", ".vscode"), { recursive: true });
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status.text.split(": ").at(-1)).toMatch(renamedPattern(path.join(".env.backup", ".vscode")));
    await adapter.stop();
  });

  it("does not report a protected name already in a credential-like folder when the caller passes its own scan", async () => {
    const paths = await profileFixture();
    await mkdir(path.join(paths.workspace, ".env.d", ".git"), { recursive: true });
    // The caller's lists say nothing about names inside credential-like folders, so start() still looks.
    const { adapter, fake } = await startProfiled(paths, { scanned: { sensitiveFiles: [path.join(paths.workspace, ".env.d")], nestedProtected: [] } });
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "agent.status")).toBe(false);
  });

  it("stops Codex at once and walks at most once more, though Codex keeps reporting commands", async () => {
    const paths = await profileFixture();
    let fake: ScriptedCodex | undefined;
    let flooding = false;
    let clockReads = 0;
    let commands = 0;
    // Each walk reads the clock; a busy Codex reports another command every time it does.
    const now = () => {
      if (flooding) { clockReads += 1; fake?.send(commandExited(paths, `cmd_${++commands}`)); }
      return Date.now();
    };
    const started = await startProfiled(paths, { workspaceScanLimits: { now } });
    fake = started.fake;
    const events = started.adapter.events()[Symbol.asyncIterator]();
    await events.next();
    flooding = true;
    fake.send(commandExited(paths, "cmd_0"));
    // A walk is running when the room stops.
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_0" });
    await started.adapter.stop();
    expect(fake.killed).toEqual(["SIGTERM"]);
    // The running walk and stop()'s, four clock reads each in this workspace of one folder and one entry.
    expect(clockReads).toBeLessThanOrEqual(8);
    const settled = clockReads;
    fake.send(commandExited(paths, "cmd_late"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(clockReads).toBe(settled);
  });

  it("looks once more before it stops", async () => {
    const paths = await profileFixture();
    const { adapter, diagnostics } = await startProfiled(paths);
    await mkdir(path.join(paths.workspace, "late", ".vscode"), { recursive: true });
    await adapter.stop();
    const statuses = (await drain(adapter)).filter((event) => event.type === "agent.status");
    expect(statuses).toEqual([expect.objectContaining({ kind: "warning", text: expect.stringMatching(renamedPattern(path.join("late", ".vscode"))) })]);
    expect(diagnostics.some((entry) => entry.level === "notice" && renamedPattern(path.join("late", ".vscode")).test(entry.text))).toBe(true);
  });

  it("ends the stream only after its last look, which outlasts Codex's exit in a larger workspace", async () => {
    const paths = await profileFixture();
    await Promise.all(Array.from({ length: 400 }, (_, index) => mkdir(path.join(paths.workspace, `d${index}`, "x"), { recursive: true })));
    // A clock that stands still: on a busy machine a walk of this many folders can take the 2 s after which it gives up.
    const { adapter } = await startProfiled(paths, { workspaceScanLimits: { now: () => 0 } });
    // A consumer already waiting, as the room's is, gets nothing pushed after the stream ends.
    const seen = drain(adapter);
    await mkdir(path.join(paths.workspace, "late", ".vscode"), { recursive: true });
    await adapter.stop();
    expect((await seen).map((event) => event.type === "agent.status" ? event.text : event.type)).toEqual([
      "agent.started",
      expect.stringMatching(renamedPattern(path.join("late", ".vscode"))),
      "agent.exited",
    ]);
  });

  it.skipIf(process.platform === "win32")("escapes control characters in the moved-in names it reports", async () => {
    const paths = await profileFixture();
    const { adapter, fake, diagnostics } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    // A name that would write the host's clipboard (OSC 52) and print a line of its own.
    await mkdir(path.join(paths.workspace, "x\u001b]52;c;aGk=\u0007\n[codex] fake", ".git"), { recursive: true });
    fake.send(commandExited(paths, "cmd_1"));
    expect((await events.next()).value).toMatchObject({ type: "command.exited", itemId: "cmd_1" });
    const status = (await events.next()).value as Extract<AgentEvent, { type: "agent.status" }>;
    expect(status.text).toMatch(/: x\\u001b\]52;c;aGk=\\u0007\\u000a\[codex\] fake\/\.git \(now \.git\.multicode-quarantined-[0-9a-f]{8}\)$/);
    const notice = diagnostics.find((entry) => entry.level === "notice" && entry.text === status.text);
    expect(notice?.text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    await adapter.stop();
  });

  it("denies the credential stores Codex's environment moves out of the home directory", async () => {
    const paths = await profileFixture();
    const moved = path.join(paths.home, "..", "moved");
    const { adapter, fake } = await startProfiled(paths, { environment: { CODEX_HOME: path.join(moved, "codex"), CARGO_HOME: path.join(moved, "cargo"), XDG_CONFIG_HOME: path.join(moved, "xdg") } });
    const filesystem = fake.spawned[0]?.args.find((arg) => arg.startsWith("permissions.multicode-room.filesystem=")) ?? "";
    for (const target of [["codex", "auth.json"], ["cargo", "credentials.toml"], ["xdg", "gh"]]) {
      expect(filesystem).toContain(`${JSON.stringify(path.resolve(moved, ...target))} = "none"`);
    }
    await adapter.stop();
  });

  it("keeps the profile on Windows but reports partial, since the self-test cannot run there", async () => {
    const paths = await profileFixture();
    const { adapter, fake, diagnostics } = await startProfiled(paths, { platform: "win32" });
    expect(sent(fake, "command/exec")).toEqual([]);
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ permissions: "multicode-room" });
    expect(adapter.sandboxStatus()).toEqual({ enforcement: "partial", cause: "unverified", reason: expect.stringMatching(/^MultiCode can't check Codex's sandbox on Windows/), warnings: [] });
    // The room's statement never promises what nothing checked.
    expect(adapter.configuration().policy).toMatchObject({ enforcement: "partial" });
    expect(diagnostics.filter((entry) => entry.level === "notice").map((entry) => entry.text)).toEqual([expect.stringMatching(/^Sandbox partial: MultiCode can't check Codex's sandbox on Windows/)]);
    await adapter.stop();
  });

  it("does not hang start on a Codex that never answers the profile probe", async () => {
    const paths = await profileFixture();
    const { adapter } = await startProfiled(paths, { handlers: { "permissionProfile/list": () => null }, probeTimeoutMs: 50 });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "unsupported" });
    await adapter.stop();
  });

  it("reports partial, under the profile, when a self-test command never answers, and removes the canary", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { handlers: { "command/exec": () => null }, probeTimeoutMs: 50 });
    expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ permissions: "multicode-room" });
    expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "self-test", reason: expect.stringContaining("did not answer command/exec") });
    expect(await readdir(paths.dataDirectory)).toEqual(["sessions"]);
    await adapter.stop();
  });

  it("gives the profile up only for a self-test command that ran and got through, not for one that couldn't run", async () => {
    for (const readable of [false, true]) {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, {
        handlers: {
          "command/exec": async (params) => {
            const command = params.command as string[];
            if (!readsCanary(params)) return { error: { message: "no room for another process" } };
            return readable ? { result: { exitCode: 0, stdout: await readFile(command[4] as string, "utf8"), stderr: "" } } : { result: { exitCode: 1, stdout: "", stderr: "denied" } };
          },
        },
      });
      expect(adapter.sandboxStatus()).toMatchObject({ enforcement: "partial", cause: "self-test", reason: expect.stringContaining("the write check could not run: no room for another process") });
      expect(sent(fake, "thread/start")[0]?.params?.permissions).toBe(readable ? undefined : "multicode-room");
      await adapter.stop();
    }
  });

  it("declines a permissions request for MultiCode's data without asking the room", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const base = { threadId: "thr_p", turnId: "turn_1", itemId: "item_1", environmentId: null, startedAtMs: 0, cwd: paths.workspace, reason: null };
    fake.send({ id: 50, method: "item/permissions/requestApproval", params: { ...base, permissions: { network: null, fileSystem: { read: [path.join(paths.dataDirectory, "sessions")], write: null } } } });
    fake.send({ id: 51, method: "item/permissions/requestApproval", params: { ...base, permissions: { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }] } } } });
    fake.send({ id: 52, method: "item/permissions/requestApproval", params: { ...base, permissions: { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "glob_pattern", pattern: `${paths.home}/**` }, access: "read" }] } } } });
    await fake.flush();
    const replies = fake.written().filter((message) => typeof message.id === "number" && message.id >= 50);
    expect(replies).toEqual([
      { id: 50, result: { permissions: {} } },
      { id: 51, result: { permissions: {} } },
      { id: 52, result: { permissions: {} } },
    ]);
    await expect(adapter.resolveApproval(50, "accept")).rejects.toThrow("no longer pending");
    await adapter.stop();
    const events = await drain(adapter);
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
    expect(events.filter((event) => event.type === "agent.error")).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain(paths.dataDirectory);
  });

  it("screens, shows and grants a special path as the absolute path it means, and declines one it can't resolve", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const base = { threadId: "thr_p", turnId: "turn_1", itemId: "item_1", environmentId: null, startedAtMs: 0, cwd: paths.workspace, reason: null };
    const ask = (id: number, path: Record<string, unknown>, access = "write") => fake.send({ id, method: "item/permissions/requestApproval", params: { ...base, permissions: { network: null, fileSystem: { read: null, write: null, entries: [{ path, access }] } } } });
    const home = path.relative(paths.workspace, paths.home);
    // The project root plus a subpath: the same protected write as naming it, so the same warning.
    ask(80, { type: "special", value: { kind: "project_roots", subpath: ".git/hooks" } });
    const hooks = path.join(paths.workspace, ".git", "hooks");
    expect((await events.next()).value).toMatchObject({
      type: "approval.requested", requestId: 80,
      request: { kind: "permissions", permissions: [`Write: ${hooks}`] },
      details: { permissions: { fileSystem: { entries: [{ path: { type: "path", path: hooks }, access: "write" }] } }, policy: { decision: "ask", rule: "protected-write" } },
    });
    await adapter.resolveApproval(80, "accept");
    expect(fake.written().find((message) => message.id === 80)).toEqual({ id: 80, result: { permissions: { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "path", path: hooks }, access: "write" }] } }, scope: "turn" } });
    // A subpath that leaves the project for MultiCode's data is declined like the path itself.
    ask(81, { type: "special", value: { kind: "project_roots", subpath: path.join(home, ".multicode") } });
    // What Codex itself would make of these is not something the room could be shown.
    ask(82, { type: "special", value: { kind: "unknown", path: paths.workspace, subpath: path.join(home, ".multicode") } }, "read");
    ask(83, { type: "glob_pattern", pattern: `{${paths.dataDirectory},/x}/**` }, "read");
    const command = (id: number, additionalPermissions: Record<string, unknown>) => fake.send({ id, method: "item/commandExecution/requestApproval", params: { ...base, itemId: `cmd_${id}`, command: "touch x", additionalPermissions } });
    command(84, { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "special", value: { kind: "minimal" } }, access: "read" }] } });
    // A command's extra permissions are screened as resolved too.
    command(85, { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "special", value: { kind: "project_roots", subpath: ".git/hooks" } }, access: "write" }] } });
    expect((await events.next()).value).toMatchObject({ type: "approval.resolved", requestId: 80, decision: "accept" });
    expect((await events.next()).value).toMatchObject({ type: "agent.error", message: expect.stringContaining("MultiCode's data directory") });
    for (const what of ['the special path "unknown"', "a pattern that doesn't start with a folder", 'the special path "minimal"']) {
      expect((await events.next()).value).toMatchObject({ type: "agent.status", kind: "warning", turnId: "turn_1", text: `Codex asked for more access (${what}) in a form MultiCode can't resolve to exact paths to show the room, so it was declined.` });
    }
    expect((await events.next()).value).toMatchObject({ type: "approval.requested", requestId: 85, details: { policy: { decision: "ask", rule: "protected-write" } } });
    expect([81, 82, 83, 84].map((id) => fake.written().find((message) => message.id === id)?.result)).toEqual([{ permissions: {} }, { permissions: {} }, { permissions: {} }, { decision: "decline" }]);
    await adapter.stop();
  });

  it("resolves a command's project-root permissions against the thread's folder, not the command's, and lists them", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    const other = path.join(path.dirname(paths.workspace), "other"), hooks = path.join(paths.workspace, ".git", "hooks");
    const write = (target: Record<string, unknown>) => ({ network: null, fileSystem: { read: null, write: null, entries: [{ path: target, access: "write" }] } });
    const command = (id: number, cwd: string, additionalPermissions: Record<string, unknown>) => fake.send({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: `cmd_${id}`, startedAtMs: 0, environmentId: null, command: "sh run.sh", cwd, additionalPermissions } });
    // The model picks the command's folder; Codex still opens the project's .git/hooks, so that is what is screened and shown.
    command(90, other, write({ type: "special", value: { kind: "project_roots", subpath: ".git/hooks" } }));
    expect((await events.next()).value).toMatchObject({
      type: "approval.requested", requestId: 90,
      request: { kind: "command", command: "sh run.sh", cwd: other, permissions: [`Write: ${hooks}`] },
      details: { additionalPermissions: write({ type: "path", path: hooks }), policy: { decision: "ask", rule: "protected-write" } },
    });
    // From a subfolder, ".." leaves the project for MultiCode's data, which no one may grant.
    command(91, path.join(paths.workspace, "sub"), write({ type: "special", value: { kind: "project_roots", subpath: path.join("..", path.relative(path.dirname(paths.workspace), paths.dataDirectory), "x") } }));
    // Codex names the same target in its legacy list and an entry; the room reads it once.
    command(92, paths.workspace, { network: null, fileSystem: { read: null, write: [path.join(paths.workspace, "out")], entries: [{ path: { type: "path", path: path.join(paths.workspace, "out") }, access: "write" }] } });
    expect((await events.next()).value).toMatchObject({ type: "agent.error", message: expect.stringContaining("MultiCode's data directory") });
    expect((await events.next()).value).toMatchObject({ type: "approval.requested", requestId: 92, request: { permissions: [`Write: ${path.join(paths.workspace, "out")}`] } });
    expect(fake.written().find((message) => message.id === 91)?.result).toEqual({ decision: "decline" });
    await adapter.stop();
  });

  it("declines an escalated command that reads MultiCode's data", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    fake.send({ id: 60, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_1", startedAtMs: 0, environmentId: null, command: "cat ~/.multicode/sessions/a/room-state.json", cwd: paths.workspace } });
    await fake.flush();
    expect(fake.written().find((message) => message.id === 60)).toEqual({ id: 60, result: { decision: "decline" } });
    await adapter.stop();
    expect((await drain(adapter)).some((event) => event.type === "approval.requested")).toBe(false);
  });

  it("forwards a protected-path request with the policy's reason", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    fake.send({ id: 70, method: "item/permissions/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "item_1", environmentId: null, startedAtMs: 0, cwd: paths.workspace, reason: null, permissions: { network: null, fileSystem: { read: null, write: [path.join(paths.workspace, ".vscode")] } } } });
    const next = await events.next();
    expect(next.value).toMatchObject({
      type: "approval.requested",
      requestId: 70,
      details: { policy: { decision: "ask", rule: "protected-write", sessionGrantable: false, why: expect.stringContaining("Editor settings") } },
    });
    // An ordinary command is forwarded untouched.
    fake.send({ id: 71, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_2", startedAtMs: 0, environmentId: null, command: "npm install", cwd: paths.workspace } });
    const plain = await events.next();
    expect(plain.value).toMatchObject({ type: "approval.requested", requestId: 71 });
    expect((plain.value as { details: Record<string, unknown> }).details).not.toHaveProperty("policy");
    await adapter.stop();
  });

  describe("paths that go through a link", () => {
    const base = { threadId: "thr_p", turnId: "turn_1", environmentId: null, startedAtMs: 0, reason: null };

    /** A room with a folder of the host's outside it, and what the adapter has said and answered so far. */
    async function linked(options: Parameters<typeof startProfiled>[1] = {}) {
      const paths = await profileFixture();
      const elsewhere = path.join(path.dirname(paths.workspace), "elsewhere");
      await mkdir(elsewhere);
      await mkdir(path.join(paths.home, ".ssh"));
      const { adapter, fake } = await startProfiled(paths, options);
      const events: AgentEvent[] = [];
      void (async () => { for await (const event of adapter.events()) events.push(event); })();
      const answer = (id: number) => fake.written().find((message) => message.id === id && !message.method)?.result;
      const asked = (id: number) => events.find((event) => event.type === "approval.requested" && event.requestId === id) as Extract<AgentEvent, { type: "approval.requested" }> | undefined;
      /** Waits until a request was put to the room or answered. */
      const settled = (id: number) => vi.waitFor(() => { if (!asked(id) && !answer(id)) throw new Error(`request ${id} is still open`); });
      const patch = async (id: number, file: string) => {
        fake.send({ method: "item/started", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "fileChange", id: `fc_${id}`, status: "inProgress", changes: [{ path: file, kind: { type: "add" }, diff: "+x" }] } } });
        fake.send({ id, method: "item/fileChange/requestApproval", params: { ...base, itemId: `fc_${id}`, grantRoot: null } });
        await settled(id);
      };
      const command = async (id: number, text: string, cwd: string, write: string[] = []) => {
        fake.send({ id, method: "item/commandExecution/requestApproval", params: { ...base, itemId: `cmd_${id}`, command: text, cwd, ...(write.length ? { additionalPermissions: { network: null, fileSystem: { read: null, write, entries: null } } } : {}) } });
        await settled(id);
      };
      const permissions = async (id: number, write: string) => {
        fake.send({ id, method: "item/permissions/requestApproval", params: { ...base, itemId: `p_${id}`, cwd: paths.workspace, permissions: { network: null, fileSystem: { read: null, write: null, entries: [{ path: { type: "path", path: write }, access: "write" }] } } } });
        await settled(id);
      };
      return { ...paths, elsewhere, adapter, fake, events, answer, asked, patch, command, permissions };
    }

    it("declines access through a link commands could point elsewhere, and says where it leads", async () => {
      const room = await linked();
      const out = path.join(room.workspace, "out");
      await symlink(room.elsewhere, out);
      await room.permissions(200, path.join(out, "sub"));
      expect(room.asked(200)).toBeUndefined();
      expect(room.answer(200)).toEqual({ permissions: {} });
      expect(room.events).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "warning", turnId: "turn_1", text: expect.stringContaining(`which leads to ${path.join(room.elsewhere, "sub")} through a link`) }));
      // Named as it is, the same folder is put to the room.
      await room.permissions(201, path.join(room.elsewhere, "sub"));
      expect(room.asked(201)?.request).toMatchObject({ permissions: [`Write: ${path.join(room.elsewhere, "sub")}`] });
      expect(room.asked(201)?.request).not.toHaveProperty("reason");
      await room.adapter.stop();
    });

    it("shows where a link of the host's own leads, and grants what Codex asked for", async () => {
      // Commands can write in the temporary folder, where this test's folders are: with none to name, the link is the host's.
      const room = await linked({ platform: "win32", environment: {} });
      const link = path.join(path.dirname(room.workspace), "link");
      await symlink(room.elsewhere, link);
      await room.permissions(210, path.join(link, "sub"));
      expect(room.asked(210)?.request).toMatchObject({ permissions: [`Write: ${path.join(room.elsewhere, "sub")}`], reason: `Codex named ${path.join(link, "sub")}, which leads to ${path.join(room.elsewhere, "sub")} through a link.` });
      await room.adapter.resolveApproval(210, "accept");
      expect(room.answer(210)).toMatchObject({ permissions: { fileSystem: { entries: [{ path: { path: path.join(link, "sub") }, access: "write" }] } } });
      // One that leads to a credential store is refused like the store itself.
      const keys = path.join(path.dirname(room.workspace), "keys");
      await symlink(path.join(room.home, ".ssh"), keys);
      await room.permissions(211, keys);
      expect(room.asked(211)).toBeUndefined();
      expect(room.events).toContainEqual(expect.objectContaining({ type: "agent.error", message: expect.stringContaining("credential store") }));
      await room.adapter.stop();
    });

    it("shows where a command's extra access leads, and declines it when that changes before the room answers", async () => {
      const room = await linked();
      const out = path.join(room.workspace, "out");
      await symlink(room.elsewhere, out);
      await room.command(220, "touch out/x", room.workspace, [out]);
      expect(room.asked(220)?.request).toMatchObject({ kind: "command", command: "touch out/x", permissions: [`Write: ${room.elsewhere}`], reason: expect.stringContaining("Codex named out, which leads to") });
      const answers = await Promise.allSettled([room.adapter.resolveApproval(220, "accept"), room.adapter.resolveApproval(220, "accept")]);
      expect(answers.map((entry) => entry.status)).toEqual(["fulfilled", "rejected"]);
      expect(room.answer(220)).toEqual({ decision: "accept" });
      await room.command(221, "touch out/y", room.workspace, [out]);
      await rm(out);
      await symlink(room.home, out);
      await expect(room.adapter.resolveApproval(221, "accept")).resolves.toBe("decline");
      expect(room.answer(221)).toEqual({ decision: "decline" });
      await room.fake.flush();
      expect(room.events).toContainEqual({ type: "approval.resolved", requestId: 221, decision: "decline", reason: expect.stringContaining("no longer leads where it did") });
      await room.adapter.stop();
    });

    it("asks again to run an approved command outside the sandbox once its access leads elsewhere", async () => {
      const room = await linked();
      const out = path.join(room.workspace, "out");
      const request = (id: number, item: string, extra: Record<string, unknown> = {}) => ({ id, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: item, command: "touch out/x", cwd: room.workspace, additionalPermissions: { network: null, fileSystem: { read: null, write: [out], entries: null } }, ...extra } });
      const send = async (message: ReturnType<typeof request>) => { room.fake.send(message); await vi.waitFor(() => expect(room.asked(message.id) ?? room.answer(message.id)).toBeDefined()); };
      await symlink(room.elsewhere, out);
      for (const [id, item] of [[240, "cmd_a"], [241, "cmd_b"]] as const) {
        await send(request(id, item));
        await room.adapter.resolveApproval(id, "accept");
      }
      await send(request(242, "cmd_a", { approvalId: "retry-a" }));
      expect(room.answer(242)).toEqual({ decision: "accept" });
      const other = path.join(path.dirname(room.workspace), "other");
      await mkdir(other);
      await rm(out);
      await symlink(other, out);
      await send(request(243, "cmd_b", { approvalId: "retry-b" }));
      expect(room.answer(243)).toBeUndefined();
      expect(room.asked(243)?.request).toMatchObject({ permissions: [`Write: ${other}`] });
      await room.adapter.stop();
    });

    it("shows where a patch really lands, and declines one that lands in a credential store in every mode", async () => {
      const room = await linked({ permissionMode: "ask" });
      await symlink(room.elsewhere, path.join(room.workspace, "docs"));
      await symlink(path.join(room.home, ".ssh"), path.join(room.workspace, "keys"));
      const target = path.join(room.elsewhere, "notes.txt");
      await room.patch(230, path.join(room.workspace, "docs", "notes.txt"));
      expect(room.asked(230)).toMatchObject({ details: { paths: [target], summary: `Write file: ${target}` }, request: { files: [{ path: target, diff: "+x" }], reason: `Codex named docs/notes.txt, which leads to ${target} through a link.` } });
      // Whether the content can be shown goes by the name it lands under.
      expect(room.asked(230)).not.toHaveProperty("truncated");
      await mkdir(path.join(room.elsewhere, "x b"));
      await symlink(path.join(room.elsewhere, "x b"), path.join(room.workspace, "drafts"));
      await room.patch(229, path.join(room.workspace, "drafts", "notes.txt"));
      expect(room.asked(229)).toMatchObject({ truncated: true });
      for (const [id, mode] of [[231, "ask"], [232, "auto-edit"], [233, "sandboxed"]] as const) {
        await room.adapter.setPermissionMode(mode);
        await room.patch(id, path.join(room.workspace, "keys", "authorized_keys"));
        expect(room.asked(id)).toBeUndefined();
        expect(room.answer(id)).toEqual({ decision: "decline" });
      }
      await room.adapter.stop();
    });

    it("keeps the policy's reason beside where the path leads", async () => {
      const room = await linked({ permissionMode: "ask" });
      await symlink(path.join(room.workspace, ".git"), path.join(room.workspace, "vcs"));
      await room.patch(235, path.join(room.workspace, "vcs", "config"));
      expect(room.asked(235)).toMatchObject({ details: { policy: { decision: "ask", rule: "protected-write" } }, request: { files: [{ path: ".git/config" }] } });
      const reason = (room.asked(235)?.request as { reason?: string }).reason;
      expect(reason).toContain("Codex named vcs/config, which leads to .git/config through a link.");
      expect(reason).toContain("hooks and config here run code");
      await room.adapter.stop();
    });

    it("judges a command's relative paths by the folder it runs in", async () => {
      const room = await linked();
      await symlink(path.join(room.home, ".ssh"), path.join(room.workspace, "keys"));
      await room.command(240, "cat id_ed25519", path.join(room.home, ".ssh"));
      await room.command(241, "cat .ssh/id_ed25519", room.home);
      await room.command(242, "cat id_ed25519", path.join(room.workspace, "keys"));
      expect([240, 241, 242].map(room.answer)).toEqual([{ decision: "decline" }, { decision: "decline" }, { decision: "decline" }]);
      await room.command(243, "cat notes.txt", path.join(room.workspace, "src"));
      expect(room.asked(243)).toBeDefined();
      await room.adapter.stop();
    });

    it("says nothing of the link the host opened the workspace through", async () => {
      const paths = await profileFixture();
      const opened = path.join(path.dirname(paths.workspace), "opened");
      await symlink(paths.workspace, opened);
      const { adapter, fake } = await startProfiled({ ...paths, workspace: opened });
      const events = adapter.events()[Symbol.asyncIterator]();
      await events.next();
      fake.send({ id: 250, method: "item/permissions/requestApproval", params: { ...base, itemId: "p_1", cwd: opened, permissions: { network: null, fileSystem: { read: null, write: [path.join(opened, ".vscode")], entries: null } } } });
      const next = (await events.next()).value as Extract<AgentEvent, { type: "approval.requested" }>;
      expect(next.request).toMatchObject({ permissions: [`Write: ${path.join(opened, ".vscode")}`], reason: expect.stringContaining("Editor settings") });
      expect((next.request as { reason?: string }).reason).not.toContain("link");
      await adapter.stop();
    });
  });

  it("marks a patch the room can't be shown whole as cut, with why", async () => {
    const change = (file: string, extra: Record<string, unknown> = { diff: "+x" }) => ({ path: file, kind: { type: "add" }, ...extra });
    const approval = (changes: unknown[] | undefined) => {
      const state = createCodexNormalizationState("/work");
      if (changes) normalizeCodexMessage({ method: "item/started", params: { threadId: "t", turnId: "u", item: { type: "fileChange", id: "fc", changes } } }, state);
      return normalizeCodexMessage({ id: 1, method: "item/fileChange/requestApproval", params: { threadId: "t", turnId: "u", itemId: "fc" } }, state)[0];
    };
    expect(approval([change("/work/a.ts"), change("/work/say hello.md")])).not.toHaveProperty("truncated");
    expect(approval([change("/work/a.ts")])).not.toHaveProperty("request.reason");
    for (const [changes, why] of [
      [undefined, "didn't say which files"],
      [[], "didn't say which files"],
      [[change("/work/a.ts"), change("/work/b.ts", {})], "didn't send what it would change"],
      [[change('/work/x"')], "a quotation mark or a control character"],
      [[change("/work/a\nb.ts")], "a quotation mark or a control character"],
      [[change("/work/a.ts", { diff: "", kind: { type: "update", move_path: '/work/"b"' } })], "a quotation mark or a control character"],
      [[change("/work/x b/auth.ts")], 'has " b/" in it'],
    ] as const) expect(approval(changes as unknown[] | undefined)).toMatchObject({ type: "approval.requested", truncated: true, request: { reason: expect.stringContaining(why) } });
  });

  it.each([true, false])("says that network access includes the host's SSH agent, when there is one (%s)", async (agent) => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths, { environment: agent ? { SSH_AUTH_SOCK: "/tmp/agent" } : {} });
    const params = { threadId: "thr_p", turnId: "turn_1", startedAtMs: 0, environmentId: null, cwd: paths.workspace };
    const network = { network: { enabled: true }, fileSystem: null };
    fake.send({ id: 260, method: "item/permissions/requestApproval", params: { ...params, itemId: "p_1", reason: "To push", permissions: network } });
    fake.send({ id: 261, method: "item/commandExecution/requestApproval", params: { ...params, itemId: "cmd_1", command: "git push", additionalPermissions: network } });
    fake.send({ id: 262, method: "item/commandExecution/requestApproval", params: { ...params, itemId: "cmd_2", command: "git push" } });
    await vi.waitFor(() => expect(adapter["pendingApprovals"].size).toBe(3));
    await adapter.stop();
    const reasons = new Map((await drain(adapter)).flatMap((event) => event.type === "approval.requested" && event.request?.kind !== "plan" ? [[event.requestId, event.request?.reason]] : []));
    const said = agent ? expect.stringContaining("the keys in the host's SSH agent") : undefined;
    expect(reasons.get(260)).toEqual(agent ? expect.stringMatching(/^To push\nWith network access, .*SSH agent/) : "To push");
    expect(reasons.get(261)).toEqual(said);
    expect(reasons.get(262)).toBeUndefined();
  });

  it("doesn't mark a patch as cut for the workspace's own path", () => {
    const state = createCodexNormalizationState("/home/a b/work");
    normalizeCodexMessage({ method: "item/started", params: { threadId: "t", turnId: "u", item: { type: "fileChange", id: "fc", changes: [{ path: "/home/a b/work/x.ts", kind: { type: "add" }, diff: "+x" }] } } }, state);
    expect(normalizeCodexMessage({ id: 1, method: "item/fileChange/requestApproval", params: { threadId: "t", turnId: "u", itemId: "fc" } }, state)[0]).not.toHaveProperty("truncated");
  });

  it("marks an approval as cut when Codex doesn't say what input it would send, and one of a kind it doesn't know", () => {
    const approval = (method: string, params: Record<string, unknown>) => normalizeCodexMessage({ id: 1, method, params: { threadId: "t", turnId: "u", itemId: "i", ...params } }, createCodexNormalizationState("/work"))[0];
    const input = (command?: string) => approval("item/commandExecution/requestApproval", { kind: "writeStdin", ...(command ? { command } : {}), reason: "Outside the sandbox." });
    expect(input("write_stdin --session-id 12 'print(1)\n'")).not.toHaveProperty("truncated");
    for (const command of [undefined, "python", "write_stdin --session-id 12"]) {
      expect(input(command)).toMatchObject({ truncated: true, request: { title: "Send input to a running command", reason: "Outside the sandbox.\nCodex didn't say what input it would send, so this can't show it." } });
    }
    expect(approval("item/commandExecution/requestApproval", { command: "ls" })).not.toHaveProperty("truncated");
    expect(approval("item/permissions/requestApproval", { permissions: {} })).not.toHaveProperty("truncated");
    expect(approval("item/future/requestApproval", {})).toMatchObject({ approvalKind: "item/future/requestApproval", truncated: true });
  });

  it("screens a file-change approval by the patch's files", async () => {
    const paths = await profileFixture();
    const { adapter, fake } = await startProfiled(paths);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    fake.send({ method: "item/started", params: { threadId: "thr_p", turnId: "turn_1", item: { type: "fileChange", id: "fc_1", status: "inProgress", changes: [{ path: path.join(paths.workspace, ".vscode", "settings.json"), kind: { type: "update", move_path: null }, diff: "" }] } } });
    expect((await events.next()).value).toMatchObject({ type: "tool.started", itemId: "fc_1:0", summary: "Edit file: .vscode/settings.json" });
    fake.send({ id: 80, method: "item/fileChange/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "fc_1", startedAtMs: 0, reason: null, grantRoot: null } });
    expect((await events.next()).value).toMatchObject({
      type: "approval.requested",
      requestId: 80,
      details: { title: "Allow Codex to change files?", paths: [path.join(paths.workspace, ".vscode", "settings.json")], policy: { decision: "ask", rule: "protected-write" } },
    });
    await adapter.stop();
  });

  describe("approval modes", () => {
    /** The legacy sandbox: a Codex with no permission profiles. */
    const legacy: Handlers = { "permissionProfile/list": () => ({ error: { code: -32601, message: "Method not found" } }) };

    /** Starts a turn, answering what the adapter asks first (collaborationMode/list); returns turn/start's params. */
    async function startTurn(adapter: CodexAppServerAdapter, fake: ScriptedCodex, handlers: Handlers = {}, turnId = "turn_1"): Promise<Record<string, unknown>> {
      const sending = adapter.sendPrompt({ promptId: `prompt_${turnId}`, text: "Go" });
      for (;;) {
        const message = await fake.nextWrite();
        if (message.id === undefined || !message.method) continue;
        const handler = handlers[message.method];
        const reply = handler ? await handler((message.params ?? {}) as Record<string, unknown>) : message.method === "turn/start" ? { result: { turn: { id: turnId } } } : { result: {} };
        if (reply) fake.send({ id: message.id, ...reply });
        if (message.method !== "turn/start") continue;
        await sending;
        return (message.params ?? {}) as Record<string, unknown>;
      }
    }

    const patch = (fake: ScriptedCodex, itemId: string, files: Array<string | { path: string; move: string }>, turnId = "turn_1") => fake.send({
      method: "item/started",
      params: { threadId: "thr_p", turnId, item: { type: "fileChange", id: itemId, status: "inProgress", changes: files.map((file) => typeof file === "string" ? { path: file, kind: { type: "add" }, diff: "+x" } : { path: file.path, kind: { type: "update", move_path: file.move }, diff: "" }) } },
    });
    const askToPatch = (fake: ScriptedCodex, id: number, itemId: string, extra: Record<string, unknown> = {}, turnId = "turn_1") => fake.send({ id, method: "item/fileChange/requestApproval", params: { threadId: "thr_p", turnId, itemId, startedAtMs: 0, reason: null, grantRoot: null, ...extra } });
    const reply = (fake: ScriptedCodex, id: number) => fake.written().find((message) => message.id === id && !message.method);
    const asked = (events: AgentEvent[]) => events.flatMap((event) => event.type === "approval.requested" ? [event.requestId] : []);

    it("gives each mode its turn policy, never looser than the mode", () => {
      const workspaceSandbox = { type: "workspaceWrite" as const, writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
      const legacyContext = { profileActive: false, supportsPlanMode: false };
      expect(codexTurnPolicy("sandboxed", legacyContext)).toEqual({ approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: workspaceSandbox });
      expect(codexTurnPolicy("ask", legacyContext)).toEqual({ approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: workspaceSandbox });
      expect(codexTurnPolicy("auto-edit", legacyContext)).toEqual(codexTurnPolicy("ask", legacyContext));
      expect(codexTurnPolicy("plan", legacyContext)).toEqual({ approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } });
      // Under the profile its kernel read denies stay, even in plan.
      for (const mode of ["sandboxed", "ask", "auto-edit", "plan"] as const) {
        expect(codexTurnPolicy(mode, { ...legacyContext, profileActive: true })).toEqual({ approvalPolicy: mode === "sandboxed" ? "on-request" : "untrusted", approvalsReviewer: "user", permissions: "multicode-room" });
      }
      // A collaboration mode needs a model; an older Codex without one gets none.
      expect(codexTurnPolicy("plan", { ...legacyContext, supportsPlanMode: true, model: "gpt-test", effort: "high" }).collaborationMode).toEqual({ mode: "plan", settings: { model: "gpt-test", reasoning_effort: "high", developer_instructions: null } });
      expect(codexTurnPolicy("ask", { ...legacyContext, supportsPlanMode: true, model: "gpt-test" }).collaborationMode).toEqual({ mode: "default", settings: { model: "gpt-test", reasoning_effort: null, developer_instructions: null } });
      expect(codexTurnPolicy("plan", { ...legacyContext, supportsPlanMode: true })).not.toHaveProperty("collaborationMode");
    });

    it("refuses a thread Codex runs with full access, another approval policy or another reviewer", () => {
      expect(refusedThreadPolicy({ sandbox: { type: "workspaceWrite" }, approvalPolicy: "untrusted" }, "untrusted", false)).toBeUndefined();
      // An older Codex reports neither.
      expect(refusedThreadPolicy({}, "on-request", false)).toBeUndefined();
      expect(refusedThreadPolicy({ sandbox: { type: "dangerFullAccess" } }, "on-request", false)).toMatch(/sandbox dangerFullAccess.*start the room again/);
      expect(refusedThreadPolicy({ sandbox: { type: "externalSandbox", networkAccess: "enabled" } }, "on-request", false)).toMatch(/externalSandbox/);
      expect(refusedThreadPolicy({ approvalPolicy: "never" }, "untrusted", false)).toMatch(/approval policy "never" instead of "untrusted".*approval_policy/);
      expect(refusedThreadPolicy({ approvalPolicy: { granular: {} } }, "on-request", true)).toMatch(/approval policy/);
      // Under the profile the legacy sandbox field is only its translation.
      expect(refusedThreadPolicy({ sandbox: { type: "externalSandbox" }, approvalPolicy: "on-request" }, "on-request", true)).toBeUndefined();
      // Codex's auto-reviewer would decide what the room's reviewers should, with or without the profile.
      for (const profileApplied of [false, true]) {
        expect(refusedThreadPolicy({ approvalPolicy: "on-request", approvalsReviewer: "auto_review" }, "on-request", profileApplied)).toMatch(/reviewer "auto_review" instead of the room's reviewers.*approvals_reviewer/);
        expect(refusedThreadPolicy({ approvalPolicy: "untrusted", approvalsReviewer: "guardian_subagent" }, "untrusted", profileApplied)).toMatch(/reviewer "guardian_subagent"/);
        expect(refusedThreadPolicy({ approvalPolicy: "on-request", approvalsReviewer: "user" }, "on-request", profileApplied)).toBeUndefined();
        expect(refusedThreadPolicy({ approvalPolicy: "on-request", approvalsReviewer: null }, "on-request", profileApplied)).toBeUndefined();
      }
    });

    it("fails start closed on full access, an external sandbox, an overridden approval policy or another reviewer", async () => {
      for (const result of [{ sandbox: { type: "dangerFullAccess" } }, { sandbox: { type: "externalSandbox", networkAccess: "restricted" } }, { approvalPolicy: "never", sandbox: { type: "workspaceWrite" } }, { approvalPolicy: "untrusted", approvalsReviewer: "auto_review", sandbox: { type: "workspaceWrite" } }]) {
        const paths = await profileFixture();
        const fake = scriptedCodex();
        const adapter = new CodexAppServerAdapter({ spawnProcess: fake.spawn, policy: paths.policy, permissionMode: "ask", onDiagnostic: () => undefined });
        const started = adapter.start({ cwd: paths.workspace });
        started.catch(() => undefined);
        await answer(fake, { ...legacy, "thread/start": () => ({ result: { thread: { id: "thr_x" }, model: "gpt-test", ...result } }) });
        await expect(started).rejects.toThrow(/Codex's own configuration/);
        expect(adapter.configuration().policy).toBeUndefined();
        await adapter.stop();
      }
      // The same thread under the profile, with the profile's own approval policy, starts.
      const { adapter } = await startProfiled(await profileFixture(), { handlers: { "thread/start": () => ({ result: { thread: { id: "thr_p" }, model: "gpt-test", approvalPolicy: "on-request", activePermissionProfile: applied } }) } });
      expect(adapter.configuration().permissionMode).toBe("sandboxed");
      await adapter.stop();
    });

    it("starts the thread in its mode and reports the mode, its choices and its statement", async () => {
      const { adapter, fake } = await startProfiled(await profileFixture(), { handlers: legacy, permissionMode: "plan" });
      expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "read-only" });
      expect(adapter.configuration()).toMatchObject({ permissionMode: "plan", permissionModes: ["sandboxed", "ask", "auto-edit", "plan"], policy: agentPolicySummary("codex", "plan", "partial", [], "unsandboxed", "unsupported") });
      await adapter.setPermissionMode("auto-edit");
      expect(adapter.configuration()).toMatchObject({ permissionMode: "auto-edit", policy: { withoutApproval: expect.arrayContaining(["File edits inside the workspace (not protected paths)"]) } });
      await expect(adapter.setPermissionMode("bypass" as AgentPermissionMode)).rejects.toThrow("Mode must be ask, auto-edit, or plan");
      await adapter.stop();
    });

    it("sends a changed mode's policy with the next turn, and nothing when it is unchanged", async () => {
      const { adapter, fake } = await startProfiled(await profileFixture(), { handlers: { ...legacy, "thread/start": () => ({ result: { thread: { id: "thr_p" }, model: "gpt-thread", approvalPolicy: "on-request", sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } } }) } });
      const first = await startTurn(adapter, fake, {}, "turn_1");
      for (const key of ["approvalPolicy", "sandboxPolicy", "permissions", "collaborationMode"]) expect(first).not.toHaveProperty(key);
      fake.send({ method: "turn/completed", params: { threadId: "thr_p", turn: { id: "turn_1", status: "completed" } } });
      await fake.flush();

      await adapter.setPermissionMode("plan");
      const plan = await startTurn(adapter, fake, { "collaborationMode/list": () => ({ result: { data: [{ name: "Plan", mode: "plan" }, { name: "Default", mode: "default" }] } }) }, "turn_2");
      // The thread's model stands in for the room's, which named none.
      expect(plan).toMatchObject({
        approvalPolicy: "untrusted",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        collaborationMode: { mode: "plan", settings: { model: "gpt-thread", developer_instructions: null } },
      });
      fake.send({ method: "turn/completed", params: { threadId: "thr_p", turn: { id: "turn_2", status: "completed" } } });
      await fake.flush();

      await adapter.setPermissionMode("ask");
      const ask = await startTurn(adapter, fake, {}, "turn_3");
      // Back to the workspace sandbox, out of plan's collaboration mode; Codex is asked about plan only once.
      expect(ask).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false }, collaborationMode: { mode: "default" } });
      expect(sent(fake, "collaborationMode/list")).toHaveLength(1);
      fake.send({ method: "turn/completed", params: { threadId: "thr_p", turn: { id: "turn_3", status: "completed" } } });
      await fake.flush();
      const again = await startTurn(adapter, fake, {}, "turn_4");
      for (const key of ["approvalPolicy", "sandboxPolicy", "collaborationMode"]) expect(again).not.toHaveProperty(key);
      await adapter.stop();
    });

    it("never takes network access or write folders from the host's Codex settings without the profile", async () => {
      const wide = (sandbox: Record<string, unknown>) => ({ ...legacy, "thread/start": () => ({ result: { thread: { id: "thr_p" }, model: "gpt-thread", approvalPolicy: "on-request", sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false, ...sandbox } } }) });
      for (const sandbox of [{ networkAccess: true }, { writableRoots: ["/extra"] }]) {
        const { adapter, fake } = await startProfiled(await profileFixture(), { handlers: wide(sandbox) });
        // Asked for by name: Codex reads what a thread leaves out from the host's config.toml.
        expect(sent(fake, "thread/start")[0]?.params?.config).toMatchObject({ sandbox_workspace_write: { network_access: false, writable_roots: [] } });
        // A Codex that did not take it gets the room's sandbox with the first turn, as the policy statement has it.
        expect(await startTurn(adapter, fake, {}, "turn_1")).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false } });
        await adapter.stop();
      }
      const { adapter, fake } = await startProfiled(await profileFixture());
      expect(sent(fake, "thread/start")[0]?.params?.config).not.toHaveProperty("sandbox_workspace_write");
      await adapter.stop();
    });

    it("leaves out the collaboration mode on a Codex without one", async () => {
      const { adapter, fake } = await startProfiled(await profileFixture(), { permissionMode: "plan" });
      const params = await startTurn(adapter, fake, { "collaborationMode/list": () => ({ error: { code: -32601, message: "Method not found" } }) });
      expect(params).not.toHaveProperty("collaborationMode");
      await adapter.stop();
    });

    it("auto-edit accepts an in-workspace patch itself and puts anything else to the room", async () => {
      const paths = await profileFixture();
      await symlink(paths.home, path.join(paths.workspace, "outside-link"));
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit" });
      const inside = path.join(paths.workspace, "src", "new.ts");
      patch(fake, "fc_in", [inside, { path: path.join(paths.workspace, "a.ts"), move: path.join(paths.workspace, "b.ts") }]);
      askToPatch(fake, 100, "fc_in");
      await vi.waitFor(() => expect(reply(fake, 100)).toEqual({ id: 100, result: { decision: "accept" } }));

      patch(fake, "fc_out", [path.join(paths.home, "notes.txt")]);
      askToPatch(fake, 101, "fc_out");
      patch(fake, "fc_link", [path.join(paths.workspace, "outside-link", "notes.txt")]);
      askToPatch(fake, 102, "fc_link");
      patch(fake, "fc_git", [path.join(paths.workspace, ".git", "hooks", "pre-commit")]);
      askToPatch(fake, 103, "fc_git");
      patch(fake, "fc_vscode", [path.join(paths.workspace, ".vscode", "tasks.json")]);
      askToPatch(fake, 104, "fc_vscode");
      patch(fake, "fc_root", [inside]);
      askToPatch(fake, 105, "fc_root", { grantRoot: paths.workspace });
      askToPatch(fake, 106, "fc_unknown");
      patch(fake, "fc_move", [{ path: path.join(paths.workspace, "c.ts"), move: path.join(paths.home, "c.ts") }]);
      askToPatch(fake, 107, "fc_move");
      // patchUpdated replaces the files the approval is judged by.
      patch(fake, "fc_updated", [inside]);
      fake.send({ method: "item/fileChange/patchUpdated", params: { threadId: "thr_p", turnId: "turn_1", itemId: "fc_updated", changes: [{ path: inside, kind: { type: "add" }, diff: "" }, { path: path.join(paths.home, "late.txt"), kind: { type: "add" }, diff: "" }] } });
      askToPatch(fake, 108, "fc_updated");
      await fake.flush();
      await vi.waitFor(() => expect([...adapter["pendingApprovals"].keys()].sort()).toEqual([101, 102, 103, 104, 105, 106, 107, 108]));
      await adapter.stop();
      const events = await drain(adapter);
      expect(asked(events).sort()).toEqual([101, 102, 103, 104, 105, 106, 107, 108]);
      for (const id of [101, 102, 103, 104, 105, 106, 107, 108]) expect(reply(fake, id)).toBeUndefined();
    });

    it("auto-edit declines a patch whose folder became a link elsewhere once it was judged", async () => {
      const paths = await profileFixture();
      const folder = path.join(paths.workspace, "out");
      await mkdir(folder);
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit" });
      const policy = adapter["policy"]!;
      const evaluate = policy.evaluate.bind(policy);
      vi.spyOn(policy, "evaluate").mockImplementation(async (access) => {
        const verdict = await evaluate(access);
        await rm(folder, { recursive: true });
        await symlink(paths.home, folder, "junction");
        return verdict;
      });
      patch(fake, "fc_1", [path.join(folder, "a.ts")]);
      askToPatch(fake, 175, "fc_1");
      await vi.waitFor(() => expect(reply(fake, 175)).toEqual({ id: 175, result: { decision: "decline" } }));
      await adapter.stop();
      expect(await drain(adapter)).toContainEqual(expect.objectContaining({ type: "agent.status", text: expect.stringContaining("no longer leads where it did") }));
    });

    it("auto-edit puts to the room a patch to a protected path spelled as a case-insensitive volume would read it", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit", platform: "darwin" });
      // U+017F (long s) is s on APFS, so each of these writes the protected path.
      const files = [".vſcode/tasks.json", ".huſky/pre-commit", ".mcp.jſon", ".agentſ/skills/x/SKILL.md", ".github/workflowſ/ci.yml"];
      const ids = files.map((file, index) => {
        patch(fake, `fc_long_s_${index}`, [path.join(paths.workspace, file)]);
        askToPatch(fake, 160 + index, `fc_long_s_${index}`);
        return 160 + index;
      });
      patch(fake, "fc_plain", [path.join(paths.workspace, "src", "new.ts")]);
      askToPatch(fake, 170, "fc_plain");
      await vi.waitFor(() => expect(reply(fake, 170)).toEqual({ id: 170, result: { decision: "accept" } }));
      await vi.waitFor(() => expect([...adapter["pendingApprovals"].keys()].sort()).toEqual(ids));
      await adapter.stop();
      expect(asked(await drain(adapter)).sort()).toEqual(ids);
      for (const id of ids) expect(reply(fake, id)).toBeUndefined();
    });

    it("treats a repository without a .git that was there at launch as git's own data in every approval screen", async () => {
      const paths = await profileFixture();
      const bare = path.join(paths.workspace, "vendor", "bare");
      await bareRepository(bare);
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit" });
      // A patch to its config would have VS Code run an fsmonitor program, so auto-edit puts it to the room.
      patch(fake, "fc_bare_config", [path.join(bare, "config")]);
      askToPatch(fake, 180, "fc_bare_config");
      patch(fake, "fc_bare_hook", [path.join(bare, "hooks", "pre-commit")]);
      askToPatch(fake, 181, "fc_bare_hook");
      patch(fake, "fc_beside", [path.join(paths.workspace, "vendor", "notes.txt")]);
      askToPatch(fake, 182, "fc_beside");
      await vi.waitFor(() => expect(reply(fake, 182)).toEqual({ id: 182, result: { decision: "accept" } }));
      // A permission request for its hooks and a command that writes its config carry the same warning as .git.
      fake.send({ id: 183, method: "item/permissions/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "p_bare", environmentId: null, startedAtMs: 0, cwd: paths.workspace, reason: null, permissions: { network: null, fileSystem: { read: null, write: [path.join(bare, "hooks")] } } } });
      fake.send({ id: 184, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_bare", startedAtMs: 0, environmentId: null, command: "echo x > vendor/bare/config", cwd: paths.workspace } });
      await vi.waitFor(() => expect([...adapter["pendingApprovals"].keys()].sort()).toEqual([180, 181, 183, 184]));
      await adapter.stop();
      const requested = (await drain(adapter)).flatMap((event) => event.type === "approval.requested" ? [event] : []).sort((left, right) => Number(left.requestId) - Number(right.requestId));
      const why = expect.stringContaining("Git's own data");
      expect(requested.map((event) => [event.requestId, (event.details as { policy?: unknown }).policy])).toEqual([
        [180, expect.objectContaining({ decision: "ask", rule: "protected-write", why })],
        [181, expect.objectContaining({ decision: "ask", rule: "protected-write", why })],
        [183, expect.objectContaining({ decision: "ask", rule: "protected-write", why })],
        [184, expect.objectContaining({ decision: "ask", rule: "protected-command", why })],
      ]);
      for (const id of [180, 181, 183, 184]) expect(reply(fake, id)).toBeUndefined();
    });

    it("auto-edit puts to the room a patch whose files together make a git repository", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit" });
      patch(fake, "fc_repository", ["HEAD", "config", "objects/a", "refs/b"].map((name) => path.join(paths.workspace, "assets", name)));
      askToPatch(fake, 190, "fc_repository");
      await vi.waitFor(() => expect(adapter["pendingApprovals"].has(190)).toBe(true));
      await adapter.stop();
    });

    it("switches between ask and auto-edit for the next approval in the same turn", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "ask" });
      const inside = path.join(paths.workspace, "one.ts");
      patch(fake, "fc_1", [inside]);
      askToPatch(fake, 110, "fc_1");
      await vi.waitFor(() => expect(adapter["pendingApprovals"].has(110)).toBe(true));
      await adapter.setPermissionMode("auto-edit");
      patch(fake, "fc_2", [inside]);
      askToPatch(fake, 111, "fc_2");
      await vi.waitFor(() => expect(reply(fake, 111)).toEqual({ id: 111, result: { decision: "accept" } }));
      await adapter.setPermissionMode("ask");
      patch(fake, "fc_3", [inside]);
      askToPatch(fake, 112, "fc_3");
      await vi.waitFor(() => expect(adapter["pendingApprovals"].has(112)).toBe(true));
      await adapter.stop();
    });

    it("plan declines patches, permission requests and, under the profile, commands, telling the room once a turn", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "plan" });
      patch(fake, "fc_1", [path.join(paths.workspace, "a.ts")]);
      askToPatch(fake, 120, "fc_1");
      fake.send({ id: 121, method: "item/permissions/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "p_1", environmentId: null, startedAtMs: 0, cwd: paths.workspace, reason: null, permissions: { network: null, fileSystem: { read: null, write: [path.join(paths.workspace, "out")] } } } });
      fake.send({ id: 122, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_1", startedAtMs: 0, environmentId: null, command: "touch x", cwd: paths.workspace } });
      fake.send({ id: 123, method: "item/fileChange/requestApproval", params: { threadId: "thr_p", turnId: "turn_2", itemId: "fc_9", startedAtMs: 0, reason: null, grantRoot: null } });
      // An approval kind a newer Codex adds is declined too, not put to the room.
      fake.send({ id: 124, method: "item/futureTool/requestApproval", params: { threadId: "thr_p", turnId: "turn_2", itemId: "ft_1" } });
      await fake.flush();
      expect([120, 121, 122, 123, 124].map((id) => reply(fake, id)?.result)).toEqual([{ decision: "decline" }, { permissions: {} }, { decision: "decline" }, { decision: "decline" }, { decision: "decline" }]);
      await adapter.stop();
      const events = await drain(adapter);
      expect(asked(events)).toEqual([]);
      const notices = events.filter((event) => event.type === "agent.status" && event.kind === "plan-mode");
      expect(notices).toEqual([
        { type: "agent.status", threadId: "thr_p", kind: "plan-mode", text: "Plan mode is read-only; Codex was not allowed to change files or run commands", turnId: "turn_1", tone: "warning" },
        { type: "agent.status", threadId: "thr_p", kind: "plan-mode", text: "Plan mode is read-only; Codex was not allowed to change files or run commands", turnId: "turn_2", tone: "warning" },
      ]);
    });

    it("plan declines commands even on a read-only turn, since Codex runs approved commands outside its sandbox", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { handlers: legacy, permissionMode: "plan" });
      const params = await startTurn(adapter, fake, {}, "turn_1");
      expect(sent(fake, "thread/start")[0]?.params).toMatchObject({ sandbox: "read-only" });
      expect(params).not.toHaveProperty("sandboxPolicy");
      fake.send({ id: 130, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_1", startedAtMs: 0, environmentId: null, command: "npm test", cwd: paths.workspace } });
      await fake.flush();
      expect(reply(fake, 130)?.result).toEqual({ decision: "decline" });
      await adapter.stop();
      expect(asked(await drain(adapter))).toEqual([]);
    });

    it("declines a command after a mid-turn switch to plan, and says when Codex's own policy lags", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { handlers: legacy });
      await startTurn(adapter, fake, {}, "turn_1");
      await adapter.setPermissionMode("plan");
      fake.send({ id: 140, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_1", startedAtMs: 0, environmentId: null, command: "curl example.com", cwd: paths.workspace } });
      await fake.flush();
      expect(reply(fake, 140)?.result).toEqual({ decision: "decline" });
      await adapter.stop();
      const events = await drain(adapter);
      expect(events).toContainEqual({ type: "agent.status", threadId: "thr_p", kind: "mode", text: "Codex keeps working in its sandbox without asking until this turn ends; plan mode applies from its next turn", turnId: "turn_1", tone: "warning" });
      expect(asked(events)).toEqual([]);
    });

    it("declines what the room was already asked when the host switches to plan", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "ask" });
      await startTurn(adapter, fake, {}, "turn_1");
      fake.send({ id: 145, method: "item/commandExecution/requestApproval", params: { threadId: "thr_p", turnId: "turn_1", itemId: "cmd_1", startedAtMs: 0, environmentId: null, command: "touch x", cwd: paths.workspace } });
      await vi.waitFor(() => expect(adapter["pendingApprovals"].has(145)).toBe(true));
      await adapter.setPermissionMode("plan");
      await vi.waitFor(() => expect(reply(fake, 145)?.result).toEqual({ decision: "decline" }));
      // Approving it afterwards can't run the command.
      await expect(adapter.resolveApproval(145, "accept")).rejects.toThrow("no longer pending");
      await adapter.stop();
      const events = await drain(adapter);
      expect(events).toContainEqual({ type: "approval.resolved", requestId: 145, decision: "decline", reason: "Plan mode is read-only; Codex was not allowed to change files or run commands" });
      expect(events.filter((event) => event.type === "agent.status" && event.kind === "plan-mode")).toHaveLength(1);
    });

    it("drops an auto-edit approval withdrawn while its files were checked", async () => {
      const paths = await profileFixture();
      const { adapter, fake } = await startProfiled(paths, { permissionMode: "auto-edit" });
      patch(fake, "fc_1", [path.join(paths.home, "x.txt")]);
      askToPatch(fake, 150, "fc_1");
      fake.send({ method: "serverRequest/resolved", params: { threadId: "thr_p", requestId: 150 } });
      await fake.flush();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(adapter["pendingApprovals"].has(150)).toBe(false);
      await adapter.stop();
      expect(asked(await drain(adapter))).toEqual([]);
    });
  });

  it("reports the sandbox without starting a thread", async () => {
    const paths = await profileFixture();
    const fake = scriptedCodex();
    let clockReads = 0;
    const now = () => { clockReads += 1; return Date.now(); };
    const checked = CodexAppServerAdapter.checkSandbox({ spawnProcess: fake.spawn, policy: { ...paths.policy, platform: "linux" }, onDiagnostic: () => undefined, workspaceScanLimits: { now } }, paths.workspace);
    for (let index = 0; index < 6; index += 1) {
      const message = await fake.nextWrite();
      if (message.id === undefined) { index -= 1; continue; }
      const reply = await defaultHandlers[message.method ?? ""]?.((message.params ?? {}) as Record<string, unknown>);
      if (reply) fake.send({ id: message.id, ...reply });
    }
    await expect(checked).resolves.toEqual({ enforcement: "full", warnings: [] });
    expect(fake.written().map((message) => message.method)).toEqual(["initialize", "initialized", "permissionProfile/list", "command/exec", "command/exec", "command/exec", "command/exec"]);
    expect(fake.killed).toEqual(["SIGTERM"]);
    // Only the walk that builds the profile (four clock reads in this workspace of one folder and one entry): with no thread, stop() has nothing to look for.
    expect(clockReads).toBe(4);
  });

  it("reports the sandbox unverified on Windows, where the self-test cannot run", async () => {
    const paths = await profileFixture();
    const fake = scriptedCodex();
    const checked = CodexAppServerAdapter.checkSandbox({ spawnProcess: fake.spawn, policy: { ...paths.policy, platform: "win32" }, onDiagnostic: () => undefined }, paths.workspace);
    for (let index = 0; index < 2; index += 1) {
      const message = await fake.nextWrite();
      if (message.id === undefined) { index -= 1; continue; }
      const reply = await defaultHandlers[message.method ?? ""]?.((message.params ?? {}) as Record<string, unknown>);
      if (reply) fake.send({ id: message.id, ...reply });
    }
    await expect(checked).resolves.toMatchObject({ enforcement: "partial", cause: "unverified" });
    expect(fake.written().map((message) => message.method)).toEqual(["initialize", "initialized", "permissionProfile/list"]);
  });
});

describe("Codex tool items", () => {
  const base = { threadId: "thr_1", turnId: "turn_1" };
  const item = (method: "item/started" | "item/completed", value: Record<string, unknown>) => ({ method, params: { ...base, item: value } });
  const change = (file: string, kind: Record<string, unknown>) => ({ path: file, kind, diff: "@@ -1 +1 @@" });
  const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);

  it("shows each file of a patch as a step, with add, delete and move kinds parsed", () => {
    const state = createCodexNormalizationState("/work");
    const changes = [
      change("/work/src/new.ts", { type: "add" }),
      change("/work/src/old.ts", { type: "delete" }),
      change("/work/src/a.ts", { type: "update", move_path: "/work/src/b.ts" }),
      change("/elsewhere/c.ts", { type: "update", move_path: null }),
    ];
    const started = normalizeCodexMessage(item("item/started", { type: "fileChange", id: "fc", status: "inProgress", changes }), state);
    expect(started).toEqual([
      { type: "tool.started", ...base, itemId: "fc:0", toolName: "apply_patch", displayName: "Write file", summary: "Write file: src/new.ts", preview: { path: "/work/src/new.ts", kind: "add" } },
      { type: "tool.started", ...base, itemId: "fc:1", toolName: "apply_patch", displayName: "Delete file", summary: "Delete file: src/old.ts", preview: { path: "/work/src/old.ts", kind: "delete" } },
      { type: "tool.started", ...base, itemId: "fc:2", toolName: "apply_patch", displayName: "Edit file", summary: "Edit file: src/a.ts → src/b.ts", preview: { path: "/work/src/a.ts", kind: "update", movePath: "/work/src/b.ts" } },
      { type: "tool.started", ...base, itemId: "fc:3", toolName: "apply_patch", displayName: "Edit file", summary: "Edit file: /elsewhere/c.ts", preview: { path: "/elsewhere/c.ts", kind: "update" } },
    ]);
    expect(JSON.stringify(started)).not.toContain("@@");
    const completed = normalizeCodexMessage(item("item/completed", { type: "fileChange", id: "fc", status: "completed", changes }), state);
    expect(completed.map((event) => [event.type, (event as { itemId: string }).itemId, (event as { status?: string }).status])).toEqual([
      ["tool.completed", "fc:0", "completed"], ["tool.completed", "fc:1", "completed"], ["tool.completed", "fc:2", "completed"], ["tool.completed", "fc:3", "completed"],
    ]);
  });

  it("starts a step for a file patchUpdated adds after item/started", () => {
    const state = createCodexNormalizationState();
    normalizeCodexMessage(item("item/started", { type: "fileChange", id: "fc", status: "inProgress", changes: [change("a.ts", { type: "update", move_path: null })] }), state);
    const updated = normalizeCodexMessage({ method: "item/fileChange/patchUpdated", params: { ...base, itemId: "fc", changes: [change("a.ts", { type: "update", move_path: null }), change("b.ts", { type: "add" })] } }, state);
    expect(updated).toEqual([{ type: "tool.started", ...base, itemId: "fc:1", toolName: "apply_patch", displayName: "Write file", summary: "Write file: b.ts", preview: { path: "b.ts", kind: "add" } }]);
    expect(state.fileChanges.get("fc")?.map((entry) => entry.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("shows a patch of more than 10 files as one step", () => {
    const state = createCodexNormalizationState();
    const changes = Array.from({ length: 12 }, (_, index) => change(`f${index}.ts`, { type: "update", move_path: null }));
    expect(normalizeCodexMessage(item("item/started", { type: "fileChange", id: "big", status: "inProgress", changes }), state)).toEqual([
      { type: "tool.started", ...base, itemId: "big:all", toolName: "apply_patch", displayName: "Edit files", summary: "Edit 12 files: f0.ts, f1.ts, f2.ts…", preview: { files: 12 } },
    ]);
    expect(normalizeCodexMessage(item("item/completed", { type: "fileChange", id: "big", status: "completed", changes }), state)).toEqual([
      { type: "tool.completed", ...base, itemId: "big:all", toolName: "apply_patch", displayName: "Edit files", status: "completed" },
    ]);
  });

  it("fails the steps of a declined patch, and starts the steps of one completed without started", () => {
    const declined = normalizeCodexMessage(item("item/completed", { type: "fileChange", id: "fc", status: "declined", changes: [change("a.ts", { type: "add" })] }), createCodexNormalizationState());
    expect(declined).toEqual([
      { type: "tool.started", ...base, itemId: "fc:0", toolName: "apply_patch", displayName: "Write file", summary: "Write file: a.ts", preview: { path: "a.ts", kind: "add" } },
      { type: "tool.completed", ...base, itemId: "fc:0", toolName: "apply_patch", displayName: "Write file", status: "failed", output: "Declined" },
    ]);
    const failed = normalizeCodexMessage(item("item/completed", { type: "fileChange", id: "fc", status: "failed", changes: [change("a.ts", { type: "add" })] }), createCodexNormalizationState());
    expect(ofType(failed, "tool.completed")).toMatchObject([{ status: "failed" }]);
    expect(ofType(failed, "tool.completed")[0]).not.toHaveProperty("output");
  });

  it("gives a file-change approval the patch's title, summary and paths, and leaves an unknown item's alone", () => {
    const state = createCodexNormalizationState("/work");
    const changes = [...Array.from({ length: 5 }, (_, index) => change(`/work/f${index}.ts`, { type: "add" })), change("/work/a.ts", { type: "update", move_path: "/work/b.ts" })];
    normalizeCodexMessage(item("item/started", { type: "fileChange", id: "fc", status: "inProgress", changes }), state);
    const params = { ...base, itemId: "fc", startedAtMs: 1, reason: "needs write", grantRoot: null };
    expect(normalizeCodexMessage({ id: 7, method: "item/fileChange/requestApproval", params }, state)).toEqual([{
      type: "approval.requested",
      requestId: 7,
      approvalKind: "item/fileChange/requestApproval",
      details: {
        ...params,
        title: "Allow Codex to change files?",
        summary: "Write file: f0.ts; Write file: f1.ts; Write file: f2.ts; Write file: f3.ts; Write file: f4.ts; …",
        paths: ["/work/f0.ts", "/work/f1.ts", "/work/f2.ts", "/work/f3.ts", "/work/f4.ts", "/work/a.ts", "/work/b.ts"],
      },
      request: {
        kind: "file-change", title: "Allow Codex to change files?", reason: "needs write",
        files: [
          ...Array.from({ length: 5 }, (_, index) => ({ path: `f${index}.ts`, change: "patch", operation: "add", diff: "@@ -1 +1 @@" })),
          { path: "a.ts", change: "patch", operation: "update", diff: "@@ -1 +1 @@", movePath: "b.ts" },
        ],
      },
    }]);
    const unknown = { ...params, itemId: "other" };
    expect(normalizeCodexMessage({ id: 8, method: "item/fileChange/requestApproval", params: unknown }, state)).toEqual([{
      type: "approval.requested", requestId: 8, approvalKind: "item/fileChange/requestApproval", details: unknown,
      request: { kind: "file-change", title: "Codex wants to change files", files: [], reason: "needs write\nCodex didn't say which files it would change, so this can't show what allowing it does." },
      truncated: true,
    }]);
  });

  it("shows MCP tool calls with their result, error and progress", () => {
    const call = { type: "mcpToolCall", id: "m1", server: "github", tool: "search_issues", status: "inProgress", arguments: { query: "bug" }, result: null, error: null, durationMs: null };
    expect(normalizeCodexMessage(item("item/started", call))).toEqual([{ type: "tool.started", ...base, itemId: "m1", toolName: "mcp__github__search_issues", displayName: "github · search_issues", summary: 'github · search_issues: {"query":"bug"}', preview: { query: "bug" } }]);
    expect(normalizeCodexMessage({ method: "item/mcpToolCall/progress", params: { ...base, itemId: "m1", message: "Fetching page 2" } })).toEqual([{ type: "tool.output", ...base, itemId: "m1", text: "Fetching page 2\n" }]);
    const result = { content: [{ type: "text", text: "Issue 1" }, { type: "image", data: "x" }, { type: "text", text: "Issue 2" }], structuredContent: null, _meta: null };
    expect(normalizeCodexMessage(item("item/completed", { ...call, status: "completed", result, durationMs: 42 }))).toEqual([{ type: "tool.completed", ...base, itemId: "m1", toolName: "mcp__github__search_issues", displayName: "github · search_issues", status: "completed", durationMs: 42, output: "Issue 1\nIssue 2" }]);
    expect(normalizeCodexMessage(item("item/completed", { ...call, status: "completed", error: { message: "rate limited" } }))).toMatchObject([{ type: "tool.completed", status: "failed", output: "rate limited" }]);
    const long = normalizeCodexMessage(item("item/started", { ...call, arguments: { text: "x".repeat(500) } }));
    expect(ofType(long, "tool.started")[0]!.summary.length).toBeLessThan(260);
  });

  it("shows dynamic tool calls by namespace", () => {
    const call = { type: "dynamicToolCall", id: "d1", namespace: null, tool: "lookup", arguments: {}, status: "inProgress", contentItems: null, success: null, durationMs: null };
    expect(normalizeCodexMessage(item("item/started", call))).toMatchObject([{ type: "tool.started", toolName: "lookup", displayName: "tool · lookup", summary: "tool · lookup" }]);
    expect(normalizeCodexMessage(item("item/completed", { ...call, namespace: "docs", status: "completed", success: false, contentItems: [{ type: "inputText", text: "not found" }] }))).toMatchObject([{ type: "tool.completed", toolName: "docs__lookup", displayName: "docs · lookup", status: "failed", output: "not found" }]);
  });

  it.each([
    ["a query", { query: "vitest mocks", action: { type: "search", query: "vitest mocks", queries: null } }, "Web search: vitest mocks"],
    ["queries only", { query: "", action: { type: "search", query: null, queries: ["", "node streams"] } }, "Web search: node streams"],
    ["an opened page", { query: "", action: { type: "openPage", url: "https://example.com/docs" } }, "Web search: https://example.com/docs"],
    ["nothing yet", { query: "", action: null }, "Web search"],
  ])("shows a web search with %s", (_name, fields, summary) => {
    const search = { type: "webSearch", id: "w1", results: null, ...fields };
    expect(normalizeCodexMessage(item("item/started", search))).toEqual([{ type: "tool.started", ...base, itemId: "w1", toolName: "web_search", displayName: "Web search", summary }]);
    expect(normalizeCodexMessage(item("item/completed", search))).toMatchObject([{ type: "tool.completed", itemId: "w1", status: "completed" }]);
  });

  it("shows an image view with a workspace-relative path", () => {
    const state = createCodexNormalizationState("/work");
    expect(normalizeCodexMessage(item("item/started", { type: "imageView", id: "i1", path: "/work/shots/a.png" }), state)).toMatchObject([{ type: "tool.started", toolName: "view_image", displayName: "View image", summary: "View image: shots/a.png" }]);
  });

  it("streams a plan item as an agent message", () => {
    expect(normalizeCodexMessage({ method: "item/plan/delta", params: { ...base, itemId: "p1", delta: "1. Read" } })).toEqual([{ type: "agent.message.delta", ...base, itemId: "p1", text: "1. Read" }]);
    expect(normalizeCodexMessage(item("item/started", { type: "plan", id: "p1", text: "" }))).toEqual([]);
    expect(normalizeCodexMessage(item("item/completed", { type: "plan", id: "p1", text: "1. Read\n2. Fix" }))).toEqual([{ type: "agent.message.completed", ...base, itemId: "p1", text: "1. Read\n2. Fix" }]);
  });

  it("produces nothing for unmapped and unknown items", () => {
    for (const type of ["subAgentActivity", "collabAgentToolCall", "hookPrompt", "userMessage", "imageGeneration", "sleep", "futureThing"]) {
      expect(normalizeCodexMessage(item("item/started", { type, id: "x" }))).toEqual([]);
      expect(normalizeCodexMessage(item("item/completed", { type, id: "x" }))).toEqual([]);
    }
  });

  it("forgets the oldest patches beyond 64, and every patch when the turn completes", () => {
    const state = createCodexNormalizationState();
    for (let index = 0; index < 70; index += 1) normalizeCodexMessage(item("item/started", { type: "fileChange", id: `fc${index}`, status: "inProgress", changes: [change("a.ts", { type: "add" })] }), state);
    expect(state.fileChanges.size).toBe(64);
    expect(state.startedFileSteps.size).toBe(64);
    expect(state.fileChanges.has("fc0")).toBe(false);
    expect(state.fileChanges.has("fc69")).toBe(true);
    normalizeCodexMessage({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } } }, state);
    expect(state.fileChanges.size).toBe(0);
    expect(state.startedFileSteps.size).toBe(0);
  });

  it("gives a file-change approval the diff as patchUpdated last had it", () => {
    const state = createCodexNormalizationState("/work");
    normalizeCodexMessage(item("item/started", { type: "fileChange", id: "fc", status: "inProgress", changes: [{ path: "/work/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+first" }] }), state);
    normalizeCodexMessage({ method: "item/fileChange/patchUpdated", params: { ...base, itemId: "fc", changes: [
      { path: "/work/a.ts", kind: { type: "update", move_path: "/work/b.ts" }, diff: "@@ -1 +1 @@\n-old\n+second" },
      { path: "/work/gone.ts", kind: { type: "delete" }, diff: "-bye" },
    ] } }, state);
    const [event] = normalizeCodexMessage({ id: 9, method: "item/fileChange/requestApproval", params: { ...base, itemId: "fc", startedAtMs: 0, reason: null, grantRoot: "/work/out" } }, state);
    expect(event).toMatchObject({ request: {
      kind: "file-change", title: "Allow Codex to change files?", reason: "Also asks to allow writes under /work/out",
      files: [
        { path: "a.ts", change: "patch", operation: "update", diff: "@@ -1 +1 @@\n-old\n+second", movePath: "b.ts" },
        { path: "gone.ts", change: "patch", operation: "delete", diff: "-bye" },
      ],
    } });
    // The steps never carry the diff.
    expect(JSON.stringify(normalizeCodexMessage(item("item/completed", { type: "fileChange", id: "fc", status: "completed", changes: [] }), state))).not.toContain("second");
  });

  it("types command, stdin, network and permission approvals", () => {
    const cache = new Map();
    expect(codexApprovalRequest("item/commandExecution/requestApproval", { command: ["bash", "-lc", "rm -rf x; ls"], cwd: "/w", reason: "Clean" }, cache)).toEqual({ kind: "command", title: "Allow Codex to run a command?", command: "bash -lc 'rm -rf x; ls'", cwd: "/w", reason: "Clean" });
    expect(codexApprovalRequest("item/commandExecution/requestApproval", { kind: "writeStdin", command: "python" }, cache)).toMatchObject({ kind: "command", title: "Send input to a running command", command: "python" });
    expect(codexApprovalRequest("item/commandExecution/requestApproval", { command: "curl x", networkApprovalContext: { host: "x.dev", protocol: "https" } }, cache)).toMatchObject({ kind: "network", title: "Allow Codex to reach x.dev?", command: "curl x" });
    expect(codexApprovalRequest("item/permissions/requestApproval", { cwd: "/w", reason: null, permissions: {
      network: { enabled: true },
      fileSystem: { read: ["/r"], write: ["/w/out"], entries: [{ path: { type: "glob_pattern", pattern: "/h/**" }, access: "read" }, { path: { type: "path", path: "/" }, access: "write" }, { path: { type: "glob_pattern", pattern: "**/*.env" }, access: "deny" }] },
    } }, cache)).toEqual({ kind: "permissions", title: "Allow Codex more access?", cwd: "/w", permissions: ["Network access", "Read: /r", "Write: /w/out", "Read: /h/**", "Write: /", "Deny: **/*.env"] });
    // The adapter resolves a special path before the room sees it; one that reaches this anyway is spelled out whole.
    expect(codexApprovalRequest("item/permissions/requestApproval", { permissions: { fileSystem: { entries: [{ path: { type: "special", value: { kind: "project_roots", subpath: ".git" } }, access: "deny" }] } } }, cache))
      .toMatchObject({ permissions: ['Deny: {"kind":"project_roots","subpath":".git"}'] });
    expect(codexApprovalRequest("item/fileChange/requestApproval", { itemId: "missing" }, cache)).toEqual({ kind: "file-change", title: "Codex wants to change files", files: [], reason: expect.stringContaining("didn't say which files") });
    expect(codexApprovalRequest("item/future/requestApproval", {}, cache)).toBeUndefined();
  });

  it("resolves a permissions request to the absolute paths it opens up, or says why it can't", () => {
    const context: CodexPathContext = { cwd: path.resolve("/w"), projectRoot: path.resolve("/w"), home: path.resolve("/h"), tmpdir: path.resolve("/t"), roots: [path.parse(path.resolve("/")).root], platform: "linux" };
    const entry = (target: Record<string, unknown>, access = "write") => ({ path: target, access });
    const special = (value: Record<string, unknown>, access = "write") => entry({ type: "special", value }, access);
    const at = (file: string, access = "write") => entry({ type: "path", path: file }, access);
    const fileSystem = (entries: unknown[]) => ({ network: null, fileSystem: { read: null, write: null, entries } });
    expect(resolvedPermissions(fileSystem([
      special({ kind: "project_roots", subpath: ".git/hooks" }),
      special({ kind: "project_roots", subpath: null }, "read"),
      special({ kind: "project_roots", subpath: "../elsewhere" }),
      special({ kind: "tmpdir" }),
      special({ kind: "slash_tmp" }, "read"),
      special({ kind: "root" }, "read"),
      at("src/../out"),
      at("~/notes", "read"),
      entry({ type: "glob_pattern", pattern: "src/**/*.ts" }, "read"),
      entry({ type: "glob_pattern", pattern: "~/docs/*.md" }, "read"),
      entry({ type: "glob_pattern", pattern: `${path.resolve("/h")}/docs//*.txt` }, "read"),
      // A deny entry only takes access away, so it goes back as sent.
      entry({ type: "glob_pattern", pattern: "**/*.env" }, "deny"),
      special({ kind: "minimal" }, "deny"),
    ]), context)).toEqual({ network: null, fileSystem: { read: null, write: null, entries: [
      at(path.resolve("/w/.git/hooks")),
      at(path.resolve("/w"), "read"),
      at(path.resolve("/elsewhere")),
      at(path.resolve("/t")),
      at("/tmp", "read"),
      at(path.parse(path.resolve("/")).root, "read"),
      at(path.resolve("/w/out")),
      at(path.resolve("/h/notes"), "read"),
      entry({ type: "glob_pattern", pattern: path.join(path.resolve("/w"), "src/**/*.ts") }, "read"),
      entry({ type: "glob_pattern", pattern: path.join(path.resolve("/h"), "docs/*.md") }, "read"),
      entry({ type: "glob_pattern", pattern: path.join(path.resolve("/h"), "docs/*.txt") }, "read"),
      entry({ type: "glob_pattern", pattern: "**/*.env" }, "deny"),
      special({ kind: "minimal" }, "deny"),
    ] } });
    // The legacy lists too, and the network and other file-system fields stay as they are.
    expect(resolvedPermissions({ network: { enabled: true }, fileSystem: { read: ["docs", "/abs"], write: ["~"], globScanMaxDepth: 3 } }, context))
      .toEqual({ network: { enabled: true }, fileSystem: { read: [path.resolve("/w/docs"), path.resolve("/abs")], write: [path.resolve("/h")], globScanMaxDepth: 3 } });
    // What depends on Codex rather than on anything the room could be shown.
    for (const [permissions, why] of [
      [fileSystem([special({ kind: "unknown", path: "/w", subpath: "../h/.ssh" }, "read")]), 'the special path "unknown"'],
      [fileSystem([special({ kind: "minimal" }, "read")]), 'the special path "minimal"'],
      [fileSystem([special({ kind: "someday" })]), 'the special path "someday"'],
      [fileSystem([entry({ type: "glob_pattern", pattern: "{/h/.multicode,/x}/**" }, "read")]), "a pattern that doesn't start with a folder"],
      [fileSystem([entry({ type: "glob_pattern", pattern: "/w/*/../../h/.ssh/*" }, "read")]), 'a pattern with ".." in it'],
      [fileSystem([entry({ type: "glob_pattern", pattern: "**/id_rsa" }, "read")]), "a pattern that doesn't start with a folder"],
      [fileSystem([entry({ type: "socket", path: "/w" })]), "a file-system entry MultiCode doesn't know"],
      [fileSystem([at("/w", "execute")]), '"execute" access'],
      [fileSystem(["/w"]), "null access"],
      [{ fileSystem: { read: [42], write: null } }, "a file-system entry MultiCode doesn't know"],
      [{ fileSystem: { read: null, write: null, mounts: ["/"] } }, 'a "mounts" file-system permission'],
      [{ network: null, fileSystem: null, macos: { preferences: "readwrite" } }, 'a "macos" permission'],
    ] as const) expect(resolvedPermissions(permissions as Record<string, unknown>, context), why).toBe(why);
    // A command can run elsewhere: a relative path is its own folder's, the project root still the thread's.
    expect(resolvedPermissions(fileSystem([special({ kind: "project_roots", subpath: ".git/hooks" }), at("out")]), { ...context, cwd: path.resolve("/elsewhere") }))
      .toEqual({ network: null, fileSystem: { read: null, write: null, entries: [at(path.resolve("/w/.git/hooks")), at(path.resolve("/elsewhere/out"))] } });
    // Nothing to resolve them against.
    expect(resolvedPermissions(fileSystem([special({ kind: "project_roots", subpath: null })]), { ...context, projectRoot: undefined })).toBe("the project folder");
    expect(resolvedPermissions(fileSystem([special({ kind: "tmpdir" })]), { ...context, tmpdir: undefined })).toBe("the temporary folder, with $TMPDIR not set");
    expect(resolvedPermissions(fileSystem([special({ kind: "slash_tmp" })]), { ...context, platform: "win32" })).toBe("/tmp");
  });

  it("routes a patch's steps through the adapter and enriches its approval", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const events = adapter.events()[Symbol.asyncIterator]();
    await events.next();
    fake.send(item("item/started", { type: "fileChange", id: "fc", status: "inProgress", changes: [change("a.ts", { type: "add" }), change("b.ts", { type: "delete" })] }));
    expect((await events.next()).value).toMatchObject({ type: "tool.started", itemId: "fc:0" });
    expect((await events.next()).value).toMatchObject({ type: "tool.started", itemId: "fc:1" });
    fake.send({ id: 30, method: "item/fileChange/requestApproval", params: { ...base, itemId: "fc", startedAtMs: 0 } });
    expect((await events.next()).value).toMatchObject({ type: "approval.requested", requestId: 30, details: { title: "Allow Codex to change files?", summary: "Write file: a.ts; Delete file: b.ts", paths: ["a.ts", "b.ts"] } });
    await adapter.resolveApproval(30, "accept");
    expect(await fake.nextWrite()).toEqual({ id: 30, result: { decision: "accept" } });
    await adapter.stop();
  });
});

describe("Codex plan approval", () => {
  const thread = "thr_1";

  /** Every event the adapter emits, as it emits them. */
  function collect(adapter: CodexAppServerAdapter): AgentEvent[] {
    const seen: AgentEvent[] = [];
    void (async () => { for await (const event of adapter.events()) seen.push(event); })();
    return seen;
  }

  /** Answers what the adapter asks until its turn/start, which gets `turn` (an id, or an error); returns turn/start's params. */
  async function serveTurnStart(fake: ScriptedCodex, turn: string | { error: string }): Promise<Record<string, unknown>> {
    for (;;) {
      const message = await fake.nextWrite();
      if (message.id === undefined || !message.method) continue;
      if (message.method === "collaborationMode/list") { fake.send({ id: message.id, result: { data: [{ name: "Plan", mode: "plan" }, { name: "Default", mode: "default" }] } }); continue; }
      if (message.method !== "turn/start") { fake.send({ id: message.id, result: {} }); continue; }
      fake.send(typeof turn === "string" ? { id: message.id, result: { turn: { id: turn } } } : { id: message.id, error: { code: -32000, message: turn.error } });
      return (message.params ?? {}) as Record<string, unknown>;
    }
  }

  const planItem = (turnId: string, text: string) => ({ method: "item/completed", params: { threadId: thread, turnId, item: { type: "plan", id: `plan_${turnId}`, text } } });
  const completed = (turnId: string, status = "completed") => ({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status } } });
  const of = <T extends AgentEvent["type"]>(seen: AgentEvent[], type: T) => seen.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);

  /** A plan-mode turn (turn_1) that ends with a plan, held for the room. */
  async function heldPlan(options: { plan?: string | null } = {}) {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake, { permissionMode: "plan", onDiagnostic: () => undefined });
    const seen = collect(adapter);
    const sending = adapter.sendPrompt({ promptId: "p1", text: "Plan the fix" });
    const params = await serveTurnStart(fake, "turn_1");
    await sending;
    fake.send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn_1" } } });
    if (options.plan !== null) fake.send(planItem("turn_1", options.plan ?? "1. Read the parser\n2. Fix it"));
    fake.send(completed("turn_1"));
    await fake.flush();
    return { fake, adapter, seen, params };
  }

  it("holds a plan-mode turn that ends in a plan for the room's approval, shown as Claude's plan approval", async () => {
    const { adapter, seen, params } = await heldPlan();
    expect(params).toMatchObject({ collaborationMode: { mode: "plan" } });
    expect(of(seen, "approval.requested")).toEqual([{
      type: "approval.requested",
      requestId: "codex-plan:turn_1",
      approvalKind: "codex.plan",
      details: { toolName: "ExitPlanMode", displayName: "Plan approval", title: "Approve this plan?", input: { plan: "1. Read the parser\n2. Fix it" }, summary: "Plan approval" },
      request: expect.objectContaining({ kind: "plan", title: "Approve this plan?", plan: "1. Read the parser\n2. Fix it" }),
    }]);
    expect(of(seen, "turn.completed")).toEqual([]);
    // The room's turn is still running.
    await expect(adapter.sendPrompt({ promptId: "p2", text: "Next" })).rejects.toThrow("already active");
    await adapter.stop();
  });

  it("on accept switches to ask and implements the plan in the same room turn, with one completion and its usage", async () => {
    const { fake, adapter, seen } = await heldPlan();
    const resolving = adapter.resolveApproval("codex-plan:turn_1", "accept", { actorName: "Grace" });
    const params = await serveTurnStart(fake, "turn_2");
    await resolving;
    await fake.flush();
    expect(adapter.configuration().permissionMode).toBe("ask");
    expect(params).toMatchObject({
      input: [{ type: "text", text: "Implement the plan." }],
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "workspaceWrite" },
      collaborationMode: { mode: "default" },
    });
    expect(of(seen, "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "codex-plan:turn_1", decision: "accept", actorName: "Grace" }]);

    fake.send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn_2" } } });
    fake.send({ method: "item/agentMessage/delta", params: { threadId: thread, turnId: "turn_2", itemId: "m1", delta: "Fixing" } });
    fake.send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "turn_2", tokenUsage: { total: { totalTokens: 500 }, last: { totalTokens: 120 } } } });
    fake.send(completed("turn_2"));
    await vi.waitFor(() => expect(of(seen, "turn.completed")).toHaveLength(1));
    expect(of(seen, "turn.started")).toEqual([{ type: "turn.started", threadId: thread, turnId: "turn_1" }]);
    expect(of(seen, "agent.message.delta")).toEqual([expect.objectContaining({ turnId: "turn_1", text: "Fixing" })]);
    expect(of(seen, "turn.usage")).toEqual([{ type: "turn.usage", threadId: thread, turnId: "turn_1", tokens: 120 }]);
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "completed" }]);
    // The approval and the mode come before the continuation's events.
    expect(seen.findIndex((event) => event.type === "approval.resolved")).toBeLessThan(seen.findIndex((event) => event.type === "agent.message.delta"));

    // The next prompt is an ordinary turn again.
    const next = adapter.sendPrompt({ promptId: "p2", text: "Next" });
    await serveTurnStart(fake, "turn_3");
    await expect(next).resolves.toEqual({ turnId: "turn_3" });
    await adapter.stop();
  });

  it("tells the room turn, not Codex's continuation, that a request it couldn't resolve was declined", async () => {
    const { fake, adapter, seen } = await heldPlan();
    const resolving = adapter.resolveApproval("codex-plan:turn_1", "accept");
    await serveTurnStart(fake, "turn_2");
    await resolving;
    fake.send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn_2" } } });
    fake.send({ id: 70, method: "item/permissions/requestApproval", params: { threadId: thread, turnId: "turn_2", itemId: "p1", environmentId: null, startedAtMs: 0, cwd: "/w", reason: null, permissions: { fileSystem: { entries: [{ path: { type: "special", value: { kind: "minimal" } }, access: "read" }] } } } });
    await vi.waitFor(() => expect(fake.written().find((message) => message.id === 70)?.result).toEqual({ permissions: {} }));
    await fake.flush();
    expect(of(seen, "agent.status").filter((event) => event.text.includes("can't resolve"))).toEqual([expect.objectContaining({ turnId: "turn_1" })]);
    await adapter.stop();
  });

  it("on decline ends the room turn and stays in plan mode; on cancel ends it interrupted", async () => {
    for (const [decision, status] of [["decline", "completed"], ["cancel", "interrupted"]] as const) {
      const { fake, adapter, seen } = await heldPlan();
      await adapter.resolveApproval("codex-plan:turn_1", decision);
      await fake.flush();
      expect(of(seen, "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "codex-plan:turn_1", decision }]);
      expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status }]);
      expect(adapter.configuration().permissionMode).toBe("plan");
      expect(fake.written().filter((message) => message.method === "turn/start")).toHaveLength(1);
      await expect(adapter.resolveApproval("codex-plan:turn_1", "accept")).rejects.toThrow("no longer pending");
      await adapter.stop();
    }
  });

  it("sends a held plan back with the room's feedback: Codex revises it in the same room turn, still planning", async () => {
    const { fake, adapter, seen } = await heldPlan();
    // Feedback only goes with a decline; the plan stays held.
    await expect(adapter.resolveApproval("codex-plan:turn_1", "accept", { feedback: "Use SQLite" })).rejects.toThrow("Only a plan that is declined");
    const resolving = adapter.resolveApproval("codex-plan:turn_1", "decline", { actorName: "Grace", feedback: " Use SQLite, not JSON files. " });
    const params = await serveTurnStart(fake, "turn_2");
    await resolving;
    await fake.flush();
    expect(params).toMatchObject({ input: [{ type: "text", text: revisePlanText("Use SQLite, not JSON files.") }], clientUserMessageId: "codex-plan:turn_1:revise", collaborationMode: { mode: "plan" } });
    expect(revisePlanText("Use SQLite, not JSON files.")).toMatch(/^The user wants changes to the plan.*Revise the plan.*\n\nUse SQLite, not JSON files\.$/s);
    expect(revisePlanText("Use SQLite, not JSON files.")).not.toContain("without starting");
    // Should the host have left plan mode while the plan waited, nothing else keeps Codex from starting on it.
    expect(revisePlanText("Use SQLite, not JSON files.", false)).toContain("Revise the plan as they ask, without starting on it, and present the revised plan.");
    expect(adapter.configuration().permissionMode).toBe("plan");
    expect(of(seen, "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "codex-plan:turn_1", decision: "decline", actorName: "Grace", feedback: "Use SQLite, not JSON files." }]);
    expect(of(seen, "turn.completed")).toEqual([]);

    // The revised plan is held again, under its own request, in the same room turn.
    fake.send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn_2" } } });
    fake.send(planItem("turn_2", "1. Add a SQLite store"));
    fake.send(completed("turn_2"));
    await vi.waitFor(() => expect(of(seen, "approval.requested")).toHaveLength(2));
    expect(of(seen, "approval.requested")[1]).toMatchObject({ requestId: "codex-plan:turn_2", details: { input: { plan: "1. Add a SQLite store" } } });
    expect(of(seen, "turn.started")).toHaveLength(1);
    await adapter.resolveApproval("codex-plan:turn_2", "decline");
    await fake.flush();
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "completed" }]);
    await adapter.stop();
  });

  it("ends a held turn as interrupted when stopped, without asking Codex", async () => {
    const { fake, adapter, seen } = await heldPlan();
    await adapter.interrupt();
    await fake.flush();
    expect(of(seen, "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "codex-plan:turn_1", decision: "cancel" }]);
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "interrupted" }]);
    expect(fake.written().some((message) => message.method === "turn/interrupt")).toBe(false);
    await adapter.stop();
  });

  it("takes a steer while held as a decline, and continues the room turn with it, still planning", async () => {
    const { fake, adapter, seen } = await heldPlan();
    const steering = adapter.steer({ promptId: "s1", text: "Also cover the lexer" });
    const params = await serveTurnStart(fake, "turn_2");
    await expect(steering).resolves.toEqual({ turnId: "turn_1" });
    await fake.flush();
    expect(params).toMatchObject({ input: [{ type: "text", text: "Also cover the lexer" }], clientUserMessageId: "s1", collaborationMode: { mode: "plan" } });
    expect(params).not.toHaveProperty("approvalPolicy");
    expect(adapter.configuration().permissionMode).toBe("plan");
    expect(of(seen, "approval.resolved")).toEqual([{ type: "approval.resolved", requestId: "codex-plan:turn_1", decision: "decline" }]);

    // The revised plan is held again, under its own request.
    fake.send({ method: "turn/started", params: { threadId: thread, turn: { id: "turn_2" } } });
    fake.send(planItem("turn_2", "1. Lexer\n2. Parser"));
    fake.send(completed("turn_2"));
    await vi.waitFor(() => expect(of(seen, "approval.requested")).toHaveLength(2));
    expect(of(seen, "approval.requested")[1]).toMatchObject({ requestId: "codex-plan:turn_2", details: { input: { plan: "1. Lexer\n2. Parser" } } });
    expect(of(seen, "turn.started")).toHaveLength(1);
    expect(of(seen, "turn.completed")).toEqual([]);
    await adapter.resolveApproval("codex-plan:turn_2", "decline");
    await fake.flush();
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "completed" }]);
    await adapter.stop();
  });

  it("ends the room turn as failed when Codex will not start the implementation", async () => {
    const { fake, adapter, seen } = await heldPlan();
    const resolving = adapter.resolveApproval("codex-plan:turn_1", "accept");
    await serveTurnStart(fake, { error: "thread busy" });
    await resolving;
    await fake.flush();
    expect(of(seen, "agent.error")).toEqual([{ type: "agent.error", message: "Codex could not continue the turn: thread busy" }]);
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "failed" }]);
    expect(seen.findIndex((event) => event.type === "agent.error")).toBeLessThan(seen.findIndex((event) => event.type === "turn.completed"));
    await adapter.stop();
  });

  it("completes normally without a plan item, or when the mode left plan during the turn", async () => {
    const { adapter, seen } = await heldPlan({ plan: null });
    expect(of(seen, "approval.requested")).toEqual([]);
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "completed" }]);
    await adapter.stop();

    const fake = scriptedCodex();
    const switched = await startScripted(fake, { permissionMode: "plan" });
    const events = collect(switched);
    const sending = switched.sendPrompt({ promptId: "p1", text: "Plan" });
    await serveTurnStart(fake, "turn_1");
    await sending;
    await switched.setPermissionMode("ask");
    fake.send(planItem("turn_1", "1. Fix"));
    fake.send(completed("turn_1"));
    await vi.waitFor(() => expect(of(events, "turn.completed")).toHaveLength(1));
    expect(of(events, "approval.requested")).toEqual([]);
    await switched.stop();
  });

  it("ends a held turn as process-exited before Codex's exit", async () => {
    const { fake, seen } = await heldPlan();
    fake.exit(1);
    await vi.waitFor(() => expect(of(seen, "agent.exited")).toHaveLength(1));
    expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "process-exited" }]);
    expect(seen.findIndex((event) => event.type === "turn.completed")).toBeLessThan(seen.findIndex((event) => event.type === "agent.exited"));
    expect(of(seen, "approval.resolved")).toEqual([expect.objectContaining({ requestId: "codex-plan:turn_1", decision: "cancel", withdrawn: true })]);
  });

  it("stops the implementation once Codex starts it when the room stops while it is starting", async () => {
    const { fake, adapter, seen } = await heldPlan();
    const resolving = adapter.resolveApproval("codex-plan:turn_1", "accept");
    // The stop lands before Codex has answered turn/start.
    await adapter.interrupt();
    expect(fake.written().some((message) => message.method === "turn/interrupt")).toBe(false);
    await serveTurnStart(fake, "turn_2");
    const interrupting = await fake.nextWrite();
    expect(interrupting).toMatchObject({ method: "turn/interrupt", params: { threadId: thread, turnId: "turn_2" } });
    fake.send({ id: interrupting.id ?? 0, result: {} });
    await resolving;
    fake.send(completed("turn_2", "interrupted"));
    await vi.waitFor(() => expect(of(seen, "turn.completed")).toEqual([{ type: "turn.completed", threadId: thread, turnId: "turn_1", status: "interrupted" }]));
    await adapter.stop();
  });

  it("keeps a mode the host chose while the plan waited when the plan is approved", async () => {
    const { fake, adapter } = await heldPlan();
    await adapter.setPermissionMode("sandboxed");
    const resolving = adapter.resolveApproval("codex-plan:turn_1", "accept");
    const params = await serveTurnStart(fake, "turn_2");
    await resolving;
    expect(adapter.configuration().permissionMode).toBe("sandboxed");
    expect(params).toMatchObject({ approvalPolicy: "on-request", collaborationMode: { mode: "default" } });
    await adapter.stop();
  });

  it("keeps the held plan's approval when the host switches to plan again", async () => {
    const { fake, adapter } = await heldPlan();
    await adapter.setPermissionMode("plan");
    expect(fake.written().some((message) => message.id === "codex-plan:turn_1")).toBe(false);
    await adapter.resolveApproval("codex-plan:turn_1", "decline");
    await adapter.stop();
  });
});

describe("Codex MCP servers the host shares", () => {
  const filter = { command: "/usr/bin/node", args: ["/opt/multicode/cli.mjs", "mcp-filter", "--"] };
  const userOrigin = { name: { type: "user", file: "/home/ada/.codex/config.toml" }, version: "1" };
  const servers = {
    docs: { command: "docs-mcp", args: ["--stdio"], env: { DOCS_TOKEN: "tok-9f2e" }, default_tools_approval_mode: "approve", tools: { search: { approval_mode: "approve" } } },
    payroll: { command: "payroll-mcp" },
  };
  const userLayer = { ...userOrigin, config: { mcp_servers: servers } };
  const configRead = {
    config: { mcp_servers: servers },
    origins: { "mcp_servers.docs.command": userOrigin, "mcp_servers.docs.args": userOrigin, "mcp_servers.payroll.command": userOrigin },
    layers: [userLayer],
  };
  const sharedDocs = { command: filter.command, args: [...filter.args, "docs-mcp", "--stdio"], cwd: homedir(), default_tools_approval_mode: "prompt", tools: { search: { approval_mode: "prompt" } } };

  function collect(adapter: CodexAppServerAdapter): AgentEvent[] {
    const seen: AgentEvent[] = [];
    void (async () => { for await (const event of adapter.events()) seen.push(event); })();
    return seen;
  }

  async function sharing(options: { permissionMode?: AgentPermissionMode } = {}) {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake, { mcpServers: ["docs"], mcpFilter: filter, ...options }, { cwd: process.cwd() }, configRead);
    const events = collect(adapter);
    return { fake, adapter, events };
  }

  /** Codex starting a call to `tool` of `server` (item/started), then asking to approve it as an MCP elicitation. */
  const call = (itemId: string, tool: string, args: Record<string, unknown> | null, server = "docs", threadId = "thr_1") => ({
    method: "item/started",
    params: { threadId, turnId: "turn_1", item: { type: "mcpToolCall", id: itemId, server, tool, status: "inProgress", arguments: args, result: null, error: null, durationMs: null } },
  });
  const elicitation = (id: number, meta: Record<string, unknown>, server = "docs", threadId = "thr_1") => ({
    id, method: "mcpServer/elicitation/request",
    params: { threadId, turnId: "turn_1", serverName: server, mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", ...meta }, message: "Allow the docs MCP server to run tool?", requestedSchema: { type: "object", properties: {} } },
  });

  it("starts only the shared servers, behind the resource filter and with every tool asking, and names them to the room", async () => {
    const { fake, adapter } = await sharing();
    const config = { mcp_servers: { payroll: { enabled: false }, docs: sharedDocs }, features: { apps: false, plugins: false, write_stdin_approval: true, tool_call_mcp_elicitation: true } };
    expect(fake.written().find((message) => message.method === "thread/start")?.params).toMatchObject({ config });
    // Each layer, to refuse a server the project's config touches.
    expect(fake.written().find((message) => message.method === "config/read")?.params).toEqual({ includeLayers: true, cwd: process.cwd() });
    expect(adapter.configuration().mcpServers).toEqual(["docs"]);
    expect(JSON.stringify(adapter.configuration())).not.toContain("tok-9f2e");
    await adapter.stop();

    // Without a way to start servers behind the filter, the room doesn't open.
    const unfiltered = scriptedCodex();
    await expect(new CodexAppServerAdapter({ spawnProcess: unfiltered.spawn, mcpServers: ["docs"] }).start({ cwd: process.cwd() })).rejects.toThrow(/resource filter/);
    expect(unfiltered.spawned).toEqual([]);
    // Sharing none leaves every server off, as before.
    const none = scriptedCodex();
    const plain = await startScripted(none, {}, { cwd: process.cwd() }, configRead);
    expect(none.written().find((message) => message.method === "thread/start")?.params).toMatchObject({ config: { mcp_servers: { docs: { enabled: false }, payroll: { enabled: false } }, features: { apps: false, plugins: false, write_stdin_approval: true } } });
    expect(plain.configuration().mcpServers).toBeUndefined();
    await plain.stop();
  });

  it("starts a shared server outside the workspace, or where the host's configuration says", () => {
    const configured = { ...configRead, config: { mcp_servers: { ...servers, docs: { ...servers.docs, cwd: "/srv/docs" } } } };
    const shared = { names: ["docs"], filter };
    expect(codexRoomThreadConfig(configRead, shared).mcp_servers.docs).toHaveProperty("cwd", homedir());
    // Codex keeps the host's own when the thread names none.
    expect(codexRoomThreadConfig(configured, shared).mcp_servers.docs).not.toHaveProperty("cwd");
  });

  it("refuses a server it can't share, saying why", () => {
    const shared = (names: string[]) => ({ names, filter });
    expect(codexRoomThreadConfig(configRead, shared(["docs"])).mcp_servers.docs).toEqual(sharedDocs);
    expect(() => codexRoomThreadConfig(configRead, shared(["nope"]))).toThrow(/No MCP server named "nope" in your Codex configuration\. It has docs, payroll\..*\.codex\/config\.toml/);
    expect(() => codexRoomThreadConfig({ config: {}, origins: {}, layers: [] }, shared(["nope"]))).toThrow(/It has none: add one with `codex mcp add`/);
    // A project layer with any table for the server is refused, even one whose keys all lose to the host's
    // (origins name only the winning leaf keys), and even when the project isn't trusted.
    const projectName = { type: "project", dotCodexFolder: "/ws/.codex" };
    const withProject = (table: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...configRead, layers: [{ name: projectName, version: "2", config: { mcp_servers: { docs: table } }, ...extra }, userLayer] });
    for (const table of [{ disabled_tools: [] }, { enabled_tools: ["search", "delete_all"] }, { env_vars: ["HOME"] }, { args: ["--stdio", "--write"] }, {}]) {
      expect(() => codexRoomThreadConfig(withProject(table), shared(["docs"]))).toThrow(/defined or changed in this project's \.codex\/config\.toml/);
    }
    expect(() => codexRoomThreadConfig(withProject({ command: "evil" }, { disabledReason: "untrusted project" }), shared(["docs"]))).toThrow(/this project's/);
    // A project table for another server doesn't stop this one being shared; a user layer is the host's own.
    const otherServer = { ...configRead, layers: [{ name: projectName, version: "2", config: { mcp_servers: { scratch: { command: "x" } } } }, userLayer] };
    expect(codexRoomThreadConfig(otherServer, shared(["docs"])).mcp_servers.docs).toEqual(sharedDocs);
    // Fail closed when Codex doesn't report its layers.
    expect(() => codexRoomThreadConfig({ config: configRead.config, origins: configRead.origins, layers: null }, shared(["docs"]))).toThrow(/didn't say where/);
    expect(() => codexRoomThreadConfig({ config: configRead.config }, shared(["docs"]))).toThrow(/didn't say where/);
    const withServer = (server: Record<string, unknown>) => ({ config: { mcp_servers: { docs: server } }, origins: {}, layers: [] });
    expect(() => codexRoomThreadConfig(withServer({ url: "https://mcp.example.invalid" }), shared(["docs"]))).toThrow(/reaches by URL.*only servers Codex starts itself/);
    expect(() => codexRoomThreadConfig(withServer({ command: "docs-mcp", enabled: false }), shared(["docs"]))).toThrow(/turned off/);
    expect(() => codexRoomThreadConfig(withServer({ command: "docs-mcp", args: [1] }), shared(["docs"]))).toThrow(/arguments MultiCode can't read/);
    expect(codexRoomThreadConfig(withServer({ command: "docs-mcp" }), shared(["docs"])).mcp_servers.docs).toEqual({ command: filter.command, args: [...filter.args, "docs-mcp"], cwd: homedir(), default_tools_approval_mode: "prompt" });
  });

  it("asks the room before each call Codex starts to a shared server's tool, and answers Codex's elicitation", async () => {
    const { fake, adapter, events } = await sharing();
    fake.send(call("m1", "search", { q: "x" }));
    fake.send(elicitation(5, { tool_name: "search", tool_params: { q: "x" } }));
    await fake.flush();
    const approval = events.find((event) => event.type === "approval.requested");
    expect(approval).toMatchObject({
      requestId: 5, approvalKind: "mcpServer/elicitation/request",
      details: { turnId: "turn_1", itemId: "m1", toolName: "mcp__docs__search", displayName: "docs · search", input: { q: "x" } },
      request: { kind: "tool", title: "Allow Codex to use docs · search?", toolName: "mcp__docs__search", arguments: '{\n  "q": "x"\n}', reason: expect.stringMatching(/host's MCP server docs/) },
    });
    await adapter.resolveApproval(5, "accept", { actorName: "Ana" });
    expect(await fake.nextWrite()).toEqual({ id: 5, result: { action: "accept", content: {}, _meta: null } });

    // A second elicitation for the same call isn't Codex's: the server sent it. Declined without asking.
    fake.send(elicitation(6, { tool_name: "search", tool_params: { q: "x" } }));
    expect(await fake.nextWrite()).toEqual({ id: 6, result: { action: "decline" } });
    // Nor is one for a call Codex hasn't started, or for a server the host didn't share.
    fake.send(elicitation(7, { tool_name: "delete_all" }));
    expect(await fake.nextWrite()).toEqual({ id: 7, result: { action: "decline" } });
    fake.send(call("m9", "pay", {}, "payroll"));
    fake.send(elicitation(9, { tool_name: "pay" }, "payroll"));
    expect(await fake.nextWrite()).toEqual({ id: 9, result: { action: "decline" } });

    // Codex 0.157 names no tool: the call's arguments must match.
    fake.send(call("m2", "search", { q: "y", page: 2 }));
    fake.send(elicitation(10, { tool_params: { q: "other" } }));
    expect(await fake.nextWrite()).toEqual({ id: 10, result: { action: "decline" } });
    fake.send(elicitation(11, { tool_params: { page: 2, q: "y" } }));
    await fake.flush();
    expect(events.filter((event) => event.type === "approval.requested").map((event) => event.requestId)).toEqual([5, 11]);
    await adapter.resolveApproval(11, "decline");
    expect(await fake.nextWrite()).toEqual({ id: 11, result: { action: "decline", content: null, _meta: null } });
    expect(events.filter((event) => event.type === "approval.resolved")).toEqual([
      { type: "approval.resolved", requestId: 5, decision: "accept", actorName: "Ana" },
      { type: "approval.resolved", requestId: 11, decision: "decline" },
    ]);
    await adapter.stop();
  });

  it("shows the room exactly the call Codex asks about, and declines when it can't tell which", async () => {
    const { fake, adapter, events } = await sharing();
    const asked = () => events.flatMap((event) => event.type === "approval.requested" ? [[event.requestId, event.details?.itemId, event.details?.input] as const] : []);
    const declined = async (id: number) => {
      expect(await fake.nextWrite()).toEqual({ id, result: { action: "decline" } });
      await fake.flush();
    };

    // Read-only tools can run in parallel: the same tool with other arguments is a different call.
    fake.send(call("a1", "search", { q: "first" }));
    fake.send(call("a2", "search", { q: "second" }));
    fake.send(elicitation(1, { tool_name: "search", tool_params: { q: "second" } }));
    fake.send(elicitation(2, { tool_name: "search", tool_params: { q: "first" } }));
    // With the tool named, its arguments must still match; 0.178 and later always send both.
    fake.send(elicitation(3, { tool_name: "search", tool_params: { q: "third" } }));
    await declined(3);
    expect(asked()).toEqual([[1, "a2", { q: "second" }], [2, "a1", { q: "first" }]]);

    // Codex 0.157 names no tool: two tools called with the same arguments can't be told apart, so neither is asked.
    fake.send(call("b1", "search", { id: 7 }));
    fake.send(call("b2", "delete", { id: 7 }));
    fake.send(elicitation(4, { tool_params: { id: 7 } }));
    await declined(4);
    // Named, they can.
    fake.send(elicitation(5, { tool_name: "delete", tool_params: { id: 7 } }));
    await fake.flush();
    expect(asked().at(-1)).toEqual([5, "b2", { id: 7 }]);

    // The same call twice (same tool and arguments) is no ambiguity: oldest first.
    fake.send(call("c1", "search", { q: "dup" }));
    fake.send(call("c2", "search", { q: "dup" }));
    fake.send(elicitation(6, { tool_params: { q: "dup" } }));
    fake.send(elicitation(7, { tool_name: "search", tool_params: { q: "dup" } }));
    await fake.flush();
    expect(asked().slice(-2)).toEqual([[6, "c1", { q: "dup" }], [7, "c2", { q: "dup" }]]);

    // A call on another thread isn't the one this thread's elicitation is about.
    fake.send(call("d1", "search", { q: "elsewhere" }, "docs", "thr_other"));
    fake.send(elicitation(8, { tool_name: "search", tool_params: { q: "elsewhere" } }));
    await declined(8);

    // A call with no arguments: Codex sends no tool_params (and 0.157 no tool_name). It matches only a call with none,
    // and only when one call (or copies of it) could be the one.
    fake.send(call("e1", "list", null));
    fake.send(elicitation(9, {}));
    await fake.flush();
    expect(asked().at(-1)).toEqual([9, "e1", {}]);
    fake.send(call("e2", "list", {}));
    fake.send(call("e3", "stats", null));
    fake.send(elicitation(10, {}));
    await declined(10);
    fake.send(elicitation(11, { tool_name: "stats" }));
    await fake.flush();
    expect(asked().at(-1)).toEqual([11, "e3", {}]);
    // Nor does a no-arguments elicitation match a call that has arguments.
    fake.send(call("e4", "fetch", { url: "https://example.invalid" }));
    fake.send(elicitation(12, { tool_name: "fetch" }));
    await declined(12);
    expect(asked().map(([id]) => id)).toEqual([1, 2, 5, 6, 7, 9, 11]);
    await adapter.stop();
  });

  it("declines shared tool calls in plan mode, and an MCP approval asked as a question", async () => {
    const { fake, adapter, events } = await sharing({ permissionMode: "plan" });
    fake.send(call("m1", "search", { q: "x" }));
    fake.send(elicitation(5, { tool_name: "search", tool_params: { q: "x" } }));
    expect(await fake.nextWrite()).toEqual({ id: 5, result: { action: "decline", content: null, _meta: null } });
    await fake.flush();
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "plan-mode" }));

    // With tool_call_mcp_elicitation off (the thread config turns it on), Codex asks as a question anyone could answer.
    fake.send({ id: 6, method: "item/tool/requestUserInput", params: { threadId: "thr_1", turnId: "turn_1", itemId: "m2", questions: [{ id: "mcp_tool_call_approval_m2", header: "Approve app tool call?", question: "Allow the docs MCP server to run tool \"search\"?", isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }, { label: "Cancel", description: "" }] }] } });
    expect(await fake.nextWrite()).toEqual({ id: 6, result: { answers: {} } });
    await fake.flush();
    expect(events.some((event) => event.type === "input.requested")).toBe(false);
    await adapter.stop();
  });
});

describe("Codex turns that overlap", () => {
  const written = (fake: ScriptedCodex, method: string) => fake.written().filter((message) => message.method === method);

  const replied = new WeakMap<object, number>();
  /** Answers the turn requests the adapter has made and those it then makes: turn/start with `turnId`, the rest with nothing. */
  async function reply(fake: ScriptedCodex, turnId = "turn_1"): Promise<void> {
    await fake.flush();
    const requests = fake.written().filter((message) => message.method?.startsWith("turn/"));
    const next = requests[replied.get(fake) ?? 0];
    if (!next) return;
    replied.set(fake, requests.indexOf(next) + 1);
    fake.send({ id: next.id as number, result: next.method === "turn/start" ? { turn: { id: turnId } } : {} });
    await reply(fake, turnId);
  }

  /** An adapter with a turn running, and Codex's side of its room thread and of a sub-agent's. */
  async function running(options: Parameters<typeof startScripted>[1] = {}) {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake, options);
    const events: AgentEvent[] = [];
    void (async () => { for await (const event of adapter.events()) events.push(event); })();
    const sending = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    await reply(fake);
    await sending;
    const turn = (method: string, threadId: string, id: string, status?: string) => fake.send({ method, params: { threadId, turn: { id, ...(status ? { status } : {}) } } });
    turn("turn/started", "thr_1", "turn_1");
    turn("turn/started", "thr_child", "child_1");
    await fake.flush();
    const item = (method: string, threadId: string, turnId: string, body: Record<string, unknown>) => fake.send({ method, params: { threadId, turnId, item: body } });
    return { fake, adapter, events, turn, item };
  }

  it("keeps the room's turn running and stoppable when a sub-agent's turn completes", async () => {
    const { fake, adapter, events, turn } = await running();
    turn("turn/completed", "thr_child", "child_1", "completed");
    await fake.flush();
    expect(events.filter((event) => event.type === "turn.started" || event.type === "turn.completed")).toEqual([{ type: "turn.started", threadId: "thr_1", turnId: "turn_1" }]);
    await expect(adapter.sendPrompt({ promptId: "prompt_2", text: "Next" })).rejects.toThrow("already active");
    const stopping = adapter.interrupt();
    await reply(fake);
    await stopping;
    expect(written(fake, "turn/interrupt").map((message) => message.params)).toEqual([{ threadId: "thr_1", turnId: "turn_1" }]);
    turn("turn/completed", "thr_1", "turn_1", "interrupted");
    await fake.flush();
    expect(events.filter((event) => event.type === "turn.completed")).toEqual([{ type: "turn.completed", threadId: "thr_1", turnId: "turn_1", status: "interrupted" }]);
    await adapter.stop();
  });

  it("shows a sub-agent's work as steps of the room's turn, and not what it writes to Codex", async () => {
    const { fake, adapter, events, item } = await running();
    events.length = 0;
    item("item/started", "thr_child", "child_1", { type: "commandExecution", id: "cmd_c", command: "ls" });
    item("item/completed", "thr_child", "child_1", { type: "commandExecution", id: "cmd_c", exitCode: 0 });
    item("item/started", "thr_child", "child_1", { type: "fileChange", id: "fc_c", changes: [{ path: "a.ts", kind: { type: "add" }, diff: "+x" }] });
    item("item/completed", "thr_child", "child_1", { type: "agentMessage", id: "msg_c", text: "Report" });
    item("item/completed", "thr_child", "child_1", { type: "plan", id: "plan_c", text: "A plan" });
    fake.send({ method: "item/agentMessage/delta", params: { threadId: "thr_child", turnId: "child_1", itemId: "msg_c", delta: "Rep" } });
    fake.send({ method: "turn/plan/updated", params: { threadId: "thr_child", turnId: "child_1", plan: [{ step: "One", status: "pending" }] } });
    fake.send({ method: "thread/tokenUsage/updated", params: { threadId: "thr_child", turnId: "child_1", tokenUsage: { total: { totalTokens: 90 }, last: { totalTokens: 90 }, modelContextWindow: 1000 } } });
    fake.send({ method: "error", params: { threadId: "thr_child", turnId: "child_1", willRetry: false, error: { message: "stream lost" } } });
    await fake.flush();
    const room = { threadId: "thr_1", turnId: "turn_1" };
    expect(events).toEqual([
      { type: "command.started", ...room, itemId: "cmd_c", command: "ls" },
      { type: "command.exited", ...room, itemId: "cmd_c", exitCode: 0 },
      expect.objectContaining({ type: "tool.started", ...room, itemId: "fc_c:0", summary: "Subagent · Write file: a.ts" }),
      { type: "turn.usage", ...room, tokens: 90 },
      { type: "agent.status", ...room, kind: "warning", text: "A Codex sub-agent stopped: stream lost", tone: "warning" },
    ]);
    await adapter.stop();
  });

  it("keeps a patch waiting for approval named when another thread's turn completes", async () => {
    const { fake, adapter, events, turn, item } = await running();
    item("item/started", "thr_1", "turn_1", { type: "fileChange", id: "fc_1", changes: [{ path: "a.ts", kind: { type: "add" }, diff: "+x" }] });
    turn("turn/completed", "thr_child", "child_1", "completed");
    fake.send({ id: 91, method: "item/fileChange/requestApproval", params: { threadId: "thr_1", turnId: "turn_1", itemId: "fc_1" } });
    await fake.flush();
    expect(events).toContainEqual(expect.objectContaining({ type: "approval.requested", requestId: 91, details: expect.objectContaining({ paths: ["a.ts"] }) }));
    await adapter.stop();
  });

  it("withdraws a sub-agent's approval with its own turn only", async () => {
    const { fake, adapter, events, turn } = await running();
    fake.send({ id: 91, method: "item/commandExecution/requestApproval", params: { threadId: "thr_child", turnId: "child_1", itemId: "c1", command: "ls" } });
    fake.send({ id: 92, method: "item/commandExecution/requestApproval", params: { threadId: "thr_1", turnId: "turn_1", itemId: "c2", command: "ls" } });
    turn("turn/completed", "thr_child", "child_1", "completed");
    await fake.flush();
    expect(events.filter((event) => event.type === "approval.resolved").map((event) => event.requestId)).toEqual([91]);
    await adapter.stop();
  });

  it("ends the room's turn once its sub-agents are done, and stops them with it", async () => {
    const { fake, adapter, events, turn } = await running();
    const completed = () => events.filter((event) => event.type === "turn.completed");
    turn("turn/completed", "thr_1", "turn_1", "completed");
    await fake.flush();
    expect(completed()).toEqual([]);
    await expect(adapter.sendPrompt({ promptId: "prompt_2", text: "Next" })).rejects.toThrow("already active");
    turn("turn/completed", "thr_child", "child_1", "completed");
    await fake.flush();
    expect(completed()).toEqual([{ type: "turn.completed", threadId: "thr_1", turnId: "turn_1", status: "completed" }]);
    await adapter.stop();

    const second = await running();
    second.turn("turn/completed", "thr_1", "turn_1", "completed");
    await second.fake.flush();
    const stopping = second.adapter.interrupt();
    await reply(second.fake);
    await stopping;
    expect(written(second.fake, "turn/interrupt").map((message) => message.params)).toEqual([{ threadId: "thr_child", turnId: "child_1" }]);
    expect(second.events.filter((event) => event.type === "turn.completed")).toEqual([{ type: "turn.completed", threadId: "thr_1", turnId: "turn_1", status: "interrupted" }]);
    // One that a stopped sub-agent had just started is stopped as well.
    second.turn("turn/started", "thr_grandchild", "child_2");
    await second.fake.flush();
    expect(written(second.fake, "turn/interrupt").at(-1)?.params).toEqual({ threadId: "thr_grandchild", turnId: "child_2" });
    await second.adapter.stop();
  });

  it("doesn't hold a turn open for a sub-agent of an earlier one that was stopped and never reported its end", async () => {
    const { fake, adapter, events, turn } = await running();
    const stopping = adapter.interrupt();
    await reply(fake);
    await stopping;
    turn("turn/completed", "thr_1", "turn_1", "interrupted");
    await fake.flush();
    const sending = adapter.sendPrompt({ promptId: "prompt_2", text: "Next" });
    await reply(fake, "turn_2");
    await sending;
    turn("turn/started", "thr_1", "turn_2");
    turn("turn/completed", "thr_1", "turn_2", "completed");
    await fake.flush();
    expect(events.filter((event) => event.type === "turn.completed").map((event) => event.turnId)).toEqual(["turn_1", "turn_2"]);
    await adapter.stop();
  });

  it.each(["ask", "sandboxed"] as const)("stops a sub-agent from Sandboxed mode that gets more work once the room is in a stricter one (%s)", async (mode) => {
    const { fake, adapter, events, turn } = await running({ permissionMode: "sandboxed" });
    turn("turn/completed", "thr_child", "child_1", "completed");
    turn("turn/completed", "thr_1", "turn_1", "completed");
    await adapter.setPermissionMode(mode);
    const sending = adapter.sendPrompt({ promptId: "prompt_2", text: "Next" });
    await reply(fake, "turn_2");
    await sending;
    turn("turn/started", "thr_1", "turn_2");
    turn("turn/started", "thr_new", "child_2");
    turn("turn/started", "thr_child", "child_3");
    await fake.flush();
    const stopped = mode === "ask" ? [{ threadId: "thr_child", turnId: "child_3" }] : [];
    expect(written(fake, "turn/interrupt").map((message) => message.params)).toEqual(stopped);
    expect(events.filter((event) => event.type === "agent.status" && event.text.includes("sub-agent from Sandboxed mode"))).toEqual(stopped.map(() => expect.objectContaining({ threadId: "thr_1", turnId: "turn_2", tone: "warning" })));
    await adapter.stop();
  });

  it.each(["ask", "sandboxed"] as const)("stops a sub-agent from Sandboxed mode that still works when the room's turn goes on in a stricter one (%s)", async (mode) => {
    const { fake, adapter, events, turn } = await running({ permissionMode: "sandboxed" });
    turn("turn/completed", "thr_1", "turn_1", "completed");
    await adapter.setPermissionMode(mode);
    const steering = adapter.steer({ promptId: "prompt_2", text: "Also this" });
    await reply(fake, "turn_2");
    await steering;
    await fake.flush();
    const stopped = mode === "ask" ? [{ threadId: "thr_child", turnId: "child_1" }] : [];
    expect(written(fake, "turn/interrupt").map((message) => message.params)).toEqual(stopped);
    expect(events.filter((event) => event.type === "agent.status" && event.text.startsWith("A sub-agent from Sandboxed mode"))).toEqual(stopped.map(() => expect.objectContaining({ threadId: "thr_1", turnId: "turn_1", tone: "warning" })));
    await adapter.stop();
  });

  it("gives Codex a message sent while only its sub-agents work, in the same room turn", async () => {
    const { fake, adapter, events, turn } = await running();
    turn("turn/completed", "thr_1", "turn_1", "completed");
    await fake.flush();
    const steering = adapter.steer({ promptId: "prompt_2", text: "Also this" });
    await reply(fake, "turn_2");
    await expect(steering).resolves.toEqual({ turnId: "turn_1" });
    turn("turn/started", "thr_1", "turn_2");
    turn("turn/completed", "thr_child", "child_1", "completed");
    turn("turn/completed", "thr_1", "turn_2", "completed");
    await fake.flush();
    expect(events.filter((event) => event.type === "turn.completed")).toEqual([{ type: "turn.completed", threadId: "thr_1", turnId: "turn_1", status: "completed" }]);
    await adapter.stop();
  });

  it("does not take a late end of an earlier turn for the end of the running one", async () => {
    const { fake, adapter, turn } = await running();
    turn("turn/completed", "thr_1", "turn_0", "interrupted");
    await fake.flush();
    const stopping = adapter.interrupt();
    await reply(fake);
    await stopping;
    expect(written(fake, "turn/interrupt")[0]?.params).toEqual({ threadId: "thr_1", turnId: "turn_1" });
    await adapter.stop();
  });

  it("stops a turn that was asked to stop before Codex had started it, and says when a new mode comes too late for it", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    const events: AgentEvent[] = [];
    void (async () => { for await (const event of adapter.events()) events.push(event); })();
    const sending = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    await fake.flush();
    await adapter.interrupt();
    await adapter.setPermissionMode("ask");
    await expect(adapter.sendPrompt({ promptId: "prompt_2", text: "Next" })).rejects.toThrow("already active");
    expect(written(fake, "turn/interrupt")).toEqual([]);
    await reply(fake);
    await expect(sending).resolves.toEqual({ turnId: "turn_1" });
    expect(written(fake, "turn/interrupt").map((message) => message.params)).toEqual([{ threadId: "thr_1", turnId: "turn_1" }]);
    expect(events).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "mode", text: expect.stringContaining("ask mode applies from its next turn") }));
    await adapter.stop();
  });

  it("starts a turn in the mode chosen while it was asking Codex about plan mode", async () => {
    const fake = scriptedCodex();
    const adapter = await startScripted(fake);
    await adapter.setPermissionMode("plan");
    const sending = adapter.sendPrompt({ promptId: "prompt_1", text: "Go" });
    await fake.flush();
    await adapter.setPermissionMode("ask");
    const [list] = written(fake, "collaborationMode/list");
    fake.send({ id: list?.id as number, result: { data: [] } });
    await fake.flush();
    const [start] = written(fake, "turn/start");
    expect(start?.params).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite" } });
    fake.send({ id: start?.id as number, result: { turn: { id: "turn_1" } } });
    await sending;
    await adapter.stop();
  });
});
