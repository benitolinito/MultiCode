import { describeUsage, formatCost, promptCount, reasoningHeadline, roomAlert, usageTotals } from "@multicode/protocol";
import type { AgentConfig, AgentEvent, AgentInputAnswers, AgentPlanItem, AgentQuestion, ParticipantUsage, QueuedPrompt, RoomAlert, RoomParticipant, RoomServerMessage, WorkspaceDiff } from "@multicode/protocol";

export type ConnectionState = "idle" | "starting" | "connected" | "stopping" | "error";
export type TimelineKind = "user" | "assistant" | "reasoning" | "command" | "diff" | "system" | "error" | "approval" | "input";

export interface TimelineItem {
  id: string;
  kind: TimelineKind;
  title?: string;
  text: string;
  status?: string;
  timestamp: string;
  startedAt?: string;
  finishedAt?: string;
  turnId?: string;
  command?: string;
  durationMs?: number;
  /** For thinking: a short headline, such as "Planning the fix". */
  headline?: string;
  authorId?: string;
  approval?: {
    requestId: string | number;
    approvalKind: string;
    command?: string;
    cwd?: string;
    reason?: string;
    title?: string;
    summary?: string;
    toolName?: string;
    plan?: string;
  };
  input?: { requestId: string; questions: AgentQuestion[]; answers?: AgentInputAnswers };
  changes?: {
    additions: number;
    deletions: number;
    files: Array<{ path: string; additions: number; deletions: number; binary?: boolean }>;
  };
}

type TimelineMetadata = Partial<Pick<TimelineItem, "timestamp" | "startedAt" | "finishedAt" | "turnId" | "command" | "durationMs" | "headline" | "authorId" | "changes">>;

export interface ParticipantView {
  name: string;
  host: boolean;
  synced: boolean;
  /** Every connection under this name: one person can join from more than one window. */
  ids: string[];
  canPrompt: boolean;
  canReview: boolean;
  /** This is you. */
  self?: boolean;
  /** "4 prompts · 120k tokens · ≈$0.31" */
  usage?: string;
}

export interface ChatSnapshot {
  connection: ConnectionState;
  mode?: "host" | "join";
  roomId?: string;
  roomLabel?: string;
  participants: ParticipantView[];
  /** The whole room's usage, such as "12 prompts · 1.4M tokens · ≈$3.10". */
  usageSummary?: string;
  promptLimit?: number;
  /** The short usage chip in the composer: your prompts against the limit, or what the room has cost. */
  usageBadge?: { text: string; title: string; warn?: boolean };
  queue: Array<{ id: string; name: string; text: string; owned: boolean; model?: string; effort?: string }>;
  activePrompt?: { id: string; name: string; text: string };
  agentConfig?: AgentConfig;
  activeTurnIds: string[];
  timeline: TimelineItem[];
  canApprove: boolean;
  canManageQueue: boolean;
  canReturnToStart: boolean;
  /** The most recent finished turn, while it can still be undone. */
  undoableTurnId?: string;
  undoneTurnIds: string[];
  /** Files accepted (staged) since the current turn began. */
  acceptedFiles: string[];
  /** How full the agent's context window was after the last turn. */
  context?: { usedTokens: number; windowTokens: number; percentUsed: number };
  /** The agent's checklist, while it has unfinished items or its turn is still running. */
  plan?: { turnId: string; items: AgentPlanItem[]; explanation?: string; running: boolean };
}

const maxTimelineItems = 300;
const startingLine = { host: "Starting a shared agent room…", join: "Joining the shared agent room…" } as const;

function promptView(prompt: QueuedPrompt, selfId?: string) {
  return {
    id: prompt.promptId,
    name: prompt.participantName,
    text: prompt.text,
    owned: Boolean(selfId && prompt.participantId === selfId),
    ...(prompt.model ? { model: prompt.model } : {}),
    ...(prompt.effort ? { effort: prompt.effort } : {}),
  };
}

export class ChatModel {
  private connection: ConnectionState = "idle";
  private mode: "host" | "join" | undefined;
  private roomId: string | undefined;
  private roomLabel: string | undefined;
  private readonly participants = new Map<string, RoomParticipant>();
  private queue: QueuedPrompt[] = [];
  private activePrompt: QueuedPrompt | undefined;
  private agentConfig: AgentConfig | undefined;
  private selfId: string | undefined;
  private readonly timeline: TimelineItem[] = [];
  private readonly reasoningItems = new Map<string, { turnId: string; text: string; completed: boolean; startedAt: number; finishedAt?: number }>();
  private readonly turnStartedAt = new Map<string, string>();
  private lastCompletedTurnId: string | undefined;
  /** What the host says an undo would revert next; undefined when the host predates saying so. */
  private undoTarget: { turnId: string | null; author?: string } | undefined;
  private readonly undoneTurnIds = new Set<string>();
  private readonly acceptedFiles = new Set<string>();
  private usage: ParticipantUsage[] = [];
  private promptLimit: number | null = null;
  private activePromptStartedAt: number | undefined;
  private plan: { turnId: string; items: AgentPlanItem[]; explanation?: string } | undefined;
  private context: { usedTokens: number; windowTokens: number } | undefined;

  start(mode: "host" | "join", roomLabel?: string): void {
    this.connection = "starting";
    this.usage = [];
    this.promptLimit = null;
    this.activePromptStartedAt = undefined;
    this.mode = mode;
    this.roomId = undefined;
    this.roomLabel = roomLabel;
    this.participants.clear();
    this.queue = [];
    this.activePrompt = undefined;
    this.agentConfig = undefined;
    this.selfId = undefined;
    this.reasoningItems.clear();
    this.turnStartedAt.clear();
    this.lastCompletedTurnId = undefined;
    this.undoTarget = undefined;
    this.undoneTurnIds.clear();
    this.acceptedFiles.clear();
    this.plan = undefined;
    this.context = undefined;
    this.timeline.splice(0);
    this.add("system", startingLine[mode]);
  }

  ready(roomLabel: string): void {
    this.connection = "connected";
    this.roomLabel = roomLabel;
  }

  stopping(): void {
    this.connection = "stopping";
    this.add("system", "Stopping the room…");
  }

  stopped(message = "Room closed"): void {
    this.connection = "idle";
    this.mode = undefined;
    this.roomId = undefined;
    this.roomLabel = undefined;
    this.participants.clear();
    this.queue = [];
    this.activePrompt = undefined;
    this.agentConfig = undefined;
    this.selfId = undefined;
    this.reasoningItems.clear();
    this.turnStartedAt.clear();
    this.lastCompletedTurnId = undefined;
    this.undoTarget = undefined;
    this.undoneTurnIds.clear();
    this.acceptedFiles.clear();
    this.plan = undefined;
    this.context = undefined;
    this.add("system", message);
  }

  reset(): void {
    this.connection = "idle";
    this.usage = [];
    this.promptLimit = null;
    this.activePromptStartedAt = undefined;
    this.mode = undefined;
    this.roomId = undefined;
    this.roomLabel = undefined;
    this.participants.clear();
    this.queue = [];
    this.activePrompt = undefined;
    this.agentConfig = undefined;
    this.selfId = undefined;
    this.reasoningItems.clear();
    this.turnStartedAt.clear();
    this.lastCompletedTurnId = undefined;
    this.undoTarget = undefined;
    this.undoneTurnIds.clear();
    this.acceptedFiles.clear();
    this.plan = undefined;
    this.context = undefined;
    this.timeline.splice(0);
  }

  fail(message: string): void {
    this.connection = "error";
    this.add("error", message);
  }

  submitted(name: string, text: string): void {
    this.add("user", text, name);
  }

  previewWorkspaceDiff(turnId: string, revision: number, diff: WorkspaceDiff): void {
    this.handleWorkspaceDiff({ ...diff, revision: `${turnId}:${revision}` }, turnId);
  }

  /** While replaying history, the time the replayed message was first sent. */
  private clock: number | undefined;
  /** The welcome's word on what is running, which the end of a history replay must agree with. */
  private replayAuthority: { prompt: QueuedPrompt | undefined; startedAt: number | undefined } | undefined;
  private now(): number { return this.clock ?? Date.now(); }
  private nowIso(): string { return new Date(this.now()).toISOString(); }

  handle(message: RoomServerMessage): void {
    switch (message.type) {
      case "room.history":
        if (message.truncated) this.add("system", "Earlier conversation not shown");
        for (const entry of message.entries) {
          this.clock = entry.at;
          try { this.handle(entry.message); } finally { this.clock = undefined; }
        }
        if (message.done) this.settleReplay();
        break;
      case "room.welcome":
        this.connection = "connected";
        this.roomId = message.roomId;
        this.selfId = message.selfId;
        this.roomLabel ??= message.roomId;
        this.participants.clear();
        for (const participant of message.participants) this.participants.set(participant.id, participant);
        this.queue = [...message.queue];
        this.activePrompt = message.activePrompt ?? undefined;
        this.agentConfig = message.agentConfig;
        this.usage = message.usage ?? [];
        this.promptLimit = message.promptLimit ?? null;
        this.activePromptStartedAt = message.activePrompt ? Date.now() : undefined;
        this.replayAuthority = message.history ? { prompt: message.activePrompt ?? undefined, startedAt: this.activePromptStartedAt } : undefined;
        // With history, the prompt and diff arrive in order inside it.
        if (message.activePrompt && !message.history) this.addPrompt(message.activePrompt);
        if (message.latestDiff && !message.history) this.handleWorkspaceDiff(message.latestDiff);
        this.replaceStartingLine(`Connected to room ${message.roomId}`);
        if (this.promptLimit) this.add("system", `Each participant can run ${promptCount(this.promptLimit)} in this room`);
        break;
      case "room.usage": {
        const changed = message.promptLimit !== this.promptLimit;
        this.usage = message.usage;
        this.promptLimit = message.promptLimit;
        if (changed) this.add("system", message.promptLimit ? `Prompt limit: ${promptCount(message.promptLimit)} per participant (the host and reviewers are exempt)` : "Prompt limit removed");
        break;
      }
      case "participant.joined": {
        const alreadyPresent = [...this.participants.values()].some((participant) => this.sameParticipantName(participant.name, message.participant.name));
        this.participants.set(message.participant.id, message.participant);
        if (!alreadyPresent && !this.removeTrailingLeftMessage(message.participant.name)) {
          this.add("system", `${message.participant.name} joined`);
        }
        break;
      }
      case "participant.left":
        this.participants.delete(message.participantId);
        if (![...this.participants.values()].some((participant) => this.sameParticipantName(participant.name, message.name))) {
          this.add("system", `${message.name} left`);
        }
        break;
      case "participant.capabilities": {
        const participant = this.participants.get(message.participantId);
        if (participant) this.participants.set(message.participantId, { ...participant, capabilities: [...message.capabilities] });
        break;
      }
      case "participant.synced": {
        const participant = this.participants.get(message.participantId);
        if (participant) this.participants.set(message.participantId, { ...participant, synced: true });
        break;
      }
      case "participant.syncing": {
        const participant = this.participants.get(message.participantId);
        if (participant) this.participants.set(message.participantId, { ...participant, synced: false });
        break;
      }
      case "prompt.queued":
        if (!this.queue.some((prompt) => prompt.promptId === message.prompt.promptId)) this.queue.push(message.prompt);
        break;
      case "prompt.updated": {
        const index = this.queue.findIndex((prompt) => prompt.promptId === message.prompt.promptId);
        if (index >= 0) this.queue[index] = message.prompt;
        break;
      }
      case "prompt.removed":
        this.queue = this.queue.filter((prompt) => prompt.promptId !== message.promptId);
        break;
      case "prompt.steered":
        this.queue = this.queue.filter((prompt) => prompt.promptId !== message.prompt.promptId);
        this.addPrompt(message.prompt);
        break;
      case "agent.interrupt.requested":
        this.add("system", `${message.name} stopped the turn`);
        break;
      case "prompt.started":
        this.queue = this.queue.filter((prompt) => prompt.promptId !== message.prompt.promptId);
        this.activePrompt = message.prompt;
        this.activePromptStartedAt = this.now();
        this.addPrompt(message.prompt);
        break;
      case "agent.config":
        this.agentConfig = message.config;
        break;
      case "agent.event":
        this.handleAgent(message.event);
        break;
      case "workspace.diff":
        this.handleWorkspaceDiff(message.diff);
        break;
      case "workspace.checkpoint.available":
      case "workspace.checkpoint.start":
      case "workspace.checkpoint.chunk":
      case "workspace.checkpoint.complete":
        break;
      case "collab.event":
        break;
      case "room.error":
        if (message.fatal) this.connection = "error";
        this.addError(message.message);
        break;
    }
  }

  /**
   * Replayed history can leave a turn looking unfinished (a prompt that failed
   * to start, an agent that exited mid-turn). What the host said is running
   * wins; the replay only supplies its start time and its place in the timeline.
   */
  private settleReplay(): void {
    const authority = this.replayAuthority;
    this.replayAuthority = undefined;
    if (!authority) return;
    const replayedStart = this.activePrompt?.promptId === authority.prompt?.promptId ? this.activePromptStartedAt : undefined;
    this.activePrompt = authority.prompt;
    this.activePromptStartedAt = authority.prompt ? replayedStart ?? authority.startedAt : undefined;
    if (authority.prompt) this.addPrompt(authority.prompt);
    else this.turnStartedAt.clear();
  }

  private undoableTurnId(): string | undefined {
    if (this.undoTarget) return this.undoTarget.turnId ?? undefined;
    return this.lastCompletedTurnId && !this.undoneTurnIds.has(this.lastCompletedTurnId) ? this.lastCompletedTurnId : undefined;
  }

  /** Who prompted the turn an undo would revert, when the host says. */
  undoAuthor(turnId: string): string | undefined {
    return this.undoTarget?.turnId === turnId ? this.undoTarget.author : undefined;
  }

  /** Whether this message needs the person using this window: see `roomAlert`. Call before `handle`. */
  alertFor(message: RoomServerMessage, now = Date.now()): RoomAlert | undefined {
    const self = this.selfId ? this.participants.get(this.selfId) : undefined;
    return roomAlert(message, {
      selfId: this.selfId,
      selfName: self?.name,
      canReview: this.mode === "host" || Boolean(self?.capabilities.includes("reviewer")),
      activePrompt: this.activePrompt ?? null,
      activeStartedAt: this.activePromptStartedAt,
    }, now);
  }

  private usageBadge(selfName: string | undefined, totals: ReturnType<typeof usageTotals>): ChatSnapshot["usageBadge"] {
    const self = selfName ? [...this.participants.values()].find((participant) => participant.name.toLocaleLowerCase() === selfName) : undefined;
    const limited = this.promptLimit && this.mode !== "host" && !self?.capabilities.includes("reviewer");
    if (limited && this.promptLimit) {
      const used = this.usage.find((entry) => entry.name.toLocaleLowerCase() === selfName)?.prompts ?? 0;
      const left = Math.max(0, this.promptLimit - used);
      return { text: `${used}/${this.promptLimit}`, title: `You've used ${used} of your ${promptCount(this.promptLimit)} in this room; ${left} left.`, ...(left <= Math.max(1, Math.floor(this.promptLimit / 5)) ? { warn: true } : {}) };
    }
    if (!totals.prompts) return undefined;
    return { text: totals.costUsd !== undefined ? formatCost(totals.costUsd) : promptCount(totals.prompts), title: `This room so far: ${describeUsage(totals)}` };
  }

  snapshot(): ChatSnapshot {
    const byName = new Map<string, ParticipantView>();
    const selfName = this.selfId ? this.participants.get(this.selfId)?.name.toLocaleLowerCase() : undefined;
    const usageByName = new Map(this.usage.map((entry) => [entry.name.toLocaleLowerCase(), entry]));
    for (const participant of this.participants.values()) {
      const key = participant.name.toLocaleLowerCase();
      const current = byName.get(key);
      const usage = usageByName.get(key);
      const host = Boolean(current?.host || participant.host);
      byName.set(key, {
        name: participant.name,
        host,
        synced: Boolean(current?.synced || participant.synced),
        ids: [...(current?.ids ?? []), participant.id],
        canPrompt: Boolean(current?.canPrompt || host || participant.capabilities.includes("prompter")),
        canReview: Boolean(current?.canReview || host || participant.capabilities.includes("reviewer")),
        ...(key === selfName ? { self: true } : {}),
        ...(usage ? { usage: describeUsage(usage, host ? null : this.promptLimit) } : {}),
      });
    }
    const totals = usageTotals(this.usage);
    const usageBadge = this.usageBadge(selfName, totals);
    const plan = this.planView();
    const undoable = this.turnStartedAt.size === 0 ? this.undoableTurnId() : undefined;
    return {
      connection: this.connection,
      ...(this.mode ? { mode: this.mode } : {}),
      ...(this.roomId ? { roomId: this.roomId } : {}),
      ...(this.roomLabel ? { roomLabel: this.roomLabel } : {}),
      participants: [...byName.values()].sort((a, b) => Number(b.host) - Number(a.host) || a.name.localeCompare(b.name)),
      ...(totals.prompts ? { usageSummary: describeUsage(totals) } : {}),
      ...(this.promptLimit ? { promptLimit: this.promptLimit } : {}),
      ...(usageBadge ? { usageBadge } : {}),
      queue: this.queue.map((prompt) => promptView(prompt, this.selfId)),
      ...(this.activePrompt ? { activePrompt: promptView(this.activePrompt, this.selfId) } : {}),
      ...(this.agentConfig ? { agentConfig: this.cloneAgentConfig(this.agentConfig) } : {}),
      activeTurnIds: [...this.turnStartedAt.keys()],
      timeline: this.timeline.map((item) => ({
        ...item,
        ...(item.approval ? { approval: { ...item.approval } } : {}),
        ...(item.input ? { input: { ...item.input, questions: item.input.questions.map((question) => ({ ...question, options: question.options.map((option) => ({ ...option })) })), ...(item.input.answers ? { answers: { ...item.input.answers } } : {}) } } : {}),
        ...(item.changes ? { changes: { ...item.changes, files: item.changes.files.map((file) => ({ ...file })) } } : {}),
      })),
      canApprove: this.mode === "host" || Boolean(this.selfId && this.participants.get(this.selfId)?.capabilities.includes("reviewer")),
      canManageQueue: this.mode === "host" || Boolean(this.selfId && this.participants.get(this.selfId)?.capabilities.includes("prompter")),
      canReturnToStart: this.connection === "idle" && this.timeline.length > 0,
      ...(undoable ? { undoableTurnId: undoable } : {}),
      undoneTurnIds: [...this.undoneTurnIds],
      acceptedFiles: [...this.acceptedFiles],
      ...(plan ? { plan } : {}),
      ...(this.context ? { context: { ...this.context, percentUsed: Math.min(100, Math.round((this.context.usedTokens / this.context.windowTokens) * 100)) } } : {}),
    };
  }

  private planView(): ChatSnapshot["plan"] {
    if (!this.plan?.items.length) return undefined;
    const running = this.turnStartedAt.has(this.plan.turnId);
    // A finished list is done with once its turn ends, as in Claude Code.
    if (!running && this.plan.items.every((item) => item.status === "completed")) return undefined;
    return { turnId: this.plan.turnId, items: this.plan.items.map((item) => ({ ...item })), ...(this.plan.explanation ? { explanation: this.plan.explanation } : {}), running };
  }

  private cloneAgentConfig(config: AgentConfig): AgentConfig {
    return {
      ...config,
      models: config.models.map((model) => ({
        ...model,
        supportedReasoningEfforts: model.supportedReasoningEfforts.map((option) => ({ ...option })),
      })),
    };
  }

  /** "Starting a shared agent room…" has served its purpose once the room answers; say it connected in its place. */
  private replaceStartingLine(text: string): void {
    const starting = [...this.timeline].reverse().find((item) => item.kind === "system" && (item.text === startingLine.host || item.text === startingLine.join));
    if (starting) starting.text = text; else this.add("system", text);
  }

  private addError(message: string): void {
    const last = this.timeline.at(-1);
    if (last?.kind === "error" && last.text === message) return;
    this.add("error", message);
  }

  private sameParticipantName(left: string, right: string): boolean {
    return left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;
  }

  private removeTrailingLeftMessage(name: string): boolean {
    const last = this.timeline.at(-1);
    const suffix = " left";
    if (last?.kind !== "system" || !last.text.endsWith(suffix) || !this.sameParticipantName(last.text.slice(0, -suffix.length), name)) return false;
    this.timeline.pop();
    return true;
  }

  private handleWorkspaceDiff(diff: WorkspaceDiff, explicitTurnId?: string): void {
    const turnId = explicitTurnId ?? [...this.turnStartedAt.keys()].find((candidate) => diff.revision === candidate || diff.revision.startsWith(`${candidate}:`));
    const files = diff.files?.map((file) => ({ ...file })) ?? [];
    const id = `diff:${turnId ?? diff.revision}`;
    const existed = Boolean(this.find(id));
    // A report that nothing changed isn't worth an empty "Workspace changes" card.
    if (!existed && !files.length && !diff.text?.trim()) return;
    this.upsert(
      id,
      "diff",
      diff.text || "No tracked workspace changes.",
      "Workspace changes",
      diff.truncated ? "truncated" : undefined,
      undefined,
      {
        timestamp: diff.createdAt,
        ...(turnId ? { turnId } : {}),
        ...(files.length ? { changes: {
          additions: diff.additions ?? files.reduce((total, file) => total + file.additions, 0),
          deletions: diff.deletions ?? files.reduce((total, file) => total + file.deletions, 0),
          files,
        } } : {}),
      },
    );
    if (!turnId || existed) return;
    const diffIndex = this.timeline.findIndex((item) => item.id === id);
    let lastActivityIndex = -1;
    for (let index = this.timeline.length - 1; index >= 0; index -= 1) {
      const item = this.timeline[index];
      if (item && item.id !== id && item.turnId === turnId && (item.kind === "reasoning" || item.kind === "command")) {
        lastActivityIndex = index;
        break;
      }
    }
    if (diffIndex < 0 || lastActivityIndex < 0 || diffIndex === lastActivityIndex + 1) return;
    const [item] = this.timeline.splice(diffIndex, 1);
    if (!item) return;
    const insertionIndex = diffIndex < lastActivityIndex ? lastActivityIndex : lastActivityIndex + 1;
    this.timeline.splice(insertionIndex, 0, item);
  }

  approvalSubmitting(requestId: string | number): void {
    const item = this.find(`approval:${requestId}`);
    if (item) item.status = "resolving";
  }

  approvalFailed(requestId: string | number, message: string): void {
    const item = this.find(`approval:${requestId}`);
    // It may have been resolved elsewhere while this submit was in flight.
    if (item?.status === "resolving") item.status = "pending";
    this.add("error", `Approval ${requestId} was not sent: ${message}`, "Approval");
  }

  inputSubmitting(requestId: string): void { const item = this.find(`input:${requestId}`); if (item) item.status = "resolving"; }
  inputFailed(requestId: string, message: string): void { const item = this.find(`input:${requestId}`); if (item?.status === "resolving") item.status = "pending"; this.add("error", `Input ${requestId} was not sent: ${message}`, "Input"); }

  private handleAgent(event: AgentEvent): void {
    const agentName = this.agentConfig?.displayName ?? "Agent";
    switch (event.type) {
      case "agent.reasoning.delta":
        this.updateReasoning(event.turnId, event.itemId, event.text, false);
        break;
      case "agent.reasoning.completed":
        this.updateReasoning(event.turnId, event.itemId, event.text, true);
        break;
      case "agent.message.delta":
        this.append(`message:${event.itemId}`, "assistant", event.text, agentName);
        break;
      case "agent.message.completed":
        this.complete(`message:${event.itemId}`, "assistant", event.text, agentName);
        break;
      case "context.usage":
        if (event.windowTokens > 0) this.context = { usedTokens: Math.max(0, event.usedTokens), windowTokens: event.windowTokens };
        break;
      case "plan.updated":
        this.plan = { turnId: event.turnId, items: event.items.map((item) => ({ ...item })), ...(event.explanation ? { explanation: event.explanation } : {}) };
        break;
      case "command.started": {
        const startedAt = this.turnStartedAt.get(event.turnId);
        this.upsert(`command:${event.itemId}`, "command", "", "Command", "running", undefined, {
          turnId: event.turnId,
          command: event.command,
          ...(startedAt ? { startedAt } : {}),
        });
        break;
      }
      case "command.output":
        this.append(`command:${event.itemId}`, "command", event.text, "Command", "running");
        break;
      case "command.exited":
        {
          const current = this.find(`command:${event.itemId}`);
          const finishedAt = this.nowIso();
          this.upsert(
            `command:${event.itemId}`,
            "command",
            event.output ?? current?.text ?? "",
            "Command",
            event.exitCode === 0 ? "completed" : `exit ${event.exitCode ?? "unknown"}`,
            undefined,
            {
              turnId: event.turnId,
              ...(current?.command ? { command: current.command } : {}),
              finishedAt,
              ...(current ? { durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(current.timestamp)) } : {}),
            },
          );
        }
        break;
      case "tool.started": {
        const startedAt = this.turnStartedAt.get(event.turnId);
        this.upsert(`tool:${event.itemId}`, "command", "", event.displayName, "running", undefined, { turnId: event.turnId, command: event.summary, ...(startedAt ? { startedAt } : {}) });
        break;
      }
      case "tool.output":
        this.append(`tool:${event.itemId}`, "command", event.text, undefined, "running");
        break;
      case "tool.completed": {
        const current = this.find(`tool:${event.itemId}`); const finishedAt = this.nowIso();
        this.upsert(`tool:${event.itemId}`, "command", event.output ?? current?.text ?? "", event.displayName, event.status, undefined, { turnId: event.turnId, ...(current?.command ? { command: current.command } : {}), finishedAt, ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}) });
        break;
      }
      case "approval.requested":
        this.upsert(`approval:${event.requestId}`, "approval", this.approvalText(event), "Approval required", "pending", {
          requestId: event.requestId,
          approvalKind: event.approvalKind,
          ...this.approvalDetails(event),
        });
        break;
      case "approval.resolved": {
        const current = this.find(`approval:${event.requestId}`);
        const status = event.decision === "accept" ? "approved" : event.decision === "decline" ? "declined" : "cancelled";
        this.upsert(`approval:${event.requestId}`, "approval", current?.text ?? `Request ${event.requestId}`, "Approval", status, current?.approval);
        break;
      }
      case "input.requested":
        { const activeTurnId = this.turnStartedAt.keys().next().value as string | undefined; this.upsert(`input:${event.requestId}`, "input", event.questions.map((question) => question.question).join("\n"), "Input required", "pending", undefined, activeTurnId ? { turnId: activeTurnId } : {}); }
        { const item = this.find(`input:${event.requestId}`); if (item) item.input = { requestId: event.requestId, questions: event.questions.map((question) => ({ ...question, options: question.options.map((option) => ({ ...option })) })) }; }
        break;
      case "input.answered": {
        const current = this.find(`input:${event.requestId}`); if (current) { current.status = "answered"; if (current.input) current.input.answers = { ...event.answers }; }
        break;
      }
      case "input.cancelled": { const current = this.find(`input:${event.requestId}`); if (current) current.status = "cancelled"; break; }
      case "workspace.undoable":
        this.undoTarget = { turnId: event.turnId, ...(event.author ? { author: event.author } : {}) };
        break;
      case "turn.completed":
        this.activePrompt = undefined;
        this.lastCompletedTurnId = event.turnId;
        for (const reasoning of this.reasoningItems.values()) {
          if (reasoning.turnId === event.turnId && !reasoning.completed) Object.assign(reasoning, { completed: true, finishedAt: this.now() });
        }
        this.renderReasoning(event.turnId, this.nowIso());
        this.turnStartedAt.delete(event.turnId);
        break;
      case "workspace.action.applied": {
        const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
        if (event.action === "undo-turn") {
          if (event.turnId) this.undoneTurnIds.add(event.turnId);
          this.add("system", `${event.actorName} undid the last turn · restored ${files(event.paths.length)}${event.skipped.length ? ` · kept ${files(event.skipped.length)} changed since` : ""}`);
        } else if (event.action === "revert-file") {
          for (const file of event.paths) this.acceptedFiles.delete(file);
          this.add("system", `${event.actorName} reverted ${event.paths.join(", ")}`);
        } else {
          for (const file of event.paths) this.acceptedFiles.add(file);
          this.add("system", `${event.actorName} accepted ${event.paths.join(", ")}`);
        }
        break;
      }
      case "agent.error":
        this.add("error", event.message, agentName);
        break;
      case "agent.started":
        this.add("system", `${agentName} connected`);
        break;
      case "agent.exited":
        this.add("error", `${agentName} exited${event.exitCode === null ? "" : ` with code ${event.exitCode}`}`);
        // An agent that dies mid-turn never completes it; the host drops the prompt, so stop showing it as running.
        this.activePrompt = undefined;
        this.activePromptStartedAt = undefined;
        for (const turnId of [...this.turnStartedAt.keys()]) {
          for (const reasoning of this.reasoningItems.values()) {
            if (reasoning.turnId === turnId && !reasoning.completed) Object.assign(reasoning, { completed: true, finishedAt: this.now() });
          }
          this.renderReasoning(turnId, this.nowIso());
        }
        this.turnStartedAt.clear();
        break;
      case "turn.started":
        this.turnStartedAt.set(event.turnId, this.nowIso());
        this.acceptedFiles.clear();
        break;
    }
  }

  private addPrompt(prompt: QueuedPrompt): void {
    const id = `prompt:${prompt.promptId}`;
    if (!this.find(id)) this.upsert(id, "user", prompt.text, prompt.participantName, undefined, undefined, { timestamp: prompt.submittedAt, authorId: prompt.participantId });
  }

  private updateReasoning(turnId: string, itemId: string, text: string, completed: boolean): void {
    const current = this.reasoningItems.get(itemId);
    const now = this.now();
    this.reasoningItems.set(itemId, {
      turnId,
      text: completed ? (text || current?.text || "") : `${current?.text ?? ""}${text}`,
      completed,
      startedAt: current?.startedAt ?? now,
      ...(completed ? { finishedAt: current?.finishedAt ?? now } : {}),
    });
    this.renderReasoning(turnId);
  }

  private renderReasoning(turnId: string, finishedAt?: string): void {
    const items = [...this.reasoningItems.values()].filter((item) => item.turnId === turnId);
    if (!items.length) return;
    const text = items.map((item) => item.text.trim()).filter(Boolean).join("\n\n");
    const startedAt = this.turnStartedAt.get(turnId);
    const done = items.every((item) => item.completed);
    const headline = reasoningHeadline(text, !done);
    // Time spent thinking, not counting the tool calls between thoughts.
    const durationMs = done ? items.reduce((total, item) => total + Math.max(0, (item.finishedAt ?? item.startedAt) - item.startedAt), 0) : undefined;
    this.upsert(
      `reasoning:${turnId}`,
      "reasoning",
      text,
      "Thinking",
      done ? "completed" : "running",
      undefined,
      {
        turnId,
        ...(startedAt ? { startedAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
        ...(headline ? { headline } : {}),
        ...(durationMs !== undefined && durationMs >= 1_000 ? { durationMs } : {}),
      },
    );
  }

  private add(kind: TimelineKind, text: string, title?: string): void {
    this.upsert(`local:${this.now()}:${Math.random()}`, kind, text, title);
  }

  private append(id: string, kind: TimelineKind, text: string, title?: string, status?: string): void {
    const current = this.find(id);
    this.upsert(id, kind, `${current?.text ?? ""}${text}`, title, status ?? current?.status);
  }

  private complete(id: string, kind: TimelineKind, text: string, title?: string): void {
    const current = this.find(id);
    this.upsert(id, kind, text || current?.text || "", title, "completed");
  }

  private find(id: string): TimelineItem | undefined {
    return this.timeline.find((item) => item.id === id);
  }

  private approvalText(event: Extract<AgentEvent, { type: "approval.requested" }>): string {
    const { command, cwd, reason, title, summary } = this.approvalDetails(event);
    return [title, command ? `Command: ${command}` : summary, cwd ? `Working directory: ${cwd}` : undefined, reason, !title && !command && !summary && !cwd && !reason ? event.approvalKind : undefined].filter(Boolean).join("\n");
  }

  private approvalDetails(event: Extract<AgentEvent, { type: "approval.requested" }>): {
    command?: string;
    cwd?: string;
    reason?: string;
    title?: string;
    summary?: string;
    toolName?: string;
    plan?: string;
  } {
    const details = event.details;
    const textValue = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
    const input = details.input && typeof details.input === "object" ? details.input as Record<string, unknown> : undefined;
    const toolName = textValue(details.toolName);
    // Claude reports shell commands inside the tool input rather than as a top-level field.
    const command = textValue(details.command) ?? (toolName === "Bash" ? textValue(input?.command) : undefined);
    const cwd = textValue(details.cwd);
    const reason = textValue(details.reason) ?? textValue(details.description);
    const title = textValue(details.title);
    const summary = command ? undefined : textValue(details.summary);
    const plan = toolName === "ExitPlanMode" ? textValue(input?.plan) : undefined;
    return {
      ...(command ? { command } : {}),
      ...(cwd ? { cwd } : {}),
      ...(reason ? { reason } : {}),
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(toolName ? { toolName } : {}),
      ...(plan ? { plan } : {}),
    };
  }

  private upsert(id: string, kind: TimelineKind, text: string, title?: string, status?: string, approval?: TimelineItem["approval"], metadata?: TimelineMetadata): void {
    const current = this.find(id);
    if (current) {
      current.text = text;
      if (title) current.title = title;
      if (status) current.status = status;
      else delete current.status;
      if (approval) current.approval = { ...approval };
      if (metadata) Object.assign(current, metadata);
      return;
    }
    this.timeline.push({ id, kind, text, ...(title ? { title } : {}), ...(status ? { status } : {}), ...(approval ? { approval: { ...approval } } : {}), timestamp: metadata?.timestamp ?? this.nowIso(), ...metadata });
    if (this.timeline.length > maxTimelineItems) this.timeline.splice(0, this.timeline.length - maxTimelineItems);
  }
}
