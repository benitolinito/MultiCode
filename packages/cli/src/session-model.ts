import {
  approvalOutcome,
  approvalView,
  canCompactAgent,
  canonicalRoomCode,
  decisionTransition,
  describeAgentPolicy,
  promptCount,
  reasoningHeadline,
  type AgentConfig,
  type AgentEvent,
  type AgentPlanItem,
  type AgentStatusEvent,
  type AgentQuestion,
  type ApprovalFileView,
  type ApprovalOption,
  type ParticipantUsage,
  type QueuedPrompt,
  type RoomParticipant,
  type WorkspaceDiffFile,
} from "@multicode/protocol";
import { workspaceActionSummary } from "./output.js";
import { sanitizeTerminalValue } from "./terminal-text.js";
import type { UiEvent } from "./ui-events.js";

type Distribute<T> = T extends unknown ? T & { id: number } : never;

/** One finished entry in the scrollback. Entries are only ever appended. */
export type TranscriptItem = Distribute<
  | { kind: "banner"; title: string; cwd?: string }
  | { kind: "log"; level: LogLevel; text: string }
  | { kind: "invite"; token: string; command: string; localOnly?: boolean }
  | { kind: "prompt"; author: string; self: boolean; text: string; steered?: boolean }
  | { kind: "message"; text: string }
  /** A finished thought: one line with its headline, or the whole text when `full` (from /thinking). */
  | { kind: "thinking"; text: string; headline?: string; durationMs?: number; full?: boolean }
  | { kind: "tool"; name: string; detail: string; status: ToolStatus; output: string; durationMs?: number }
  /** `expired`: nobody decided; the turn ended, the agent exited, or the agent withdrew the request. */
  | { kind: "decision"; outcome: "approved" | "denied" | "stopped" | "answered" | "skipped" | "expired"; text: string }
  | { kind: "diff"; files: WorkspaceDiffFile[]; additions: number; deletions: number }
  | { kind: "turn"; durationMs?: number; status?: string }
  /** The agent's checklist as it stood when the turn ended. */
  | { kind: "plan"; items: AgentPlanItem[] }
  | { kind: "event"; tone: "muted" | "warning" | "error"; text: string }
  | { kind: "participants"; participants: RoomParticipant[]; selfId?: string }
  | { kind: "help"; commands: SlashCommand[] }
  | { kind: "usage"; usage: ParticipantUsage[]; promptLimit: number | null }
>;

export type LogLevel = "info" | "success" | "warning" | "error";
export type ToolStatus = "completed" | "failed" | "interrupted";
export type Connection = "starting" | "connected" | "reconnecting" | "ended";

export interface RunningTool { itemId: string; name: string; detail: string; startedAt: number; output: string }
/** `truncated`: part of the request was too large to send, roughly `omittedBytes` of it; allowing it needs a second confirm. */
export interface PendingApproval {
  requestId: string | number; title: string; command?: string; cwd?: string; summary?: string; reason?: string; plan?: string; isPlan: boolean; truncated?: true; omittedBytes?: number;
  /** From the typed request: the files and their content, and the agent's own button labels. */
  files?: ApprovalFileView[]; options?: ApprovalOption[];
}
export interface PendingQuestion { requestId: string; questions: AgentQuestion[] }

export interface SessionState {
  transcript: TranscriptItem[];
  nextId: number;
  role?: "host" | "participant";
  selfId?: string;
  roomCode?: string;
  participants: RoomParticipant[];
  agent?: AgentConfig;
  queue: QueuedPrompt[];
  activePrompt: QueuedPrompt | null;
  turnStartedAt?: number;
  /** The welcome's word on what is running, which the end of a history replay must agree with. */
  replayAuthority?: { activePrompt: QueuedPrompt | null; turnStartedAt?: number };
  streaming: Array<{ itemId: string; turnId: string; text: string }>;
  thinking?: { itemId: string; text: string; startedAt: number };
  /** The running turn's checklist (Claude's todos, Codex's plan), shown under the working line. */
  plan?: AgentPlanItem[];
  /** How full the agent's context window was after the last turn. */
  context?: { usedTokens: number; windowTokens: number };
  /** A transient agent status (a retry, a usage limit) shown on the working line in place of "working". */
  status?: Pick<AgentStatusEvent, "kind" | "text" | "tone" | "until">;
  tools: RunningTool[];
  approvals: PendingApproval[];
  questions: PendingQuestion[];
  connection: Connection;
  invite?: { token: string; command: string; localOnly?: boolean };
  /** How the host's agent is billed, such as "Anthropic API key"; set on the host only. */
  billing?: string;
  usage: ParticipantUsage[];
  promptLimit: number | null;
}

export interface SlashCommand { name: string; args?: string; description: string; hostOnly?: boolean }

export const slashCommands: SlashCommand[] = [
  { name: "/help", description: "Show the commands you can use" },
  { name: "/stop", description: "Stop the agent's current turn" },
  { name: "/undo", description: "Undo the files the agent changed in its latest turn; repeat to go further back", hostOnly: true },
  { name: "/mode", args: "ask|auto-edit|plan", description: "Change the agent's approval mode", hostOnly: true },
  { name: "/participants", description: "List who is in the room and what they can do" },
  { name: "/thinking", description: "Show the agent's latest thinking in full" },
  { name: "/compact", description: "Summarize the conversation so far to free context" },
  { name: "/usage", description: "Show the prompts, tokens, and cost each person has used" },
  { name: "/limit", args: "<count|off>", description: "Limit prompts per participant (you and reviewers are exempt)", hostOnly: true },
  { name: "/pr", args: "[title]", description: "Open a draft pull request with the room's changes", hostOnly: true },
  { name: "/grant", args: "<name> <viewer|prompter|reviewer>", description: "Give someone a role", hostOnly: true },
  { name: "/revoke", args: "<name> <viewer|prompter|reviewer>", description: "Take a role away", hostOnly: true },
  { name: "/invite", description: "Show the invite again", hostOnly: true },
  { name: "/quit", description: "Leave the room" },
];

/**
 * The agent policy's warnings, for a notice that stays on screen while they
 * hold (such as Codex running without MultiCode's read sandbox). Undefined
 * when there are none, or when the host predates the policy statement.
 */
export function policyNotice(state: Pick<SessionState, "agent">): string | undefined {
  const warnings = state.agent?.policy?.warnings ?? [];
  return warnings.length ? warnings.join(" · ") : undefined;
}

/**
 * Transcript lines for a new agent config: its warnings when they are new,
 * and the policy statement when it changed (the room opened, or the mode did).
 */
function policyItems(previous: AgentConfig | undefined, next: AgentConfig | undefined): NewItem[] {
  if (!next?.policy) return [];
  const known = new Set(previous?.policy?.warnings ?? []);
  const warnings = (next.policy.warnings ?? []).filter((warning) => !known.has(warning));
  const statement = describeAgentPolicy(next.policy, next.displayName);
  const before = previous?.policy ? describeAgentPolicy(previous.policy, previous.displayName) : [];
  const changed = statement.join("\n") !== before.join("\n");
  return [
    ...warnings.map((text): NewItem => ({ kind: "event", tone: "warning", text })),
    ...(changed ? statement.map((text): NewItem => ({ kind: "event", tone: "muted", text })) : []),
  ];
}

export function availableCommands(state: Pick<SessionState, "role" | "agent">): SlashCommand[] {
  return slashCommands.filter((command) => {
    if (command.hostOnly && state.role !== "host") return false;
    if (command.name === "/mode" && !state.agent?.permissionMode) return false;
    if (command.name === "/compact" && !canCompactAgent(state.agent)) return false;
    return true;
  });
}

export function initialSession(banner?: { title: string; cwd?: string }): SessionState {
  const state: SessionState = { transcript: [], nextId: 1, participants: [], queue: [], activePrompt: null, streaming: [], tools: [], approvals: [], questions: [], connection: "starting", usage: [], promptLimit: null };
  return banner ? append(state, { kind: "banner", ...banner }) : state;
}

type NewItem = TranscriptItem extends infer T ? T extends unknown ? Omit<T, "id"> : never : never;

export function append(state: SessionState, ...items: NewItem[]): SessionState {
  if (!items.length) return state;
  let nextId = state.nextId;
  const added = items.map((item) => ({ ...item, id: nextId++ }) as TranscriptItem);
  return { ...state, transcript: [...state.transcript, ...added], nextId };
}

export function self(state: SessionState): RoomParticipant | undefined {
  return state.participants.find((participant) => participant.id === state.selfId);
}

export function can(state: SessionState, capability: "prompter" | "reviewer"): boolean {
  if (state.role === "host") return true;
  const capabilities = self(state)?.capabilities ?? [];
  return capabilities.includes(capability) || capabilities.includes("host");
}

const maxToolOutput = 8_000;
const tail = (value: string): string => value.length > maxToolOutput ? value.slice(-maxToolOutput) : value;

/** A line of ordinary text the room process printed: setup steps, warnings, and connection notices. */
export function applyLogLine(state: SessionState, raw: string): SessionState {
  const line = raw.replace(/\s+$/, "");
  if (!line.trim()) return state;
  const symbol = line.trimStart()[0];
  const level: LogLevel = symbol === "✓" ? "success" : symbol === "!" ? "warning" : symbol === "✗" ? "error" : "info";
  const text = level === "info" && symbol !== "■" ? line.trim() : line.trimStart().slice(1).trim();
  let connection = state.connection;
  if (/interrupted; resuming|unavailable; waiting|connection dropped|waiting for it to resume/i.test(text)) connection = "reconnecting";
  else if (/^room resumed|host is back/i.test(text)) connection = "connected";
  return append({ ...state, connection }, { kind: "log", level, text });
}

export function applyUiEvent(state: SessionState, event: UiEvent, now = Date.now()): SessionState {
  switch (event.kind) {
    case "hosting":
      return append({
        ...state,
        role: "host",
        selfId: event.self.id,
        roomCode: event.roomCode,
        participants: [event.self, ...state.participants.filter((participant) => participant.id !== event.self.id)],
        ...(event.agentConfig ? { agent: event.agentConfig } : {}),
        connection: "connected",
      }, { kind: "log", level: "success", text: `Room ${event.roomCode} is open${event.agentConfig ? ` · ${event.agentConfig.displayName} is ready` : ""}` }, ...policyItems(state.agent, event.agentConfig));
    case "invite": {
      const invite = { token: event.token, command: event.command, ...(event.localOnly ? { localOnly: true } : {}) };
      return append({ ...state, invite }, { kind: "invite", ...invite });
    }
    case "room":
      // Prompts, names, questions, and diffs come from other people; Ink passes OSC sequences through.
      return applyRoomMessage(state, sanitizeTerminalValue(event.message), now);
  }
}

function applyRoomMessage(state: SessionState, message: Extract<UiEvent, { kind: "room" }>["message"], now: number): SessionState {
  switch (message.type) {
    case "room.history": {
      // Replay at the times the messages were first sent, so durations come out right.
      let next = message.truncated ? append(state, { kind: "event", tone: "muted", text: "Earlier conversation not shown" }) : state;
      for (const entry of message.entries) next = applyRoomMessage(next, entry.message, entry.at);
      if (!message.done || !next.replayAuthority) return next;
      // A replayed turn can look unfinished (a prompt that failed to start); what the host said is running wins.
      const { replayAuthority: authority, ...settled } = next;
      const sameTurn = settled.activePrompt?.promptId === authority.activePrompt?.promptId;
      const turnStartedAt = authority.activePrompt ? (sameTurn ? settled.turnStartedAt : undefined) ?? authority.turnStartedAt : undefined;
      const { turnStartedAt: _replayed, ...rest } = settled;
      return { ...rest, activePrompt: authority.activePrompt, ...(turnStartedAt !== undefined ? { turnStartedAt } : {}) };
    }
    case "room.welcome": {
      const roomCode = canonicalRoomCode(message.roomId) ?? message.roomId;
      const others = message.participants.filter((participant) => participant.id !== message.selfId).map((participant) => participant.name);
      // The host sends the current status again after the welcome and history.
      const { status: _status, ...rest } = state;
      const next: SessionState = {
        ...rest,
        role: "participant",
        selfId: message.selfId,
        roomCode,
        participants: message.participants,
        queue: message.queue,
        activePrompt: message.activePrompt,
        ...(message.activePrompt ? { turnStartedAt: now } : {}),
        ...(message.agentConfig ? { agent: message.agentConfig } : {}),
        usage: message.usage ?? [],
        promptLimit: message.promptLimit ?? null,
        connection: "connected",
        ...(message.history ? { replayAuthority: { activePrompt: message.activePrompt, ...(message.activePrompt ? { turnStartedAt: now } : {}) } } : {}),
      };
      const items: NewItem[] = [{ kind: "log", level: "success", text: `Joined room ${roomCode}${others.length ? ` with ${others.join(", ")}` : ""}` }];
      items.push(...policyItems(state.agent, message.agentConfig));
      if (message.promptLimit) items.push({ kind: "event", tone: "muted", text: `Each participant can run ${promptCount(message.promptLimit)} in this room` });
      // With history, the running prompt arrives in order inside it.
      if (message.activePrompt && !message.history) items.push({ kind: "prompt", author: message.activePrompt.participantName, self: false, text: message.activePrompt.text });
      return append(next, ...items);
    }
    case "participant.joined": {
      const participants = [...state.participants.filter((participant) => participant.id !== message.participant.id), message.participant];
      return append({ ...state, participants }, { kind: "event", tone: "muted", text: `${message.participant.name} joined${roleSuffix(message.participant)}` });
    }
    case "participant.left":
      return append({ ...state, participants: state.participants.filter((participant) => participant.id !== message.participantId) }, { kind: "event", tone: "muted", text: `${message.name} left` });
    case "participant.capabilities": {
      const participants = state.participants.map((participant) => participant.id === message.participantId ? { ...participant, capabilities: message.capabilities } : participant);
      const changed = participants.find((participant) => participant.id === message.participantId);
      return changed ? append({ ...state, participants }, { kind: "event", tone: "muted", text: `${changed.id === state.selfId ? "You are" : `${changed.name} is`} now ${roleName(changed)}` }) : { ...state, participants };
    }
    case "prompt.queued":
      if (state.activePrompt?.promptId === message.prompt.promptId || state.queue.some((prompt) => prompt.promptId === message.prompt.promptId)) return state;
      return { ...state, queue: [...state.queue, message.prompt] };
    case "prompt.updated":
      return { ...state, queue: state.queue.map((prompt) => prompt.promptId === message.prompt.promptId ? message.prompt : prompt) };
    case "prompt.removed":
      return { ...state, queue: state.queue.filter((prompt) => prompt.promptId !== message.promptId) };
    case "prompt.steered":
      return append(
        { ...state, queue: state.queue.filter((prompt) => prompt.promptId !== message.prompt.promptId) },
        { kind: "prompt", author: message.prompt.participantName, self: message.prompt.participantId === state.selfId, text: message.prompt.text, steered: true },
      );
    case "prompt.started":
      return append(
        { ...state, activePrompt: message.prompt, turnStartedAt: now, queue: state.queue.filter((prompt) => prompt.promptId !== message.prompt.promptId) },
        { kind: "prompt", author: message.prompt.participantName, self: message.prompt.participantId === state.selfId, text: message.prompt.text },
      );
    case "agent.config": {
      const previous = state.agent?.permissionMode;
      const modeChanged = previous && message.config.permissionMode && previous !== message.config.permissionMode;
      return append(
        { ...state, agent: message.config },
        ...(modeChanged ? [{ kind: "event", tone: "muted", text: `Approval mode is now ${message.config.permissionMode}` } as const] : []),
        ...policyItems(state.agent, message.config),
      );
    }
    case "agent.interrupt.requested":
      return append(state, { kind: "event", tone: "warning", text: `${message.participantId === state.selfId ? "You" : message.name} stopped the turn` });
    case "agent.event":
      return applyAgentEvent(state, message.event, now);
    case "workspace.diff":
      return appendDiff(state, message.diff.files, message.diff.text, message.diff.additions, message.diff.deletions);
    case "room.error":
      return append(state, { kind: "log", level: "error", text: message.message });
    case "room.usage": {
      const next = { ...state, usage: message.usage, promptLimit: message.promptLimit };
      if (message.promptLimit === state.promptLimit) return next;
      return append(next, { kind: "event", tone: "muted", text: message.promptLimit ? `Prompt limit: ${promptCount(message.promptLimit)} per participant (the host and reviewers are exempt)` : "Prompt limit removed" });
    }
    default:
      return state;
  }
}

function applyAgentEvent(state: SessionState, event: AgentEvent, now: number): SessionState {
  switch (event.type) {
    case "turn.started":
      return state.turnStartedAt ? state : { ...state, turnStartedAt: now };
    case "agent.message.delta": {
      const current = state.streaming.find((item) => item.itemId === event.itemId);
      const streaming = current
        ? state.streaming.map((item) => item.itemId === event.itemId ? { ...item, text: item.text + event.text } : item)
        : [...state.streaming, { itemId: event.itemId, turnId: event.turnId, text: event.text }];
      return { ...state, streaming };
    }
    case "agent.message.completed": {
      const buffered = state.streaming.find((item) => item.itemId === event.itemId)?.text ?? "";
      const text = (event.text || buffered).trim();
      const next = { ...state, streaming: state.streaming.filter((item) => item.itemId !== event.itemId) };
      return text ? append(next, { kind: "message", text }) : next;
    }
    case "agent.reasoning.delta": {
      const same = state.thinking?.itemId === event.itemId ? state.thinking : undefined;
      return { ...state, thinking: { itemId: event.itemId, text: (same?.text ?? "") + event.text, startedAt: same?.startedAt ?? now } };
    }
    case "agent.reasoning.completed": {
      const same = state.thinking?.itemId === event.itemId ? state.thinking : undefined;
      const text = (event.text || same?.text || "").trim();
      const { thinking: _done, ...next } = state;
      if (!text) return next;
      const headline = reasoningHeadline(text);
      const durationMs = same ? now - same.startedAt : undefined;
      return append(next, { kind: "thinking", text, ...(headline ? { headline } : {}), ...(durationMs !== undefined && durationMs >= 1_000 ? { durationMs } : {}) });
    }
    case "context.usage":
      return event.windowTokens > 0 ? { ...state, context: { usedTokens: Math.max(0, event.usedTokens), windowTokens: event.windowTokens } } : state;
    case "plan.updated":
      return { ...state, plan: event.items.map((item) => ({ ...item })) };
    case "command.started":
      return startTool(state, event.itemId, "Shell", shellCommand(event.command), now);
    case "command.output":
    case "tool.output":
      return { ...state, tools: state.tools.map((tool) => tool.itemId === event.itemId ? { ...tool, output: tail(tool.output + event.text) } : tool) };
    case "command.exited":
      return finishTool(state, event.itemId, { status: event.exitCode === 0 || event.exitCode === null ? "completed" : "failed", ...(event.output ? { output: event.output } : {}) }, now);
    case "tool.started":
      return startTool(state, event.itemId, event.displayName, event.summary, now);
    case "tool.completed":
      return finishTool(state, event.itemId, { status: event.status, name: event.displayName, ...(event.output ? { output: event.output } : {}), ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}) }, now);
    case "approval.requested": {
      const { heading, approvalKind: _approvalKind, kind: _kind, title: _title, toolName: _toolName, truncated, omittedBytes, permissions: _permissions, actorName: _actorName, ...view } = approvalView(event, state.agent?.displayName ?? "The agent");
      const approval: PendingApproval = { ...view, title: heading, ...(truncated ? { truncated: true as const, ...(omittedBytes ? { omittedBytes } : {}) } : {}) };
      return { ...state, approvals: [...state.approvals.filter((item) => item.requestId !== approval.requestId), approval] };
    }
    case "approval.resolved": {
      const approval = state.approvals.find((item) => item.requestId === event.requestId);
      const { outcome, reason, actorName } = approvalOutcome(event);
      const text = outcome === "expired" ? `${approvalSubject(approval)} · ${reason ?? "Withdrawn"}` : `${approvalSubject(approval)}${byActor(actorName)}`;
      return append({ ...state, approvals: state.approvals.filter((item) => item.requestId !== event.requestId) }, { kind: "decision", outcome, text });
    }
    case "input.requested":
      return { ...state, questions: [...state.questions.filter((item) => item.requestId !== event.requestId), { requestId: event.requestId, questions: event.questions }] };
    case "input.answered": {
      const pending = state.questions.find((item) => item.requestId === event.requestId);
      const text = pending?.questions.map((question) => {
        const answer = event.answers[question.id];
        return `${question.header || question.question}: ${Array.isArray(answer) ? answer.join(", ") : answer ?? "—"}`;
      }).join(" · ") || "Question answered";
      return append({ ...state, questions: state.questions.filter((item) => item.requestId !== event.requestId) }, { kind: "decision", outcome: "answered", text: `${text}${byActor(event.actorName)}` });
    }
    case "input.cancelled": {
      const rest = { ...state, questions: state.questions.filter((item) => item.requestId !== event.requestId) };
      if (!event.withdrawn) return append(rest, { kind: "decision", outcome: "skipped", text: `${event.reason ?? "Question skipped"}${byActor(event.actorName)}` });
      return append(rest, { kind: "decision", outcome: "expired", text: `${questionSubject(state.questions.find((item) => item.requestId === event.requestId))} · ${event.reason?.trim() || "Withdrawn"}` });
    }
    case "agent.error":
      return append(state, { kind: "log", level: "error", text: event.message });
    case "agent.status": {
      if (typeof event.text !== "string") return state;
      const { status: _previous, ...rest } = state;
      if (!event.transient) return event.text ? append(state, { kind: "event", tone: event.tone === "warning" ? "warning" : "muted", text: event.text }) : state;
      return event.text ? { ...rest, status: { kind: event.kind, text: event.text, ...(event.tone ? { tone: event.tone } : {}), ...(typeof event.until === "number" ? { until: event.until } : {}) } } : rest;
    }
    case "agent.exited": {
      const { status: _status, ...running } = state;
      const settled = expireOpenDecisions(running, event), agentName = state.agent?.displayName ?? "The agent";
      if (event.exitCode === 0 || state.connection === "ended") return append(settled, { kind: "event", tone: "muted", text: `${agentName} stopped` });
      return append(settled, { kind: "log", level: "error", text: `${agentName} exited${event.exitCode !== null ? ` (exit ${event.exitCode})` : event.signal ? ` (${event.signal})` : ""}` });
    }
    case "workspace.action.applied":
      return append(state, { kind: "event", tone: "muted", text: `${event.actorName} ${workspaceActionSummary(event)}` });
    case "turn.completed": {
      let next: SessionState = expireOpenDecisions(state, event);
      for (const item of state.streaming.filter((candidate) => candidate.turnId === event.turnId)) {
        next = applyAgentEvent(next, { type: "agent.message.completed", threadId: event.threadId, turnId: event.turnId, itemId: item.itemId, text: "" }, now);
      }
      for (const tool of next.tools) next = finishTool(next, tool.itemId, { status: event.status === "interrupted" ? "interrupted" : "completed" }, now);
      const { thinking: _thinking, turnStartedAt, plan, status: _status, ...rest } = next;
      const status = event.status && event.status !== "completed" ? event.status : undefined;
      const withPlan = plan?.length ? append(rest, { kind: "plan", items: plan }) : rest;
      return append({ ...withPlan, activePrompt: null }, { kind: "turn", ...(turnStartedAt ? { durationMs: now - turnStartedAt } : {}), ...(status ? { status } : {}) });
    }
    default:
      return state;
  }
}

/** " · Ana" after a decision someone made; hosts before decision attribution name nobody. */
const byActor = (actorName: string | undefined): string => actorName?.trim() ? ` · ${actorName.trim()}` : "";
const approvalSubject = (approval: PendingApproval | undefined): string => approval?.isPlan ? "Plan" : approval?.command ?? approval?.summary ?? approval?.title ?? "Request";
const questionSubject = (question: PendingQuestion | undefined): string => question?.questions.map((item) => item.header || item.question).join(" · ") || "Question";

/** A turn end or agent exit leaves no request open (decisionTransition): old hosts and replays never resolve them, so each
 * still-open approval and question gets an 'expired' line instead of vanishing. */
function expireOpenDecisions(state: SessionState, event: AgentEvent): SessionState {
  if (!decisionTransition(event)?.closeAll || (!state.approvals.length && !state.questions.length)) return state;
  const reason = event.type === "agent.exited" ? "Agent exited" : event.type === "turn.completed" && event.status === "interrupted" ? "Turn stopped" : "Turn ended";
  const lines = [...state.approvals.map(approvalSubject), ...state.questions.map(questionSubject)].map((subject) => ({ kind: "decision" as const, outcome: "expired" as const, text: `${subject} · ${reason}` }));
  return append({ ...state, approvals: [], questions: [] }, ...lines);
}

function startTool(state: SessionState, itemId: string, name: string, detail: string, now: number): SessionState {
  if (state.tools.some((tool) => tool.itemId === itemId)) return state;
  return { ...state, tools: [...state.tools, { itemId, name, detail: oneLine(detail), startedAt: now, output: "" }] };
}

function finishTool(state: SessionState, itemId: string, result: { status: ToolStatus; name?: string; output?: string; durationMs?: number }, now: number): SessionState {
  const running = state.tools.find((tool) => tool.itemId === itemId);
  const durationMs = result.durationMs ?? (running ? now - running.startedAt : undefined);
  return append(
    { ...state, tools: state.tools.filter((tool) => tool.itemId !== itemId) },
    { kind: "tool", name: running?.name ?? result.name ?? "Tool", detail: running?.detail ?? "", status: result.status, output: tail(result.output ?? running?.output ?? ""), ...(durationMs !== undefined ? { durationMs } : {}) },
  );
}

function appendDiff(state: SessionState, files: WorkspaceDiffFile[] | undefined, text: string, additions?: number, deletions?: number): SessionState {
  const counted = files?.length ? files : filesFromPatch(text);
  if (!counted.length) return state;
  return append(state, {
    kind: "diff",
    files: counted,
    additions: additions ?? counted.reduce((sum, file) => sum + file.additions, 0),
    deletions: deletions ?? counted.reduce((sum, file) => sum + file.deletions, 0),
  });
}

/** Count changed lines per file from a unified diff, for rooms that do not send per-file totals. */
export function filesFromPatch(text: string): WorkspaceDiffFile[] {
  const files: WorkspaceDiffFile[] = [];
  let current: WorkspaceDiffFile | undefined;
  for (const line of text.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) { current = { path: header[2] as string, additions: 0, deletions: 0 }; files.push(current); continue; }
    if (!current || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("Binary files")) current.binary = true;
    else if (line.startsWith("+")) current.additions += 1;
    else if (line.startsWith("-")) current.deletions += 1;
  }
  return files;
}

/** Codex runs commands through a login shell; show the command itself. */
export function shellCommand(command: string): string {
  const wrapped = /^(?:\S*\/)?(?:zsh|bash|sh)\s+-l?c\s+([\s\S]+)$/.exec(command.trim());
  if (!wrapped) return command;
  const inner = (wrapped[1] as string).trim();
  const quoted = /^'([\s\S]*)'$/.exec(inner) ?? /^"([\s\S]*)"$/.exec(inner);
  return quoted ? (quoted[1] as string).replace(/'\\''/g, "'") : inner;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function roleName(participant: RoomParticipant): string {
  if (participant.host || participant.capabilities.includes("host")) return "the host";
  if (participant.capabilities.includes("reviewer")) return "a reviewer";
  if (participant.capabilities.includes("prompter")) return "a prompter";
  return "a viewer";
}

function roleSuffix(participant: RoomParticipant): string {
  return ` as ${roleName(participant).replace(/^(the|a) /, "")}`;
}

/** The newest finished thought, to show in full. */
export function latestThinking(state: Pick<SessionState, "transcript">): Extract<TranscriptItem, { kind: "thinking" }> | undefined {
  for (let index = state.transcript.length - 1; index >= 0; index -= 1) {
    const item = state.transcript[index];
    if (item?.kind === "thinking") return item;
  }
  return undefined;
}

/** This person's usage, for the status line. */
export function ownUsage(state: Pick<SessionState, "usage" | "participants" | "selfId">): ParticipantUsage | undefined {
  const name = state.participants.find((participant) => participant.id === state.selfId)?.name;
  return name ? state.usage.find((entry) => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase()) : undefined;
}
