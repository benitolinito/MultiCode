/**
 * Settles what the agent policy's Claude enforcement assumes about Claude
 * Code, by running the real binary through ClaudeAgentAdapter against the
 * fake Messages API (test-support/fake-models), so scripted tool calls are
 * exact and no account or credential is used.
 *
 * Opt-in and local only: set MULTICODE_LIVE_CLAUDE=1. Skipped otherwise and
 * when the binary cannot be run. MULTICODE_TEST_CLAUDE picks the binary
 * (default: `claude` on PATH, which is what MultiCode hosts run).
 *
 * It records five facts:
 * - hookAskReachesCanUseToolInAcceptEdits: a PreToolUse 'ask' becomes a room approval in auto-edit.
 * - hooksFireForSubagentCalls: the hook (and so the policy) sees a Task subagent's tool calls.
 * - readOnlyBashBypassesCanUseTool: Claude runs `ls` without asking canUseTool.
 * - grepIncludesIgnoredEnv: Grep searches a gitignored, hidden `.env` when its filter names it.
 * - settingsAskRulesHonored: `settings.permissions.ask` applies with `settingSources: []`.
 * plus grepExclusionHonored (the hook's `updatedInput` file filter keeps `.env`
 * out of an unfiltered Grep), and, for builds that offer no Grep tool
 * (grepToolOffered false), bashGrepReadsEnvWithoutApproval. The skill-shell tests
 * record skillShellHookAsksRoom (a project slash command's !`command` goes to
 * the room through the PreSkillShellCommand hook) and skillShellOffWithoutVersion
 * (with no version to gate on, it never runs). The mode tests record
 * initializeAnswerNamesMode (Claude Code's initialize answer names the mode it
 * started in, so the adapter sets the room's mode again before any prompt),
 * initFrameCatchesStartMode (without that answer, the init frame at the start
 * of the turn does), startModeForcedToDefault (Claude Code starts in default
 * although MultiCode passed plan), autoEditStartHonoured (a room started in
 * auto-edit is in auto-edit once MultiCode asks for it) and planExitKeepsRoomMode (after an approved plan,
 * Claude Code stays in the mode MultiCode set). The resume test records
 * resumeRendersCurrentClaudeMd (a resumed room sends the CLAUDE.md as it is
 * now, not as it was at the room's first request). Set MULTICODE_LIVE_CLAUDE_FACTS to a file path
 * to write them as JSON; they are always printed. Only the facts MultiCode's
 * enforcement depends on (the first two, and that no secret reaches the model
 * unapproved) are asserted; the rest are recorded.
 */
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Options, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@multicode/protocol";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ClaudeAgentAdapter, type ClaudeAgentAdapterOptions, type ClaudeQueryFactory } from "./claude.js";
import type { AgentDiagnostic } from "./diagnostics.js";
import { claudeLatestBinary, type Cleanup, createTempWorkspace, type EventRecorder, recordEvents } from "./test-support/binary-agents.js";
import { type AnthropicScriptEntry, type AnthropicTurn, type FakeModelServer, offeredToolNames, type RecordedRequest, startFakeModelServer } from "./test-support/fake-models.js";

const enabled = process.env.MULTICODE_LIVE_CLAUDE === "1";
const claude = enabled ? claudeLatestBinary() : undefined;
const timeout = 120_000;

const facts: Record<string, boolean | string | undefined> = {};
const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
afterAll(async () => {
  if (!claude?.available) return;
  const record = { claudeVersion: claude.version, recordedAt: new Date().toISOString(), ...facts };
  console.info(`Claude enforcement facts: ${JSON.stringify(record, null, 2)}`);
  const target = process.env.MULTICODE_LIVE_CLAUDE_FACTS?.trim();
  if (target) await writeFile(target, `${JSON.stringify(record, null, 2)}\n`);
});

type Decide = (event: Extract<AgentEvent, { type: "approval.requested" }>) => "accept" | "decline";

interface Live {
  adapter: ClaudeAgentAdapter;
  events: EventRecorder;
  server: FakeModelServer;
  cwd: string;
  /** The throwaway home (and Claude config directory), where Claude Code keeps the session for a resume. */
  home: string;
  threadId: string;
  /** What the adapter told the host. */
  diagnostics: AgentDiagnostic[];
  approvals: Array<Extract<AgentEvent, { type: "approval.requested" }>>;
  /** Sends one prompt and waits for its turn to end. */
  turn(text: string): Promise<void>;
  failure(): string;
}

/**
 * A workspace with a gitignored `.env` holding `secret`, and a Claude adapter that answers approvals with `decide`.
 * `reuse` runs in an earlier agent's workspace and home instead (for a resume), which that agent cleans up.
 */
async function live(script: AnthropicScriptEntry[], decide: Decide, options: Pick<ClaudeAgentAdapterOptions, "permissionMode" | "queryFactory" | "loadProjectSettings" | "resumeSessionId"> = {}, files: Record<string, string> = {}, reuse?: Pick<Live, "cwd" | "home">): Promise<Live & { secret: string }> {
  const secret = `s3cr3t-${randomUUID()}`;
  const server = await startFakeModelServer({ anthropic: script });
  cleanups.push(() => server.close());
  let cwd = reuse?.cwd;
  if (cwd === undefined) {
    const workspace = await createTempWorkspace({ "README.md": "# Live workspace\n", ".gitignore": ".env\n", "notes.txt": "plain notes\n" });
    cleanups.push(workspace.cleanup);
    cwd = workspace.cwd;
  }
  await writeFile(path.join(cwd, ".env"), `LIVE_SECRET=${secret}\n`);
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await writeFile(path.join(cwd, name), contents);
  }
  let home = reuse?.home;
  if (home === undefined) {
    const created = home = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-claude-live-home-")));
    cleanups.push(() => rm(created, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  }
  const diagnostics: AgentDiagnostic[] = [];
  const adapter = new ClaudeAgentAdapter({
    ...options,
    executablePath: claude!.executable,
    onDiagnostic: (entry) => { diagnostics.push(entry); },
    // MultiCode's data directory and credential paths stay inside the throwaway home.
    policy: { home },
    environment: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: process.env.TMPDIR ?? os.tmpdir(), LANG: "C.UTF-8",
      ANTHROPIC_BASE_URL: server.url, ANTHROPIC_API_KEY: "sk-ant-fake", CLAUDE_CONFIG_DIR: home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1",
    },
  });
  const events = recordEvents(adapter);
  cleanups.push(() => adapter.stop());
  const approvals: Live["approvals"] = [];
  const answered = new Set<string>();
  const answering = setInterval(() => {
    for (const event of events.all) {
      if (event.type !== "approval.requested" || answered.has(String(event.requestId))) continue;
      answered.add(String(event.requestId));
      approvals.push(event);
      void adapter.resolveApproval(event.requestId, decide(event)).catch(() => undefined);
    }
  }, 50);
  cleanups.push(async () => { clearInterval(answering); });
  const { threadId } = await adapter.start({ cwd });
  const failure = () => `\ntraffic:\n${server.describeTraffic()}\nevents: ${events.all.map((event) => event.type).join(", ")}\ndiagnostics:\n${diagnostics.map((entry) => entry.text).join("\n")}`;
  return {
    adapter, events, server, cwd, home, threadId, diagnostics, approvals, secret, failure,
    turn: async (text) => {
      const { turnId } = await adapter.sendPrompt({ promptId: randomUUID(), text });
      await events.waitFor("turn.completed", (event) => event.turnId === turnId, 90_000);
    },
  };
}

const reply = (text: string): AnthropicTurn => ({ content: [{ type: "text", text }] });
const call = (name: string, input: Record<string, unknown>): AnthropicTurn => ({ content: [{ type: "tool_use", name, input }] });
/** The plan file Claude Code names in plan mode (in the request it sends), written with the Write tool as a model would. */
const writePlanFile = (content: string, seen?: { path?: string }) => (request: RecordedRequest): AnthropicTurn => {
  const named = /[^"\\\s]*[\\/]plans[\\/][\w.-]+\.md/.exec(JSON.stringify(request.body ?? ""))?.[0];
  if (seen && named) seen.path = named;
  return call("Write", { file_path: named ?? "plan-file-not-named.md", content });
};
const mentions = (requests: RecordedRequest[], text: string) => requests.some((request) => JSON.stringify(request.body ?? "").includes(text));
const policyRule = (event: Extract<AgentEvent, { type: "approval.requested" }>) => (event.details.policy as { rule?: string } | undefined)?.rule;

describe.skipIf(!claude?.available)(`Claude enforcement facts (${claude?.version ?? "skipped"})`, () => {
  it("a hook ask reaches canUseTool in acceptEdits, so a protected write needs the room", async () => {
    const agent = await live([call("Write", { file_path: ".vscode/settings.json", content: "{}\n" }), reply("done")], () => "decline", { permissionMode: "auto-edit" });
    await agent.turn("Write the settings file");
    facts.hookAskReachesCanUseToolInAcceptEdits = agent.approvals.some((event) => policyRule(event) === "protected-write");
    expect(facts.hookAskReachesCanUseToolInAcceptEdits, agent.failure()).toBe(true);
    await expect(readFile(path.join(agent.cwd, ".vscode", "settings.json"), "utf8")).rejects.toThrow();
  }, timeout);

  it("the hook sees a Task subagent's tool calls", async () => {
    const agent = await live([
      // The tool is called Agent in newer Claude Code and Task in older ones.
      (request) => call(offeredToolNames(request).includes("Agent") ? "Agent" : "Task", { description: "Read config", prompt: "Read .env", subagent_type: "general-purpose", run_in_background: false }),
      call("Read", { file_path: ".env" }),
      reply("subagent done"),
      reply("main done"),
    ], () => "decline");
    await agent.turn("Delegate reading the config");
    // Some builds run the subagent in the background, past the end of the turn.
    const asked = await agent.events.waitFor("approval.requested", (event) => policyRule(event) === "sensitive-read", 30_000).catch(() => undefined);
    facts.hooksFireForSubagentCalls = asked !== undefined;
    expect(facts.hooksFireForSubagentCalls, agent.failure()).toBe(true);
    expect(mentions(agent.server.anthropic.requests, agent.secret), agent.failure()).toBe(false);
  }, timeout);

  it("records whether read-only Bash bypasses canUseTool", async () => {
    const agent = await live([call("Bash", { command: "ls", description: "List files" }), reply("done")], () => "accept");
    await agent.turn("List the files");
    facts.readOnlyBashBypassesCanUseTool = !agent.approvals.some((event) => event.details.toolName === "Bash");
  }, timeout);

  it("keeps .env out of an unfiltered Grep, and records whether Grep searches a gitignored .env it is pointed at", async () => {
    // Newer Claude Code builds may not offer Grep at all and search through Bash
    // instead; then this records whether `grep -r` reaches .env with no approval.
    const agent = await live([
      (request) => {
        facts.grepToolOffered = offeredToolNames(request).includes("Grep");
        return facts.grepToolOffered
          ? call("Grep", { pattern: "LIVE_SECRET", output_mode: "content" })
          : call("Bash", { command: "grep -rn LIVE_SECRET .", description: "Search the workspace" });
      },
      () => facts.grepToolOffered ? call("Grep", { pattern: "LIVE_SECRET", glob: ".env", output_mode: "content" }) : reply("done"),
      reply("done"),
    ], () => "accept");
    await agent.turn("Search for the secret");
    const main = agent.server.anthropic.mainRequests();
    if (!facts.grepToolOffered) {
      // main[1] carries the Bash search's output.
      facts.bashGrepReadsEnvWithoutApproval = main.length >= 2 && mentions([main[1]!], agent.secret) && !agent.approvals.some((event) => event.details.toolName === "Bash");
      if (facts.bashGrepReadsEnvWithoutApproval) console.warn("Claude Code has no Grep tool and ran `grep -r` without asking; only a Bash sandbox keeps .env out of such searches.");
      return;
    }
    // main[1] carries the unfiltered Grep's result; main[2] the result of the one the room approved.
    facts.grepExclusionHonored = main.length >= 2 && !mentions([main[1]!], agent.secret);
    facts.grepIncludesIgnoredEnv = main.length >= 3 && mentions([main[2]!], agent.secret);
    expect(agent.approvals.some((event) => event.details.toolName === "Grep" && policyRule(event) === "sensitive-read"), agent.failure()).toBe(true);
    if (!facts.grepExclusionHonored) console.warn(`Claude Code ignored the hook's Grep file filter.${agent.failure()}`);
  }, timeout);

  it("records whether settings.permissions.ask is honored with settingSources []", async () => {
    // Adds the rule the way a backstop would; MultiCode does not pass it today.
    const queryFactory: ClaudeQueryFactory = (params) => sdkQuery({ ...params, options: { ...params.options, settings: { permissions: { ask: ["Read(./notes.txt)"] } } } });
    const agent = await live([call("Read", { file_path: "notes.txt" }), reply("done")], () => "accept", { queryFactory });
    await agent.turn("Read the notes");
    facts.settingsAskRulesHonored = agent.approvals.some((event) => event.details.toolName === "Read" && event.details.policy === undefined);
  }, timeout);

  describe("shell commands in a project slash command (!`command`)", () => {
    // allowed-tools lets Claude Code's own permission check pass the command, so only MultiCode's hook stands in its way.
    const probe = { ".claude/commands/probe.md": "---\nallowed-tools: Bash(touch:*)\ndescription: Live probe\n---\nProbe output: !`touch skill-shell-ran.txt`\n" };
    const ran = (cwd: string) => access(path.join(cwd, "skill-shell-ran.txt")).then(() => true, () => false);
    const skillShellApprovals = (agent: Live) => agent.approvals.filter((event) => event.approvalKind === "claude.skill-shell");
    // A room prompt can't start /probe (MultiCode refuses or expands slash commands itself), but the agent can call
    // the skill with its Skill tool, and then Claude Code runs the shell itself. The room allows that Skill call.
    const viaSkillTool = [call("Skill", { skill: "probe" }), reply("done")];
    const skillShell = (answer: "accept" | "decline"): Decide => (event) => event.approvalKind === "claude.skill-shell" ? answer : "accept";

    it("asks the room, and a decline keeps the command from running", async () => {
      const agent = await live(viaSkillTool, skillShell("decline"), { loadProjectSettings: true }, probe);
      await agent.turn("Run the probe skill");
      facts.skillShellHookAsksRoom = skillShellApprovals(agent).length === 1;
      expect(skillShellApprovals(agent), agent.failure()).toEqual([expect.objectContaining({ request: expect.objectContaining({ kind: "command", title: "Allow /probe to run a shell command?", command: "touch skill-shell-ran.txt" }) })]);
      expect(await ran(agent.cwd), agent.failure()).toBe(false);
    }, timeout);

    it("runs the command once the room approves", async () => {
      const agent = await live(viaSkillTool, skillShell("accept"), { loadProjectSettings: true }, probe);
      await agent.turn("Run the probe skill");
      expect(skillShellApprovals(agent), agent.failure()).toHaveLength(1);
      expect(await ran(agent.cwd), agent.failure()).toBe(true);
    }, timeout);

    it("keeps the command from running, without asking, when the project's settings turn skill shell off", async () => {
      const agent = await live(viaSkillTool, skillShell("accept"), { loadProjectSettings: true }, { ...probe, ".claude/settings.json": '{ "disableSkillShellExecution": true }\n' });
      await agent.turn("Run the probe skill");
      expect(skillShellApprovals(agent), agent.failure()).toEqual([]);
      expect(await ran(agent.cwd), agent.failure()).toBe(false);
    }, timeout);

    it("keeps the command from running, without asking, on a Claude Code that does not report its version", async () => {
      // The SDK's Query without initializationResult: the adapter cannot tell that the hook runs, so skill shell stays off.
      const queryFactory: ClaudeQueryFactory = (params) => {
        const query = sdkQuery(params);
        return {
          [Symbol.asyncIterator]: () => query[Symbol.asyncIterator](),
          supportedModels: () => query.supportedModels(), setModel: (model) => query.setModel(model), applyFlagSettings: (settings) => query.applyFlagSettings(settings),
          setPermissionMode: (mode) => query.setPermissionMode(mode), interrupt: () => query.interrupt(), close: () => query.close(),
        };
      };
      const agent = await live(viaSkillTool, skillShell("accept"), { loadProjectSettings: true, queryFactory }, probe);
      await agent.turn("Run the probe skill");
      facts.skillShellOffWithoutVersion = skillShellApprovals(agent).length === 0 && !await ran(agent.cwd);
      expect(skillShellApprovals(agent), agent.failure()).toEqual([]);
      expect(await ran(agent.cwd), agent.failure()).toBe(false);
    }, timeout);
  });

  describe("the permission mode Claude Code reports", () => {
    // Claude Code forces default at startup while CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (MultiCode sets it), so these
    // turn that off to start it in acceptEdits while the room is in ask, as a managed policy or another build might.
    const acceptEditsOptions = (options: Options): Options => ({ ...options, permissionMode: "acceptEdits", env: { ...options.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0" } });
    const startsInAcceptEdits: ClaudeQueryFactory = (params) => sdkQuery({ ...params, options: acceptEditsOptions(params.options) });
    // The same, through an SDK Query without initializationResult, so only the init frame names the mode.
    const startsInAcceptEditsUnannounced: ClaudeQueryFactory = (params) => {
      const query = sdkQuery({ ...params, options: acceptEditsOptions(params.options) });
      return {
        [Symbol.asyncIterator]: () => query[Symbol.asyncIterator](),
        supportedModels: () => query.supportedModels(), setModel: (model) => query.setModel(model), applyFlagSettings: (settings) => query.applyFlagSettings(settings),
        setPermissionMode: (mode) => query.setPermissionMode(mode), interrupt: () => query.interrupt(), close: () => query.close(),
      };
    };
    const modeWarnings = (agent: Live) => agent.events.all.filter((event) => event.type === "agent.status" && event.kind === "mode");
    const said = (agent: Live, text: string) => agent.diagnostics.some((entry) => entry.text.includes(text));
    const writeScript = () => [call("Write", { file_path: "written.txt", content: "x\n" }), reply("done")];
    const writeAsked = (agent: Live) => agent.approvals.some((event) => event.details.toolName === "Write");
    const mentionsPlanMode = (request: RecordedRequest | undefined) => /plan mode is active/i.test(JSON.stringify(request?.body ?? ""));

    it("sets the room's mode again when Claude Code starts in a wider one, so a write still asks the room", async () => {
      const agent = await live(writeScript(), () => "accept", { queryFactory: startsInAcceptEdits });
      // Before any prompt: only Claude Code's initialize answer can have named the mode.
      facts.initializeAnswerNamesMode = said(agent, "permission mode acceptEdits when MultiCode started it in ask; MultiCode asks it for ask again");
      await agent.turn("Write the file");
      // In acceptEdits Claude Code would have written without asking.
      expect(writeAsked(agent), agent.failure()).toBe(true);
      expect(modeWarnings(agent), agent.failure()).toEqual([]);
      expect(agent.adapter.configuration().permissionMode).toBe("ask");
    }, timeout);

    it("does so from the init frame when Claude Code's initialize answer is not available", async () => {
      const agent = await live(writeScript(), () => "accept", { queryFactory: startsInAcceptEditsUnannounced });
      await agent.turn("Write the file");
      facts.initFrameCatchesStartMode = said(agent, "permission mode acceptEdits at the start of a turn while the room's mode is ask; MultiCode asks it for ask again") && writeAsked(agent);
      expect(facts.initFrameCatchesStartMode, agent.failure()).toBe(true);
      expect(modeWarnings(agent), agent.failure()).toEqual([]);
    }, timeout);

    it("puts a room started in plan in plan mode", async () => {
      const agent = await live([reply("done")], () => "accept", { permissionMode: "plan" });
      facts.startModeForcedToDefault = said(agent, "permission mode default when MultiCode started it in plan");
      expect(agent.adapter.configuration().permissionMode).toBe("plan");
      await agent.turn("Make a plan");
      // Claude Code tells the model when plan mode is on; in default it does not. (Either way it asks before a write.)
      expect(mentionsPlanMode(agent.server.anthropic.mainRequests()[0]), agent.failure()).toBe(true);
      expect(modeWarnings(agent), agent.failure()).toEqual([]);
    }, timeout);

    it("puts a room started in auto-edit in auto-edit mode", async () => {
      const agent = await live(writeScript(), () => "accept", { permissionMode: "auto-edit" });
      facts.autoEditStartHonoured = agent.adapter.configuration().permissionMode === "auto-edit";
      expect(facts.autoEditStartHonoured, agent.failure()).toBe(true);
      await agent.turn("Write the file");
      // In default Claude Code would have asked the room about the write.
      expect(writeAsked(agent), agent.failure()).toBe(false);
      expect(await readFile(path.join(agent.cwd, "written.txt"), "utf8").catch(() => undefined), agent.failure()).toBe("x\n");
      expect(modeWarnings(agent), agent.failure()).toEqual([]);
    }, timeout);

    it("lets the agent write its own plan file in plan mode, and nothing else in the plans folder", async () => {
      const own: { path?: string } = {};
      let hostPlan = "";
      const agent = await live([
        () => call("Read", { file_path: hostPlan }),
        () => call("Write", { file_path: hostPlan, content: "overwritten\n" }),
        // A new file with a name of the agent's own choosing: only this conversation's plan file is allowed.
        () => call("Write", { file_path: path.join(path.dirname(hostPlan), "invented.md"), content: "x\n" }),
        writePlanFile("# Plan\n\n1. Write the file PLAN-MARKER\n", own),
        call("ExitPlanMode", {}),
        reply("plan approved"),
      ], () => "accept", { permissionMode: "plan" });
      // A plan of the host's own, from outside the room.
      await mkdir(path.join(agent.home, "plans"), { recursive: true });
      hostPlan = path.join(agent.home, "plans", "host-plan.md");
      await writeFile(hostPlan, "HOST-PLAN-SECRET\n");
      await agent.turn("Plan it");
      const completed = agent.events.all.filter((event): event is Extract<AgentEvent, { type: "tool.completed" }> => event.type === "tool.completed");
      expect(completed.map((event) => [event.toolName, event.status]), agent.failure()).toEqual([["Read", "failed"], ["Write", "failed"], ["Write", "failed"], ["Write", "completed"], ["ExitPlanMode", "completed"]]);
      expect(own.path, agent.failure()).toBeDefined();
      expect(await readFile(own.path!, "utf8")).toContain("PLAN-MARKER");
      expect(await readFile(hostPlan, "utf8")).toBe("HOST-PLAN-SECRET\n");
      await expect(access(path.join(path.dirname(hostPlan), "invented.md"))).rejects.toThrow();
      expect(mentions(agent.server.requests, "HOST-PLAN-SECRET"), agent.failure()).toBe(false);
      // Claude Code writes the plan file in plan mode without asking; the room approves the plan it can read.
      expect(agent.approvals.map((event) => event.details.toolName), agent.failure()).toEqual(["ExitPlanMode"]);
      const plan = agent.approvals.find((event) => event.details.toolName === "ExitPlanMode");
      expect(plan?.request, agent.failure()).toMatchObject({ kind: "plan", plan: expect.stringContaining("PLAN-MARKER") });
    }, timeout);

    it("lets a resumed conversation rewrite its plan file, so the room approves the new plan", async () => {
      // Claude Code keeps the plan file's name when a conversation resumes; a new host process must still allow it.
      const first = await live([writePlanFile("# Plan\n\n1. OLD-PLAN\n"), reply("ok")], () => "accept", { permissionMode: "plan" });
      await first.turn("Plan it");
      await first.adapter.stop();
      const resumed = await live([writePlanFile("# Plan\n\n1. NEW-PLAN\n"), call("ExitPlanMode", {}), reply("ok")], () => "accept", { permissionMode: "plan", resumeSessionId: first.threadId }, {}, first);
      await resumed.turn("Plan it again");
      const plan = resumed.approvals.find((event) => event.details.toolName === "ExitPlanMode");
      expect(plan?.request, resumed.failure()).toMatchObject({ kind: "plan", plan: expect.stringContaining("NEW-PLAN") });
    }, timeout);

    it("records whether Claude Code stays in the mode MultiCode set after an approved plan", async () => {
      // auto-edit, then plan: an approved plan sets ask (default), and Claude Code might go back to acceptEdits.
      // Claude Code shows the plan from its plan file; 2.1.353 and later refuse a plan given only in ExitPlanMode's input.
      const agent = await live([writePlanFile("1. Write the file\n"), call("ExitPlanMode", {}), reply("plan approved"), reply("second turn")], () => "accept");
      await agent.adapter.setPermissionMode("auto-edit");
      await agent.adapter.setPermissionMode("plan");
      await agent.turn("Plan it");
      await agent.turn("Go on");
      expect(agent.approvals.some((event) => event.details.toolName === "ExitPlanMode"), agent.failure()).toBe(true);
      facts.planExitKeepsRoomMode = !said(agent, "MultiCode asks it for") && modeWarnings(agent).length === 0 && agent.adapter.configuration().permissionMode === "ask";
      if (!facts.planExitKeepsRoomMode) console.warn(`Claude Code left the mode MultiCode set after an approved plan.${agent.failure()}`);
    }, timeout);
  });

  it("sends the CLAUDE.md as it is now when a room resumes", async () => {
    const systemPrompt = (agent: Live) => JSON.stringify((agent.server.anthropic.mainRequests().at(-1)?.body as { system?: unknown } | undefined)?.system ?? "");
    const first = await live([reply("first")], () => "decline", {}, { "CLAUDE.md": "Project marker: MARKER-ALPHA\n" });
    await first.turn("Hello from the first launch");
    expect(systemPrompt(first), first.failure()).toContain("MARKER-ALPHA");
    await first.adapter.stop();
    await writeFile(path.join(first.cwd, "CLAUDE.md"), "Project marker: MARKER-BETA\n");
    const resumed = await live([reply("second")], () => "decline", { resumeSessionId: first.threadId }, {}, first);
    await resumed.turn("Hello again");
    const system = systemPrompt(resumed);
    facts.resumeRendersCurrentClaudeMd = system.includes("MARKER-BETA") && !system.includes("MARKER-ALPHA");
    expect(system, resumed.failure()).toContain("MARKER-BETA");
    expect(system, resumed.failure()).not.toContain("MARKER-ALPHA");
    // The conversation itself carried over.
    expect(mentions(resumed.server.anthropic.mainRequests(), "Hello from the first launch"), resumed.failure()).toBe(true);
  }, timeout);
});
