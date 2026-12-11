import chalk, { chalkStderr } from "chalk";
import { approvalText, approvalView, canonicalRoomCode, describeAgentStatus, type AgentEvent, type RoomServerMessage, type WorkspaceDiff } from "@multicode/protocol";
import { renderTerminalMarkdown } from "./markdown.js";
import { sanitizeTerminalValue } from "./terminal-text.js";
import { emitUiEvent, uiEventsEnabled } from "./ui-events.js";

export let activeAgentDisplayName = "Agent";
export function setActiveAgentDisplayName(name: string): void { activeAgentDisplayName = name; }

export const out = {
  success: (message: string) => `${chalk.green("✓")} ${message}`,
  warning: (message: string) => `${chalk.yellow("!")} ${message}`,
  label: (label: string) => chalk.bold(label),
  value: (value: string) => chalk.cyan(value),
  muted: (value: string) => chalk.dim(value),
  command: (value: string) => chalk.cyan(value),
};

export const err = {
  success: (message: string) => `${chalkStderr.green("✓")} ${message}`,
  error: (message: string) => `${chalkStderr.red("✗")} ${message}`,
  info: (symbol: string, message: string) => `${chalkStderr.cyan(symbol)} ${message}`,
  warning: (message: string) => `${chalkStderr.yellow("!")} ${message}`,
  label: (label: string) => chalkStderr.bold(label),
  value: (value: string) => chalkStderr.cyan(value),
  muted: (value: string) => chalkStderr.dim(value),
};

export const streamingReasoningItems = new Set<string>();
export const streamingAssistantItems = new Map<string, { turnId: string; text: string }>();

export function finishAssistantMessage(itemId: string, completedText?: string): void {
  const buffered = streamingAssistantItems.get(itemId);
  streamingAssistantItems.delete(itemId);
  if (!buffered) process.stdout.write(`\n${chalk.green("●")} ${chalk.bold(activeAgentDisplayName)}\n`);
  const rendered = renderTerminalMarkdown(completedText || buffered?.text || "");
  if (rendered) process.stdout.write(`${rendered}\n`);
}

/** The transient status last printed, so a repeated one prints once. */
let printedStatus = "";

export function printAgentEvent(event: AgentEvent): void {
  // The interactive UI receives agent events as room messages instead.
  if (uiEventsEnabled()) return;
  writeAgentEvent(sanitizeTerminalValue(event));
}

/** " by Ana" for a decision a person made (already sanitized); nothing for a withdrawn one or one from an older host. */
const byActor = (event: { actorName?: string; withdrawn?: true }): string => event.actorName && !event.withdrawn ? ` by ${event.actorName}` : "";

/** Prints an agent event whose text has already been sanitized for the terminal. */
function writeAgentEvent(event: AgentEvent): void {
  switch (event.type) {
    case "agent.reasoning.delta":
      if (!streamingReasoningItems.has(event.itemId)) {
        streamingReasoningItems.add(event.itemId);
        process.stdout.write(`\n${chalk.cyan("◆")} ${chalk.bold("Thinking")}\n`);
      }
      process.stdout.write(chalk.dim(event.text));
      break;
    case "agent.reasoning.completed":
      if (streamingReasoningItems.delete(event.itemId)) {
        process.stdout.write("\n");
      } else if (event.text) {
        process.stdout.write(`\n${chalk.cyan("◆")} ${chalk.bold("Thinking")}\n${chalk.dim(event.text)}\n`);
      }
      break;
    case "agent.message.delta": {
      if (!streamingAssistantItems.has(event.itemId)) {
        process.stdout.write(`\n${chalk.green("●")} ${chalk.bold(activeAgentDisplayName)}\n`);
      }
      const current = streamingAssistantItems.get(event.itemId);
      streamingAssistantItems.set(event.itemId, { turnId: event.turnId, text: `${current?.text ?? ""}${event.text}` });
      break;
    }
    case "agent.message.completed":
      finishAssistantMessage(event.itemId, event.text);
      break;
    case "command.output":
      process.stdout.write(event.text);
      break;
    case "plan.updated":
      if (!event.items.length) break;
      console.error(`\n${err.info("☰", err.label("Tasks"))}`);
      for (const item of event.items) console.error(`  ${item.status === "completed" ? chalk.green("☒") : item.status === "in_progress" ? chalk.cyan("◼") : "☐"} ${item.status === "completed" ? chalk.dim.strikethrough(item.text) : item.text}`);
      break;
    case "tool.started":
      console.error(`\n${err.info("◆", `${err.label(event.displayName)} ${err.muted(event.summary)}`)}`);
      break;
    case "tool.output":
      if (event.text) console.error(err.muted(event.text));
      break;
    case "tool.completed":
      console.error(event.status === "completed" ? err.success(`${event.displayName} completed`) : err.warning(`${event.displayName} ${event.status}`));
      break;
    case "approval.requested":
      console.error(`\n${err.warning(`${err.label("Approval required on the host")} ${err.muted(`(${event.approvalKind}, request ${event.requestId})`)}`)}`);
      for (const line of approvalText(approvalView(event)).split("\n")) console.error(`  ${line}`);
      console.error(err.muted(`  Resolve with /approve ${event.requestId} accept|decline|cancel, or grant a participant reviewer capability.`));
      break;
    case "approval.resolved":
      if (event.withdrawn) console.error(`\n${err.warning(`${err.label("Approval withdrawn")} ${err.muted(`(request ${event.requestId} withdrawn: ${event.reason ?? "no longer needed"})`)}`)}`);
      else console.error(`\n${err.success(`${err.label("Approval resolved")} ${err.muted(`(request ${event.requestId}: ${event.decision}${byActor(event)})`)}`)}`);
      break;
    case "input.requested":
      console.error(`\n${err.warning(`${err.label("Input required on the host")} ${err.muted(`(request ${event.requestId})`)}`)}`);
      for (const question of event.questions) console.error(`  ${question.id}: ${question.question} [${question.options.map((option) => option.label).join(" | ")}]`);
      console.error(err.muted(`  Resolve with /answer ${event.requestId} {"${event.questions[0]?.id ?? "question"}":"answer"}, or /answer ${event.requestId} cancel.`));
      break;
    case "input.answered":
      console.error(`\n${err.success(`${err.label("Input answered")} ${err.muted(`(request ${event.requestId}${byActor(event)})`)}`)}`);
      break;
    case "input.cancelled":
      console.error(`\n${err.warning(`${err.label("Input cancelled")} ${err.muted(`(request ${event.requestId}${event.withdrawn ? ` withdrawn: ${event.reason ?? "no longer needed"}` : byActor(event)})`)}`)}`);
      break;
    case "agent.error":
      console.error(`\n${err.error(`${err.label(activeAgentDisplayName)} ${event.message}`)}`);
      break;
    case "agent.status": {
      if (typeof event.text !== "string") break;
      if (event.transient) {
        // Retries repeat; print each new one once. Empty text clears it.
        const line = event.text ? `${event.kind}:${event.text}` : "";
        if (line === printedStatus) break;
        printedStatus = line;
        if (!line) break;
      }
      const text = describeAgentStatus(event);
      console.error(`\n${event.tone === "warning" ? err.warning(text) : err.info("◆", err.muted(text))}`);
      break;
    }
    case "workspace.action.applied":
      console.error(`\n${err.info("↺", `${err.label(event.actorName)} ${workspaceActionSummary(event)}`)}`);
      break;
    case "turn.completed":
      printedStatus = "";
      for (const [itemId, item] of streamingAssistantItems) {
        if (item.turnId === event.turnId) finishAssistantMessage(itemId);
      }
      console.error(`\n${err.success(`${err.label("Turn completed")}${event.status ? err.muted(` (${event.status})`) : ""}`)}`);
      break;
    default:
      break;
  }
}

let announcedPromptLimit: number | null = null;

export function printRoomMessage(message: RoomServerMessage, includeAgent = true): void {
  if (uiEventsEnabled()) { emitUiEvent({ kind: "room", message }); return; }
  // Prompts, names, and diffs come from other people: strip terminal control sequences first.
  writeRoomMessage(sanitizeTerminalValue(message), includeAgent);
}

function writeRoomMessage(message: RoomServerMessage, includeAgent: boolean): void {
  switch (message.type) {
    case "room.welcome":
      console.log(out.success(`${out.label("Joined room")} ${out.value(canonicalRoomCode(message.roomId) ?? message.roomId)}`));
      console.log(`  ${out.muted("Participants")} ${message.participants.map((participant) => participant.name).join(", ")}`);
      // With history, the running prompt and latest diff print in order inside it.
      if (message.activePrompt && !message.history) console.log(`  ${out.muted("Active prompt")} ${out.label(message.activePrompt.participantName)}: ${message.activePrompt.text}`);
      if (message.queue.length) console.log(`  ${chalk.yellow(message.queue.length)} ${out.muted("prompt(s) waiting")}`);
      if (message.latestDiff && !message.history) writeWorkspaceDiff(message.latestDiff);
      announcedPromptLimit = message.promptLimit ?? null;
      if (announcedPromptLimit) console.log(`  ${out.muted("Prompt limit")} ${announcedPromptLimit === 1 ? "1 prompt" : `${announcedPromptLimit} prompts`} ${out.muted("per participant")}`);
      break;
    case "room.history":
      if (message.truncated) console.error(`\n${err.muted("Earlier conversation not shown")}`);
      for (const entry of message.entries) writeRoomMessage(entry.message, includeAgent);
      break;
    case "room.usage":
      // Usage is shown on request (/usage); only a change to the limit is announced.
      if (message.promptLimit === announcedPromptLimit) break;
      announcedPromptLimit = message.promptLimit;
      console.error(`\n${err.info("◆", message.promptLimit ? `Prompt limit: ${message.promptLimit === 1 ? "1 prompt" : `${message.promptLimit} prompts`} per participant` : "Prompt limit removed")}`);
      break;
    case "participant.joined":
      console.error(`\n${err.info("+", `${err.label(message.participant.name)} joined the room`)}`);
      break;
    case "participant.left":
      console.error(`\n${err.muted(`− ${message.name} left the room`)}`);
      break;
    case "prompt.queued":
      console.error(`\n${err.info("→", `${err.label(message.prompt.participantName)} queued prompt ${err.muted(`#${message.position}`)}: ${message.prompt.text}`)}`);
      break;
    case "prompt.started":
      console.error(`\n${err.info("▶", `${err.label(message.prompt.participantName)}: ${message.prompt.text}`)}`);
      break;
    case "prompt.updated":
      console.error(`\n${err.info("✎", `${err.label(message.prompt.participantName)} updated a queued prompt: ${message.prompt.text}`)}`);
      break;
    case "prompt.removed":
      console.error(`\n${err.muted(`− Queued prompt ${message.promptId} removed`)}`);
      break;
    case "prompt.steered":
      console.error(`\n${err.info("↪", `${err.label(message.prompt.participantName)} steered: ${message.prompt.text}`)}`);
      break;
    case "agent.interrupt.requested":
      console.error(`\n${err.warning(`${err.label(message.name)} stopped the current turn`)}`);
      break;
    case "agent.event":
      if (includeAgent) writeAgentEvent(message.event);
      break;
    case "workspace.diff":
      writeWorkspaceDiff(message.diff);
      break;
    case "workspace.checkpoint.available":
      console.error(`\n${err.info("↻", `${err.label("Workspace version available")} ${message.checkpoint.sequence} ${err.muted(message.checkpoint.commit.slice(0, 12))}`)}`);
      break;
    case "participant.syncing":
      break;
    case "participant.synced":
      console.error(`\n${err.success(`${err.label("Participant synchronized")} ${err.muted(`checkpoint ${message.sequence}`)}`)}`);
      break;
    case "room.error":
      console.error(`\n${err.error(`${err.label("Room error")} ${message.message}`)}`);
      break;
  }
}

export function printWorkspaceDiff(diff: WorkspaceDiff): void {
  writeWorkspaceDiff(sanitizeTerminalValue(diff));
}

function writeWorkspaceDiff(diff: WorkspaceDiff): void {
  console.error(`\n${chalkStderr.cyan("──")} ${err.label("Workspace changes")} ${err.muted(`after ${diff.revision}${diff.truncated ? " · truncated" : ""}`)} ${chalkStderr.cyan("──")}`);
  console.error(diff.text || "No tracked workspace changes.");
  console.error(chalkStderr.cyan("────────────────────────"));
}

/** One-line description of an applied workspace action, shared by the terminal and tests. */
export function workspaceActionSummary(event: { action: string; paths: string[]; skipped: string[] }): string {
  const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
  if (event.action === "undo-turn") {
    return `undid the last turn, restoring ${files(event.paths.length)}${event.skipped.length ? `; kept ${files(event.skipped.length)} changed since then (${event.skipped.join(", ")})` : ""}`;
  }
  if (event.action === "revert-file") return `reverted ${event.paths.join(", ")}`;
  return `accepted ${event.paths.join(", ")} (staged)`;
}
