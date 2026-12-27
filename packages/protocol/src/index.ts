import { z } from "zod";
import { agentInputAnswersSchema, approvalDecisionSchema, approvalRequestIdSchema, approvalScopeSchema, planFeedbackSchema, workspaceActionSchema, type ApprovalScope } from "./host-command.js";
import { agentPermissionModes, projectCommandsOf, type AgentConfig, type AgentPermissionMode, type AgentProvider } from "./agent-config.js";
import type { ApprovalKind } from "./approval-view.js";
import { decisionDigestSchema } from "./decision-digest.js";
import type { AgentPolicySummary } from "./policy.js";
import type { ProtocolCapability } from "./features.js";
import type { UsageReport } from "./usage.js";
import { maxCheckpointChunks } from "./server-messages.js";
import { maxTransferChunks, transferIdPattern, transferKeyPattern, transferProofPattern, type TransferOffer, type TransferPhase } from "./transfer.js";

export * from "./agent-config.js";
export * from "./agent-login.js";
export * from "./policy.js";

/**
 * The policy statement as plain lines for a terminal or a transcript:
 * what runs without approval, what asks the room, and what is refused.
 * Warnings are not included; show them as a notice of their own.
 */
export function describeAgentPolicy(policy: AgentPolicySummary, agentName: string): string[] {
  const line = (label: string, items: readonly string[]) => items.length ? [`${label}: ${items.join("; ")}.`] : [];
  return [
    ...line(`${agentName} runs without approval`, policy.withoutApproval),
    ...line(`${agentName} asks the room first for`, policy.alwaysAsks),
    ...line("Never allowed", policy.neverAllowed),
  ];
}

/**
 * The host's MCP servers the room's agent may use, as one line for the room; undefined when the host shares none.
 * Names that aren't plain server names are left out, as are any past the 16 a host can share.
 */
export function describeMcpServers(config: { mcpServers?: unknown } | undefined, agentName: string): string | undefined {
  const names = Array.isArray(config?.mcpServers) ? config.mcpServers.filter((name): name is string => typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name)).slice(0, 16) : [];
  return names.length ? `${agentName} can use the host's MCP servers ${names.join(", ")}, which act with the host's access; every call asks the room first.` : undefined;
}

/**
 * The project commands the host lets the room run, as one line for the room; undefined when it allows none.
 * See projectCommandsOf for what is left out.
 */
export function describeProjectCommands(config: { projectCommands?: unknown } | undefined, agentName: string): string | undefined {
  const names = projectCommandsOf(config).map((command) => `/${command.name}`);
  return names.length ? `The room can run the project's commands ${names.join(", ")}; ${agentName}'s tool calls for them ask the room like any other.` : undefined;
}

/** The image formats a prompt may carry: what both agents take. */
export const promptImageMediaTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type PromptImageMediaType = (typeof promptImageMediaTypes)[number];
/** At most this many images go with one prompt. */
export const maxPromptImages = 4;
/**
 * An image a participant attached to a prompt, base64 in `data`. The whole prompt must fit one sealed frame
 * (`maxSealedPayloadBytes`), so clients shrink images to fit `promptImageBudgetBytes` between them.
 */
export interface PromptImage { mediaType: PromptImageMediaType; data: string }
/** What a prompt's images may take of its frame, as base64 characters; the rest is the text and the envelope. */
export const promptImageBudgetBytes = 180_000;
/** What everyone else learns about an attachment: its kind, format and size, never its bytes. */
export interface PromptAttachment { kind: "image"; mediaType: PromptImageMediaType; bytes: number }

export interface AgentPrompt {
  promptId: string;
  text: string;
  model?: string;
  effort?: string;
  /** Images attached to the prompt, for agents that take them; see `PromptImage`. */
  images?: PromptImage[];
}

/**
 * True when `data` (base64) starts with the signature of `mediaType`, so a mislabelled or non-image attachment is
 * refused before an agent sees it.
 */
export function imageMatchesType(image: PromptImage): boolean {
  const head = Buffer.from(image.data.slice(0, 24), "base64");
  const starts = (...bytes: number[]) => bytes.every((byte, index) => head[index] === byte);
  switch (image.mediaType) {
    case "image/png": return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg": return starts(0xff, 0xd8, 0xff);
    case "image/gif": return starts(0x47, 0x49, 0x46, 0x38);
    case "image/webp": return starts(0x52, 0x49, 0x46, 0x46) && head.subarray(8, 12).toString("latin1") === "WEBP";
  }
}

export interface AgentQuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AgentQuestion {
  id: string;
  header: string;
  question: string;
  options: AgentQuestionOption[];
  multiSelect: boolean;
  allowFreeform: boolean;
}

export type AgentInputAnswers = Record<string, string | string[]>;

export type ApprovalDecision = "accept" | "decline" | "cancel";

/**
 * One file an approval would change, with the content a reviewer approves. Clients render a `change` value they don't
 * know as the path alone, so later variants need no coordinated release.
 */
export type ApprovalFileChange =
  | { path: string; change: "create" | "overwrite"; content: string }
  | { path: string; change: "edit"; edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }> }
  | { path: string; change: "notebook-cell"; cellId?: string; editMode: "replace" | "insert" | "delete"; source?: string }
  | { path: string; change: "patch"; operation: "add" | "delete" | "update"; diff: string; movePath?: string };

/** A button an approval offers; absent options mean accept/decline/cancel with the default labels. */
export interface ApprovalOption { id: "accept" | "decline" | "cancel" | (string & {}); decision: ApprovalDecision; label: string; description?: string }

/**
 * What an approval asks, typed, so every client shows the same thing. Optional and additive on approval.requested:
 * clients that predate it read `details`, which still holds everything they ever displayed.
 */
export interface ApprovalRequest {
  kind: ApprovalKind;
  title: string;
  toolName?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  plan?: string;
  /** Paths are workspace-relative when inside the workspace. */
  files?: ApprovalFileChange[];
  /** One line per extra permission asked for. */
  permissions?: string[];
  options?: ApprovalOption[];
  /**
   * The tool's input as JSON text, for a tool no other field describes (an MCP tool, WebFetch, Skill). Optional and
   * additive: clients that predate it show the request without it. A host that couldn't send all of it marks the event
   * `truncated`.
   */
  arguments?: string;
  /**
   * How a command runs, when that differs from the default (Claude's Bash options): outside the sandbox
   * (`dangerouslyDisableSandbox`, only in a room with a sandbox), in the background (`run_in_background`), or with a
   * timeout the call sets (`timeout`). A Claude Monitor always runs in the background, until its `timeout_ms`.
   * Optional and additive, like `arguments`.
   */
  outsideSandbox?: true;
  background?: true;
  timeoutMs?: number;
}

/**
 * Who answered a decision, passed to the adapter call that settles it, so only the call that succeeds stamps a name.
 * `feedback`: on a decline of a plan approval only, what the reviewer wants changed (planFeedbackSchema): the agent
 * stays in plan mode and revises the plan in the same turn. Adapters refuse it on anything else.
 */
export interface ResolveDecisionOptions { actorName?: string; feedback?: string }

/** Preserve JSON-RPC numeric IDs when an approval ID crosses a CLI boundary. */
export function parseApprovalRequestId(value: string): string | number {
  if (/^(0|[1-9]\d*)$/.test(value)) {
    const numeric = Number(value);
    if (Number.isSafeInteger(numeric)) return numeric;
  }
  return value;
}

export type AgentPlanItemStatus = "pending" | "in_progress" | "completed";

export interface AgentPlanItem {
  text: string;
  status: AgentPlanItemStatus;
  /** Present-tense wording for the step while it runs, such as "Running the tests". */
  activeText?: string;
}

/** Map an agent's step status (`inProgress`, `in_progress`, `done`…) onto ours; unknown values count as pending. */
export function planItemStatus(value: unknown): AgentPlanItemStatus {
  const normalized = typeof value === "string" ? value.replace(/[\s_-]/g, "").toLowerCase() : "";
  if (normalized === "completed" || normalized === "complete" || normalized === "done") return "completed";
  if (normalized === "inprogress" || normalized === "active" || normalized === "running") return "in_progress";
  return "pending";
}

export type AgentEvent =
  | { type: "agent.started"; threadId: string }
  | { type: "turn.started"; threadId: string; turnId: string }
  | { type: "turn.completed"; threadId: string; turnId: string; status?: string }
  /** Tokens (and, when the agent reports it, cost) used since the previous usage event of this thread. */
  | { type: "turn.usage"; threadId: string; turnId: string; tokens: number; costUsd?: number }
  | { type: "agent.message.delta"; threadId: string; turnId: string; itemId: string; text: string }
  | { type: "agent.message.completed"; threadId: string; turnId: string; itemId: string; text: string }
  | { type: "agent.reasoning.delta"; threadId: string; turnId: string; itemId: string; text: string }
  | { type: "agent.reasoning.completed"; threadId: string; turnId: string; itemId: string; text: string }
  | { type: "command.started"; threadId: string; turnId: string; itemId: string; command: string; cwd?: string }
  | { type: "command.output"; threadId: string; turnId: string; itemId: string; text: string }
  | { type: "command.exited"; threadId: string; turnId: string; itemId: string; exitCode: number | null; output?: string }
  | { type: "tool.started"; threadId: string; turnId: string; itemId: string; toolName: string; displayName: string; summary: string; preview?: unknown }
  | { type: "tool.output"; threadId: string; turnId: string; itemId: string; text: string }
  | { type: "tool.completed"; threadId: string; turnId: string; itemId: string; toolName: string; displayName: string; status: "completed" | "failed" | "interrupted"; durationMs?: number; output?: string; preview?: unknown }
  /** How full the agent's context window is, measured after a turn. */
  | { type: "context.usage"; threadId: string; usedTokens: number; windowTokens: number }
  /** The agent's task checklist for this turn (Claude's todo list, Codex's plan), replaced whole on every update. */
  | { type: "plan.updated"; threadId: string; turnId: string; items: AgentPlanItem[]; explanation?: string }
  /**
   * `truncated`: part of the request was too large to send, so the host cut it (see `fitAgentEvent`) and won't take a
   * remote accept without `acknowledgeTruncated`. `omittedBytes` is roughly how much was left out. Other events may
   * carry the same two fields when they were cut.
   */
  | { type: "approval.requested"; requestId: string | number; approvalKind: string; details: Record<string, unknown>; request?: ApprovalRequest; truncated?: true; omittedBytes?: number }
  /**
   * `withdrawn` means no person decided: the agent or adapter abandoned the
   * request (turn ended, redirected, interrupted, process exited, or the agent
   * withdrew it). `decision` is always "cancel" when withdrawn; `reason` is
   * display text only. `actorName` (here and on input answers) is who decided,
   * as the host named them; withdrawn events and older hosts carry none.
   * `scope: "session"` (set by the host, never an adapter) marks an accept that made, or was answered by, a session
   * grant; `subject` is then the command it covers, since an auto-allowed request was never published. `feedback`, on a
   * declined plan: the changes the reviewer asked for, which the agent is now planning from. Additive: older clients show
   * a plain decline.
   */
  | { type: "approval.resolved"; requestId: string | number; decision: ApprovalDecision; withdrawn?: true; reason?: string; actorName?: string; scope?: ApprovalScope; subject?: string; feedback?: string }
  | { type: "input.requested"; requestId: string; toolUseId: string; questions: AgentQuestion[] }
  | { type: "input.answered"; requestId: string; answers: AgentInputAnswers; actorName?: string }
  /** `withdrawn` has the same meaning as on approval.resolved. */
  | { type: "input.cancelled"; requestId: string; reason?: string; withdrawn?: true; actorName?: string }
  | { type: "agent.error"; message: string }
  | AgentStatusEvent
  | { type: "agent.exited"; exitCode: number | null; signal: string | null }
  /** The turn an undo would revert next (newest first), and whose prompt it ran; null when there is none. */
  | { type: "workspace.undoable"; turnId: string | null; author?: string }
  | WorkspaceActionAppliedEvent;

/**
 * Something the agent is doing or was told that is not part of its reply: a
 * retry, a usage limit, a model switch, a warning. Additive: clients that
 * predate it ignore it (their agent-event switches have default branches).
 */
export interface AgentStatusEvent {
  type: "agent.status";
  threadId: string;
  turnId?: string;
  /** Open set ("retrying", "rate-limited", "model-rerouted", "warning", "notice"…): clients accept unknown kinds. */
  kind: string;
  /** At most `agentStatusMaxText` characters. Empty text on a transient status clears the working line. */
  text: string;
  /** Shown on the working line only and never kept in the room's history. */
  transient?: boolean;
  tone?: "muted" | "warning";
  /** Epoch milliseconds the status refers to (a retry, a limit reset), on the host's clock. */
  until?: number;
}

/** Adapters cap a status's text at this length. */
export const agentStatusMaxText = 500;

/** Builds a status event with its text capped. */
export function agentStatus(threadId: string, kind: string, text: string, extra: { turnId?: string | undefined; transient?: boolean | undefined; tone?: AgentStatusEvent["tone"] | undefined; until?: number | undefined } = {}): AgentStatusEvent {
  const capped = text.length > agentStatusMaxText ? `${text.slice(0, agentStatusMaxText - 1)}…` : text;
  const event: AgentStatusEvent = { type: "agent.status", threadId, kind, text: capped };
  if (extra.turnId) event.turnId = extra.turnId;
  if (extra.transient) event.transient = true;
  if (extra.tone) event.tone = extra.tone;
  if (extra.until !== undefined && Number.isFinite(extra.until)) event.until = extra.until;
  return event;
}

/**
 * A status as one line: its text, plus " · retrying in 12s" or " · resets 3:40 PM"
 * while `until` is ahead. Clocks are not synced, so a time already past shows no suffix.
 */
export function describeAgentStatus(status: Pick<AgentStatusEvent, "kind" | "text" | "until">, now = Date.now()): string {
  const until = status.until;
  if (typeof until !== "number" || !Number.isFinite(until) || until <= now) return status.text;
  const seconds = Math.ceil((until - now) / 1000);
  if (status.kind === "retrying") {
    const wait = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${status.text} · retrying in ${wait}`;
  }
  const time = new Date(until).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = until - now > 20 * 3_600_000 ? `${new Date(until).toLocaleDateString(undefined, { weekday: "short" })} ` : "";
  return `${status.text} · resets ${day}${time}`;
}

/**
 * An applied workspace action. Clients before 0.6 read any `action` they don't know as an accept, so a host reports a
 * discarded hunk as `revert-file` with `hunk`, and a rewind as `undo-turn` with every turn it undid in `turnIds`.
 */
export interface WorkspaceActionAppliedEvent {
  type: "workspace.action.applied";
  action: "undo-turn" | "revert-file" | "accept-file";
  actorName: string;
  turnId?: string;
  /** An undo of several turns (a rewind): each turn undone, newest first; `turnId` is the oldest. */
  turnIds?: string[];
  /** A revert of one hunk of the file, not all of it. */
  hunk?: true;
  /** Files that were changed by the action. */
  paths: string[];
  /** Files an undo left alone because someone changed them after the turn. */
  skipped: string[];
  /** How many files that can hold secrets an undo left alone, whose names the room isn't told. Hosts before it undid them too. */
  withheld?: number;
  /** A rewind that took the agent's conversation back too: the turns the agent no longer remembers, oldest first. */
  conversation?: { turnIds: string[] };
  /** A rewind asked to take the conversation back, but the agent kept it: why, for the room. */
  conversationKept?: string;
}

export interface AgentStartOptions {
  cwd: string;
  model?: string;
  effort?: string;
}

/** True for a mode every agent understands; saved and wire values are checked with it before use. */
export function isAgentPermissionMode(value: unknown): value is AgentPermissionMode {
  return typeof value === "string" && (agentPermissionModes as readonly string[]).includes(value);
}

/** The approval mode named by `value`; throws on anything else. Whether the room's agent takes it is checked against agentModesOf. */
export function parseAgentPermissionMode(value: unknown): AgentPermissionMode {
  if (isAgentPermissionMode(value)) return value;
  throw new Error("Mode must be ask, auto-edit, or plan (or sandboxed, for Codex)");
}

/**
 * The modes an agent takes: the list its host publishes, else ask, auto-edit
 * and plan (hosts before `sandboxed` list none, and Claude takes only those).
 */
export function agentModesOf(config: Pick<AgentConfig, "permissionModes"> | undefined): readonly AgentPermissionMode[] {
  return config?.permissionModes?.length ? config.permissionModes : agentPermissionModes.filter((mode) => mode !== "sandboxed");
}

/** Thrown by AgentAdapter.sendPrompt and steer for an agent that ended before the message reached it, so the room keeps the message for when the agent is back. */
export class PromptNotSentError extends Error {
  override readonly name = "PromptNotSentError";
}

/** Thrown for a prompt someone stopped before the agent got it, by AgentAdapter.sendPrompt too: it leaves the room and counts for nobody. */
export class PromptStoppedError extends Error {
  override readonly name = "PromptStoppedError";
}

export interface AgentAdapter {
  readonly provider: AgentProvider;
  start(options: AgentStartOptions): Promise<{ threadId: string }>;
  configuration(): AgentConfig;
  sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }>;
  steer(prompt: AgentPrompt): Promise<{ turnId: string }>;
  interrupt(): Promise<void>;
  /**
   * Present when the agent can carry on between turns (work it left running, and replies about it that no prompt asked
   * for): stops all of that. False when there is none, or a turn is running, which `interrupt` is for.
   */
  stopBackground?(): boolean;
  /** Answers a request. Resolves to the decision the agent was given when that is another than `decision`: an accept can come too late. */
  resolveApproval(requestId: string | number, decision: ApprovalDecision, options?: ResolveDecisionOptions): Promise<ApprovalDecision | void>;
  resolveInput(requestId: string, answers: AgentInputAnswers | null, options?: ResolveDecisionOptions): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
  stop(): Promise<void>;
  /** Present when the host can change the approval policy at runtime. */
  setPermissionMode?(mode: AgentPermissionMode): Promise<void>;
  /**
   * Present when the agent can forget turns (AgentCapabilities.conversationRewind): takes its conversation back to
   * before `turnId`, so the agent no longer remembers that turn or any later one. Only between turns. Resolves with
   * `rewound: false` and the reason when the agent kept its conversation; rejects only when the agent could not go on.
   */
  rewindConversation?(turnId: string): Promise<ConversationRewind>;
  /** The turns rewindConversation can reach, for the host to save and hand a restarted adapter. */
  conversationTurns?(): AgentConversationTurn[];
  /**
   * Present when the agent can run the project's own commands (AgentConfig.projectCommands): the text to send for a
   * prompt, before the host attaches the files it mentions. `/name args` for one of those commands becomes the
   * command's instructions; other text is returned as it is. Throws, with a reason for the room, for a `/name` the
   * room can't run. sendPrompt and steer expand a prompt the host didn't, so this is for the host to see the result.
   */
  expandCommand?(text: string): string;
}

/** What rewindConversation did. `threadId` changes when the rewind went back to the start of the conversation. */
export type ConversationRewind = { rewound: true; threadId: string; turnIds: string[] } | { rewound: false; reason: string };

/** Where one turn sits in the agent's own conversation. The fields other than `turnId` are the adapter's own. */
export interface AgentConversationTurn {
  turnId: string;
  /** The agent's ID for the turn's prompt. */
  start?: string;
  /** The agent's ID for the turn's last entry in its conversation. */
  end?: string;
  /** More than one message went into the turn (a steer). */
  steered?: true;
  /** The turn opened its conversation. */
  first?: true;
}

/**
 * What a participant sends the host, inside the encrypted session (see
 * `session.ts`). The relay never sees these.
 */
export const roomClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("prompt.submit"),
    promptId: z.string().min(1).max(128),
    text: z.string().trim().min(1).max(60_000),
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(32).optional(),
    /**
     * Images attached to the prompt. Sent only to a host whose welcome lists `hostFeature.promptImages`: an older host
     * strips the field and would run the prompt without them.
     */
    images: z.array(z.object({
      mediaType: z.enum(promptImageMediaTypes),
      data: z.string().min(16).max(promptImageBudgetBytes).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    })).min(1).max(maxPromptImages).optional(),
  }),
  z.object({
    type: z.literal("prompt.update"),
    promptId: z.string().min(1).max(128),
    text: z.string().trim().min(1).max(60_000),
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(32).optional(),
  }),
  z.object({ type: z.literal("prompt.remove"), promptId: z.string().min(1).max(128) }),
  z.object({ type: z.literal("prompt.steer"), promptId: z.string().min(1).max(128) }),
  z.object({ type: z.literal("agent.interrupt.request") }),
  z.object({ type: z.literal("workspace.action"), action: workspaceActionSchema }),
  z.object({
    type: z.literal("agent.settings.update"),
    model: z.string().trim().min(1).max(128),
    effort: z.string().trim().min(1).max(32),
  }),
  z.object({
    type: z.literal("workspace.ack"),
    sequence: z.number().int().positive(),
    commit: z.string().min(1).max(128),
  }),
  z.object({
    type: z.literal("workspace.checkpoint.request"),
    sequence: z.number().int().positive(),
    /** The client acknowledges chunks with `workspace.checkpoint.progress`. Optional and additive: older hosts strip it. */
    windowed: z.literal(true).optional().catch(undefined),
    /**
     * The mirror commit the client holds, so the host may send a thin bundle
     * against it (its `start` then names it as `prerequisite`). Optional and
     * additive: older hosts strip it, and a malformed one reads as absent.
     */
    have: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/).optional().catch(undefined),
  }),
  /**
   * How many chunks of transfer `transferId` arrived. Sent only for a `start`
   * that carried a `transferId`, which only hosts that understand it send.
   */
  z.object({
    type: z.literal("workspace.checkpoint.progress"),
    sequence: z.number().int().positive(),
    transferId: z.string().min(1).max(32),
    received: z.number().int().nonnegative().max(maxCheckpointChunks),
  }),
  z.object({
    type: z.literal("approval.resolve"),
    requestId: approvalRequestIdSchema,
    decision: approvalDecisionSchema,
    /** `decisionDigest` of the request as this participant saw it; see there. */
    digest: decisionDigestSchema.optional(),
    /**
     * The participant's user was told part of the request wasn't shown and allowed it anyway. A host refuses a remote
     * accept of a truncated approval without it. Optional and additive: older hosts strip it.
     */
    acknowledgeTruncated: z.literal(true).optional(),
    /** Make the accept a session grant. Optional and additive: older hosts strip it and do a plain accept. */
    scope: approvalScopeSchema.optional(),
    /**
     * Send a plan back with changes: a decline of a plan approval that the agent keeps planning from, in the same turn.
     * Sent only to a host whose welcome lists `hostFeature.planFeedback`: older hosts strip it and do a plain decline.
     */
    feedback: planFeedbackSchema.optional(),
  }),
  z.object({
    type: z.literal("input.resolve"),
    requestId: z.string().min(1).max(128),
    digest: decisionDigestSchema.optional(),
    answers: agentInputAnswersSchema.nullable(),
  }),
  /**
   * The answer to a `room.transfer.offer` (see transfer.ts). Accepting carries the target's X25519 key and its rejoin
   * key's signature over it; the host checks both. Sent only to a host that made an offer, which an older host never does.
   */
  z.object({
    type: z.literal("room.transfer.answer"),
    transferId: z.string().regex(transferIdPattern),
    accept: z.boolean(),
    targetDh: z.string().regex(transferKeyPattern).optional(),
    proof: z.string().regex(transferProofPattern).optional(),
    reason: z.string().trim().max(300).optional(),
  }),
  /** How many chunks of a transfer phase arrived, so the host keeps a bounded number in flight. */
  z.object({
    type: z.literal("room.transfer.progress"),
    transferId: z.string().regex(transferIdPattern),
    phase: z.enum(["package", "commit"]),
    received: z.number().int().nonnegative().max(maxTransferChunks),
  }),
  /** The package is in place on the target's machine: send the commit. */
  z.object({ type: z.literal("room.transfer.ready"), transferId: z.string().regex(transferIdPattern) }),
  /** The target gave up on the transfer, saying why. */
  z.object({ type: z.literal("room.transfer.failed"), transferId: z.string().regex(transferIdPattern), reason: z.string().trim().max(300) }),
]);

export type RoomClientMessage = z.infer<typeof roomClientMessageSchema>;

export const workspaceDiffSchema = z.object({
  revision: z.string().min(1),
  text: z.string().max(250_000),
  truncated: z.boolean(),
  createdAt: z.string().datetime(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  files: z.array(z.object({
    path: z.string().min(1).max(2_048),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binary: z.boolean().optional(),
    version: z.string().max(128).optional(),
  })).max(64).optional(),
});

export interface RoomParticipant {
  id: string;
  name: string;
  joinedAt: string;
  host: boolean;
  synced: boolean;
  capabilities: Capability[];
  /** Optional for backward compatibility with clients released before provider negotiation. */
  protocolCapabilities?: ProtocolCapability[];
  /** The participant's MultiCode version, when its client says. Informational only; see features.ts. */
  version?: string;
  /** The VS Code window the host hosts from, by the key it proved itself with (`own-window`); hosts before it omit it. */
  hostWindow?: true;
}

export type Capability = "viewer" | "prompter" | "reviewer" | "host";

/** What one person's prompts have used in this room, keyed by display name. */
export interface ParticipantUsage {
  name: string;
  prompts: number;
  tokens: number;
  /** Present when the agent reports cost (Claude). For a Claude.ai plan this is the API-equivalent cost. */
  costUsd?: number;
  /**
   * The people behind the name, by participant ID: anyone can pick anyone's name, and the prompt limit counts each
   * person on their own. What was used before the room kept this is in the totals only. Hosts that count by name omit it.
   */
  participants?: Array<{ id: string; prompts: number; tokens: number; costUsd?: number }>;
}

/** Someone who changed another person's queued prompt. */
export interface PromptEditor { participantId: string; participantName: string }

export interface QueuedPrompt {
  promptId: string;
  participantId: string;
  participantName: string;
  text: string;
  model?: string;
  effort?: string;
  submittedAt: string;
  /** What is attached, without the bytes, which only the host keeps (hosts with `hostFeature.promptImages`). */
  attachments?: PromptAttachment[];
  /**
   * Who changed it since its author sent it, the latest last: the prompt is no longer the author's words alone, and
   * counts as the last one's. The author is in it only for an edit after someone else's. Hosts before it omit it.
   */
  editedBy?: PromptEditor[];
}

/** Whose prompt it is now, for the prompt limit and usage: whoever changed it last, or its author. */
export function promptOwner(prompt: Pick<QueuedPrompt, "participantId" | "participantName" | "editedBy">): { id: string; name: string } {
  const editor = prompt.editedBy?.at(-1);
  return editor ? { id: editor.participantId, name: editor.participantName } : { id: prompt.participantId, name: prompt.participantName };
}

export interface WorkspaceDiff {
  revision: string;
  text: string;
  truncated: boolean;
  createdAt: string;
  additions?: number;
  deletions?: number;
  files?: WorkspaceDiffFile[];
  /** The commits made while the turn ran, which `text` and `files` no longer hold: they compare with the newest one. Only on a finished turn's diff. */
  commits?: WorkspaceDiffCommits;
}

/** `subjects`: the newest few, newest first. */
export interface WorkspaceDiffCommits { count: number; subjects: string[] }

export interface WorkspaceDiffFile {
  path: string;
  additions: number;
  deletions: number;
  binary?: boolean;
  /** Which content of the file this diff shows, for `accept-file` to name. Only the host reads it. Absent on a running turn's preview, and from hosts before 0.8.3. */
  version?: string;
}

export interface WorkspaceCheckpoint {
  sequence: number;
  baseCommit: string;
  commit: string;
  ref: string;
  bundle: string;
  createdAt: string;
}

/**
 * A checkpoint as announced and as started. `available` and the welcome
 * describe one bundle of the checkpoint (the host's incremental announce
 * bundle); a transfer may carry another (a full one), so clients read only
 * `sequence` and `commit` from an announcement and take the bundle's size,
 * hash and chunk count from `workspace.checkpoint.start`, which is
 * authoritative. Clients take the transfer parameters (`transferId`,
 * `window`, `ackEvery`) only from `start`, which carries them only in answer
 * to a `windowed` request; an announcement never does.
 */
export interface WorkspaceCheckpointDescriptor {
  sequence: number;
  baseCommit: string;
  commit: string;
  ref: string;
  bundleBytes: number;
  bundleHash: string;
  chunkCount: number;
  createdAt: string;
  /** This transfer, for `workspace.checkpoint.progress` (1..32 characters). */
  transferId?: string;
  /** At most this many chunks are sent beyond the last `received` the client reported (1..64). */
  window?: number;
  /** Report progress after every this many chunks, and at the last one (1..32). */
  ackEvery?: number;
  /**
   * On `start` only: the bundle is thin, built against this commit (the
   * `have` of the request), which the client must hold to apply it.
   */
  prerequisite?: string;
}

/** The window a host offers a windowed checkpoint transfer: 12 sealed chunks stay under the relays' 2.5 MiB slow-reader budget. */
export const checkpointWindowChunks = 12;
/** How often a windowed client reports progress, in chunks. */
export const checkpointAckEvery = 4;

export interface WorkspaceCheckpointChunk {
  sequence: number;
  index: number;
  data: string;
}

export interface CollaborationEvent {
  id: string;
  kind: "agent.preview";
  payload: string;
  sequence?: number | undefined;
  committedAt?: string | undefined;
  actorId?: string | undefined;
  recipientId?: string | undefined;
}

/** A conversation message the host kept, so late joiners and reconnecting participants see it. */
export interface TranscriptEntry {
  /** The `seq` the message carried when it was broadcast. */
  seq: number;
  /** When it was broadcast, in milliseconds. */
  at: number;
  message: RoomServerMessage;
}

/**
 * What the host sends participants, inside the encrypted session. Messages
 * that belong to the conversation carry a `seq`, increasing within the room's
 * `epoch`, so a reconnecting participant can ask for only what it missed.
 */
export type RoomServerMessage = { seq?: number } & (
  | {
      type: "room.welcome";
      roomId: string;
      selfId: string;
      participants: RoomParticipant[];
      activePrompt: QueuedPrompt | null;
      queue: QueuedPrompt[];
      latestDiff: WorkspaceDiff | null;
      latestCheckpoint: WorkspaceCheckpointDescriptor | null;
      /** The latest agent preview, so late joiners see it. */
      collabHistory: CollaborationEvent[];
      agentConfig?: AgentConfig;
      usage?: ParticipantUsage[];
      /** Prompts each person may run; the host and reviewers are exempt. */
      promptLimit?: number | null;
      /** The room's spending cap in US dollars (see UsageReport). Hosts before it omit it. */
      spendLimitUsd?: number | null;
      /** Identifies this run of the room; `seq` numbers are only comparable within it. */
      epoch?: string;
      /** True when `room.history` follows, carrying the conversation so far (or what this participant missed). */
      history?: boolean;
      /** The host's MultiCode version and features (see features.ts). Absent from older hosts: assume the pipe-v3 baseline. */
      host?: { version?: string; features: string[] };
    }
  | {
      type: "room.history";
      epoch: string;
      entries: TranscriptEntry[];
      /** False while more `room.history` messages follow. */
      done: boolean;
      /** Older conversation was dropped to keep the room's history small. */
      truncated?: boolean;
    }
  | ({ type: "room.usage" } & UsageReport)
  | { type: "participant.joined"; participant: RoomParticipant }
  | { type: "participant.left"; participantId: string; name: string }
  | { type: "participant.capabilities"; participantId: string; capabilities: Capability[]; hostWindow?: true }
  | { type: "participant.syncing"; participantId: string; sequence: number }
  /** `position`: from 1, counting the running prompt. 1 for a prompt that goes back to the front, ahead of others. */
  | { type: "prompt.queued"; prompt: QueuedPrompt; position: number }
  | { type: "prompt.updated"; prompt: QueuedPrompt }
  | { type: "prompt.removed"; promptId: string }
  | { type: "prompt.steered"; prompt: QueuedPrompt }
  | { type: "prompt.started"; prompt: QueuedPrompt }
  | { type: "agent.config"; config: AgentConfig }
  | { type: "agent.event"; event: AgentEvent }
  | { type: "workspace.diff"; diff: WorkspaceDiff }
  | { type: "workspace.checkpoint.available"; checkpoint: WorkspaceCheckpointDescriptor }
  | { type: "workspace.checkpoint.start"; checkpoint: WorkspaceCheckpointDescriptor }
  | { type: "workspace.checkpoint.chunk"; chunk: WorkspaceCheckpointChunk }
  | { type: "workspace.checkpoint.complete"; sequence: number }
  | { type: "agent.interrupt.requested"; participantId: string; name: string }
  | { type: "collab.event"; event: CollaborationEvent }
  | { type: "participant.synced"; participantId: string; sequence: number; commit: string }
  /** `code` (close-code table) is additive: hosts before it send none, and clients before it read only `fatal`. */
  /** `decision`: the answer this refuses, which the client can offer again (hosts from 0.7.3; older ones leave it out). */
  | { type: "room.error"; message: string; fatal?: boolean; code?: number; decision?: { kind: "approval" | "input"; requestId: string | number } }
  /**
   * A room handoff (see transfer.ts), sent only on the target's own channel and only to a client that lists
   * `clientFeature.hostTransfer`, so no other client ever receives one.
   */
  | { type: "room.transfer.offer"; offer: TransferOffer }
  | { type: "room.transfer.chunk"; transferId: string; phase: TransferPhase; index: number; count: number; data: string }
  | { type: "room.transfer.cancelled"; transferId: string; reason: string }
);

export * from "./alerts.js";
export * from "./approval-view.js";
export * from "./diff-header.js";
export * from "./diff-hunks.js";
export * from "./features.js";
export * from "./fit.js";
export * from "./handoff-receive.js";
export * from "./host-command.js";
export * from "./lines.js";
export * from "./names.js";
export * from "./pipe.js";
export * from "./relay-rules.js";
export * from "./reasoning.js";
export * from "./room-commands.js";
export * from "./server-messages.js";
export * from "./session.js";
export * from "./host-identity.js";
export * from "./decision-digest.js";
export * from "./session-status.js";
export * from "./transfer.js";
export * from "./transfer-offer.js";
export * from "./usage.js";
export * from "./version.js";
