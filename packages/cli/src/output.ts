import chalk, { chalkStderr } from "chalk";
import { approvalContent, approvalText, approvalView, canonicalRoomCode, joinedUnderSameName, participantLabel, plainLine, planFeedbackText, promptAuthorText, sameParticipantName, describeAgentStatus, type AgentEvent, type QueuedPrompt, type RoomParticipant, type RoomServerMessage, type WorkspaceDiff } from "@multicode/protocol";
import { renderTerminalMarkdown } from "./markdown.js";
import { writeTerminal } from "./terminal-output.js";
import { sanitizeTerminalText, sanitizeTerminalValue } from "./terminal-text.js";
import { emitUiEvent, uiEventsEnabled } from "./ui-events.js";
import { historyTruncatedNotice, promptLimitNotice, welcomeLimitNotice, workspaceActionSummary } from "@multicode/protocol/room-reducer";

export let activeAgentDisplayName = "Agent";
/** The name comes from the host, and is printed ahead of what the agent says: one plain line. */
export function setActiveAgentDisplayName(name: string): void { activeAgentDisplayName = plainLine(sanitizeTerminalText(name), 64) || "Agent"; }

/** Who is in the room, as the messages printed so far say, to tell apart people of one name. */
let people: { participants: RoomParticipant[]; selfId?: string } = { participants: [] };
/** The room this process hosts: no message says who its host is. */
export function printingAsHost(name: string): void {
  people = { participants: [{ id: "host", name, joinedAt: "", host: true, synced: true, capabilities: ["host"] }], selfId: "host" };
}
const byline = (prompt: QueuedPrompt): string => promptAuthorText(prompt, (person) => participantLabel(people, person));

/** The open approvals printed here that a reviewer can't plainly see, by request id (see `ApprovalView.cautions`). */
const cautioned = new Set<string>();
/** Why accepting a printed request takes `--partial`, when it does. For an accept typed without it. */
export function partialRefusal(requestId: string | number): string | undefined {
  return cautioned.has(String(requestId)) ? `Nothing was allowed: you can't plainly see all that request ${sanitizeTerminalText(String(requestId))} does. To allow it anyway: /approve ${sanitizeTerminalText(String(requestId))} accept --partial` : undefined;
}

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

const streamingReasoningItems = new Set<string>();
const streamingAssistantItems = new Map<string, { turnId: string; text: string }>();

function finishAssistantMessage(itemId: string, completedText?: string): void {
  const buffered = streamingAssistantItems.get(itemId);
  streamingAssistantItems.delete(itemId);
  if (!buffered) writeTerminal(`\n${chalk.green("●")} ${chalk.bold(activeAgentDisplayName)}\n`);
  const rendered = renderTerminalMarkdown(completedText || buffered?.text || "", process.stdout.columns);
  if (rendered) writeTerminal(`${rendered}\n`);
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
        writeTerminal(`\n${chalk.cyan("◆")} ${chalk.bold("Thinking")}\n`);
      }
      writeTerminal(chalk.dim(event.text));
      break;
    case "agent.reasoning.completed":
      if (streamingReasoningItems.delete(event.itemId)) {
        writeTerminal("\n");
      } else if (event.text) {
        writeTerminal(`\n${chalk.cyan("◆")} ${chalk.bold("Thinking")}\n${chalk.dim(event.text)}\n`);
      }
      break;
    case "agent.message.delta": {
      if (!streamingAssistantItems.has(event.itemId)) {
        writeTerminal(`\n${chalk.green("●")} ${chalk.bold(activeAgentDisplayName)}\n`);
      }
      const current = streamingAssistantItems.get(event.itemId);
      streamingAssistantItems.set(event.itemId, { turnId: event.turnId, text: `${current?.text ?? ""}${event.text}` });
      break;
    }
    case "agent.message.completed":
      finishAssistantMessage(event.itemId, event.text);
      break;
    case "command.output":
      writeTerminal(event.text);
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
    case "approval.requested": {
      const view = approvalView(event), content = approvalContent(view);
      if (view.cautions) cautioned.add(String(event.requestId)); else cautioned.delete(String(event.requestId));
      console.error(`\n${err.warning(`${err.label("Approval required on the host")} ${err.muted(`(${event.approvalKind}, request ${event.requestId})`)}`)}`);
      // The plan or the files first and in full, so what is asked and how to answer stay on screen however long they are.
      if (content) for (const line of [...content.split("\n"), ""]) console.error(`  ${line}`);
      for (const line of approvalText(view).split("\n")) console.error(`  ${line}`);
      console.error(err.muted(`  Resolve with /approve ${event.requestId} accept${view.cautions ? " --partial" : ""}|decline|cancel${view.isPlan ? `, or send the plan back with /approve ${event.requestId} decline "what to change"` : ""}, or grant a participant reviewer capability.`));
      break;
    }
    case "approval.resolved":
      cautioned.delete(String(event.requestId));
      if (event.withdrawn) console.error(`\n${err.warning(`${err.label("Approval withdrawn")} ${err.muted(`(request ${event.requestId} withdrawn: ${event.reason ?? "no longer needed"})`)}`)}`);
      else console.error(`\n${err.success(`${err.label("Approval resolved")} ${err.muted(`(request ${event.requestId}: ${event.decision}${byActor(event)})`)}`)}`);
      if (!event.withdrawn && event.decision === "decline" && typeof event.feedback === "string" && event.feedback.trim()) console.error(`  ${planFeedbackText(event.feedback.trim(), event.actorName)}`);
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
      cautioned.clear();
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
      people = { participants: message.participants, selfId: message.selfId };
      console.log(out.success(`${out.label("Joined room")} ${out.value(canonicalRoomCode(message.roomId) ?? message.roomId)}`));
      console.log(`  ${out.muted("Participants")} ${message.participants.map((participant) => participantLabel(people, participant)).join(", ")}`);
      // With history, the running prompt and latest diff print in order inside it.
      if (message.activePrompt && !message.history) console.log(`  ${out.muted("Active prompt")} ${out.label(byline(message.activePrompt))}: ${message.activePrompt.text}`);
      if (message.queue.length) console.log(`  ${chalk.yellow(message.queue.length)} ${out.muted("prompt(s) waiting")}`);
      if (message.latestDiff && !message.history) writeWorkspaceDiff(message.latestDiff);
      announcedPromptLimit = message.promptLimit ?? null;
      if (announcedPromptLimit) console.log(`  ${out.muted(welcomeLimitNotice(announcedPromptLimit))}`);
      break;
    case "room.history":
      if (message.truncated) console.error(`\n${err.muted(historyTruncatedNotice)}`);
      for (const entry of message.entries) writeRoomMessage(entry.message, includeAgent);
      break;
    case "room.usage":
      // Usage is shown on request (/usage); only a change to the limit is announced.
      if (message.promptLimit === announcedPromptLimit) break;
      announcedPromptLimit = message.promptLimit;
      console.error(`\n${err.info("◆", promptLimitNotice(message.promptLimit))}`);
      break;
    case "participant.joined": {
      const { participant } = message, others = people.participants.filter((other) => other.id !== participant.id);
      const shared = !participant.hostWindow && others.some((other) => !other.hostWindow && sameParticipantName(other.name, participant.name));
      people = { ...people, participants: [...others, participant] };
      console.error(`\n${err.info("+", `${err.label(participantLabel(people, participant))} joined the room${shared ? joinedUnderSameName : ""}`)}`);
      break;
    }
    case "participant.left":
      console.error(`\n${err.muted(`− ${participantLabel(people, { id: message.participantId, name: message.name })} left the room`)}`);
      people = { ...people, participants: people.participants.filter((other) => other.id !== message.participantId) };
      break;
    case "participant.capabilities":
      if (message.hostWindow) people = { ...people, participants: people.participants.map((other) => other.id === message.participantId ? { ...other, hostWindow: true } : other) };
      break;
    case "prompt.queued":
      console.error(`\n${err.info("→", `${err.label(byline(message.prompt))} queued prompt ${err.muted(`#${message.position}`)}: ${message.prompt.text}`)}`);
      break;
    case "prompt.started":
      console.error(`\n${err.info("▶", `${err.label(byline(message.prompt))}: ${message.prompt.text}`)}`);
      break;
    case "prompt.updated":
      console.error(`\n${err.info("✎", `Queued prompt changed. ${err.label(byline(message.prompt))}: ${message.prompt.text}`)}`);
      break;
    case "prompt.removed":
      console.error(`\n${err.muted(`− Queued prompt ${message.promptId} removed`)}`);
      break;
    case "prompt.steered":
      console.error(`\n${err.info("↪", `${err.label(byline(message.prompt))} steered: ${message.prompt.text}`)}`);
      break;
    case "agent.interrupt.requested":
      console.error(`\n${err.warning(`${err.label(participantLabel(people, { id: message.participantId, name: message.name }))} stopped the current turn`)}`);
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

function writeWorkspaceDiff(diff: WorkspaceDiff): void {
  console.error(`\n${chalkStderr.cyan("──")} ${err.label("Workspace changes")} ${err.muted(`after ${diff.revision}${diff.truncated ? " · truncated" : ""}`)} ${chalkStderr.cyan("──")}`);
  console.error(diff.text || "No tracked workspace changes.");
  console.error(chalkStderr.cyan("────────────────────────"));
}
