import { createHash } from "node:crypto";
import { z } from "zod";

const shareableEnvironmentTemplates = new Set([".env.example", ".env.sample", ".env.template"]);

export function isSensitiveWorkspacePath(file: string): boolean {
  return file.split(/[\\/]/).some((segment) => {
    const name = segment.toLowerCase();
    if (shareableEnvironmentTemplates.has(name)) return false;
    return name === ".env"
      || name.startsWith(".env.")
      || /^(id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx))$/i.test(name);
  });
}

export interface AgentPrompt {
  promptId: string;
  text: string;
  model?: string;
  effort?: string;
}

export interface AgentModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
}

export type AgentProvider = "codex" | "claude";

/**
 * Host-selected approval policy: `ask` needs a room decision for every edit
 * and command, `auto-edit` lets the agent edit workspace files without asking,
 * and `plan` keeps the agent read-only until its plan is approved.
 */
export type AgentPermissionMode = "ask" | "auto-edit" | "plan";
export const agentPermissionModes: readonly AgentPermissionMode[] = ["ask", "auto-edit", "plan"];

export interface AgentCapabilities {
  modelSelection: boolean;
  effortSelection: boolean;
  steering: boolean;
  interruption: boolean;
  approvals: boolean;
  structuredQuestions: boolean;
  /** The adapter runs `/compact` itself. Absent from hosts that predate it, where only Claude could. */
  compaction?: boolean;
}

/** Whether `/compact` works in a room with this agent. */
export function canCompactAgent(config: Pick<AgentConfig, "provider" | "capabilities"> | undefined): boolean {
  return Boolean(config && (config.capabilities.compaction ?? config.provider === "claude"));
}

export interface AgentConfig {
  provider: AgentProvider;
  displayName: string;
  models: AgentModel[];
  model?: string;
  effort?: string;
  /** Present only for agents whose approval policy the host can change. */
  permissionMode?: AgentPermissionMode;
  capabilities: AgentCapabilities;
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
export type ProtocolCapability = "agent-config-v1" | "generic-tools-v1" | "structured-input-v1" | "workspace-mirror-v1";

export type ApprovalDecision = "accept" | "decline" | "cancel";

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
  | { type: "approval.requested"; requestId: string | number; approvalKind: string; details: Record<string, unknown> }
  | { type: "approval.resolved"; requestId: string | number; decision: ApprovalDecision }
  | { type: "input.requested"; requestId: string; toolUseId: string; questions: AgentQuestion[] }
  | { type: "input.answered"; requestId: string; answers: AgentInputAnswers }
  | { type: "input.cancelled"; requestId: string; reason?: string }
  | { type: "agent.error"; message: string }
  | { type: "agent.exited"; exitCode: number | null; signal: string | null }
  /** The turn an undo would revert next (newest first), and whose prompt it ran; null when there is none. */
  | { type: "workspace.undoable"; turnId: string | null; author?: string }
  | WorkspaceActionAppliedEvent;

/** A room member's request to change the host's workspace, sent end-to-end encrypted. */
export const workspaceActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("undo-turn"), turnId: z.string().min(1).max(256) }),
  z.object({ action: z.literal("revert-file"), path: z.string().min(1).max(2_048) }),
  z.object({ action: z.literal("accept-file"), path: z.string().min(1).max(2_048) }),
]);
export type WorkspaceAction = z.infer<typeof workspaceActionSchema>;

export interface WorkspaceActionAppliedEvent {
  type: "workspace.action.applied";
  action: WorkspaceAction["action"];
  actorName: string;
  turnId?: string;
  /** Files that were changed by the action. */
  paths: string[];
  /** Files an undo left alone because someone changed them after the turn. */
  skipped: string[];
}

export interface AgentStartOptions {
  cwd: string;
  model?: string;
  effort?: string;
}

export interface AgentAdapter {
  start(options: AgentStartOptions): Promise<{ threadId: string }>;
  configuration(): AgentConfig;
  sendPrompt(prompt: AgentPrompt): Promise<{ turnId: string }>;
  steer(prompt: AgentPrompt): Promise<{ turnId: string }>;
  interrupt(): Promise<void>;
  resolveApproval(requestId: string | number, decision: ApprovalDecision): Promise<void>;
  resolveInput(requestId: string, answers: AgentInputAnswers | null): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
  stop(): Promise<void>;
}

/**
 * What a participant sends the host, inside the encrypted session (see
 * `session.ts`). The relay never sees these.
 */
const decisionDigestSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional();

/** JSON with object keys sorted, so the same value always gives the same text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A fingerprint of an approval or question exactly as it was shown. A
 * reviewer's answer carries it, and the host refuses the answer when it does
 * not match what the host asked, so a forged or stale request (one shown with
 * a harmless description, or left over from before a host restart) can't be
 * approved in place of the real one.
 */
export function decisionDigest(event: Extract<AgentEvent, { type: "approval.requested" | "input.requested" }>): string {
  return createHash("sha256").update(canonicalJson(event), "utf8").digest("base64url");
}

export const roomClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("prompt.submit"),
    promptId: z.string().min(1).max(128),
    text: z.string().trim().min(1).max(60_000),
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(32).optional(),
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
  }),
  z.object({
    type: z.literal("approval.resolve"),
    requestId: z.union([z.string().min(1).max(128), z.number().int()]),
    decision: z.enum(["accept", "decline", "cancel"]),
    /** `decisionDigest` of the request as this participant saw it; see there. */
    digest: decisionDigestSchema,
  }),
  z.object({
    type: z.literal("input.resolve"),
    requestId: z.string().min(1).max(128),
    digest: decisionDigestSchema,
    answers: z.record(z.string().min(1).max(512), z.union([
      z.string().max(10_000),
      z.array(z.string().max(1_000)).max(20),
    ])).nullable(),
  }),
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
  })).max(64).optional(),
});

export const workspaceCheckpointSchema = z.object({
  sequence: z.number().int().positive(),
  baseCommit: z.string().min(1).max(128),
  commit: z.string().min(1).max(128),
  ref: z.string().min(1).max(256),
  bundle: z.string().min(1).max(32 * 1024 * 1024),
  createdAt: z.string().datetime(),
});

export const checkpointChunkBytes = 128 * 1024;
export const maxCheckpointBytes = 32 * 1024 * 1024;
export const maxCheckpointChunks = Math.ceil(maxCheckpointBytes / checkpointChunkBytes);

export const workspaceCheckpointDescriptorSchema = workspaceCheckpointSchema.omit({ bundle: true }).extend({
  bundleBytes: z.number().int().nonnegative().max(maxCheckpointBytes),
  bundleHash: z.string().regex(/^[a-f0-9]{64}$/),
  chunkCount: z.number().int().positive().max(maxCheckpointChunks),
});

export const workspaceCheckpointChunkSchema = z.object({
  sequence: z.number().int().positive(),
  index: z.number().int().nonnegative().max(maxCheckpointChunks - 1),
  data: z.string().min(1).max(Math.ceil(checkpointChunkBytes / 3) * 4),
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
}

export type Capability = "viewer" | "prompter" | "reviewer" | "host";

/** What one person's prompts have used in this room, keyed by display name. */
export interface ParticipantUsage {
  name: string;
  prompts: number;
  tokens: number;
  /** Present when the agent reports cost (Claude). For a Claude.ai plan this is the API-equivalent cost. */
  costUsd?: number;
}

export interface QueuedPrompt {
  promptId: string;
  participantId: string;
  participantName: string;
  text: string;
  model?: string;
  effort?: string;
  submittedAt: string;
}

export interface WorkspaceDiff {
  revision: string;
  text: string;
  truncated: boolean;
  createdAt: string;
  additions?: number;
  deletions?: number;
  files?: WorkspaceDiffFile[];
}

export interface WorkspaceDiffFile {
  path: string;
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface WorkspaceCheckpoint {
  sequence: number;
  baseCommit: string;
  commit: string;
  ref: string;
  bundle: string;
  createdAt: string;
}

export interface WorkspaceCheckpointDescriptor {
  sequence: number;
  baseCommit: string;
  commit: string;
  ref: string;
  bundleBytes: number;
  bundleHash: string;
  chunkCount: number;
  createdAt: string;
}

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
  transactionId?: string | undefined;
  partIndex?: number | undefined;
  partCount?: number | undefined;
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
      /** Identifies this run of the room; `seq` numbers are only comparable within it. */
      epoch?: string;
      /** True when `room.history` follows, carrying the conversation so far (or what this participant missed). */
      history?: boolean;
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
  | { type: "room.usage"; usage: ParticipantUsage[]; promptLimit: number | null }
  | { type: "participant.joined"; participant: RoomParticipant }
  | { type: "participant.left"; participantId: string; name: string }
  | { type: "participant.capabilities"; participantId: string; capabilities: Capability[] }
  | { type: "participant.syncing"; participantId: string; sequence: number }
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
  | { type: "room.error"; message: string; fatal?: boolean }
);

export * from "./alerts.js";
export * from "./pipe.js";
export * from "./reasoning.js";
export * from "./session.js";
export * from "./session-status.js";
export * from "./usage.js";
