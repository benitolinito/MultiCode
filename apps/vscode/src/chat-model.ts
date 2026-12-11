import { approvalOutcome, approvalText, canCompactAgent, describeUsage, formatCost, formatTokens, promptCount, reasoningHeadline, roomAlert, usageTotals } from "@multicode/protocol";
import type { AgentConfig, QueuedPrompt, RoomAlert, RoomParticipant, RoomServerMessage, UsageReport, WorkspaceDiff, WorkspaceDiffFile } from "@multicode/protocol";
import { activeTurnIds, createRoomView, decisionExpiryNotice, diffTurnId, filesFromPatch, historyTruncatedNotice, planView, promptLimitNotice, reduceRoom, sameParticipantName, undoAuthor, undoableTurnId, welcomeLimitNotice, workspaceActionText, type RoomFact, type RoomView } from "@multicode/protocol/room-reducer";
import type { AgentStatusView, ChatSnapshot, ConnectionState, ParticipantView, TimelineItem, TimelineKind } from "./chat-snapshot.js";

// The snapshot types live in chat-snapshot.ts so the webview type program does not compile this file.
export type { AgentStatusView, ChatSnapshot, ConnectionState, ParticipantView, TimelineItem, TimelineKind } from "./chat-snapshot.js";

type TimelineMetadata = Partial<Pick<TimelineItem, "timestamp" | "startedAt" | "finishedAt" | "turnId" | "command" | "durationMs" | "headline" | "authorId" | "changes" | "input">>;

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

/** Settles a decision nobody made. */
const expire = (item: TimelineItem | undefined, expiredReason: string): void => { if (item) Object.assign(item, { status: "expired", expiredReason }); };

export class ChatModel {
  private connection: ConnectionState = "idle";
  private mode: "host" | "join" | undefined;
  private roomLabel: string | undefined;
  /** Who is here, usage and the limit, the agent's config and context, the queue, what is running, the plan and the undo target: the shared room reducer's view. */
  private room: RoomView = createRoomView();
  private readonly timeline: TimelineItem[] = [];
  private readonly reasoningItems = new Map<string, { turnId: string; text: string; completed: boolean; startedAt: number; finishedAt?: number }>();
  private agentStatus: AgentStatusView | undefined;

  start(mode: "host" | "join", roomLabel?: string): void {
    this.connection = "starting";
    this.clear(mode);
    this.roomLabel = roomLabel;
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
    this.clear();
    this.add("system", message);
  }

  reset(): void {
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

  fail(message: string): void {
    this.connection = "error";
    this.add("error", message);
  }

  submitted(name: string, text: string): void {
    this.add("user", text, name);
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
      case "participantLeft": if (fact.lastConnection) this.add("system", `${fact.name} left`, undefined, at); break;
      case "replaySettled":
        // What the host said is running wins over a replayed turn that looks unfinished.
        if (fact.activePrompt) this.addPrompt(fact.activePrompt, at);
        // Only a welcome without history settles itself; its latest diff follows the running prompt.
        if (message.type === "room.welcome" && message.latestDiff) this.handleWorkspaceDiff(at, message.latestDiff, diffTurnId(this.room, message.latestDiff.revision));
        break;
      case "participantJoined":
        // One person on two connections (the CLI handing over to the extension) is not news.
        if (fact.firstConnection && !this.removeTrailingLeftMessage(fact.participant.name)) this.add("system", `${fact.participant.name} joined`, undefined, at);
        break;
      case "agentConfigChanged":
        // The snapshot's agentConfig carries the policy statement and its warnings as a lasting notice; a new warning is also said once.
        for (const warning of fact.newWarnings) this.upsert(at, `policy:${at}:${Math.random()}`, "system", warning, undefined, "warning");
        break;
      case "promptStarted": case "promptSteered": this.addPrompt(fact.prompt, at); break;
      case "interruptRequested": this.add("system", `${fact.name} stopped the turn`, undefined, at); break;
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
        else this.upsert(at, `message:${fact.itemId}`, "assistant", completed ? text : `${this.find(`message:${fact.itemId}`)?.text ?? ""}${text}`, agentName, completed ? "completed" : undefined);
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
        this.upsert(at, id, "command", `${current?.text ?? ""}${fact.chunk}`, undefined, current?.status ?? "running");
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
      case "approvalRequested": this.upsert(at, `approval:${fact.approval.requestId}`, "approval", approvalText(fact.approval.view), "Approval required", "pending", fact.approval.view); break;
      case "approvalResolved": {
        // A late one (afterExpiry) corrects the 'expired' guess. The settled card reads "Allowed by Ana"; older hosts name nobody.
        const id = `approval:${fact.requestId}`, current = this.find(id), { outcome, reason, actorName } = approvalOutcome(fact.event);
        const approval = current?.approval && actorName ? { ...current.approval, actorName } : current?.approval;
        this.upsert(at, id, "approval", current?.text ?? `Request ${fact.requestId}`, "Approval", ({ approved: "approved", denied: "declined", stopped: "cancelled", expired: "expired" } as const)[outcome], approval);
        if (outcome === "expired") expire(this.find(id), reason ?? "Withdrawn");
        break;
      }
      case "questionAsked": {
        const { requestId, questions, turnId } = fact.question;
        this.upsert(at, `input:${requestId}`, "input", questions.map((question) => question.question).join("\n"), "Input required", "pending", undefined, { ...(turnId ? { turnId } : {}), input: { requestId, questions } });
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
        if (event.transient) this.agentStatus = event.text ? { kind: String(event.kind), text: event.text, ...(event.tone ? { tone: event.tone } : {}), ...(typeof event.until === "number" ? { until: event.until } : {}) } : undefined;
        else if (event.text) this.upsert(at, `status:${at}:${Math.random()}`, "system", event.text, undefined, event.tone === "warning" ? "warning" : undefined);
        break;
      }
      case "room.error":
        if (message.fatal) this.connection = "error";
        this.addError(message.message, at);
        break;
    }
  }

  /** Who prompted the turn an undo would revert, when the host says. */
  undoAuthor(turnId: string): string | undefined { return undoAuthor(this.room, turnId); }

  /** The room's usage and prompt limit as the welcome and `room.usage` last reported them. */
  usageReport(): UsageReport {
    return { usage: this.room.usage, promptLimit: this.room.promptLimit };
  }

  /** Whether this message needs the person using this window: see `roomAlert`. Call before `handle`. */
  alertFor(message: RoomServerMessage, now = Date.now()): RoomAlert | undefined {
    const self = this.self();
    return roomAlert(message, {
      selfId: this.room.selfId,
      selfName: self?.name,
      canReview: this.mode === "host" || Boolean(self?.capabilities.includes("reviewer")),
      activePrompt: this.room.activePrompt,
      activeStartedAt: this.room.activePromptStartedAt,
    }, now);
  }

  private self(): RoomParticipant | undefined {
    return this.room.participants.find((participant) => participant.id === this.room.selfId);
  }

  private usageBadge(selfName: string | undefined, totals: ReturnType<typeof usageTotals>): ChatSnapshot["usageBadge"] {
    const { promptLimit, participants, usage } = this.room;
    const self = selfName ? participants.find((participant) => participant.name.toLocaleLowerCase() === selfName) : undefined;
    if (promptLimit && this.mode !== "host" && !self?.capabilities.includes("reviewer")) {
      const used = usage.find((entry) => entry.name.toLocaleLowerCase() === selfName)?.prompts ?? 0;
      const left = Math.max(0, promptLimit - used);
      return { text: `${used}/${promptLimit}`, title: `You've used ${used} of your ${promptCount(promptLimit)} in this room; ${left} left.`, ...(left <= Math.max(1, Math.floor(promptLimit / 5)) ? { warn: true } : {}) };
    }
    if (!totals.prompts) return undefined;
    return { text: totals.costUsd !== undefined ? formatCost(totals.costUsd) : promptCount(totals.prompts), title: `This room so far: ${describeUsage(totals)}` };
  }

  snapshot(): ChatSnapshot {
    const byName = new Map<string, ParticipantView>();
    const { room } = this, self = this.self();
    const selfName = self?.name.toLocaleLowerCase();
    const usageByName = new Map(room.usage.map((entry) => [entry.name.toLocaleLowerCase(), entry]));
    for (const participant of room.participants) {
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
        ...(usage ? { usage: describeUsage(usage, host ? null : room.promptLimit) } : {}),
      });
    }
    const totals = usageTotals(room.usage);
    const usageBadge = this.usageBadge(selfName, totals);
    const plan = planView(room), undoable = undoableTurnId(room);
    const canManageQueue = this.mode === "host" || Boolean(self?.capabilities.includes("prompter"));
    const context = room.context ? { ...room.context, percentUsed: Math.min(100, Math.round((room.context.usedTokens / room.context.windowTokens) * 100)) } : undefined;
    return {
      connection: this.connection,
      ...(this.mode ? { mode: this.mode } : {}),
      ...(room.roomId ? { roomId: room.roomId } : {}),
      ...(this.roomLabel ? { roomLabel: this.roomLabel } : {}),
      participants: [...byName.values()].sort((a, b) => Number(b.host) - Number(a.host) || a.name.localeCompare(b.name)),
      ...(totals.prompts ? { usageSummary: describeUsage(totals) } : {}),
      ...(room.promptLimit ? { promptLimit: room.promptLimit } : {}),
      ...(usageBadge ? { usageBadge } : {}),
      queue: room.queue.map((prompt) => promptView(prompt, room.selfId)),
      ...(room.activePrompt ? { activePrompt: promptView(room.activePrompt, room.selfId) } : {}),
      ...(room.agentConfig ? { agentConfig: this.cloneAgentConfig(room.agentConfig) } : {}),
      activeTurnIds: activeTurnIds(room),
      timeline: this.timeline.map((item) => ({
        ...item,
        ...(item.approval ? { approval: { ...item.approval } } : {}),
        ...(item.input ? { input: { ...item.input, questions: item.input.questions.map((question) => ({ ...question, options: question.options.map((option) => ({ ...option })) })), ...(item.input.answers ? { answers: { ...item.input.answers } } : {}) } } : {}),
        ...(item.changes ? { changes: { ...item.changes, files: item.changes.files.map((file) => ({ ...file })) } } : {}),
      })),
      canApprove: this.mode === "host" || Boolean(self?.capabilities.includes("reviewer")),
      canManageQueue,
      canCompact: canCompactAgent(room.agentConfig) && canManageQueue,
      canReturnToStart: this.connection === "idle" && this.timeline.length > 0,
      ...(undoable ? { undoableTurnId: undoable } : {}),
      undoneTurnIds: [...room.undoneTurnIds],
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
    if (starting) starting.text = text; else this.add("system", text, undefined, at);
  }

  private addError(message: string, at: number): void {
    const last = this.timeline.at(-1);
    if (last?.kind === "error" && last.text === message) return;
    this.add("error", message, undefined, at);
  }

  private removeTrailingLeftMessage(name: string): boolean {
    const last = this.timeline.at(-1);
    const suffix = " left";
    if (last?.kind !== "system" || !last.text.endsWith(suffix) || !sameParticipantName(last.text.slice(0, -suffix.length), name)) return false;
    this.timeline.pop();
    return true;
  }

  /** `files`: per-file counts, from the patch text when an older host sent none. */
  private handleWorkspaceDiff(at: number, diff: WorkspaceDiff, turnId: string | undefined, counted: WorkspaceDiffFile[] = diff.files?.length ? diff.files : filesFromPatch(diff.text ?? "")): void {
    const files = counted.map((file) => ({ ...file }));
    const id = `diff:${turnId ?? diff.revision}`;
    const existed = Boolean(this.find(id));
    // A report that nothing changed isn't worth an empty "Workspace changes" card.
    if (!existed && !files.length && !diff.text?.trim()) return;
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

  private addPrompt(prompt: QueuedPrompt, at: number): void {
    const id = `prompt:${prompt.promptId}`;
    if (!this.find(id)) this.upsert(at, id, "user", prompt.text, prompt.participantName, undefined, undefined, { timestamp: prompt.submittedAt, authorId: prompt.participantId });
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
      text: completed ? (text || current?.text || "") : `${current?.text ?? ""}${text}`,
      completed,
      startedAt: current?.startedAt ?? at,
      ...(completed ? { finishedAt: current?.finishedAt ?? at } : {}),
    });
    this.renderReasoning(at, turnId);
  }

  /** `turnEnded`: the turn ended, or the agent's exit abandoned it, so its thinking is over. */
  private renderReasoning(at: number, turnId: string, turnEnded = false): void {
    const items = [...this.reasoningItems.values()].filter((item) => item.turnId === turnId);
    if (!items.length) return;
    const text = items.map((item) => item.text.trim()).filter(Boolean).join("\n\n");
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
      return;
    }
    this.timeline.push({ id, kind, text, ...(title ? { title } : {}), ...(status ? { status } : {}), ...(approval ? { approval: { ...approval } } : {}), timestamp: metadata?.timestamp ?? new Date(at).toISOString(), ...metadata });
    if (this.timeline.length > maxTimelineItems) this.timeline.splice(0, this.timeline.length - maxTimelineItems);
  }
}
