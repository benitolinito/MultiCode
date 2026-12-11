import { ClaudeAgentAdapter } from "./claude.js";
import { CodexAppServerAdapter } from "./codex.js";
import { playClaude } from "./testing/claude-player.js";
import { playCodex } from "./testing/codex-player.js";
import { type AdapterContractHarness, type ContractCase, contractPrompts, describeAdapterContract } from "./testing/contract.js";
import {
  assistantText,
  assistantToolUse,
  claudeInit,
  claudeTimeline,
  closeCall,
  compactBoundary,
  interruptCall,
  permission,
  permissionResult,
  prompt,
  result,
  streamEnd,
  streamText,
  supportedModels,
  toolResult,
  usage,
} from "./testing/synthetic/claude.js";
import {
  agentDelta,
  agentMessage,
  codexExited,
  codexHandshake,
  codexIn,
  codexKilled,
  codexOut,
  codexTimeline,
  commandApprovalAnswer,
  commandApprovalRequest,
  compactStart,
  contextCompaction,
  itemCompleted,
  itemStarted,
  serverRequestResolved,
  turnCompleted,
  turnInterrupt,
  turnStart,
  turnStarted,
  turnSteer,
} from "./testing/synthetic/codex.js";
import type { ClaudeTimeline, CodexTimeline } from "./testing/timeline.js";

const quiet = () => undefined;

// Codex: the adapter's own requests use ids 1 to 3 for the handshake, then 4 onwards.
const threadId = "thr_contract";
const turn1 = { threadId, turnId: "turn_1" };
const turn2 = { threadId, turnId: "turn_2" };
const outsideCommand = "touch ../multicode-contract-outside.txt";

function codexReply(turn: { threadId: string; turnId: string }, requestId: number, text: string, itemId: string, chunks: readonly string[]) {
  return [
    ...turnStart(requestId, { ...turn, text }),
    ...chunks.map((delta) => agentDelta({ ...turn, itemId, delta })),
    itemCompleted({ ...turn, item: agentMessage(itemId, chunks.join("")) }),
    turnCompleted({ ...turn, status: "completed" }),
  ];
}

const codexHarness: AdapterContractHarness<CodexTimeline> = {
  provider: "codex",
  create: (timeline, context) => {
    const player = playCodex(timeline, context);
    return { adapter: new CodexAppServerAdapter({ spawnProcess: player.spawn, onDiagnostic: quiet }), player };
  },
  timelines: {
    reply: codexTimeline("reply", [
      ...codexHandshake({ threadId }),
      ...codexReply(turn1, 4, contractPrompts.reply, "msg_1", ["po", "ng"]),
      codexKilled,
    ]),
    twoReplies: codexTimeline("two-replies", [
      ...codexHandshake({ threadId }),
      ...codexReply(turn1, 4, contractPrompts.reply, "msg_1", ["po", "ng"]),
      ...codexReply(turn2, 5, contractPrompts.second, "msg_2", ["pi", "ng"]),
      codexKilled,
    ]),
    approval: (decision) => codexTimeline(`approval-${decision}`, [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.approval }),
      commandApprovalRequest(0, { ...turn1, itemId: "cmd_1", command: outsideCommand, reason: "Writes outside the workspace" }),
      commandApprovalAnswer(0, { decision }),
      itemCompleted({ ...turn1, item: agentMessage("msg_1", decision === "accept" ? "done" : "declined") }),
      turnCompleted({ ...turn1, status: "completed" }),
      codexKilled,
    ]),
    approvalThenInterrupt: codexTimeline("approval-then-interrupt", [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.approval }),
      commandApprovalRequest(0, { ...turn1, itemId: "cmd_1", command: outsideCommand }),
      ...turnInterrupt(5, turn1),
      // Codex withdraws the request it will no longer wait for.
      serverRequestResolved({ threadId, requestId: 0 }),
      turnCompleted({ ...turn1, status: "interrupted" }),
      codexKilled,
    ]),
    interrupt: codexTimeline("interrupt", [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.count }),
      agentDelta({ ...turn1, itemId: "msg_1", delta: "1\n2\n" }),
      ...turnInterrupt(5, turn1),
      turnCompleted({ ...turn1, status: "interrupted" }),
      codexKilled,
    ]),
    steer: codexTimeline("steer", [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.count }),
      agentDelta({ ...turn1, itemId: "msg_1", delta: "1\n" }),
      ...turnSteer(5, { ...turn1, text: contractPrompts.steer }),
      itemCompleted({ ...turn1, item: agentMessage("msg_1", "1\n") }),
      agentDelta({ ...turn1, itemId: "msg_2", delta: "steered" }),
      itemCompleted({ ...turn1, item: agentMessage("msg_2", "steered") }),
      turnCompleted({ ...turn1, status: "completed" }),
      codexKilled,
    ]),
    exitMidTurn: codexTimeline("exit-mid-turn", [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.reply }),
      agentDelta({ ...turn1, itemId: "msg_1", delta: "po" }),
      codexExited(1),
    ]),
    compact: codexTimeline("compact", [
      ...codexHandshake({ threadId }),
      ...compactStart(4, { threadId }),
      // Codex compacts in a turn it opens itself.
      turnStarted(threadId, "turn_c"),
      itemStarted({ threadId, turnId: "turn_c", item: contextCompaction("compact_1") }),
      itemCompleted({ threadId, turnId: "turn_c", item: contextCompaction("compact_1") }),
      turnCompleted({ threadId, turnId: "turn_c", status: "completed" }),
      codexKilled,
    ]),
    question: codexTimeline("question", [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.question }),
      codexOut({
        id: 0,
        method: "item/tool/requestUserInput",
        params: {
          ...turn1,
          itemId: "ask_1",
          isBlocking: true,
          questions: [{
            id: "indent",
            header: "Indentation",
            question: "Do you prefer tabs or spaces?",
            isOther: false,
            isSecret: false,
            options: [{ label: "Tabs", description: "" }, { label: "Spaces", description: "" }],
          }],
        },
      }),
      codexIn({ id: 0, result: { answers: { indent: { answers: ["Tabs"] } } } }),
      itemCompleted({ ...turn1, item: agentMessage("msg_1", "Tabs") }),
      turnCompleted({ ...turn1, status: "completed" }),
      codexKilled,
    ]),
  },
  knownGaps: new Set<ContractCase>([
    // When Codex exits mid-turn the adapter emits agent.exited with no turn.completed, so the turn stays open
    // (codex-parity-status / host-engine).
    "exit-mid-turn",
  ]),
};

const bash = { command: outsideCommand, description: "Create a file outside the workspace" };
const question = {
  questions: [{
    question: "Do you prefer tabs or spaces?",
    header: "Indentation",
    options: [{ label: "Tabs", description: "Indent with tabs" }, { label: "Spaces", description: "Indent with spaces" }],
    multiSelect: false,
  }],
};

const claudeHarness: AdapterContractHarness<ClaudeTimeline> = {
  provider: "claude",
  create: (timeline, context) => {
    const player = playClaude(timeline, context);
    return { adapter: new ClaudeAgentAdapter({ queryFactory: player.queryFactory, onDiagnostic: quiet, environment: {} }), player };
  },
  timelines: {
    reply: claudeTimeline("reply", [
      supportedModels(),
      prompt(contractPrompts.reply),
      claudeInit(),
      ...streamText("msg_1", ["po", "ng"]),
      assistantText("msg_1", "pong"),
      result("success", usage(10, 2), { text: "pong" }),
      closeCall,
    ]),
    twoReplies: claudeTimeline("two-replies", [
      supportedModels(),
      prompt(contractPrompts.reply),
      claudeInit(),
      ...streamText("msg_1", ["po", "ng"]),
      assistantText("msg_1", "pong"),
      result("success", usage(10, 2), { text: "pong", costUsd: 0.001 }),
      prompt(contractPrompts.second),
      ...streamText("msg_2", ["pi", "ng"]),
      assistantText("msg_2", "ping"),
      result("success", usage(20, 2), { text: "ping", costUsd: 0.002 }),
      closeCall,
    ]),
    approval: (decision) => claudeTimeline(`approval-${decision}`, [
      supportedModels(),
      prompt(contractPrompts.approval),
      claudeInit(),
      assistantToolUse("msg_1", "toolu_1", "Bash", bash),
      permission("Bash", bash, "perm_1", "toolu_1"),
      decision === "accept"
        ? permissionResult("perm_1", { behavior: "allow", updatedInput: bash })
        : permissionResult("perm_1", { behavior: "deny", message: "Tool use declined by user" }),
      decision === "accept"
        ? toolResult("toolu_1", "", { toolUseResult: { stdout: "", stderr: "", interrupted: false } })
        : toolResult("toolu_1", "Tool use declined by user", { isError: true }),
      assistantText("msg_2", decision === "accept" ? "done" : "declined"),
      result("success"),
      closeCall,
    ]),
    approvalThenInterrupt: claudeTimeline("approval-then-interrupt", [
      supportedModels(),
      prompt(contractPrompts.approval),
      claudeInit(),
      assistantToolUse("msg_1", "toolu_1", "Bash", bash),
      permission("Bash", bash, "perm_1", "toolu_1"),
      interruptCall,
      // The adapter denies what is pending once the interrupt is sent.
      permissionResult("perm_1", { behavior: "deny", message: "Turn interrupted" }),
      result("error_during_execution"),
      closeCall,
    ]),
    interrupt: claudeTimeline("interrupt", [
      supportedModels(),
      prompt(contractPrompts.count),
      claudeInit(),
      ...streamText("msg_1", ["1\n", "2\n"]),
      interruptCall,
      // Claude Code reports the abort as an error result, which the adapter must not pass on as agent.error.
      result("error_during_execution"),
      closeCall,
    ]),
    steer: claudeTimeline("steer", [
      supportedModels(),
      prompt(contractPrompts.count),
      claudeInit(),
      ...streamText("msg_1", ["1\n"]),
      // Claude has no in-place steer: the adapter interrupts and continues the same turn with the steer.
      interruptCall,
      result("error_during_execution"),
      prompt(contractPrompts.steer),
      ...streamText("msg_2", ["steered"]),
      assistantText("msg_2", "steered"),
      result("success", usage(30, 1), { text: "steered", costUsd: 0.002 }),
      closeCall,
    ]),
    exitMidTurn: claudeTimeline("exit-mid-turn", [
      supportedModels(),
      prompt(contractPrompts.reply),
      claudeInit(),
      ...streamText("msg_1", ["po"]),
      streamEnd("Claude Code process exited with code 1"),
    ]),
    question: claudeTimeline("question", [
      supportedModels(),
      prompt(contractPrompts.question),
      claudeInit(),
      assistantToolUse("msg_1", "toolu_q", "AskUserQuestion", question),
      permission("AskUserQuestion", question, "perm_q", "toolu_q"),
      permissionResult("perm_q", { behavior: "allow" }),
      toolResult("toolu_q", "User answered: Tabs"),
      assistantText("msg_2", "Tabs"),
      result("success", usage(), { text: "Tabs" }),
      closeCall,
    ]),
    compact: claudeTimeline("compact", [
      supportedModels(),
      prompt(contractPrompts.compact),
      claudeInit(),
      compactBoundary(),
      result("success", usage(0, 0), { costUsd: 0 }),
      closeCall,
    ]),
  },
};

describeAdapterContract(codexHarness);
describeAdapterContract(claudeHarness);
