import { z } from "zod";
import type { AgentEvent, RoomServerMessage, TranscriptEntry } from "./index.js";

/**
 * What a participant checks before handling a message from the host, and the
 * workspace checkpoint schemas (which live here rather than in index.ts
 * because index.ts re-exports this module; a value import the other way
 * would be circular).
 *
 * The guards are loose on purpose. Which fields one may require is a
 * compatibility contract: only fields that 4550694 (the first pipe-v3 host)
 * already sent, plus, for message and event types added later, fields every
 * host that sends the type has always sent. Unknown keys are allowed, enums
 * are plain strings, and an optional field is checked only when present. The
 * guards only check: the message handed on is always the original object, so
 * nothing is stripped or reordered and decision digests stay the same.
 */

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

const text = z.string();
const strings = z.array(z.string());
/** A conversation position: zod's int() is already limited to safe integers. */
const seq = z.number().int().nonnegative();
const message = <Shape extends z.ZodRawShape>(shape: Shape) => z.looseObject({ seq: seq.optional(), ...shape });

const participant = z.looseObject({ id: text, name: text, capabilities: strings, host: z.boolean() });
const prompt = z.looseObject({ promptId: text, participantName: text, text });
const agentConfig = z.looseObject({
  provider: text,
  displayName: text,
  // The VS Code view copies each model's effort list.
  models: z.array(z.looseObject({ supportedReasoningEfforts: z.array(z.looseObject({})) })),
  capabilities: z.looseObject({}),
});
const diff = z.looseObject({ revision: text, text, files: z.array(z.looseObject({})).optional(), commits: z.looseObject({ count: z.number(), subjects: z.array(text) }).optional() });
/** What a host's `usage` and `limit` commands reply (`UsageReport` in usage.ts, kept zod-free for the browser reducer). */
export const usageReportSchema = z.object({
  usage: z.array(z.object({ name: z.string(), prompts: z.number(), tokens: z.number(), costUsd: z.number().exactOptional(), participants: z.array(z.object({ id: z.string(), prompts: z.number(), tokens: z.number(), costUsd: z.number().exactOptional() })).exactOptional() })),
  promptLimit: z.number().nullable(),
  spendLimitUsd: z.number().nullable().exactOptional(),
});
const usage = z.array(usageReportSchema.shape.usage.element.loose());
const collabEvent = z.looseObject({ id: text, kind: text, payload: text });
const participantId = { participantId: text };

/**
 * Per agent-event type, what the chat model, the terminal session model and
 * the terminal's printRoomMessage dereference without checking. Event types
 * not listed here (and unknown ones) pass with only a string `type`.
 */
export const agentEventGuards: Partial<Record<AgentEvent["type"], z.ZodType>> = (() => {
  const textEvent = z.looseObject({ text });
  const itemEvent = z.looseObject({ itemId: text });
  const turnEvent = z.looseObject({ turnId: text });
  const requestId = z.union([z.string(), z.number()]);
  return {
    "agent.message.delta": textEvent,
    "agent.message.completed": textEvent,
    "agent.reasoning.delta": textEvent,
    "agent.reasoning.completed": textEvent,
    "command.started": itemEvent.extend({ command: text }),
    "command.output": itemEvent.extend({ text }),
    "command.exited": itemEvent,
    "tool.started": itemEvent.extend({ displayName: text, summary: text }),
    "tool.output": itemEvent.extend({ text }),
    "tool.completed": itemEvent,
    "turn.started": turnEvent,
    "turn.completed": turnEvent,
    "turn.usage": turnEvent,
    "plan.updated": z.looseObject({ items: z.array(z.looseObject({})) }),
    "approval.requested": z.looseObject({ requestId, details: z.looseObject({}) }),
    "input.requested": z.looseObject({ requestId: text, questions: z.array(z.looseObject({ id: text, question: text, options: z.array(z.unknown()) })) }),
    "input.answered": z.looseObject({ answers: z.looseObject({}) }),
    "agent.status": z.looseObject({ kind: text, text }),
    "workspace.action.applied": z.looseObject({ actorName: text, paths: strings, skipped: strings, withheld: z.number().optional(), turnIds: strings.optional(), hunk: z.literal(true).optional(), conversation: z.looseObject({ turnIds: strings }).optional(), conversationKept: text.optional() }),
  };
})();

const agentEvent = z.looseObject({ type: text }).superRefine((event, context) => {
  const guard = Object.hasOwn(agentEventGuards, event.type) ? agentEventGuards[event.type as AgentEvent["type"]] : undefined;
  const result = guard?.safeParse(event);
  if (result && !result.success) for (const issue of result.error.issues) context.addIssue({ code: "custom", message: issue.message, path: issue.path });
});

export const roomServerMessageGuards: Record<RoomServerMessage["type"], z.ZodType> = {
  "room.welcome": message({
    roomId: text,
    selfId: text,
    participants: z.array(participant),
    activePrompt: prompt.nullable(),
    queue: z.array(prompt),
    latestDiff: diff.nullable(),
    latestCheckpoint: z.looseObject({}).nullable(),
    collabHistory: z.array(collabEvent),
    agentConfig: agentConfig.optional(),
    usage: usage.optional(),
    promptLimit: z.number().nullable().optional(),
    spendLimitUsd: z.number().nullable().optional(),
    epoch: text.optional(),
    history: z.boolean().optional(),
  }),
  "room.history": message({ epoch: text, entries: z.array(z.unknown()), done: z.boolean(), truncated: z.boolean().optional() }),
  "room.usage": message({ usage, promptLimit: z.number().nullable().optional(), spendLimitUsd: z.number().nullable().optional() }),
  "participant.joined": message({ participant }),
  "participant.left": message(participantId),
  "participant.capabilities": message({ ...participantId, capabilities: strings }),
  "participant.syncing": message(participantId),
  "participant.synced": message(participantId),
  "prompt.queued": message({ prompt }),
  "prompt.updated": message({ prompt }),
  "prompt.steered": message({ prompt }),
  "prompt.started": message({ prompt }),
  "prompt.removed": message({ promptId: text }),
  "agent.config": message({ config: agentConfig }),
  "agent.event": message({ event: agentEvent }),
  "agent.interrupt.requested": message({}),
  "workspace.diff": message({ diff }),
  "workspace.checkpoint.available": message({ checkpoint: workspaceCheckpointDescriptorSchema.loose() }),
  "workspace.checkpoint.start": message({ checkpoint: workspaceCheckpointDescriptorSchema.loose() }),
  "workspace.checkpoint.chunk": message({ chunk: workspaceCheckpointChunkSchema.loose() }),
  "workspace.checkpoint.complete": message({}),
  "collab.event": message({ event: collabEvent }),
  // A malformed `decision` is dropped, never the error with it.
  "room.error": message({ message: text, fatal: z.boolean().optional(), code: z.number().int().optional(), decision: z.looseObject({ kind: z.enum(["approval", "input"]), requestId: z.union([z.string(), z.number()]) }).optional().catch(undefined).optional() }),
  // Handed only to the client that can take the room over, which reads every field (see transfer.ts).
  "room.transfer.offer": message({
    offer: z.looseObject({
      transferId: text,
      from: z.looseObject({ name: text }),
      hostDh: text,
      expiresAt: z.number(),
      agent: z.looseObject({ provider: text }),
      conversation: text,
      workspace: z.looseObject({ baseCommit: text, changedFiles: z.number(), withheld: strings, held: strings }),
      bytes: z.number(),
    }),
  }),
  "room.transfer.chunk": message({ transferId: text, phase: text, index: z.number().int().nonnegative(), count: z.number().int().positive(), data: text }),
  "room.transfer.cancelled": message({ transferId: text, reason: text }),
};

export type RoomServerMessageCheck = { ok: true; message: RoomServerMessage } | { ok: false; type?: string; issue: string };

/**
 * Whether `value` is a host message this participant can handle. On success
 * the message is `value` itself. `issue` is where the check failed (a path of
 * field names and indexes), never the content, so it is safe to log.
 */
export function checkRoomServerMessage(value: unknown): RoomServerMessageCheck {
  const type = value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string" ? (value as { type: string }).type : undefined;
  if (type === undefined) return { ok: false, issue: "type" };
  const shownType = type.slice(0, 64);
  const guard = Object.hasOwn(roomServerMessageGuards, type) ? roomServerMessageGuards[type as RoomServerMessage["type"]] : undefined;
  if (!guard) return { ok: false, type: shownType, issue: "type" };
  const result = guard.safeParse(value);
  if (!result.success) return { ok: false, type: shownType, issue: result.error.issues[0]?.path.map(String).join(".") || "message" };
  return { ok: true, message: value as RoomServerMessage };
}

const historyEntry = z.looseObject({ seq, at: z.number(), message: z.unknown() });

/**
 * The entries of a `room.history` chunk that can be handled, in order and as
 * the same objects. A history never nests a welcome or another history.
 */
export function checkHistoryEntries(entries: unknown[]): TranscriptEntry[] {
  return entries.filter((entry): entry is TranscriptEntry => {
    if (!historyEntry.safeParse(entry).success) return false;
    const check = checkRoomServerMessage((entry as { message: unknown }).message);
    return check.ok && check.message.type !== "room.history" && check.message.type !== "room.welcome";
  });
}
