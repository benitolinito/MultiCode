import type { AgentConfig } from "../agent-config.js";
import type { ApprovalView } from "../approval-view.js";
import type { AgentEvent, AgentInputAnswers, AgentPlanItem, ApprovalDecision, AgentQuestion, ParticipantUsage, QueuedPrompt, RoomParticipant, RoomServerMessage, WorkspaceDiff, WorkspaceDiffFile } from "../index.js";

/** Whether this client runs the room or joined it. */
export type LocalRole = "host" | "participant";

/** A streamed agent message or reasoning block that has not completed yet. */
export interface OpenStream {
  itemId: string;
  turnId: string;
  stream: "message" | "reasoning";
  text: string;
  startedAt: number;
}

/** A command or tool call that has started and not finished; `detail`: the command (unwrapped from a login shell) or the tool's summary. Output is not kept. */
export interface RunningTool {
  itemId: string;
  turnId: string;
  kind: "command" | "tool";
  name: string;
  detail: string;
  cwd?: string;
  startedAt: number;
}

/** An approval the agent asked for that nobody has resolved yet; `view` is how every client shows it. `turnId`: set only while exactly one turn runs. */
export interface PendingApproval { requestId: string | number; approvalKind: string; view: ApprovalView; event: Extract<AgentEvent, { type: "approval.requested" }>; turnId?: string; requestedAt: number }
/** A structured question the agent asked that nobody has answered yet. */
export interface PendingQuestion { requestId: string; questions: AgentQuestion[]; event: Extract<AgentEvent, { type: "input.requested" }>; turnId?: string; requestedAt: number }
/** Why the open decisions expired: as the host does, a turn end or agent exit closes every one. */
export type DecisionExpiry = "turn-ended" | "turn-stopped" | "agent-exited";

/**
 * What a client knows about the room it is in, derived only from the messages
 * the host sent it. JSON-serializable (arrays and records, never Maps), so it
 * survives structuredClone and postMessage. Each field is filled in by the
 * reducer family that owns it; until then it keeps its createRoomView value.
 */
export interface RoomView {
  // Identity.
  localRole?: LocalRole;
  selfId?: string;
  roomId?: string;
  roomCode?: string;
  epoch?: string;
  /** What the host advertised in its welcome (see `hostFeature`); absent when it listed nothing. */
  hostFeatures?: string[];
  // Membership and usage.
  participants: RoomParticipant[];
  usage: ParticipantUsage[];
  promptLimit: number | null;
  /** The room's spending cap in US dollars, or null without one (or from a host before caps). */
  spendLimitUsd: number | null;
  // Prompts.
  queue: QueuedPrompt[];
  activePrompt: QueuedPrompt | null;
  activePromptStartedAt?: number;
  // Turns.
  activeTurns: Array<{ turnId: string; startedAt: number }>;
  lastCompletedTurnId?: string;
  // Agent.
  agentConfig?: AgentConfig;
  context?: { usedTokens: number; windowTokens: number };
  // Streaming and tools.
  plan?: { turnId: string; items: AgentPlanItem[]; explanation?: string };
  streams: OpenStream[];
  tools: RunningTool[];
  // Decisions.
  approvals: PendingApproval[];
  questions: PendingQuestion[];
  /** Decision keys (`a:`/`i:` + request ID) that expired unresolved, oldest first and capped, so a late resolution is flagged. */
  expiredDecisionKeys: string[];
  // Workspace.
  /** What the host last said an undo would revert (`turnId` null: nothing); absent from hosts that predate saying so. */
  undoTarget?: { turnId: string | null; author?: string };
  undoneTurnIds: string[];
  /** Turns a rewind took out of the agent's conversation, so the agent no longer remembers them; absent until one does. */
  forgottenTurnIds?: string[];
  /** Files someone accepted (staged) since the current turn started. */
  acceptedFiles: string[];
  /** Set while a welcome's `room.history` replay is still arriving. */
  replay?: {
    /** What the welcome said is running; it wins over a replayed turn that never finished. */
    authority: { activePrompt: QueuedPrompt | null; startedAt?: number };
    startedPromptIds: string[];
    /** The view's activePrompt before the welcome replaced it, so a reconnect does not show it twice. */
    priorActivePromptId?: string;
  };
}

/**
 * What a message meant, in order. Every message, top-level or replayed from
 * `room.history`, first yields `received`, so a client can keep handling the
 * types no reducer family owns yet from it, at the right time. `at` is when the
 * message was sent: the `now` passed in, or the history entry's `at`.
 */
export type RoomFact = { at: number; replayed: boolean } & (
  /** `view`: the room as this message found it; a replay is reduced whole before any fact is applied, so read it here. */
  | { kind: "received"; message: RoomServerMessage; view: RoomView }
  /** A welcome: `others` are the other people, by `participantLabel`; `reconnect` when this client already had an identity. */
  | { kind: "joined"; roomCode: string; selfId: string; others: string[]; reconnect: boolean }
  | { kind: "historyTruncated" }
  /**
   * The welcome's word on what is running now holds (at once for a welcome
   * without history). `promptShown`: the running prompt was already seen, in
   * this replay or before a reconnect. `abandonedTurnIds`: turns the replay left
   * open that nothing is running any more.
   */
  | { kind: "replaySettled"; activePrompt: QueuedPrompt | null; promptShown: boolean; abandonedTurnIds: string[] }
  /** `initial`: the limit a welcome announced (only when there is one); otherwise the limit changed. */
  | { kind: "promptLimit"; limit: number | null; initial: boolean }
  /**
   * `label`, here and below: the person as `participantLabel` shows them, in the room as it was then.
   * `firstConnection`/`lastConnection`: nobody else is connected under a name that looks like this one.
   */
  /** `firstConnection`: nobody else here has a name like theirs. The host's own window counts as the host, not as someone. */
  | { kind: "participantJoined"; participant: RoomParticipant; label: string; firstConnection: boolean }
  | { kind: "participantLeft"; participantId: string; name: string; label: string; lastConnection: boolean }
  | { kind: "roleChanged"; participant: RoomParticipant; label: string; self: boolean }
  /** `newWarnings`: the policy warnings the previous config did not have. */
  | { kind: "agentConfigChanged"; previous?: AgentConfig; config: AgentConfig; newWarnings: string[] }
  | { kind: "agentModeChanged"; from: string; to: string }
  /** `self`: this client sent the prompt. `author` and `editors`: who wrote and changed it, see `promptByline`. */
  | { kind: "promptStarted"; prompt: QueuedPrompt; author: string; editors?: string; self: boolean }
  | { kind: "promptSteered"; prompt: QueuedPrompt; author: string; editors?: string; self: boolean }
  | { kind: "interruptRequested"; participantId: string; name: string; label: string; self: boolean }
  | { kind: "turnStarted"; turnId: string }
  /** `durationMs`: since the running prompt started, or else the turn. */
  /** `plan`: the agent's checklist, when it belongs to this turn. */
  | { kind: "turnEnded"; turnId: string; status?: string; durationMs?: number; plan?: NonNullable<RoomView["plan"]> }
  /** `abandonedTurnIds`: the turns that were running; none of them will complete. */
  | { kind: "agentExited"; exitCode: number | null; signal: string | null; abandonedTurnIds: string[] }
  | { kind: "approvalRequested"; approval: PendingApproval }
  | { kind: "questionAsked"; question: PendingQuestion }
  /** A decision closed; `approval`/`question`: what was pending, unless it expired first or was never seen (trimmed history). `afterExpiry`: the real outcome arriving late (from a fixed host), to correct or ignore. */
  | { kind: "approvalResolved"; requestId: string | number; decision: ApprovalDecision; event: Extract<AgentEvent, { type: "approval.resolved" }>; approval?: PendingApproval; afterExpiry: boolean }
  | { kind: "questionAnswered"; requestId: string; answers: AgentInputAnswers; event: Extract<AgentEvent, { type: "input.answered" }>; question?: PendingQuestion; afterExpiry: boolean }
  | { kind: "questionCancelled"; requestId: string; reason?: string; event: Extract<AgentEvent, { type: "input.cancelled" }>; question?: PendingQuestion; afterExpiry: boolean }
  | { kind: "workspaceAction"; event: Extract<AgentEvent, { type: "workspace.action.applied" }> }
  /** `turnId`: the running turn whose revision this is; `files`: the per-file counts, from the patch text when an older host sent none. */
  | { kind: "diff"; diff: WorkspaceDiff; turnId?: string; files: WorkspaceDiffFile[] }
  /** Every decision still open when a turn ended or the agent exited, before its turnEnded/agentExited. Only when there were some. */
  | { kind: "decisionsExpired"; approvals: PendingApproval[]; questions: PendingQuestion[]; reason: DecisionExpiry }
  | { kind: "streamDelta"; stream: OpenStream["stream"]; itemId: string; turnId: string; chunk: string }
  /** `text`: the event's, else what streamed; `startedAt`: the first delta's time, else `at`. `interrupted`: a turn end or agent exit settled it (before its decisionsExpired). */
  | { kind: "streamCompleted"; stream: OpenStream["stream"]; itemId: string; turnId: string; text: string; startedAt: number; interrupted: boolean }
  /** Not emitted again for an item already running. */
  | { kind: "toolStarted"; tool: RunningTool }
  | { kind: "toolOutput"; itemId: string; turnId: string; toolKind: RunningTool["kind"]; chunk: string }
  /**
   * `tool`: what was running, unless its start was never seen. A turn end settles every running tool (after its
   * streams), as 'interrupted' or 'completed'. `status` 'unknown': a command whose exit code the agent did not report.
   * `durationMs`: the tool's own, else since it started.
   */
  | { kind: "toolFinished"; tool?: RunningTool; itemId: string; turnId: string; toolKind: RunningTool["kind"]; name: string; status: "completed" | "failed" | "interrupted" | "unknown"; exitCode?: number | null; output?: string; durationMs?: number }
  | { kind: "agentStarted" }
  | { kind: "agentError"; message: string }
);

export interface RoomReduction {
  view: RoomView;
  facts: RoomFact[];
}
