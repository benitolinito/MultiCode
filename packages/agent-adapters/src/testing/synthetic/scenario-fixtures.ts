import type { ThreadResumeParams, ThreadResumeResponse } from "../../generated/codex/index.js";
import type { ThreadItem } from "../../generated/codex/v2/ThreadItem.js";
import type { CommandExecutionStatus } from "../../generated/codex/v2/CommandExecutionStatus.js";
import { type ScenarioName, scenarios } from "../scenarios.js";
import type { ClaudeEntry, CodexEntry, Timeline } from "../timeline.js";
import {
  assistantText,
  assistantToolUse,
  claudeInit,
  claudeTimeline,
  closeCall,
  compactBoundary,
  permission,
  permissionResult,
  prompt,
  result,
  streamText,
  supportedModels,
  syntheticSessionId,
  toolResult,
  usage,
} from "./claude.js";
import {
  agentDelta,
  agentMessage,
  codexHandshake,
  codexRoomThreadConfig,
  codexIn,
  codexKilled,
  codexOut,
  codexThread,
  codexTimeline,
  commandApprovalAnswer,
  commandApprovalRequest,
  compactStart,
  contextCompaction,
  itemCompleted,
  itemStarted,
  turnCompleted,
  turnStart,
  turnStarted,
} from "./codex.js";

/**
 * Hand-built stand-ins for the first recordings, one per scenario and
 * provider, built from the schema-typed builders and the scenarios' own
 * prompts. `fixtures:record -- --synthetic` passes each through the recorder
 * tees and the scrubber (so the committed files have the recorder's exact
 * shape) and writes them under fixtures/<provider>/<version>/, marked
 * synthetic. Real recordings replace them file by file.
 */

interface SyntheticFixture {
  scenario: ScenarioName;
  timeline: Timeline;
  /** The thread a `resumesFrom` scenario continues. */
  resumeThreadId?: string;
}

/** The agent versions the synthetic fixtures stand in for: Codex testedThrough and the current Claude Code. */
const syntheticFixtureVersions = { codex: "0.180.0", claude: "2.1.350" } as const;

const promptOf = (name: ScenarioName, index = 0): string => scenarios[name].prompts[index] ?? "";
/** The command the approval scenarios ask for (see scenarios.ts). */
const outsideCommand = "mkdir -p ../multicode-fixture-outside && touch ../multicode-fixture-outside/approved.txt";

const threadId = "thr_fixture";
const turn1 = { threadId, turnId: "turn_1" };
const turn2 = { threadId, turnId: "turn_2" };

function commandItem(id: string, status: CommandExecutionStatus, exitCode: number | null): Extract<ThreadItem, { type: "commandExecution" }> {
  return {
    type: "commandExecution",
    id,
    pluginId: null,
    scriptPath: null,
    command: outsideCommand,
    cwd: "{{workspace}}",
    processId: null,
    source: "agent",
    status,
    commandActions: [],
    aggregatedOutput: status === "completed" ? "" : null,
    exitCode,
    durationMs: status === "inProgress" ? null : 40,
  };
}

function codexReply(turn: typeof turn1, requestId: number, text: string, reply: string): CodexEntry[] {
  return [
    ...turnStart(requestId, { ...turn, text }),
    agentDelta({ ...turn, itemId: `msg_${turn.turnId}`, delta: reply.slice(0, 2) }),
    agentDelta({ ...turn, itemId: `msg_${turn.turnId}`, delta: reply.slice(2) }),
    itemCompleted({ ...turn, item: agentMessage(`msg_${turn.turnId}`, reply) }),
    turnCompleted({ ...turn, status: "completed" }),
  ];
}

function codexCommand(decision: "accept" | "decline"): CodexEntry[] {
  const name = decision === "accept" ? "command-approved" : "command-declined";
  return [
    ...codexHandshake({ threadId }),
    ...turnStart(5, { ...turn1, text: promptOf(name) }),
    commandApprovalRequest(0, { ...turn1, itemId: "cmd_1", command: outsideCommand, reason: "Writes outside the workspace" }),
    commandApprovalAnswer(0, { decision }),
    ...(decision === "accept"
      ? [itemStarted({ ...turn1, item: commandItem("cmd_1", "inProgress", null) }), itemCompleted({ ...turn1, item: commandItem("cmd_1", "completed", 0) })]
      : [itemCompleted({ ...turn1, item: commandItem("cmd_1", "declined", null) })]),
    itemCompleted({ ...turn1, item: agentMessage("msg_2", decision === "accept" ? "done" : "declined") }),
    turnCompleted({ ...turn1, status: "completed" }),
    codexKilled,
  ];
}

/** The handshake of an adapter resuming `threadId`: thread/resume in place of thread/start. */
function codexResumeHandshake(): CodexEntry[] {
  const handshake = codexHandshake({ threadId }).slice(0, 7);
  const started = codexHandshake({ threadId })[8];
  const startResult = started?.k === "out" ? started.msg.result as Omit<ThreadResumeResponse, "collaborationMode" | "initialTurnsPage" | "turnsBackwardsCursor" | "itemsBackwardsCursor"> : undefined;
  if (!startResult) throw new Error("codexHandshake no longer ends with the thread/start answer");
  return [
    ...handshake,
    codexIn({ id: 4, method: "thread/resume", params: { threadId, cwd: "{{workspace}}", approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write", config: codexRoomThreadConfig, excludeTurns: true } satisfies ThreadResumeParams }),
    codexOut({
      id: 4,
      result: { ...startResult, thread: codexThread(threadId), collaborationMode: null, initialTurnsPage: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null } satisfies ThreadResumeResponse,
    }),
    // A resumed thread keeps the memory mode it was created with, so the adapter turns memories off for it.
    codexIn({ id: 5, method: "thread/memoryMode/set", params: { threadId, mode: "disabled" } }),
    codexOut({ id: 5, result: {} }),
  ];
}

function codexFixtures(): SyntheticFixture[] {
  const at = (scenario: ScenarioName, entries: CodexEntry[]) => {
    const timeline = codexTimeline(scenario, entries);
    return { ...timeline, meta: { ...timeline.meta, agentVersion: syntheticFixtureVersions.codex } };
  };
  return [
    { scenario: "reply", timeline: at("reply", [...codexHandshake({ threadId }), ...codexReply(turn1, 5, promptOf("reply"), "pong"), codexKilled]) },
    { scenario: "command-approved", timeline: at("command-approved", codexCommand("accept")) },
    { scenario: "command-declined", timeline: at("command-declined", codexCommand("decline")) },
    {
      scenario: "compact",
      timeline: at("compact", [
        ...codexHandshake({ threadId }),
        ...codexReply(turn1, 5, promptOf("compact"), "pong"),
        ...compactStart(6, { threadId }),
        // Codex compacts in a turn it opens itself.
        turnStarted(threadId, "turn_c"),
        itemStarted({ threadId, turnId: "turn_c", item: contextCompaction("compact_1") }),
        itemCompleted({ threadId, turnId: "turn_c", item: contextCompaction("compact_1") }),
        turnCompleted({ threadId, turnId: "turn_c", status: "completed" }),
        codexKilled,
      ]),
    },
    {
      scenario: "resume",
      resumeThreadId: threadId,
      timeline: at("resume", [...codexResumeHandshake(), ...codexReply(turn2, 6, promptOf("resume"), "pong"), codexKilled]),
    },
  ];
}

/** system/init as the current Claude Code reports it. */
function claudeInitFrame(): ClaudeEntry {
  const init = claudeInit();
  if (init.k !== "frame") return init;
  return { ...init, frame: { ...init.frame as Record<string, unknown>, claude_code_version: syntheticFixtureVersions.claude } };
}

/** getContextUsage, which the adapter asks after each turn; answered whenever it comes. */
function contextUsage(totalTokens: number): ClaudeEntry {
  return { k: "call", method: "getContextUsage", result: { totalTokens, maxTokens: 190_000, rawMaxTokens: 200_000 } };
}

function claudeReply(text: string, messageId: string, reply: string): ClaudeEntry[] {
  return [
    prompt(text),
    ...(messageId === "msg_1" ? [claudeInitFrame()] : []),
    ...streamText(messageId, [reply.slice(0, 2), reply.slice(2)]),
    assistantText(messageId, reply),
    result("success", usage(12, 2), { text: reply, costUsd: 0.0012 }),
    contextUsage(1_200),
  ];
}

function claudeCommand(decision: "accept" | "decline"): ClaudeEntry[] {
  const bash = { command: outsideCommand, description: "Create a file outside the workspace" };
  return [
    supportedModels(),
    prompt(promptOf(decision === "accept" ? "command-approved" : "command-declined")),
    claudeInitFrame(),
    assistantToolUse("msg_1", "toolu_1", "Bash", bash),
    permission("Bash", bash, "perm_1", "toolu_1"),
    decision === "accept"
      ? permissionResult("perm_1", { behavior: "allow", updatedInput: bash })
      : permissionResult("perm_1", { behavior: "deny", message: "Tool use declined by user" }),
    decision === "accept"
      ? toolResult("toolu_1", "", { toolUseResult: { stdout: "", stderr: "", interrupted: false } })
      : toolResult("toolu_1", "Tool use declined by user", { isError: true }),
    assistantText("msg_2", decision === "accept" ? "done" : "declined"),
    result("success", usage(40, 4), { text: decision === "accept" ? "done" : "declined", costUsd: 0.003 }),
    contextUsage(2_400),
    closeCall,
  ];
}

function claudeFixtures(): SyntheticFixture[] {
  const at = (scenario: ScenarioName, entries: ClaudeEntry[]) => {
    const timeline = claudeTimeline(scenario, entries);
    return { ...timeline, meta: { ...timeline.meta, agentVersion: syntheticFixtureVersions.claude } };
  };
  const question = {
    questions: [{
      question: "Do you prefer tabs or spaces?",
      header: "Indentation",
      options: [{ label: "Tabs", description: "Indent with tabs" }, { label: "Spaces", description: "Indent with spaces" }],
      multiSelect: false,
    }],
  };
  return [
    { scenario: "reply", timeline: at("reply", [supportedModels(), ...claudeReply(promptOf("reply"), "msg_1", "pong"), closeCall]) },
    { scenario: "command-approved", timeline: at("command-approved", claudeCommand("accept")) },
    { scenario: "command-declined", timeline: at("command-declined", claudeCommand("decline")) },
    {
      scenario: "question",
      timeline: at("question", [
        supportedModels(),
        prompt(promptOf("question")),
        claudeInitFrame(),
        assistantToolUse("msg_1", "toolu_q", "AskUserQuestion", question),
        permission("AskUserQuestion", question, "perm_q", "toolu_q"),
        permissionResult("perm_q", { behavior: "allow" }),
        toolResult("toolu_q", "User answered: Tabs"),
        assistantText("msg_2", "Tabs"),
        result("success", usage(30, 1), { text: "Tabs", costUsd: 0.002 }),
        contextUsage(1_800),
        closeCall,
      ]),
    },
    {
      scenario: "compact",
      timeline: at("compact", [
        supportedModels(),
        ...claudeReply(promptOf("compact"), "msg_1", "pong"),
        prompt(promptOf("compact", 1)),
        compactBoundary(),
        result("success", usage(0, 0), { costUsd: 0 }),
        contextUsage(300),
        closeCall,
      ]),
    },
    {
      scenario: "resume",
      resumeThreadId: syntheticSessionId,
      timeline: at("resume", [supportedModels(), ...claudeReply(promptOf("resume"), "msg_1", "pong"), closeCall]),
    },
  ];
}

export function syntheticFixtures(): SyntheticFixture[] {
  return [...codexFixtures(), ...claudeFixtures()];
}
