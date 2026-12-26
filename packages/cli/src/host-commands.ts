import { describeSpend, describeUsage, maxPlanFeedbackChars, parseApprovalRequestId, planFeedbackSchema, parsePromptLimit, parseSpendLimit, promptCount, pullRequestPreviewDetail, roleChange, shortParticipantId, usageByPerson, usageTotals, type AgentInputAnswers, type ApprovalDecision, type ApprovalScope, type Capability, type GrantableCapability, type HostCommand, type HostCommandResult, type HostCommandResults, type HostCommandType, type HostStatus, type PullRequestResult, type RolePerson, type RoomParticipant, type UsageReport } from "@multicode/protocol";
import { structuredAnswerCommand } from "./agent.js";
import { err, out } from "./output.js";
import { joinInstructionText } from "./room-common.js";
import { sanitizeTerminalText } from "./terminal-text.js";
import type { RoomHost } from "./room/room-host.js";

/**
 * What a running host can do, for the one executor behind its IPC socket (the
 * session subcommands, VS Code) and the slash commands typed on its stdin.
 */
export interface HostEngine {
  room: Pick<RoomHost, "submitHostPrompt" | "participants" | "awayParticipants" | "usageReport" | "setPromptLimit" | "setSpendLimit" | "setParticipantCapabilities" | "resumeQueue" | "allowNewcomers" | "requireShown" | "grantOwnWindow">;
  status(): HostStatus;
  /** Announces the stop to the room while a prompt is active, then interrupts the agent. */
  interrupt(): Promise<void>;
  /** Fills a missing undo-turn id with the most recent turn. */
  applyWorkspaceAction(action: Extract<HostCommand, { type: "workspace.action" }>["action"]): Promise<HostCommandResults["workspace.action"]>;
  changeMode(mode: string): Promise<{ mode: string }>;
  /** `scope: "session"` also grants the command for the session (see session-grants.ts). `feedback` sends a declined plan back with changes. */
  resolveApproval(requestId: string | number, decision: ApprovalDecision, scope?: ApprovalScope, feedback?: string): Promise<void>;
  /** Drops every session grant, telling the room; returns how many there were. */
  revokeGrants(): number;
  resolveInput(requestId: string, answers: AgentInputAnswers | null): Promise<void>;
  viewerInvite(action: Extract<HostCommand, { type: "viewer-invite" }>["action"]): HostCommandResult<"viewer-invite">;
  reviewerInvite(rotate: boolean): Required<HostCommandResults["reviewer-invite"]>;
  /** Resolves when the room is ending; see `HostCommandResults["end"]` for `ended`. */
  end(): Promise<HostCommandResults["end"]>;
  previewPullRequest(options: { title?: string; creditMultiCode?: boolean }): Promise<HostCommandResult<"pr-preview">>;
  openPullRequest(options: { title?: string; draft: boolean; creditMultiCode?: boolean; previewId?: string }): Promise<PullRequestResult>;
  /** Offers the room to a participant; see HostedRoom.transfer. */
  transfer(participant: string, conversation: "transcript" | "summary"): Promise<HostCommandResults["transfer"]>;
  cancelTransfer(): HostCommandResults["transfer-cancel"];
  /** Writes the room's conversation as a redacted, read-only HTML file (see room/share-document.ts). */
  exportShare(options: Omit<Extract<HostCommand, { type: "share.export" }>, "type">): Promise<HostCommandResults["share.export"]>;
}

export function executeHostCommand<C extends HostCommand>(engine: HostEngine, command: C): Promise<HostCommandResult<C["type"]>>;
export async function executeHostCommand(engine: HostEngine, command: HostCommand): Promise<HostCommandResults[HostCommandType]> {
  switch (command.type) {
    case "status": return engine.status();
    case "prompt": engine.room.submitHostPrompt(command.text, { ...(command.model !== undefined ? { model: command.model } : {}), ...(command.effort !== undefined ? { effort: command.effort } : {}) }); return { queued: true };
    case "interrupt": await engine.interrupt(); return { interrupted: true };
    case "workspace.action": return engine.applyWorkspaceAction(command.action);
    case "mode": return engine.changeMode(command.mode);
    case "approval.resolve":
      engine.room.requireShown(command);
      await (command.feedback !== undefined ? engine.resolveApproval(command.requestId, command.decision, command.scope, command.feedback)
        : engine.resolveApproval(command.requestId, command.decision, ...(command.scope ? [command.scope] as const : [])));
      return { resolved: true };
    case "input.resolve": engine.room.requireShown(command); await engine.resolveInput(command.requestId, command.answers ?? null); return { resolved: true };
    case "capabilities": {
      const { warning } = engine.room.setParticipantCapabilities(command.participantId, command.capabilities as Capability[]);
      return { updated: true, ...(warning ? { warning } : {}) };
    }
    case "role": {
      const participant = roleChange<RolePerson>([...engine.room.participants(), ...engine.room.awayParticipants()], command);
      const { warning } = engine.room.setParticipantCapabilities(participant.id, participant.capabilities);
      return { participant, ...(warning ? { warning } : {}) };
    }
    case "own-window": engine.room.grantOwnWindow(command.rejoinKey); return { granted: true };
    case "usage": return engine.room.usageReport();
    case "limit": engine.room.setPromptLimit(parsePromptLimit(command.limit)); return engine.room.usageReport();
    case "spend-limit": engine.room.setSpendLimit(parseSpendLimit(command.limit)); return engine.room.usageReport();
    case "viewer-invite": return engine.viewerInvite(command.action);
    case "reviewer-invite": return engine.reviewerInvite(Boolean(command.rotate));
    case "pr-preview": {
      const { type: _, ...options } = command;
      return engine.previewPullRequest(options);
    }
    case "pr": {
      const { type: _, ...options } = command;
      return engine.openPullRequest({ ...options, draft: command.draft !== false });
    }
    case "end": return engine.end();
    case "revoke-grants": return { revoked: engine.revokeGrants() };
    case "resume-queue": return engine.room.resumeQueue();
    case "allow-newcomers": return engine.room.allowNewcomers();
    case "transfer": return engine.transfer(command.participant, command.conversation);
    case "transfer-cancel": return engine.cancelTransfer();
    case "share.export": {
      const { type: _, ...options } = command;
      return engine.exportShare(options);
    }
    default: { const unknown: never = command; throw new Error(`Unsupported session command ${String(unknown)}`); }
  }
}

/** How the terminal shows a slash command's result, when it is not the command's plain result. */
type SlashView = "participants" | "limit" | "spend";
type SlashCommand = { command: HostCommand; view?: SlashView } | { prompt: string } | { error: string };

/** `/discard <hunk-id> <path>`: the ID first, since a path may hold spaces. */
export const discardPattern = /^\/discard\s+([A-Za-z0-9_-]{22})\s+(\S[\s\S]*)$/;
export const rewindUsage = "Usage: /rewind <turn-id> [--conversation]. The terminal UI's /rewind lists the turns to choose from.";
/** `/rewind <turn-id>`, and `--conversation` to take the agent's conversation back too. */
export const rewindPattern = /^\/rewind\s+(\S+)(\s+--conversation)?$/;
export const discardUsage = "Usage: /discard <hunk-id> <path>. The terminal UI's /discard lists a file's changes to choose from.";
export const shareUsage = "Usage: /share [patches] [anonymous]";

/**
 * Asked every time, with nothing chosen for the host: the full conversation moves everything the agent read here.
 * Shown when `/handoff` or `multicode handoff` names no choice.
 */
export const handoffConversationChoice = "Choose what the new host's agent gets: full (the whole conversation, which holds everything the agent read on this machine, file contents and command output included) or summary (the prompts and the agent's answers, as text).";
/** `/approve <id> decline <feedback>`: a plan sent back with changes, the feedback written as a JSON string (it may span lines). */
export const planFeedbackPattern = /^\/approve\s+(\S+)\s+decline\s+("[\s\S]*")$/;
export const planFeedbackUsage = 'Usage: /approve <request-id> decline "what to change", the changes written as a JSON string';

/** The feedback a `/approve <id> decline "<feedback>"` carries, checked as the host checks it (planFeedbackSchema). */
export function planFeedbackArgument(json: string): { feedback: string } | { error: string } {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return { error: planFeedbackUsage }; }
  const parsed = planFeedbackSchema.safeParse(value);
  if (parsed.success) return { feedback: parsed.data };
  return { error: typeof value === "string" && value.trim() ? `Say what to change in at most ${maxPlanFeedbackChars} characters.` : "Say what to change, or decline the plan without feedback." };
}

/** Whom the room was offered to, with the start of their id: anyone may use anyone's name. */
export const offeredTo = ({ participant, participantId }: HostCommandResults["transfer"]): string => participantId ? `${participant} (${shortParticipantId(participantId)})` : participant;

export const handoffUsage = `Usage: /handoff <id> full|summary, or /handoff cancel. /participants lists the ids; the first eight characters are enough. ${handoffConversationChoice}`;

/**
 * An answer from the terminal UI, which says which request it had on screen: `/approve <id> --shown=<digest> accept`, the
 * digest being the request's `decisionDigest`. Gives the answer without it, as a person types one, and the digest.
 */
export function shownRequest(text: string): { text: string; digest?: string } {
  const match = /^(\/(?:approve|answer)\s+\S+)\s+--shown=([A-Za-z0-9_-]{43})(\s[\s\S]*)$/.exec(text);
  return match ? { text: `${match[1]}${match[3]}`, digest: match[2] as string } : { text };
}

/** Reads a line typed on the host's stdin: a slash command, or else a prompt (unknown /words included, as always). */
export function parseSlashCommand(line: string): SlashCommand {
  const { text, digest } = shownRequest(line);
  if (digest !== undefined) {
    const parsed = parseSlashCommand(text);
    return "command" in parsed && (parsed.command.type === "approval.resolve" || parsed.command.type === "input.resolve") ? { ...parsed, command: { ...parsed.command, digest } } : parsed;
  }
  if (text === "/interrupt" || text === "/stop") return { command: { type: "interrupt" } };
  if (text === "/end") return { command: { type: "end" } };
  if (text === "/usage") return { command: { type: "usage" } };
  if (text === "/revoke-grants") return { command: { type: "revoke-grants" } };
  if (text === "/resume-queue") return { command: { type: "resume-queue" } };
  if (text === "/allow-newcomers") return { command: { type: "allow-newcomers" } };
  if (text === "/participants") return { command: { type: "status" }, view: "participants" };
  // `/undo <turnId>` (the TUI's) undoes the turn the person saw; a bare /undo takes the latest turn.
  let match = /^\/undo(?:\s+(\S+))?$/.exec(text);
  if (match) return { command: { type: "workspace.action", action: { action: "undo-turn", ...(match[1] ? { turnId: match[1] } : {}) } } };
  // The terminal UI's /rewind and /discard pick a turn or a hunk from what it shows, then send its ID.
  if ((match = rewindPattern.exec(text))) return { command: { type: "workspace.action", action: { action: "rewind", turnId: match[1] as string, ...(match[2] ? { conversation: true as const } : {}) } } };
  if (/^\/rewind(?:\s|$)/.test(text)) return { error: rewindUsage };
  if ((match = discardPattern.exec(text))) return { command: { type: "workspace.action", action: { action: "revert-hunk", hunk: match[1] as string, path: match[2] as string } } };
  if (/^\/discard(?:\s|$)/.test(text)) return { error: discardUsage };
  match = /^\/viewer-invite(?:\s+(patches|stop))?$/.exec(text);
  if (match) return { command: { type: "viewer-invite", action: match[1] === "stop" ? "stop" : match[1] === "patches" ? "share-patches" : "share" } };
  if (/^\/viewer-invite\s/.test(text)) return { error: "Usage: /viewer-invite [patches|stop]" };
  // `/share [patches] [anonymous]`, in either order: the file always goes under ~/.multicode/shares/.
  if ((match = /^\/share((?:\s+(?:patches|anonymous))*)$/.exec(text))) {
    const words = (match[1] ?? "").trim().split(/\s+/);
    return { command: { type: "share.export", ...(words.includes("patches") ? { patches: true } : {}), ...(words.includes("anonymous") ? { anonymize: true } : {}) } };
  }
  if (/^\/share\s/.test(text)) return { error: shareUsage };
  match = /^\/reviewer-invite(?:\s+(new))?$/.exec(text);
  if (match) return { command: { type: "reviewer-invite", rotate: Boolean(match[1]) } };
  if ((match = /^\/mode\s+(\S+)$/.exec(text))) return { command: { type: "mode", mode: match[1] as string } };
  // `/approve <id> decline <JSON string>` (the TUI's "Request changes") sends a plan back with what to change.
  if ((match = planFeedbackPattern.exec(text))) {
    const feedback = planFeedbackArgument(match[2] as string);
    return "error" in feedback ? feedback : { command: { type: "approval.resolve", requestId: parseApprovalRequestId(match[1] as string), decision: "decline", feedback: feedback.feedback } };
  }
  // `accept-session` (the TUI's "Allow for this session") is an accept that grants the command for the session.
  if ((match = /^\/approve\s+(\S+)\s+(accept|accept-session|decline|cancel)(\s+--partial)?$/.exec(text))) {
    const requestId = parseApprovalRequestId(match[1] as string);
    const session = match[2] === "accept-session", decision = session ? "accept" : match[2] as ApprovalDecision;
    // `--partial`: the person knows they can't plainly see all of what they allow.
    return { command: { type: "approval.resolve", requestId, decision, ...(session ? { scope: "session" as const } : {}), ...(match[3] && decision === "accept" ? { acknowledgeTruncated: true as const } : {}) } };
  }
  if (text.startsWith("/answer ")) {
    try { const answer = structuredAnswerCommand(text); return answer ? { command: { type: "input.resolve", ...answer } } : { error: "Usage: /answer <request-id> <JSON answers or cancel>" }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }
  if ((match = /^\/limit(?:\s+(\S+))?$/.exec(text))) return match[1] ? { command: { type: "limit", limit: match[1] } } : { command: { type: "usage" }, view: "limit" };
  if ((match = /^\/spend(?:\s+(\S+))?$/.exec(text))) return match[1] ? { command: { type: "spend-limit", limit: match[1] } } : { command: { type: "usage" }, view: "spend" };
  // Flags come before the title; a title that still has one is a typo or a flag out of place.
  if ((match = /^\/pr((?:\s+--(?:preview|no-credit)(?=\s|$))*)(?:\s+([\s\S]+))?$/.exec(text))) {
    const flags = match[1] ?? "", title = match[2];
    if (title && /(?:^|\s)--/.test(title)) return { error: "Usage: /pr [--preview] [--no-credit] [title]" };
    const fields = { ...(title ? { title } : {}), ...(flags.includes("--no-credit") ? { creditMultiCode: false } : {}) };
    return { command: flags.includes("--preview") ? { type: "pr-preview", ...fields } : { type: "pr", ...fields } };
  }
  if (text === "/handoff cancel") return { command: { type: "transfer-cancel" } };
  if ((match = /^\/handoff\s+(.+?)\s+(full|summary)$/.exec(text))) return { command: { type: "transfer", participant: match[1] as string, conversation: match[2] === "full" ? "transcript" : "summary" } };
  if (/^\/handoff(?:\s|$)/.test(text)) return { error: handoffUsage };
  if ((match = /^\/(grant|revoke)\s+(\S+)\s+(viewer|prompter|reviewer)$/.exec(text))) return { command: { type: "role", participant: match[2] as string, capability: match[3] as GrantableCapability, grant: match[1] === "grant" } };
  return { prompt: text };
}

/** Prints a usage table: one line per person (`participants`: who is here, by whose names they are told apart), then the room total. */
export function usageLines(report: UsageReport, participants: readonly RoomParticipant[] = []): string[] {
  if (!report.usage.length) return ["No prompts have run yet."];
  // Names come from other people: strip terminal control sequences first.
  const usage = usageByPerson(report.usage, { participants }), names = usage.map((entry) => sanitizeTerminalText(entry.name));
  const width = Math.max(...names.map((name) => name.length));
  const lines = usage.map((entry, index) => `${names[index]!.padEnd(width)}  ${describeUsage(entry, report.promptLimit)}`);
  lines.push(`${"Total".padEnd(width)}  ${describeUsage(usageTotals(report.usage))}`);
  if (report.promptLimit) lines.push(`Limit: ${promptCount(report.promptLimit)} per participant (the host and reviewers are exempt)`);
  if (report.spendLimitUsd) lines.push(spendLine(report));
  return lines;
}

/** "Spending cap: ≈$1.20 of $5.00", or how to set one. */
export function spendLine(report: UsageReport): string {
  return report.spendLimitUsd
    ? `Spending cap: ${describeSpend(usageTotals(report.usage).costUsd ?? 0, report.spendLimitUsd)}; the queue pauses when the room reaches it`
    : "No spending cap. Set one with /spend <dollars>.";
}

/** The preview the host checks before pushing. Its title and description hold other people's prompts, so control characters are removed. */
export function pullRequestPreviewText(preview: HostCommandResult<"pr-preview">): string {
  return sanitizeTerminalText(`Preview for ${preview.base} (nothing pushed)\n\n${pullRequestPreviewDetail(preview)}`);
}

export function pullRequestLines(result: PullRequestResult): string[] {
  const size = `${result.files} ${result.files === 1 ? "file" : "files"}, +${result.additions} −${result.deletions}`;
  if (result.url) return [`Opened a draft pull request (${size}): ${result.url}`];
  return [`Pushed ${result.branch} (${size}) for a pull request into ${result.base}.`, ...(result.note ? [result.note] : []), ...(result.compareUrl ? [`Open it here: ${result.compareUrl}`] : [])];
}

/** A reviewer invite's join command, then the invite for its hidden prompt. A host from before `invite` put the token in `command`. */
export function reviewerInviteLines(result: HostCommandResults["reviewer-invite"]): string[] {
  return result.invite ? joinInstructionText({ command: result.command, invite: result.invite }) : [out.command(result.command)];
}

/** What saving a transcript says: where it went, then what to know before sending it to anyone. */
export function shareExportLines(result: HostCommandResults["share.export"]): string[] {
  const entries = result.entries === 1 ? "1 entry" : `${result.entries} entries`;
  return [
    `Saved a read-only transcript (${entries}) to ${sanitizeTerminalText(result.path)}`,
    ...(result.truncated ? ["Earlier activity is not included: the room keeps only its most recent conversation."] : []),
    "Anyone with the file can read it, and it can't be revoked. Reasoning and command output are left out and secrets that look like keys are redacted, but check it before you share it.",
  ];
}

export const newcomersText = ({ allowed }: HostCommandResults["allow-newcomers"]): string => allowed ? "Newcomers can prompt again. Whoever you stopped from prompting still can't, but could rejoin as someone new." : "Newcomers can already prompt.";

/** The lines the host's terminal prints (on stderr) for a slash command's result. Others print through room or agent events. */
export function renderForTerminal(command: HostCommand, result: unknown, view?: SlashView, participants: readonly RoomParticipant[] = []): string[] {
  if (view === "participants") {
    const { participants: here, away = [] } = result as HostStatus;
    const line = ({ id, name, capabilities }: RolePerson) => `${id}  ${sanitizeTerminalText(name)}  [${capabilities.join(", ")}]`;
    return [...here.map(line), ...away.map((person) => `${line(person)} away`)];
  }
  const { promptLimit } = result as UsageReport;
  if (view === "limit") return [promptLimit ? `Limit: ${promptCount(promptLimit)} per participant` : "No prompt limit. Set one with /limit <number>."];
  if (view === "spend") return [spendLine(result as UsageReport)];
  // The room announces a new cap, which prints here too; removing one is said here as well, in case it was already off.
  if (command.type === "spend-limit") return [(result as UsageReport).spendLimitUsd ? spendLine(result as UsageReport) : "No spending cap."];
  if (command.type === "usage") return usageLines(result as UsageReport, participants);
  if (command.type === "pr-preview") return [pullRequestPreviewText(result as HostCommandResult<"pr-preview">)];
  if (command.type === "pr") { const pr = result as PullRequestResult; return pullRequestLines(pr).map((line) => err.info(pr.url ? "✓" : "◆", line)); }
  // A revoke that dropped grants is announced to the room, which prints here too.
  if (command.type === "revoke-grants" && !(result as { revoked: number }).revoked) return [err.info("◆", "There are no session grants to revoke.")];
  // A resume is announced to the room, which prints here too.
  if (command.type === "resume-queue" && !(result as HostCommandResults["resume-queue"]).resumed) return [err.info("◆", sanitizeTerminalText((result as HostCommandResults["resume-queue"]).reason ?? "The queue isn't paused."))];
  if (command.type === "allow-newcomers") return [err.info("◆", newcomersText(result as HostCommandResults["allow-newcomers"]))];
  if (command.type === "role" && (result as HostCommandResults["role"]).warning) return [err.warning(sanitizeTerminalText((result as HostCommandResults["role"]).warning as string))];
  if (command.type === "viewer-invite") {
    const { url } = result as HostCommandResult<"viewer-invite">;
    return url ? [err.warning("Read-only browser link. Use /viewer-invite stop to revoke it."), out.command(url)] : ["Browser sharing stopped."];
  }
  if (command.type === "share.export") return shareExportLines(result as HostCommandResults["share.export"]).map((line, index) => index ? err.warning(line) : err.info("✓", line));
  if (command.type === "reviewer-invite") return [...(command.rotate ? [err.warning("Replaced the reviewer invite. People who joined with the old one are no longer reviewers.")] : []), out.label("Reviewer invite"), ...reviewerInviteLines(result as HostCommandResults["reviewer-invite"]).map((line) => `  ${line}`)];
  if (command.type === "transfer") return [err.info("◆", `Offered the room to ${sanitizeTerminalText(offeredTo(result as HostCommandResults["transfer"]))}. The room says how it goes; /handoff cancel stops it until they have it.`)];
  if (command.type === "transfer-cancel") return [err.info("◆", (result as HostCommandResults["transfer-cancel"]).cancelled ? "Handoff cancelled." : "No handoff to cancel (or the new host already has the room).")];
  // The room announces a new limit, which prints it here too.
  return [];
}
