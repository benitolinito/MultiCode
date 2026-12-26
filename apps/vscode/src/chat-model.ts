import { approvalOutcome, approvalText, decisionDigest, type DecisionRequest, sessionGrantText, describeSpend, describeUsage, formatCost, formatTokens, hostFeature, projectCommandsOf, promptCount, reasoningHeadline, roomAlert, usageByPerson, usageTotals } from "@multicode/protocol";
import type { AgentConfig, QueuedPrompt, RoomAlert, RoomServerMessage, UsageReport, WorkspaceDiff, WorkspaceDiffFile } from "@multicode/protocol";
import { activeTurnIds, alertContext, can, canCompact, canRewindConversation, contextView, createRoomView, decisionExpiryNotice, diffTurnId, filesFromPatch, historyTruncatedNotice, joinedUnderSameName, newestText, participantGroups, participantLabel, planView, promptAllowance, promptAuthorText, promptLimitNotice, reduceRoom, shortParticipantId, undoAuthor, undoableTurnId, welcomeLimitNotice, workspaceActionText, type RoomFact, type RoomView } from "@multicode/protocol/room-reducer";
import type { AgentStatusView, ChatSnapshot, ConnectionState, TimelineItem, TimelineKind } from "./chat-snapshot.js";

// The snapshot types live in chat-snapshot.ts so the webview type program does not compile this file.
export type { ChatSnapshot } from "./chat-snapshot.js";

type TimelineMetadata = Partial<Pick<TimelineItem, "timestamp" | "startedAt" | "finishedAt" | "turnId" | "command" | "durationMs" | "headline" | "authorId" | "authorName" | "changes" | "input" | "images" | "digest" | "replaced">>;

const maxTimelineItems = 300;
/** The most characters the timeline holds in all, with what its approvals, questions and change lists carry. Every message sends the whole timeline to the panel. */
const maxTimelineChars = 4_000_000;
/** How many thoughts are remembered, and their characters in all, to write a turn's Thinking entry from. */
const maxThoughts = 2_000, maxThoughtChars = 1_000_000;
/** The first line once older entries have been dropped. */
const trimmedMarkerId = "timeline-trimmed";
const startingLine = { host: "Starting a shared agent room…", join: "Joining the shared agent room…" } as const;

/** Who wrote a prompt, as text shows them: told apart from anyone of the same name, and with who edited it. */
const authorText = (room: RoomView, prompt: QueuedPrompt): string => promptAuthorText(prompt, (person) => participantLabel(room, person));

/** The id of the line that says someone left, up to its time. */
const leftPrefix = (participantId: string): string => `left:${participantId}:`;

function promptView(room: RoomView, prompt: QueuedPrompt) {
  const author = authorText(room, prompt);
  return {
    id: prompt.promptId,
    name: prompt.participantName,
    ...(author !== prompt.participantName ? { author } : {}),
    text: prompt.text,
    owned: Boolean(room.selfId && prompt.participantId === room.selfId),
    ...(prompt.model ? { model: prompt.model } : {}),
    ...(prompt.effort ? { effort: prompt.effort } : {}),
  };
}

/** Settles a decision nobody made. */
const expire = (item: TimelineItem | undefined, expiredReason: string): void => { if (item) Object.assign(item, { status: "expired", expiredReason }); };

/** The size of what an entry carries besides its text; each is replaced, not changed, when it is updated. */
const payloadChars = new WeakMap<object, number>();
function charsOf(payload: object | undefined): number {
  if (!payload) return 0;
  const chars = payloadChars.get(payload) ?? JSON.stringify(payload).length;
  payloadChars.set(payload, chars);
  return chars;
}
/** Every text an entry holds counts, its ids and title too: the room's host writes them all. */
const itemChars = (item: TimelineItem): number => Object.values(item).reduce<number>((total, value) => total + (typeof value === "string" ? value.length : typeof value === "object" ? charsOf(value) : 0), 0);

/** In the id of an entry whose id another one took over (see `reclaim`). */
const earlierMark = ":earlier:";

export class ChatModel {
  private connection: ConnectionState = "idle";
  private mode: "host" | "join" | undefined;
  private roomLabel: string | undefined;
  /** Who is here, usage and the limit, the agent's config and context, the queue, what is running, the plan and the undo target: the shared room reducer's view. */
  private room: RoomView = createRoomView();
  private readonly timeline: TimelineItem[] = [];
  private readonly reasoningItems = new Map<string, { turnId: string; text: string; completed: boolean; startedAt: number; finishedAt?: number }>();
  private agentStatus: AgentStatusView | undefined;
  /** From the host's queue notices, which the welcome's history replays to a late joiner too. */
  private queuePaused = false;
  /** The room stopped here but carries on in this window or the one it opens (a handoff taken up): no way back yet. */
  private continuing = false;

  start(mode: "host" | "join", roomLabel?: string): void {
    this.connection = "starting";
    this.continuing = false;
    this.clear(mode);
    this.roomLabel = roomLabel;
    this.timeline.splice(0);
    this.add("system", startingLine[mode]);
  }

  ready(roomLabel: string): void {
    this.connection = "connected";
    this.roomLabel = roomLabel;
  }

  /** Keep the last room intact until its next welcome refreshes it. */
  reconnecting(): void {
    if (this.connection === "connected") this.connection = "reconnecting";
  }

  stopping(): void {
    this.connection = "stopping";
    this.add("system", "Stopping the room…");
  }

  /** `continuing`: the room goes on from here (see `continuing`) until `start`, `fail` or `continued`. */
  stopped(message = "Room closed", continuing = false): void {
    this.connection = "idle";
    this.continuing = continuing;
    this.clear();
    this.add("system", message);
  }

  /** Whatever was to carry the room on has finished, started or not: the way back to the start screen returns. */
  continued(): void {
    this.continuing = false;
  }

  reset(): void {
    this.continuing = false;
    this.connection = "idle";
    this.clear();
    this.timeline.splice(0);
  }

  /** Forgets the room (not the timeline): a new one starts in `mode`, or none is open. */
  private clear(mode?: "host" | "join"): void {
    this.mode = mode;
    this.roomLabel = undefined;
    this.room = createRoomView(mode ? { localRole: mode === "host" ? "host" : "participant" } : {});
    this.reasoningItems.clear();
    this.agentStatus = undefined;
  }

  /** A line from MultiCode itself; `warning` shows it as one. */
  note(text: string, warning = false): void {
    this.upsert(Date.now(), `note:${Date.now()}:${Math.random()}`, "system", text, undefined, warning ? "warning" : undefined);
  }

  fail(message: string): void {
    this.connection = "error";
    this.continuing = false;
    // "Starting a shared agent room…" would read as still under way above the failure; the error says what happened.
    const starting = this.timeline.findIndex((item) => item.kind === "system" && !item.status && (item.text === startingLine.host || item.text === startingLine.join));
    if (starting >= 0) this.timeline.splice(starting, 1);
    this.add("error", message);
  }

  previewWorkspaceDiff(turnId: string, revision: number, diff: WorkspaceDiff): void {
    this.handleWorkspaceDiff(Date.now(), { ...diff, revision: `${turnId}:${revision}` }, turnId);
  }

  handle(message: RoomServerMessage): void {
    const { view, facts } = reduceRoom(this.room, message, Date.now());
    try {
      for (const fact of facts) {
        // Each fact applies against the room as its message found it, and is timed by it (a replayed one, when first sent).
        if (fact.kind === "received") this.room = fact.view;
        this.applyFact(fact, message);
      }
    } finally {
      this.room = view;
    }
  }

  private applyFact(fact: RoomFact, message: RoomServerMessage): void {
    const { at } = fact, agentName = this.room.agentConfig?.displayName ?? "Agent";
    switch (fact.kind) {
      case "received": this.handleMessage(fact.message, at); break;
      case "joined": this.replaceStartingLine(`Connected to room ${fact.roomCode}`, at); break;
      case "historyTruncated": this.add("system", historyTruncatedNotice, undefined, at); break;
      case "promptLimit": this.add("system", fact.initial && fact.limit ? welcomeLimitNotice(fact.limit) : promptLimitNotice(fact.limit), undefined, at); break;
      case "participantLeft": if (!this.hostWindow(fact.participantId)) this.upsert(at, `${leftPrefix(fact.participantId)}${at}`, "system", `${fact.label} left`); break;
      case "replaySettled":
        // What the host said is running wins over a replayed turn that looks unfinished.
        if (fact.activePrompt) this.addPrompt(fact.activePrompt, at);
        // Only a welcome without history settles itself; its latest diff follows the running prompt.
        if (message.type === "room.welcome" && message.latestDiff) this.handleWorkspaceDiff(at, message.latestDiff, diffTurnId(this.room, message.latestDiff.revision));
        break;
      case "participantJoined":
        // Neither the window the host hosts from nor someone who was away for a moment is news; someone under a name
        // that is here already is.
        if (!fact.participant.hostWindow && !this.removeTrailingLeftMessage(fact.participant.id)) this.add("system", `${fact.label} joined${fact.firstConnection ? "" : joinedUnderSameName}`, undefined, at);
        break;
      case "agentConfigChanged":
        // The snapshot's agentConfig carries the policy statement and its warnings as a lasting notice; a new warning is also said once.
        for (const warning of fact.newWarnings) this.upsert(at, `policy:${at}:${Math.random()}`, "system", warning, undefined, "warning");
        break;
      case "promptStarted": case "promptSteered": this.addPrompt(fact.prompt, at, fact.kind === "promptSteered"); break;
      case "turnStarted": {
        // The prompt the room was running when the turn started is that turn's: a rewind to the prompt names the turn.
        const prompt = this.room.activePrompt && this.find(`prompt:${this.room.activePrompt.promptId}`);
        if (prompt?.kind === "user" && !prompt.turnId && prompt.status !== "steered") prompt.turnId = fact.turnId;
        break;
      }
      case "interruptRequested": this.add("system", `${fact.label} stopped the turn`, undefined, at); break;
      // The turn's streams and tools were settled just before; its thinking is over.
      case "turnEnded": this.agentStatus = undefined; this.renderReasoning(at, fact.turnId, true); break;
      // An agent that dies mid-turn never completes it; the host drops the prompt (as the room view does).
      case "agentExited":
        this.add("error", `${agentName} exited${fact.exitCode === null ? "" : ` with code ${fact.exitCode}`}`, undefined, at);
        this.agentStatus = undefined;
        for (const turnId of fact.abandonedTurnIds) this.renderReasoning(at, turnId, true);
        break;
      case "diff": this.handleWorkspaceDiff(at, fact.diff, fact.turnId, fact.files); break;
      case "workspaceAction": this.add("system", workspaceActionText(fact.event), undefined, at); break;
      case "streamDelta": case "streamCompleted": {
        const completed = fact.kind === "streamCompleted", text = completed ? fact.text : fact.chunk;
        if (fact.stream === "reasoning") this.updateReasoning(at, fact.turnId, fact.itemId, text, completed);
        else this.upsert(at, `message:${fact.itemId}`, "assistant", completed ? text : newestText(`${this.find(`message:${fact.itemId}`)?.text ?? ""}${text}`), agentName, completed ? "completed" : undefined, undefined, { turnId: fact.turnId });
        break;
      }
      case "toolStarted": {
        const { tool } = fact;
        this.upsert(at, `${tool.kind}:${tool.itemId}`, "command", "", tool.kind === "command" ? "Command" : tool.name, "running", undefined, { turnId: tool.turnId, command: tool.detail, ...this.turnStart(tool.turnId) });
        break;
      }
      case "toolOutput": {
        // Late output for an item a turn end already settled does not set it spinning again.
        const id = `${fact.toolKind}:${fact.itemId}`, current = this.find(id);
        this.upsert(at, id, "command", newestText(`${current?.text ?? ""}${fact.chunk}`), undefined, current?.status ?? "running");
        break;
      }
      case "toolFinished": {
        // A command says how it exited ("exit unknown" when the agent did not report it); one a turn end settled was interrupted or completed.
        const id = `${fact.toolKind}:${fact.itemId}`, current = this.find(id), command = fact.toolKind === "command" && fact.exitCode !== undefined;
        const status = command ? (fact.exitCode === 0 ? "completed" : `exit ${fact.exitCode ?? "unknown"}`) : fact.status;
        this.upsert(at, id, "command", fact.output ?? current?.text ?? "", fact.toolKind === "command" ? "Command" : fact.name, status, undefined, { turnId: fact.turnId, ...(current?.command ? { command: current.command } : {}), finishedAt: new Date(at).toISOString(), ...(fact.durationMs !== undefined ? { durationMs: Math.max(0, fact.durationMs) } : {}) });
        break;
      }
      case "agentStarted": this.add("system", `${agentName} connected`, undefined, at); break;
      case "agentError": this.add("error", fact.message, agentName, at); break;
      case "approvalRequested": this.reclaimRequest(`approval:${fact.approval.requestId}`, fact.approval.event); this.upsert(at, `approval:${fact.approval.requestId}`, "approval", approvalText(fact.approval.view), "Approval required", "pending", fact.approval.view, this.requestShown(`approval:${fact.approval.requestId}`, fact.approval.event)); break;
      case "approvalResolved": {
        // A late one (afterExpiry) corrects the 'expired' guess. The settled card reads "Allowed by Ana"; older hosts name nobody.
        const id = `approval:${fact.requestId}`, current = this.find(id), resolved = approvalOutcome(fact.event), { outcome, reason, actorName } = resolved;
        if (!fact.approval && current?.status !== "pending" && current?.status !== "resolving") {
          // A session grant answered a request this window never saw, whatever old card has its id: one line saying whose grant allowed what.
          if (resolved.session) { this.add("system", sessionGrantText(resolved), undefined, at); break; }
          // Decided already: that stands. Only a guess that nobody decided is corrected.
          if (current && current.status !== "expired") break;
        }
        const approval = current?.approval && (actorName || resolved.session || resolved.feedback) ? { ...current.approval, ...(actorName ? { actorName } : {}), ...(resolved.session ? { session: true as const } : {}), ...(resolved.feedback ? { feedback: resolved.feedback } : {}) } : current?.approval;
        this.upsert(at, id, "approval", current?.text ?? `Request ${fact.requestId}`, "Approval", ({ approved: "approved", denied: "declined", stopped: "cancelled", expired: "expired" } as const)[outcome], approval);
        if (outcome === "expired") expire(this.find(id), reason ?? "Withdrawn");
        break;
      }
      case "questionAsked": {
        const { requestId, questions, turnId } = fact.question;
        this.reclaimRequest(`input:${requestId}`, fact.question.event);
        this.upsert(at, `input:${requestId}`, "input", questions.map((question) => question.question).join("\n"), "Input required", "pending", undefined, { ...this.requestShown(`input:${requestId}`, fact.question.event), ...(turnId ? { turnId } : {}), input: { requestId, questions } });
        break;
      }
      case "questionAnswered": case "questionCancelled": {
        const current = this.find(`input:${fact.requestId}`);
        if (fact.kind === "questionCancelled" && fact.event.withdrawn) expire(current, fact.reason?.trim() || "Withdrawn");
        else if (current) Object.assign(current, fact.kind === "questionAnswered" ? { status: "answered", ...(current.input ? { input: { ...current.input, answers: { ...fact.answers } } } : {}) } : { status: "cancelled" });
        break;
      }
      case "decisionsExpired":
        // Old hosts and replays never resolve these: settle them visibly instead of leaving live buttons.
        for (const id of [...fact.approvals.map((approval) => `approval:${approval.requestId}`), ...fact.questions.map((question) => `input:${question.requestId}`)]) {
          const item = this.find(id);
          if (item?.status === "pending" || item?.status === "resolving") expire(item, decisionExpiryNotice[fact.reason]);
        }
        break;
    }
  }

  /** What no reducer family decides: the connection, room errors and the agent's status. */
  private handleMessage(message: RoomServerMessage, at: number): void {
    switch (message.type) {
      case "room.welcome":
        this.connection = "connected";
        this.roomLabel ??= message.roomId;
        // The host sends the current status again after the welcome and history.
        this.agentStatus = undefined;
        break;
      case "agent.event": {
        const { event } = message;
        if (event.type !== "agent.status" || typeof event.text !== "string") break;
        if (event.kind === "queue-paused") this.queuePaused = true;
        else if (event.kind === "queue-resumed") this.queuePaused = false;
        if (event.transient) this.agentStatus = event.text ? { kind: String(event.kind), text: event.text, ...(event.tone ? { tone: event.tone } : {}), ...(typeof event.until === "number" ? { until: event.until } : {}) } : undefined;
        else if (event.text) this.upsert(at, `status:${at}:${Math.random()}`, "system", event.text, undefined, event.tone === "warning" ? "warning" : undefined);
        break;
      }
      case "room.error":
        if (message.fatal) this.connection = "error";
        // The host refused an answer sent from here: it can be given again.
        if (message.decision) { const item = this.find(`${message.decision.kind}:${message.decision.requestId}`); if (item?.status === "resolving") item.status = "pending"; }
        this.addError(message.message, at);
        break;
    }
  }

  /** Who prompted the turn an undo would revert, when the host says. */
  undoAuthor(turnId: string): string | undefined { return undoAuthor(this.room, turnId); }
  rewindablePrompt(promptId: string): { turnId: string; text: string } | undefined {
    const item = this.find(`prompt:${promptId}`);
    if (item?.kind !== "user" || !item.turnId || item.status === "steered" || this.room.forgottenTurnIds?.includes(item.turnId)) return undefined;
    return { turnId: item.turnId, text: item.text };
  }

  /**
   * Whom the host could hand the room to: every connection but the host's, with its MultiCode version when its client
   * says. One person may be here on several connections; the host offers the room to one of them. The room doesn't say
   * whose client can take a room over (viewers' and older clients can't), so all are listed and the host refuses those.
   */
  handoffCandidates(): Array<{ id: string; name: string; joinedAt: string; version?: string }> {
    return this.room.participants
      .filter((participant) => !participant.host && participant.id !== this.room.selfId)
      .map((participant) => ({ id: participant.id, name: participant.name, joinedAt: participant.joinedAt, ...(participant.version ? { version: participant.version } : {}) }));
  }

  /** The room's usage and prompt limit as the welcome and `room.usage` last reported them. */
  usageReport(report: UsageReport = { usage: this.room.usage, promptLimit: this.room.promptLimit, ...(this.room.spendLimitUsd ? { spendLimitUsd: this.room.spendLimitUsd } : {}) }): UsageReport {
    return { ...report, usage: usageByPerson(report.usage, this.room) };
  }

  /** Whether this message needs the person using this window: see `roomAlert`. Call before `handle`. */
  alertFor(message: RoomServerMessage, now = Date.now()): RoomAlert | undefined {
    return roomAlert(message, alertContext(this.room), now);
  }

  /** The composer's chip: your prompts against the limit when one applies to you, or else what the room has cost. */
  private usageBadge(totals: ReturnType<typeof usageTotals>): ChatSnapshot["usageBadge"] {
    const { limited, used, limit, left, warn } = promptAllowance(this.room);
    if (limited && limit) return { text: `${used}/${limit}`, title: `You've used ${used} of your ${promptCount(limit)} in this room; ${left} left.`, ...(warn ? { warn } : {}) };
    if (!totals.prompts) return undefined;
    // A spending cap four-fifths used warns, as a prompt limit does: the queue pauses when it is reached.
    const cap = this.room.spendLimitUsd, spent = totals.costUsd ?? 0;
    // The chip says how close ("≈$4.10 of $5.00"), which a per-token room's plain cost could not.
    if (cap && spent >= cap * 0.8) return { text: describeSpend(spent, cap), title: `This room has spent ${describeSpend(spent, cap)}, its spending cap; ${spent >= cap ? "the queue has paused" : "the queue pauses at the cap"}.`, warn: true };
    return { text: totals.costUsd !== undefined ? formatCost(totals.costUsd) : promptCount(totals.prompts), title: `This room so far: ${describeUsage(totals)}` };
  }

  snapshot(): ChatSnapshot {
    const { room } = this, totals = usageTotals(room.usage), usageBadge = this.usageBadge(totals);
    const plan = planView(room), undoable = undoableTurnId(room), context = contextView(room);
    return {
      connection: this.connection,
      ...(this.mode ? { mode: this.mode } : {}),
      ...(room.roomId ? { roomId: room.roomId } : {}),
      ...(this.roomLabel ? { roomLabel: this.roomLabel } : {}),
      participants: participantGroups(room).map(({ usage, ...group }) => ({ ...group, ...this.shortId(group), ...(usage ? { usage: describeUsage(usage, group.host ? null : room.promptLimit) } : {}) })),
      ...(totals.prompts ? { usageSummary: describeUsage(totals) } : {}),
      ...(room.promptLimit ? { promptLimit: room.promptLimit } : {}),
      ...(room.spendLimitUsd ? { spendLimit: describeSpend(totals.costUsd ?? 0, room.spendLimitUsd) } : {}),
      ...(usageBadge ? { usageBadge } : {}),
      queue: room.queue.map((prompt) => promptView(room, prompt)),
      ...(room.activePrompt ? { activePrompt: promptView(room, room.activePrompt) } : {}),
      ...(room.agentConfig ? { agentConfig: this.cloneAgentConfig(room.agentConfig) } : {}),
      ...(projectCommandsOf(room.agentConfig).length ? { projectCommands: projectCommandsOf(room.agentConfig) } : {}),
      activeTurnIds: activeTurnIds(room),
      timeline: this.timeline.map((item) => ({
        ...item,
        ...(item.approval ? { approval: { ...item.approval } } : {}),
        ...(item.input ? { input: { ...item.input, questions: item.input.questions.map((question) => ({ ...question, options: question.options.map((option) => ({ ...option })) })), ...(item.input.answers ? { answers: { ...item.input.answers } } : {}) } } : {}),
        ...(item.changes ? { changes: { ...item.changes, files: item.changes.files.map((file) => ({ ...file })) } } : {}),
      })),
      canApprove: can(room, "reviewer"),
      canManageQueue: can(room, "prompter"),
      canAttachImages: can(room, "prompter") && Boolean(room.hostFeatures?.includes(hostFeature.promptImages)),
      canRevertHunks: can(room, "reviewer") && Boolean(room.hostFeatures?.includes(hostFeature.revertHunk)),
      canRewind: can(room, "reviewer") && Boolean(room.hostFeatures?.includes(hostFeature.rewind)),
      // Feedback is instructions to the agent, so it takes both roles (the host refuses it otherwise).
      canRequestPlanChanges: can(room, "reviewer") && can(room, "prompter") && Boolean(room.hostFeatures?.includes(hostFeature.planFeedback)),
      canRewindConversation: canRewindConversation(room),
      canCompact: canCompact(room),
      // Also after a failure, such as a room that never launched: nothing is left to stop (backToStart checks).
      canReturnToStart: (this.connection === "idle" || this.connection === "error") && this.timeline.length > 0 && !this.continuing,
      ...(this.queuePaused ? { queuePaused: true as const } : {}),
      ...(undoable ? { undoableTurnId: undoable } : {}),
      undoneTurnIds: [...room.undoneTurnIds],
      forgottenTurnIds: [...(room.forgottenTurnIds ?? [])],
      acceptedFiles: [...room.acceptedFiles],
      ...(plan ? { plan } : {}),
      ...(this.agentStatus ? { agentStatus: { ...this.agentStatus } } : {}),
      ...(context ? { context, contextSummary: `${formatTokens(context.usedTokens)} of ${formatTokens(context.windowTokens)} tokens (${context.percentUsed}%)` } : {}),
    };
  }

  private cloneAgentConfig(config: AgentConfig): AgentConfig {
    const { policy } = config;
    return {
      ...config,
      models: config.models.map((model) => ({
        ...model,
        supportedReasoningEfforts: model.supportedReasoningEfforts.map((option) => ({ ...option })),
      })),
      ...(policy ? { policy: { ...policy, withoutApproval: [...policy.withoutApproval], alwaysAsks: [...policy.alwaysAsks], neverAllowed: [...policy.neverAllowed], ...(policy.warnings ? { warnings: [...policy.warnings] } : {}) } } : {}),
    };
  }

  /** "Starting a shared agent room…" has served its purpose once the room answers; say it connected in its place. */
  private replaceStartingLine(text: string, at: number): void {
    const starting = [...this.timeline].reverse().find((item) => item.kind === "system" && (item.text === startingLine.host || item.text === startingLine.join));
    if (starting) { starting.text = text; starting.status = "connected"; }
    else this.upsert(at, `connected:${at}`, "system", text, undefined, "connected");
  }

  private addError(message: string, at: number): void {
    const last = this.timeline.at(-1);
    if (last?.kind === "error" && last.text === message) return;
    this.add("error", message, undefined, at);
  }

  /** The start of someone's id, when their name needs it: see participantLabel. */
  private shortId({ name, host, ids: [id = ""] }: { name: string; host: boolean; ids: string[] }): { shortId?: string } {
    return !host && participantLabel(this.room, { id, name }) !== name ? { shortId: shortParticipantId(id) } : {};
  }

  private hostWindow(participantId: string): boolean {
    return this.room.participants.some((participant) => participant.id === participantId && participant.hostWindow);
  }

  /** Whether the last line says that this person left; it goes, as they are back. By id: anyone can come under their name. */
  private removeTrailingLeftMessage(participantId: string): boolean {
    if (!this.timeline.at(-1)?.id.startsWith(leftPrefix(participantId))) return false;
    this.timeline.pop();
    return true;
  }

  /** `files`: per-file counts, from the patch text when an older host sent none. */
  private handleWorkspaceDiff(at: number, diff: WorkspaceDiff, turnId: string | undefined, counted: WorkspaceDiffFile[] = diff.files?.length ? diff.files : filesFromPatch(diff.text ?? "")): void {
    const files = counted.map((file) => ({ ...file }));
    const id = `diff:${turnId ?? diff.revision}`;
    const existed = Boolean(this.find(id));
    const commits = diff.commits?.count ? { count: diff.commits.count, subjects: [...diff.commits.subjects] } : undefined;
    // A clean checkout (which hosts describe as below) isn't worth a card; one that showed the turn's changes so far goes.
    if (!files.length && !commits && /^(?:Status:\s*\(clean\))?$/.test(diff.text?.trim() ?? "")) {
      if (existed) this.timeline.splice(this.timeline.findIndex((item) => item.id === id), 1);
      return;
    }
    this.upsert(
      at,
      id,
      "diff",
      diff.text || "No tracked workspace changes.",
      "Workspace changes",
      diff.truncated ? "truncated" : undefined,
      undefined,
      {
        timestamp: diff.createdAt,
        ...(turnId ? { turnId } : {}),
        ...(files.length || commits ? { changes: {
          additions: diff.additions ?? files.reduce((total, file) => total + file.additions, 0),
          deletions: diff.deletions ?? files.reduce((total, file) => total + file.deletions, 0),
          files,
          ...(commits ? { commits } : {}),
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

  /**
   * Leaves `id` to the entry that `same` accepts, if there is one, and returns it. Ids come back: a restarted agent counts
   * its requests from the start again, and a prompt may run under an id that already ran. The entry that had the id
   * keeps its place and what it says, under an id of its own.
   */
  private reclaim(id: string, same: (item: TimelineItem) => boolean): TimelineItem | undefined {
    const current = this.find(id);
    if (current && same(current)) return current;
    const earlier = this.timeline.find((item) => item.id.startsWith(id + earlierMark) && same(item));
    if (current) current.id = `${id}${earlierMark}${Math.random()}`;
    if (earlier) earlier.id = id;
    return earlier;
  }

  /** The same for a request: a card still waiting for its answer is taken over instead, and says so (see `requestShown`). */
  private reclaimRequest(id: string, event: DecisionRequest): void {
    const digest = decisionDigest(event);
    this.reclaim(id, (item) => item.digest === digest || item.status === "pending" || item.status === "resolving");
  }

  /** Which request a card shows from now on. One that takes over a card still waiting for an answer says so on it. */
  private requestShown(id: string, event: DecisionRequest): Pick<TimelineItem, "digest" | "replaced"> {
    const digest = decisionDigest(event), current = this.find(id);
    const replaced = current?.status === "pending" && current.digest !== undefined && (current.replaced === true || current.digest !== digest);
    if (current && !replaced) delete current.replaced;
    return { digest, ...(replaced ? { replaced } : {}) };
  }

  approvalSubmitting(requestId: string | number): void { this.decisionSending("approval", requestId); }
  approvalFailed(requestId: string | number, message: string): void { this.decisionSending("approval", requestId, message); }
  inputSubmitting(requestId: string): void { this.decisionSending("input", requestId); }
  inputFailed(requestId: string, message: string): void { this.decisionSending("input", requestId, message); }

  /** Marks a decision as being sent, or, given the error, as pending again (unless it was resolved elsewhere meanwhile). */
  private decisionSending(kind: "approval" | "input", requestId: string | number, failure?: string): void {
    const item = this.find(`${kind}:${requestId}`);
    if (failure === undefined) { if (item?.status === "pending") item.status = "resolving"; return; }
    if (item?.status === "resolving") item.status = "pending";
    this.add("error", `${kind === "approval" ? "Approval" : "Input"} ${requestId} was not sent: ${failure}`, kind === "approval" ? "Approval" : "Input");
  }

  private addPrompt(prompt: QueuedPrompt, at: number, steered = false): void {
    const id = `prompt:${prompt.promptId}`, author = authorText(this.room, prompt);
    // The history says it again after a reconnect. The same id with another text, author or time is another prompt, which must show.
    const shown = this.reclaim(id, (item) => item.text === prompt.text && item.authorId === prompt.participantId && item.timestamp === prompt.submittedAt);
    if (!shown) this.upsert(at, id, "user", prompt.text, author, steered ? "steered" : undefined, undefined, { timestamp: prompt.submittedAt, authorId: prompt.participantId, ...(author !== prompt.participantName ? { authorName: prompt.participantName } : {}), ...(prompt.attachments?.length ? { images: prompt.attachments.length } : {}) });
  }

  /** When the turn started, while the room (as the message being applied found it) has it running. */
  private turnStart(turnId: string): { startedAt?: string } {
    const turn = this.room.activeTurns.find((candidate) => candidate.turnId === turnId);
    return turn ? { startedAt: new Date(turn.startedAt).toISOString() } : {};
  }

  private updateReasoning(at: number, turnId: string, itemId: string, text: string, completed: boolean): void {
    const current = this.reasoningItems.get(itemId);
    this.reasoningItems.set(itemId, {
      turnId,
      text: completed ? (text || current?.text || "") : newestText(`${current?.text ?? ""}${text}`),
      completed,
      startedAt: current?.startedAt ?? at,
      ...(completed ? { finishedAt: current?.finishedAt ?? at } : {}),
    });
    // The oldest are forgotten: a Thinking entry already written keeps its text.
    const charsOfThought = (id: string | undefined, item: { turnId: string | undefined; text: string }): number => (id?.length ?? 0) + (item.turnId?.length ?? 0) + item.text.length;
    let chars = [...this.reasoningItems].reduce((total, [id, item]) => total + charsOfThought(id, item), 0);
    for (const [id, item] of this.reasoningItems) {
      if (this.reasoningItems.size <= maxThoughts && chars <= maxThoughtChars) break;
      this.reasoningItems.delete(id);
      chars -= charsOfThought(id, item);
    }
    this.renderReasoning(at, turnId);
  }

  /** `turnEnded`: the turn ended, or the agent's exit abandoned it, so its thinking is over. */
  private renderReasoning(at: number, turnId: string, turnEnded = false): void {
    const items = [...this.reasoningItems.values()].filter((item) => item.turnId === turnId);
    if (!items.length) return;
    const text = newestText(items.map((item) => item.text.trim()).filter(Boolean).join("\n\n"));
    const done = items.every((item) => item.completed);
    const headline = reasoningHeadline(text, !done);
    // Time spent thinking, not counting the tool calls between thoughts.
    const durationMs = done ? items.reduce((total, item) => total + Math.max(0, (item.finishedAt ?? item.startedAt) - item.startedAt), 0) : undefined;
    this.upsert(
      at,
      `reasoning:${turnId}`,
      "reasoning",
      text,
      "Thinking",
      done ? "completed" : "running",
      undefined,
      {
        turnId,
        ...this.turnStart(turnId),
        ...(turnEnded ? { finishedAt: new Date(at).toISOString() } : {}),
        ...(headline ? { headline } : {}),
        ...(durationMs !== undefined && durationMs >= 1_000 ? { durationMs } : {}),
      },
    );
  }

  /** `at`: when it happened (a replayed message's original time); a local action happens now. */
  private add(kind: TimelineKind, text: string, title?: string, at = Date.now()): void {
    this.upsert(at, `local:${at}:${Math.random()}`, kind, text, title);
  }

  private find(id: string): TimelineItem | undefined {
    return this.timeline.find((item) => item.id === id);
  }

  /** `at` times a new item. */
  private upsert(at: number, id: string, kind: TimelineKind, text: string, title?: string, status?: string, approval?: TimelineItem["approval"], metadata?: TimelineMetadata): void {
    const current = this.find(id);
    if (current) {
      current.text = text;
      if (title) current.title = title;
      if (status) current.status = status;
      else delete current.status;
      if (approval) current.approval = { ...approval };
      if (metadata) Object.assign(current, metadata);
      this.trim();
      return;
    }
    this.timeline.push({ id, kind, text, ...(title ? { title } : {}), ...(status ? { status } : {}), ...(approval ? { approval: { ...approval } } : {}), timestamp: metadata?.timestamp ?? new Date(at).toISOString(), ...metadata });
    this.trim();
  }

  /** Keeps the latest entries, within `maxTimelineItems` and `maxTimelineChars`, with a first line that says earlier ones aren't shown, so a long room doesn't seem to start mid-way. */
  private trim(): void {
    let chars = this.timeline.reduce((total, item) => total + itemChars(item), 0);
    if (this.timeline.length <= maxTimelineItems && chars <= maxTimelineChars) return;
    const marked = this.timeline[0]?.id === trimmedMarkerId, first = marked ? 1 : 0;
    // The marker is one of the entries, and the newest one always stays.
    let end = first;
    while (end < this.timeline.length - 1 && (this.timeline.length - end + 1 > maxTimelineItems || chars > maxTimelineChars)) chars -= itemChars(this.timeline[end++] as TimelineItem);
    const removed = this.timeline.splice(first, end - first);
    if (!removed.length) return;
    if (!marked) this.timeline.unshift({ id: trimmedMarkerId, kind: "system", text: `${historyTruncatedNotice}: this panel keeps the latest part of a long conversation.`, timestamp: removed.at(-1)?.timestamp ?? new Date().toISOString() });
  }
}
