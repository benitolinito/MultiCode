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

export const actorTypeSchema = z.enum(["human", "agent", "system"]);

export const roomEventTypeSchema = z.enum([
  "room.created",
  "room.stopped",
  "participant.joined",
  "participant.left",
  "controller.claimed",
  "controller.transferred",
  "controller.expired",
  "prompt.proposed",
  "prompt.approved",
  "prompt.rejected",
  "prompt.sent",
  "agent.started",
  "agent.message.delta",
  "agent.message.completed",
  "agent.reasoning.delta",
  "agent.reasoning.completed",
  "agent.interrupted",
  "agent.exited",
  "turn.started",
  "turn.completed",
  "command.started",
  "command.output",
  "command.exited",
  "tool.started",
  "tool.output",
  "tool.completed",
  "approval.requested",
  "approval.resolved",
  "input.requested",
  "input.answered",
  "input.cancelled",
  "file.changed",
  "diff.updated",
  "workspace.action.applied",
]);

export const roomEventSchema = z.object({
  eventId: z.string().min(1),
  roomId: z.string().min(1),
  sequenceNumber: z.number().int().nonnegative().nullable(),
  eventType: roomEventTypeSchema,
  actorId: z.string().min(1),
  actorType: actorTypeSchema,
  timestamp: z.string().datetime(),
  payload: z.record(z.string(), z.unknown()),
});

export const controllerActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("prompt.dispatch"),
    actionId: z.string().min(1),
    promptId: z.string().min(1),
    text: z.string().min(1),
    controllerId: z.string().min(1),
    controllerEpoch: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("agent.interrupt"),
    actionId: z.string().min(1),
    controllerId: z.string().min(1),
    controllerEpoch: z.number().int().positive(),
  }),
]);

export type ActorType = z.infer<typeof actorTypeSchema>;
export type RoomEventType = z.infer<typeof roomEventTypeSchema>;
export type RoomEvent = z.infer<typeof roomEventSchema>;
export type ControllerAction = z.infer<typeof controllerActionSchema>;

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

export type AgentEvent =
  | { type: "agent.started"; threadId: string }
  | { type: "turn.started"; threadId: string; turnId: string }
  | { type: "turn.completed"; threadId: string; turnId: string; status?: string }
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
  | { type: "approval.requested"; requestId: string | number; approvalKind: string; details: Record<string, unknown> }
  | { type: "approval.resolved"; requestId: string | number; decision: ApprovalDecision }
  | { type: "input.requested"; requestId: string; toolUseId: string; questions: AgentQuestion[] }
  | { type: "input.answered"; requestId: string; answers: AgentInputAnswers }
  | { type: "input.cancelled"; requestId: string; reason?: string }
  | { type: "agent.error"; message: string }
  | { type: "agent.exited"; exitCode: number | null; signal: string | null }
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
  }),
  z.object({
    type: z.literal("input.resolve"),
    requestId: z.string().min(1).max(128),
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
  kind: "document.subscribe" | "document.snapshot" | "document.update" | "manifest.operation" | "presence.update" | "agent.preview" | "agent.proposal" | "workspace.commit.prepare" | "workspace.commit.finalize";
  payload: string;
  sequence?: number | undefined;
  committedAt?: string | undefined;
  actorId?: string | undefined;
  recipientId?: string | undefined;
  transactionId?: string | undefined;
  partIndex?: number | undefined;
  partCount?: number | undefined;
}

/** What the host sends participants, inside the encrypted session. */
export type RoomServerMessage =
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
    }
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
  | { type: "room.error"; message: string; fatal?: boolean };

// Protocol v2 deliberately keeps routing metadata separate from encrypted payloads.
// Relays may validate limits and ordering without learning workspace content.
export const protocolVersion = 2 as const;
export const maxFrameBytes = 256 * 1024;

export const v2PayloadTypeSchema = z.enum([
  "session.hello", "session.welcome", "session.resume", "session.error", "session.goodbye",
  "member.joined", "member.left", "member.capability", "presence.update",
  "manifest.snapshot", "manifest.operation", "manifest.ack", "manifest.resync",
  "document.subscribe", "document.unsubscribe", "document.snapshot", "document.update", "document.ack", "document.resync",
  "agent.prompt", "agent.event", "agent.preview", "agent.completed", "agent.failed",
  "workspace.prepare", "workspace.part", "workspace.finalize", "workspace.abort", "workspace.proposal",
  "blob.chunk", "blob.complete",
]);

export const envelopeV2Schema = z.object({
  protocolVersion: z.literal(protocolVersion),
  roomId: z.string().min(1).max(128),
  sessionEpoch: z.string().min(16).max(256),
  messageId: z.string().uuid(),
  actorId: z.string().min(1).max(128),
  sequence: z.number().int().nonnegative().optional(),
  correlationId: z.string().uuid().optional(),
  payloadType: v2PayloadTypeSchema,
  payloadLength: z.number().int().nonnegative().max(maxFrameBytes).optional(),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type EnvelopeV2 = z.infer<typeof envelopeV2Schema>;
export type V2PayloadType = z.infer<typeof v2PayloadTypeSchema>;

export const binaryFrameHeaderSchema = envelopeV2Schema.extend({
  payloadLength: z.number().int().min(1).max(maxFrameBytes),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  chunkIndex: z.number().int().nonnegative(),
  chunkCount: z.number().int().positive().max(16_384),
});
export type BinaryFrameHeader = z.infer<typeof binaryFrameHeaderSchema>;

export interface BinaryFrame {
  header: BinaryFrameHeader;
  payload: Uint8Array;
}

export function encodeBinaryFrame(frame: BinaryFrame): Uint8Array {
  const header = binaryFrameHeaderSchema.parse(frame.header);
  if (frame.payload.byteLength !== header.payloadLength) throw new Error("Binary frame length does not match header");
  const encodedHeader = new TextEncoder().encode(JSON.stringify(header));
  if (encodedHeader.byteLength > 16_384) throw new Error("Binary frame header exceeds 16 KiB");
  const result = new Uint8Array(4 + encodedHeader.byteLength + frame.payload.byteLength);
  new DataView(result.buffer).setUint32(0, encodedHeader.byteLength);
  result.set(encodedHeader, 4);
  result.set(frame.payload, 4 + encodedHeader.byteLength);
  return result;
}

export function decodeBinaryFrame(value: Uint8Array): BinaryFrame {
  if (value.byteLength < 5) throw new Error("Binary frame is too short");
  const headerLength = new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(0);
  if (headerLength < 2 || headerLength > 16_384 || 4 + headerLength >= value.byteLength) throw new Error("Invalid binary frame header length");
  const header = binaryFrameHeaderSchema.parse(JSON.parse(new TextDecoder().decode(value.slice(4, 4 + headerLength))));
  const payload = value.slice(4 + headerLength);
  if (payload.byteLength !== header.payloadLength) throw new Error("Binary frame payload length does not match header");
  return { header, payload };
}

export function chunkBytes(payload: Uint8Array, chunkSize = maxFrameBytes): Uint8Array[] {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > maxFrameBytes) throw new Error("Invalid chunk size");
  if (!payload.byteLength) return [new Uint8Array()];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < payload.byteLength; offset += chunkSize) chunks.push(payload.slice(offset, offset + chunkSize));
  return chunks;
}

export * from "./pipe.js";
export * from "./session.js";
