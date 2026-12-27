import type { AgentConfig } from "../agent-config.js";
import type { AgentEvent, AgentPlanItem, QueuedPrompt, RoomParticipant, RoomServerMessage, WorkspaceDiffFile } from "../index.js";
import { approvalView, decisionKey, decisionTransition, spellOutHidden, type DecisionKey } from "../approval-view.js";
import { diffHeaderPath } from "../diff-header.js";
import { hostFeatures } from "../features.js";
import { participantLabel, promptByline, sameParticipantName } from "../names.js";
import { canonicalRoomCode } from "../pipe.js";
import { promptCount } from "../usage.js";
import { newestText } from "./streamed-text.js";
import type { DecisionExpiry, LocalRole, OpenStream, PendingApproval, RoomFact, RoomReduction, RoomView, RunningTool } from "./types.js";

/** An empty view. A client that knows its role up front (the VS Code host UI) passes it; the CLI learns it from `hosting` or a welcome. */
export function createRoomView(init: { localRole?: LocalRole } = {}): RoomView {
  return {
    ...(init.localRole ? { localRole: init.localRole } : {}),
    participants: [],
    usage: [],
    promptLimit: null,
    spendLimitUsd: null,
    queue: [],
    activePrompt: null,
    activeTurns: [],
    streams: [],
    tools: [],
    approvals: [],
    questions: [],
    expiredDecisionKeys: [],
    undoneTurnIds: [],
    acceptedFiles: [],
  };
}

/** The view of a room this process just opened. The host TUI never receives a welcome, so this is where it learns who it is. */
export function hostingView(view: RoomView, hosting: { self: RoomParticipant; roomCode: string; agentConfig?: AgentConfig }): RoomView {
  return {
    ...view,
    localRole: "host",
    selfId: hosting.self.id,
    roomCode: hosting.roomCode,
    participants: [hosting.self, ...view.participants.filter((participant) => participant.id !== hosting.self.id)],
    ...(hosting.agentConfig ? { agentConfig: hosting.agentConfig } : {}),
  };
}

/** The most streams, tools and turns a view holds open at once. No agent comes near it; a host that never closes any would otherwise fill the client's memory. */
const maxOpen = 200;
/** The most accepted files a view remembers: more than a turn plausibly changes, for the same reason. */
const maxAcceptedFiles = 2_000;

type FactBody = RoomFact extends infer F ? F extends unknown ? Omit<F, "at" | "replayed"> : never : never;
type Emit = (fact: FactBody) => void;

/**
 * Apply one message from the host. Pure: it never reads the clock (`now` is
 * when the message arrived) and never mutates its inputs, and it returns the
 * same view object when nothing changed. Messages are cast, not validated, so
 * it is total: unknown types yield only `received`, and optional fields are
 * read with fallbacks.
 *
 * Decided here: family 1 (identity, replay settlement, membership, usage, agent config and context), family 2 (queue,
 * prompt start and steer, interrupts, turns and agent exit), family 3 (pending approvals and questions), family 4
 * (plan, undo target, workspace actions and diff attribution) and family 5 (streamed text and running tools).
 */
export function reduceRoom(view: RoomView, message: RoomServerMessage, now: number): RoomReduction {
  const facts: RoomFact[] = [];
  return { view: apply(view, message, now, false, facts), facts };
}

function apply(view: RoomView, message: RoomServerMessage, at: number, replayed: boolean, facts: RoomFact[]): RoomView {
  const emit: Emit = (fact) => { facts.push({ ...fact, at, replayed } as RoomFact); };
  emit({ kind: "received", message, view });
  switch (message.type) {
    case "room.history": {
      if (message.truncated) emit({ kind: "historyTruncated" });
      let next = view;
      for (const entry of message.entries ?? []) next = apply(next, entry.message, entry.at, true, facts);
      return message.done && next.replay ? settleReplay(next, emit) : next;
    }
    case "room.welcome":
      return welcome(view, message, at, emit);
    case "room.usage": {
      const promptLimit = message.promptLimit ?? null;
      if (promptLimit !== view.promptLimit) emit({ kind: "promptLimit", limit: promptLimit, initial: false });
      return { ...view, usage: message.usage ?? [], promptLimit, spendLimitUsd: message.spendLimitUsd ?? null };
    }
    case "participant.joined": {
      const { participant } = message;
      const others = view.participants.filter((other) => other.id !== participant.id), firstConnection = participant.hostWindow === true || !others.some((other) => !other.hostWindow && sameParticipantName(other.name, participant.name));
      emit({ kind: "participantJoined", participant, label: participantLabel({ participants: [...others, participant], selfId: view.selfId }, participant), firstConnection });
      const known = view.participants.some((other) => other.id === participant.id);
      return { ...view, participants: known ? view.participants.map((other) => other.id === participant.id ? participant : other) : [...view.participants, participant] };
    }
    case "participant.left": {
      const participants = view.participants.filter((participant) => participant.id !== message.participantId);
      emit({ kind: "participantLeft", participantId: message.participantId, name: message.name, label: participantLabel(view, { id: message.participantId, name: message.name }), lastConnection: !participants.some((participant) => sameParticipantName(participant.name, message.name)) });
      return { ...view, participants };
    }
    case "participant.capabilities": {
      const next = updateParticipant(view, message.participantId, { capabilities: [...(message.capabilities ?? [])], ...(message.hostWindow ? { hostWindow: true as const } : {}) });
      const participant = next.participants.find((candidate) => candidate.id === message.participantId);
      if (participant) emit({ kind: "roleChanged", participant, label: participantLabel(next, participant), self: participant.id === view.selfId });
      return next;
    }
    case "participant.synced":
    case "participant.syncing":
      return updateParticipant(view, message.participantId, { synced: message.type === "participant.synced" });
    case "prompt.queued":
      if ([view.activePrompt, ...view.queue].some((prompt) => prompt?.promptId === message.prompt.promptId)) return view;
      // First with others waiting: the agent ended before it got this one, so the host put it back.
      return { ...view, queue: message.position === 1 ? [message.prompt, ...view.queue] : [...view.queue, message.prompt] };
    case "prompt.updated":
      return { ...view, queue: view.queue.map((prompt) => prompt.promptId === message.prompt.promptId ? message.prompt : prompt) };
    case "prompt.removed": {
      if (view.activePrompt?.promptId !== message.promptId) return { ...view, queue: withoutPrompt(view.queue, message.promptId) };
      // The host also removes a started prompt the agent refused: no turn will ever complete it.
      const { activePromptStartedAt: _ended, ...rest } = view;
      return { ...rest, activePrompt: null };
    }
    case "prompt.steered":
      emit({ kind: "promptSteered", prompt: message.prompt, ...promptByline(view, message.prompt), self: message.prompt.participantId === view.selfId });
      return replayed ? view : { ...view, queue: withoutPrompt(view.queue, message.prompt.promptId) };
    case "prompt.started": {
      emit({ kind: "promptStarted", prompt: message.prompt, ...promptByline(view, message.prompt), self: message.prompt.participantId === view.selfId });
      const replay = replayed && view.replay && samePrompt(view.replay.authority.activePrompt, message.prompt) ? { replay: { ...view.replay, promptShown: true } } : {};
      // The welcome's queue is what waits now: a prompt that ran before can be back in it.
      const queue = replayed ? {} : { queue: withoutPrompt(view.queue, message.prompt.promptId) };
      return { ...view, ...replay, ...queue, activePrompt: message.prompt, activePromptStartedAt: at };
    }
    case "agent.interrupt.requested":
      emit({ kind: "interruptRequested", participantId: message.participantId, name: message.name, label: participantLabel(view, { id: message.participantId ?? "", name: message.name ?? "" }), self: message.participantId === view.selfId });
      return view;
    case "agent.config":
      return setAgentConfig(view, message.config, emit);
    case "agent.event":
      return agentEvent(view, message.event, at, emit);
    case "workspace.diff": {
      const { diff } = message, turnId = diffTurnId(view, diff.revision);
      emit({ kind: "diff", diff, ...(turnId ? { turnId } : {}), files: diff.files?.length ? diff.files : filesFromPatch(diff.text ?? "") });
      return view;
    }
    default:
      return view;
  }
}

function welcome(view: RoomView, message: Extract<RoomServerMessage, { type: "room.welcome" }>, at: number, emit: Emit): RoomView {
  const roomCode = canonicalRoomCode(message.roomId) ?? message.roomId;
  const participants = message.participants ?? [];
  const activePrompt = message.activePrompt ?? null;
  emit({ kind: "joined", roomCode, selfId: message.selfId, others: participants.filter((participant) => participant.id !== message.selfId).map((participant) => participantLabel({ participants, selfId: message.selfId }, participant)), reconnect: view.selfId !== undefined });
  const { activePromptStartedAt: previousStart, replay: _replay, hostFeatures: _previousFeatures, ...rest } = view;
  const features = [...hostFeatures(message)].sort();
  // A reconnect to the same running prompt keeps when it started.
  const running = samePrompt(view.activePrompt, activePrompt);
  const startedAt = activePrompt ? (running ? previousStart : undefined) ?? at : undefined;
  let next: RoomView = {
    ...rest,
    // The VS Code host UI joins its own room through the relay; its welcome must not demote it.
    localRole: view.localRole ?? "participant",
    selfId: message.selfId, roomId: message.roomId, roomCode, ...(message.epoch ? { epoch: message.epoch } : {}),
    ...(features.length ? { hostFeatures: features } : {}),
    participants, usage: message.usage ?? [], promptLimit: message.promptLimit ?? null, spendLimitUsd: message.spendLimitUsd ?? null,
    queue: message.queue ?? [], activePrompt, ...(startedAt !== undefined ? { activePromptStartedAt: startedAt } : {}),
    replay: { authority: { activePrompt, ...(startedAt !== undefined ? { startedAt } : {}) }, promptShown: running },
  };
  if (message.agentConfig) next = setAgentConfig(next, message.agentConfig, emit);
  if (next.promptLimit) emit({ kind: "promptLimit", limit: next.promptLimit, initial: true });
  // A host that replays no history (older ones) has said all it will: settle now.
  return message.history ? next : settleReplay(next, emit);
}

/**
 * Replayed history can leave a turn looking unfinished (a prompt that failed
 * to start, an agent that exited mid-turn). What the welcome said is running
 * wins; the replay only supplies its start time.
 */
function settleReplay(view: RoomView, emit: Emit): RoomView {
  const { replay, activePromptStartedAt: replayedStart, ...rest } = view;
  if (!replay) return view;
  const { authority, promptShown } = replay;
  const prompt = authority.activePrompt;
  const startedAt = prompt ? (samePrompt(view.activePrompt, prompt) ? replayedStart : undefined) ?? authority.startedAt : undefined;
  const abandonedTurnIds = prompt ? [] : view.activeTurns.map((turn) => turn.turnId);
  emit({ kind: "replaySettled", activePrompt: prompt, promptShown, abandonedTurnIds });
  return { ...rest, activePrompt: prompt, ...(startedAt !== undefined ? { activePromptStartedAt: startedAt } : {}), activeTurns: prompt ? view.activeTurns : [] };
}

function agentEvent(view: RoomView, event: AgentEvent, at: number, emit: Emit): RoomView {
  // Which decisions open, close or all expire is decisionTransition's rule, the one the host's digest map follows.
  const change = decisionTransition(event);
  if (change?.open || change?.close) return decide(view, event as DecisionEvent, change.open ?? change.close as DecisionKey, at, emit);
  // A turn end or agent exit settles, in order: its streams, the running tools, the open decisions; then turnEnded/agentExited.
  if (change?.closeAll) {
    const stopped = event.type === "agent.exited" || (event.type === "turn.completed" && event.status === "interrupted");
    view = expireDecisions(settleOutput(view, event.type === "turn.completed" ? event.turnId : undefined, stopped, at, emit), event.type === "agent.exited" ? "agent-exited" : stopped ? "turn-stopped" : "turn-ended", emit);
  }
  switch (event.type) {
    case "agent.message.delta":
    case "agent.reasoning.delta": {
      const stream = event.type === "agent.message.delta" ? "message" : "reasoning", chunk = event.text ?? "", open = view.streams.find((item) => item.itemId === event.itemId);
      emit({ kind: "streamDelta", stream, itemId: event.itemId, turnId: event.turnId, chunk });
      return { ...view, streams: open ? view.streams.map((item) => item === open ? { ...item, text: newestText(item.text + chunk) } : item) : [...view.streams, { itemId: event.itemId, turnId: event.turnId, stream, text: newestText(chunk), startedAt: at } satisfies OpenStream].slice(-maxOpen) };
    }
    case "agent.message.completed":
    case "agent.reasoning.completed": {
      const open = view.streams.find((item) => item.itemId === event.itemId);
      emit({ kind: "streamCompleted", stream: event.type === "agent.message.completed" ? "message" : "reasoning", itemId: event.itemId, turnId: event.turnId, text: event.text || open?.text || "", startedAt: open?.startedAt ?? at, interrupted: false });
      return open ? { ...view, streams: view.streams.filter((item) => item !== open) } : view;
    }
    case "command.started":
    case "tool.started": {
      if (view.tools.some((tool) => tool.itemId === event.itemId)) return view;
      const tool: RunningTool = event.type === "command.started"
        ? { itemId: event.itemId, turnId: event.turnId, kind: "command", name: "Shell", detail: unwrapShellCommand(event.command ?? ""), ...(event.cwd ? { cwd: event.cwd } : {}), startedAt: at }
        : { itemId: event.itemId, turnId: event.turnId, kind: "tool", name: event.displayName, detail: event.summary ?? "", startedAt: at };
      emit({ kind: "toolStarted", tool });
      return { ...view, tools: [...view.tools, tool].slice(-maxOpen) };
    }
    case "command.output":
    case "tool.output":
      emit({ kind: "toolOutput", itemId: event.itemId, turnId: event.turnId, toolKind: event.type === "command.output" ? "command" : "tool", chunk: event.text ?? "" });
      return view;
    case "command.exited":
    case "tool.completed": {
      const tool = view.tools.find((item) => item.itemId === event.itemId), exitCode = event.type === "command.exited" ? event.exitCode ?? null : undefined;
      const status = event.type === "tool.completed" ? event.status : exitCode === 0 ? "completed" : exitCode === null ? "unknown" : "failed";
      const durationMs = (event.type === "tool.completed" ? event.durationMs : undefined) ?? (tool ? at - tool.startedAt : undefined);
      emit({ kind: "toolFinished", ...(tool ? { tool } : {}), itemId: event.itemId, turnId: event.turnId, toolKind: event.type === "command.exited" ? "command" : "tool", name: tool?.name ?? (event.type === "tool.completed" ? event.displayName : "Shell"), status, ...(exitCode !== undefined ? { exitCode } : {}), ...(event.output !== undefined ? { output: event.output } : {}), ...(durationMs !== undefined ? { durationMs } : {}) });
      return tool ? { ...view, tools: view.tools.filter((item) => item !== tool) } : view;
    }
    case "agent.started":
      emit({ kind: "agentStarted" });
      // A new process can count its request ids from the start again: an old one says nothing about them.
      return view.expiredDecisionKeys.length ? { ...view, expiredDecisionKeys: [] } : view;
    case "agent.error":
      emit({ kind: "agentError", message: event.message });
      return view;
    case "context.usage":
      return event.windowTokens > 0 ? { ...view, context: { usedTokens: Math.max(0, event.usedTokens), windowTokens: event.windowTokens } } : view;
    case "turn.started":
      if (isTurnRunning(view, event.turnId)) return view;
      emit({ kind: "turnStarted", turnId: event.turnId });
      return { ...view, activeTurns: [...view.activeTurns, { turnId: event.turnId, startedAt: at }].slice(-maxOpen), activePromptStartedAt: view.activePromptStartedAt ?? at, acceptedFiles: [] };
    case "turn.completed": {
      const startedAt = view.activePromptStartedAt ?? view.activeTurns.find((turn) => turn.turnId === event.turnId)?.startedAt;
      emit({ kind: "turnEnded", turnId: event.turnId, ...(event.status ? { status: event.status } : {}), ...(startedAt !== undefined ? { durationMs: at - startedAt } : {}), ...(view.plan?.turnId === event.turnId ? { plan: view.plan } : {}) });
      const activeTurns = view.activeTurns.filter((turn) => turn.turnId !== event.turnId);
      // As the host does: a turn waiting on a conflict keeps its prompt.
      if (event.status === "pending-conflict") return { ...view, activeTurns };
      const { activePromptStartedAt: _ended, ...rest } = view;
      return { ...rest, activeTurns, activePrompt: null, lastCompletedTurnId: event.turnId };
    }
    case "agent.exited": {
      // The host drops the prompt too; nothing will complete these turns.
      emit({ kind: "agentExited", exitCode: event.exitCode ?? null, signal: event.signal ?? null, abandonedTurnIds: activeTurnIds(view) });
      const { activePromptStartedAt: _ended, ...rest } = view;
      return { ...rest, activePrompt: null, activeTurns: [] };
    }
    case "plan.updated":
      return { ...view, plan: { turnId: event.turnId, items: (event.items ?? []).map((item) => ({ ...item })), ...(event.explanation ? { explanation: event.explanation } : {}) } };
    case "workspace.undoable":
      return { ...view, undoTarget: { turnId: event.turnId ?? null, ...(event.author ? { author: event.author } : {}) } };
    case "workspace.action.applied": {
      emit({ kind: "workspaceAction", event });
      const paths = event.paths ?? [], others = view.acceptedFiles.filter((file) => !paths.includes(file));
      if (event.action === "undo-turn") {
        const undone = (Array.isArray(event.turnIds) ? event.turnIds : [event.turnId]).filter((turnId): turnId is string => typeof turnId === "string" && !view.undoneTurnIds.includes(turnId));
        const forgotten = (event.conversation?.turnIds ?? []).filter((turnId) => typeof turnId === "string" && !view.forgottenTurnIds?.includes(turnId));
        if (!undone.length && !forgotten.length) return view;
        return {
          ...view,
          ...(undone.length ? { undoneTurnIds: [...view.undoneTurnIds, ...new Set(undone)].slice(-200) } : {}),
          ...(forgotten.length ? { forgottenTurnIds: [...(view.forgottenTurnIds ?? []), ...new Set(forgotten)].slice(-200) } : {}),
        };
      }
      // A staged file keeps its stage when one hunk goes: the host takes the hunk out of the index too.
      if (event.action === "revert-file" && event.hunk) return view;
      return { ...view, acceptedFiles: event.action === "revert-file" ? others : [...others, ...paths].slice(-maxAcceptedFiles) };
    }
    default:
      return view;
  }
}

type DecisionEvent = Extract<AgentEvent, { type: "approval.requested" | "input.requested" | "approval.resolved" | "input.answered" | "input.cancelled" }>;
/** A decision opened (a request asked again is emitted again, replaces the earlier one, and is live even if it had expired) or closed;
 * closing says whether it had expired first, so a client can correct its guess with the real outcome. */
function decide(view: RoomView, event: DecisionEvent, key: DecisionKey, at: number, emit: Emit): RoomView {
  const same = (item: { requestId: string | number }): boolean => String(item.requestId) === String(event.requestId);
  const approval = view.approvals.find(same), question = view.questions.find(same);
  // A session grant answers a request nobody was asked about, so no request that expired is meant.
  const afterExpiry = view.expiredDecisionKeys.includes(key) && !(event.type === "approval.resolved" && event.scope === "session" && !approval);
  // `turnId`, for VS Code's placement: the running turn, when exactly one runs.
  const placed = { ...(view.activeTurns.length === 1 ? { turnId: (view.activeTurns[0] as { turnId: string }).turnId } : {}), requestedAt: at }, expiredDecisionKeys = view.expiredDecisionKeys.filter((expired) => expired !== key);
  switch (event.type) {
    case "approval.requested": {
      const shown = approvalView(event, view.agentConfig?.displayName || undefined);
      const next: PendingApproval = { requestId: event.requestId, approvalKind: shown.approvalKind, view: shown, event, ...placed };
      emit({ kind: "approvalRequested", approval: next });
      return { ...view, approvals: [...view.approvals.filter((item) => !same(item)), next].slice(-maxOpen), expiredDecisionKeys };
    }
    case "input.requested": {
      const next = { requestId: event.requestId, questions: event.questions ?? [], event, ...placed };
      emit({ kind: "questionAsked", question: next });
      return { ...view, questions: [...view.questions.filter((item) => !same(item)), next].slice(-maxOpen), expiredDecisionKeys };
    }
    case "approval.resolved":
      emit({ kind: "approvalResolved", requestId: event.requestId, decision: event.decision, event, ...(approval ? { approval } : {}), afterExpiry });
      return approval ? { ...view, approvals: view.approvals.filter((item) => item !== approval) } : view;
    case "input.answered":
      emit({ kind: "questionAnswered", requestId: event.requestId, answers: event.answers ?? {}, event, ...(question ? { question } : {}), afterExpiry });
      break;
    case "input.cancelled":
      emit({ kind: "questionCancelled", requestId: event.requestId, ...(event.reason ? { reason: event.reason } : {}), event, ...(question ? { question } : {}), afterExpiry });
  }
  return question ? { ...view, questions: view.questions.filter((item) => item !== question) } : view;
}

/** A turn end (or, with no `turnId`, an agent exit) settles what it left open: its streams, then every running tool, as
 * the CLI always has (the host transcript folds unfinished deltas the same way, so replay and live agree). */
function settleOutput(view: RoomView, turnId: string | undefined, stopped: boolean, at: number, emit: Emit): RoomView {
  const streams = view.streams.filter((item) => turnId === undefined || item.turnId === turnId);
  for (const { stream, itemId, turnId: owner, text, startedAt } of streams) emit({ kind: "streamCompleted", stream, itemId, turnId: owner, text, startedAt, interrupted: true });
  for (const tool of view.tools) emit({ kind: "toolFinished", tool, itemId: tool.itemId, turnId: tool.turnId, toolKind: tool.kind, name: tool.name, status: stopped ? "interrupted" : "completed", durationMs: at - tool.startedAt });
  return streams.length || view.tools.length ? { ...view, streams: view.streams.filter((item) => !streams.includes(item)), tools: [] } : view;
}

/**
 * Codex runs commands through a login shell; show the command itself. Only for a shell from the system's own folders
 * (a program in the workspace can be called `bash` too), run with that one command: anything else is shown whole.
 */
export function unwrapShellCommand(command: string): string {
  const shell = /^(?:(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\/)?(?:zsh|bash|sh) +-l?c +/.exec(command.trim())?.[0];
  if (!shell) return command;
  const inner = command.trim().slice(shell.length);
  // One word, as `shellCommand` and Codex quote it: another after it would be left out of what runs.
  if (/^[\w@%+=:,./-]+$/.test(inner)) return inner;
  if (/^'(?:[^']|'\\''|'"'"')*'$/.test(inner)) return inner.slice(1, -1).replace(/'\\''|'"'"'/g, "'");
  // In double quotes only what the outer shell leaves alone: with an escape or an expansion, the text shown isn't what runs.
  return /^"[^"\\$`!]*"$/.test(inner) ? inner.slice(1, -1) : command;
}

/** A turn end or agent exit closes every open decision, as the host's digest map does: old hosts never resolve them. The
 * newest 200 expired keys are enough to flag a late resolution, since incremental replay never re-delivers one. */
function expireDecisions(view: RoomView, reason: DecisionExpiry, emit: Emit): RoomView {
  const { approvals, questions } = view, keys = [...approvals.map((item) => decisionKey({ type: "approval.requested", requestId: item.requestId })), ...questions.map((item) => decisionKey({ type: "input.requested", requestId: item.requestId }))];
  if (!keys.length) return view;
  emit({ kind: "decisionsExpired", approvals, questions, reason });
  return { ...view, approvals: [], questions: [], expiredDecisionKeys: [...view.expiredDecisionKeys, ...keys].slice(-200) };
}

/** One prompt, as it ran: an edited one, or another prompt sent under the same id, isn't it. */
function samePrompt(one: QueuedPrompt | null | undefined, other: QueuedPrompt | null | undefined): boolean {
  if (!one || !other) return false;
  const facts = ({ promptId, participantId, text, submittedAt, editedBy }: QueuedPrompt) => JSON.stringify([promptId, participantId, text, submittedAt, (editedBy ?? []).map((editor) => editor.participantId)]);
  return facts(one) === facts(other);
}

const withoutPrompt = (queue: QueuedPrompt[], promptId: string): QueuedPrompt[] => queue.filter((prompt) => prompt.promptId !== promptId);

export const activeTurnIds = (view: RoomView): string[] => view.activeTurns.map((turn) => turn.turnId);
/** Whether that turn is running, or with no turn given, whether any is. */
export const isTurnRunning = (view: RoomView, turnId?: string): boolean => turnId === undefined ? view.activeTurns.length > 0 : view.activeTurns.some((turn) => turn.turnId === turnId);
/** Whether the agent is busy for the room: a prompt is running or a turn is open. */
export const isWorking = (view: RoomView): boolean => Boolean(view.activePrompt) || isTurnRunning(view);

function setAgentConfig(view: RoomView, config: AgentConfig, emit: Emit): RoomView {
  const previous = view.agentConfig;
  if (previous?.permissionMode && config.permissionMode && previous.permissionMode !== config.permissionMode) emit({ kind: "agentModeChanged", from: previous.permissionMode, to: config.permissionMode });
  emit({ kind: "agentConfigChanged", ...(previous ? { previous } : {}), config, newWarnings: newPolicyWarnings(previous, config) });
  return { ...view, agentConfig: config };
}

export const newPolicyWarnings = (previous: AgentConfig | undefined, config: AgentConfig): string[] => (config.policy?.warnings ?? []).filter((warning) => !previous?.policy?.warnings?.includes(warning));

function updateParticipant(view: RoomView, participantId: string, patch: Partial<RoomParticipant>): RoomView {
  if (!view.participants.some((participant) => participant.id === participantId)) return view;
  return { ...view, participants: view.participants.map((participant) => participant.id === participantId ? { ...participant, ...patch } : participant) };
}

// Shared notice text, so the terminal and VS Code say the same thing.

/** A prompt limit that changed, or was removed. */
export const promptLimitNotice = (limit: number | null): string => limit ? `Prompt limit: ${promptCount(limit)} per participant (the host and reviewers are exempt)` : "Prompt limit removed";
/** The limit a welcome announces. */
export const welcomeLimitNotice = (limit: number): string => `Each participant can run ${promptCount(limit)} in this room`;
export const historyTruncatedNotice = "Earlier conversation not shown";
/** Why a decision nobody made expired, as both clients label it. */
export const decisionExpiryNotice: Record<DecisionExpiry, string> = { "turn-ended": "Turn ended", "turn-stopped": "Turn stopped", "agent-exited": "Agent exited" };

// Plan, undo and workspace selectors and text.
/** The running turn a diff revision (`<turnId>` or `<turnId>:<n>`) belongs to. */
export const diffTurnId = (view: RoomView, revision: string | undefined): string | undefined => activeTurnIds(view).find((id) => revision === id || revision?.startsWith(`${id}:`));
/** The checklist to show (VS Code's rule): while its turn runs, and after it while items remain undone, as in Claude Code. */
export function planView(view: RoomView): (NonNullable<RoomView["plan"]> & { running: boolean }) | undefined {
  const { plan } = view, running = Boolean(plan && isTurnRunning(view, plan.turnId));
  return plan?.items.length && (running || plan.items.some((item) => item.status !== "completed")) ? { ...plan, items: plan.items.map((item) => ({ ...item })), running } : undefined;
}
/** The checklist under the working line: only while its turn runs. */
export const livePlan = (view: RoomView): AgentPlanItem[] | undefined => view.plan && isTurnRunning(view, view.plan.turnId) && view.plan.items.length ? view.plan.items : undefined;
/** The turn an undo would revert: what the host names, or with a host that predates naming it, the last turn unless undone. None while a turn runs. */
export function undoableTurnId(view: RoomView): string | undefined {
  const last = view.undoTarget ? view.undoTarget.turnId : view.lastCompletedTurnId;
  return last && !isTurnRunning(view) && (view.undoTarget || !view.undoneTurnIds.includes(last)) ? last : undefined;
}
/** Who prompted the turn an undo would revert, when the host says. */
export const undoAuthor = (view: RoomView, turnId: string): string | undefined => view.undoTarget?.turnId === turnId ? view.undoTarget.author : undefined;
/** What an applied workspace action did, without who did it. */
export function workspaceActionSummary(event: WorkspaceActionSummaryInput): string {
  // A file's name can hold line breaks and characters that reorder text: spelled out, it stays one name in this line.
  const names = (paths: readonly string[]) => paths.map(spellOutHidden).join(", ");
  const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
  const kept = (event.skipped.length ? `; kept ${files(event.skipped.length)} that changed since or can't be undone safely (${names(event.skipped)})` : "")
    + (event.withheld ? `; left ${files(event.withheld)} that can hold secrets as ${event.withheld === 1 ? "it is" : "they are"}` : "");
  const forgotten = event.conversation?.turnIds.length ?? 0;
  if (event.action === "undo-turn" && forgotten) {
    const turns = forgotten === 1 ? "1 turn" : `${forgotten} turns`;
    return `rewound the conversation by ${turns}${event.paths.length || event.skipped.length || event.withheld ? `, restoring ${files(event.paths.length)}${kept}` : ""}; the agent no longer remembers ${forgotten === 1 ? "it" : "them"}`;
  }
  const conversationKept = event.conversationKept ? `; the agent's conversation was kept: ${event.conversationKept}` : "";
  if (event.action === "undo-turn" && event.conversationKept && !event.paths.length && !event.skipped.length) return `tried to rewind the conversation, but the agent's conversation was kept: ${event.conversationKept}`;
  if (event.action === "undo-turn" && (event.turnIds?.length ?? 0) > 1) return `rewound ${event.turnIds!.length} turns, restoring ${files(event.paths.length)}${kept}${conversationKept}`;
  if (event.action === "undo-turn") return `undid the last turn, restoring ${files(event.paths.length)}${kept}${conversationKept}`;
  if (event.action === "revert-file" && event.hunk) return `discarded a change in ${names(event.paths)}`;
  if (event.action === "revert-file") return `reverted ${names(event.paths)}`;
  return `accepted ${names(event.paths)} (staged)`;
}
/** One line for an applied workspace action, as both clients show it. */
export const workspaceActionText = (event: WorkspaceActionSummaryInput & { actorName: string }): string => `${event.actorName} ${workspaceActionSummary(event)}`;
type WorkspaceActionSummaryInput = { action: string; paths: string[]; skipped: string[]; withheld?: number; turnIds?: string[]; hunk?: true; conversation?: { turnIds: string[] }; conversationKept?: string };
/** Count changed lines per file from a unified diff, for hosts that send no per-file totals. */
export function filesFromPatch(text: string): WorkspaceDiffFile[] {
  const files: WorkspaceDiffFile[] = [];
  let current: WorkspaceDiffFile | undefined;
  for (const line of text.split("\n")) {
    const path = diffHeaderPath(line);
    if (path !== undefined) { current = { path, additions: 0, deletions: 0 }; files.push(current); continue; }
    if (!current || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("Binary files")) current.binary = true;
    else if (line.startsWith("+")) current.additions += 1;
    else if (line.startsWith("-")) current.deletions += 1;
  }
  return files;
}

export function roleName(participant: RoomParticipant): string {
  if (participant.hostWindow) return "the host's own window";
  if (participant.host || participant.capabilities.includes("host")) return "the host";
  if (participant.capabilities.includes("reviewer")) return "a reviewer";
  if (participant.capabilities.includes("prompter")) return "a prompter";
  return "a viewer";
}
