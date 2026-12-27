/**
 * The snapshot ChatModel hands the chat view: the renderer contract between
 * the extension host and the webview. Type-only, so the webview type program
 * compiles this file instead of all of chat-model.ts.
 */
import type { AgentConfig, AgentInputAnswers, AgentPlanItem, AgentQuestion, AgentStatusEvent, ApprovalView, ProjectCommand } from "@multicode/protocol";

export type ConnectionState = "idle" | "starting" | "reconnecting" | "connected" | "stopping" | "error";
export type TimelineKind = "user" | "assistant" | "reasoning" | "command" | "diff" | "system" | "error" | "approval" | "input";

export interface TimelineItem {
  id: string;
  kind: TimelineKind;
  title?: string;
  text: string;
  status?: string;
  /** Why an approval or question with status "expired" settled without anyone deciding, such as "Turn ended". */
  expiredReason?: string;
  timestamp: string;
  startedAt?: string;
  finishedAt?: string;
  turnId?: string;
  command?: string;
  durationMs?: number;
  /** For thinking: a short headline, such as "Planning the fix". */
  headline?: string;
  authorId?: string;
  /** For a prompt: its author's name alone, when `title` says more (an id, or who edited it). */
  authorName?: string;
  /** For a prompt: how many images came with it (only the host and the agent see them). */
  images?: number;
  /** For an approval or question: the `decisionDigest` of the request this card shows, which the answer to it carries. */
  digest?: string;
  /** Another request took this card over while it waited for an answer, so what it showed first isn't what it shows now. */
  replaced?: true;
  approval?: ApprovalView;
  input?: { requestId: string; questions: AgentQuestion[]; answers?: AgentInputAnswers };
  changes?: {
    additions: number;
    deletions: number;
    files: Array<{ path: string; additions: number; deletions: number; binary?: boolean; version?: string }>;
    /** Made during the turn; `files` are what it left uncommitted. */
    commits?: { count: number; subjects: string[] };
  };
}

/** A transient agent status (a retry, a usage limit) the working line shows in place of "Working". */
export type AgentStatusView = Pick<AgentStatusEvent, "kind" | "text" | "tone" | "until">;

export interface ParticipantView {
  name: string;
  host: boolean;
  synced: boolean;
  /** The connections this entry stands for. In the host's view that is one, as a role goes to all of them (see participantGroups). */
  ids: string[];
  /** Which of several entries under one name this is. */
  connection?: { index: number; count: number };
  canPrompt: boolean;
  canReview: boolean;
  /** This is you. */
  self?: boolean;
  /** The start of their id, when their name alone doesn't tell them from someone else here (see participantLabel). */
  shortId?: string;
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
  /** The room's spending cap and what it has spent, such as "≈$1.20 of $5.00". Absent without a cap. */
  spendLimit?: string;
  /** Host only: who pays for the room's prompts, a plan or per-token usage (`metered`), as sign-in found it. */
  billing?: { label: string; metered: boolean };
  /** Host only: whom the room is being handed to, from the offer until the handoff ends. */
  handoffTo?: string;
  /** Host only: people the room doesn't recognise start as viewers, since the host took the prompter role from someone. */
  newcomersView?: true;
  /** An offer to hand you this room, while it waits for your answer: who offers. The chat says what taking it means. */
  handoffOffer?: { from: string };
  /** The short usage chip in the composer: your prompts against the limit, or what the room has cost. */
  usageBadge?: { text: string; title: string; warn?: boolean };
  /** `author`: who wrote it as text shows them, when that is more than their name (see promptAuthorText). */
  queue: Array<{ id: string; name: string; author?: string; text: string; owned: boolean; model?: string; effort?: string }>;
  activePrompt?: { id: string; name: string; author?: string; text: string };
  agentConfig?: AgentConfig;
  /** The project's commands the host lets the room run, checked (projectCommandsOf); absent when there are none. */
  projectCommands?: ProjectCommand[];
  activeTurnIds: string[];
  timeline: TimelineItem[];
  canApprove: boolean;
  canManageQueue: boolean;
  /** You may prompt and the host takes images with a prompt (`hostFeature.promptImages`). */
  canAttachImages: boolean;
  /** You may review and the host can discard one hunk of a file (`hostFeature.revertHunk`). */
  canRevertHunks: boolean;
  /** You may review and the host can undo a turn and every later one at once (`hostFeature.rewind`). */
  canRewind: boolean;
  /** You may review and the host takes the changes asked for when a plan is sent back (`hostFeature.planFeedback`). */
  canRequestPlanChanges: boolean;
  /** You may review and a rewind can take the agent's conversation back too (canRewindConversation). */
  canRewindConversation: boolean;
  /** Whether /compact is offered: the agent can compact and you can manage the queue. */
  canCompact: boolean;
  canReturnToStart: boolean;
  /** The host paused the queue (the agent's usage limit, or the agent stopped); its notices say so. Absent while it runs. */
  queuePaused?: true;
  /** The most recent finished turn, while it can still be undone. */
  undoableTurnId?: string;
  undoneTurnIds: string[];
  /** Turns a rewind took out of the agent's conversation. */
  forgottenTurnIds: string[];
  /** Files accepted (staged) since the current turn began. */
  acceptedFiles: string[];
  /** How full the agent's context window was after the last turn. */
  context?: { usedTokens: number; windowTokens: number; percentUsed: number };
  /** Set with context: "1.5k of 200k tokens (1%)". */
  contextSummary?: string;
  /** The agent's checklist, while it has unfinished items or its turn is still running. */
  plan?: { turnId: string; items: AgentPlanItem[]; explanation?: string; running: boolean };
  /** The agent's current status, shown on the working line while it is set. */
  agentStatus?: AgentStatusView;
}
