import type { QueuedPrompt, RoomServerMessage } from "./index.js";

/** Something in the room that needs this person, worth a notification. */
export interface RoomAlert {
  kind: "approval" | "question" | "prompt-started" | "prompt-finished" | "mention";
  text: string;
}

export interface AlertContext {
  selfId?: string | undefined;
  selfName?: string | undefined;
  /** Whether this person can approve the agent's actions. */
  canReview: boolean;
  /** The prompt running before this message was applied. */
  activePrompt: QueuedPrompt | null;
  /** When that prompt started, in milliseconds. */
  activeStartedAt?: number | undefined;
}

/** Waits shorter than this are not worth interrupting someone for. */
export const alertDelayMs = 15_000;

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const preview = (text: string, max = 80) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** True when `text` mentions `@name` (case-insensitive), not as part of a file path. */
export function mentions(text: string, name: string | undefined): boolean {
  if (!name?.trim()) return false;
  return new RegExp(`(^|[^\\w@])@${escape(name.trim())}(?![\\w/.\\\\-]*[\\w/\\\\])`, "i").test(text);
}

/**
 * Decides whether a room message concerns this person: an approval they can
 * give, a question about their prompt, their prompt starting after a wait or
 * finishing after a while, or someone mentioning them with @name.
 */
export function roomAlert(message: RoomServerMessage, context: AlertContext, now = Date.now()): RoomAlert | undefined {
  if (message.type === "room.history") return openDecisionAlert(message, context, now);
  const mine = (prompt: QueuedPrompt | null | undefined) => Boolean(prompt && context.selfId && prompt.participantId === context.selfId);
  if (message.type === "prompt.started" && mine(message.prompt)) {
    const submitted = Date.parse(message.prompt.submittedAt);
    if (Number.isFinite(submitted) && now - submitted >= alertDelayMs) return { kind: "prompt-started", text: `Your prompt is running: ${preview(message.prompt.text)}` };
    return undefined;
  }
  if (message.type === "prompt.queued" && !mine(message.prompt) && mentions(message.prompt.text, context.selfName)) {
    return { kind: "mention", text: `${message.prompt.participantName} mentioned you: ${preview(message.prompt.text)}` };
  }
  if (message.type !== "agent.event") return undefined;
  const event = message.event;
  if (event.type === "approval.requested" && context.canReview) {
    const input = event.details.input && typeof event.details.input === "object" ? event.details.input as Record<string, unknown> : {};
    const command = typeof event.details.command === "string" ? event.details.command : typeof input.command === "string" ? input.command : undefined;
    return { kind: "approval", text: command ? `Approval needed to run: ${preview(command)}` : "The agent is waiting for an approval" };
  }
  if (event.type === "input.requested" && (mine(context.activePrompt) || context.canReview)) {
    return { kind: "question", text: `The agent has a question: ${preview(event.questions[0]?.question ?? "")}` };
  }
  if (event.type === "turn.completed" && mine(context.activePrompt) && event.status !== "pending-conflict") {
    if (context.activeStartedAt === undefined || now - context.activeStartedAt < alertDelayMs) return undefined;
    const stopped = event.status === "interrupted";
    const failed = event.status && !["completed", "interrupted"].includes(event.status);
    return { kind: "prompt-finished", text: `${stopped ? "Stopped" : failed ? "Failed" : "Done"}: ${preview(context.activePrompt?.text ?? "")}` };
  }
  return undefined;
}

/**
 * Replayed history alerts about nothing that already happened, only about a
 * decision still waiting: an approval or question raised before this person
 * arrived, which they could otherwise miss.
 */
function openDecisionAlert(message: Extract<RoomServerMessage, { type: "room.history" }>, context: AlertContext, now: number): RoomAlert | undefined {
  // A decision still open belongs to the running turn, which is at the end: look only at the last part,
  // so a request answered in a later part is never mistaken for an open one.
  if (!message.done) return undefined;
  const open = new Map<string, RoomServerMessage>();
  for (const { message: entry } of message.entries) {
    if (entry.type !== "agent.event") continue;
    const event = entry.event;
    if (event.type === "approval.requested") open.set(`a:${String(event.requestId)}`, entry);
    else if (event.type === "approval.resolved") open.delete(`a:${String(event.requestId)}`);
    else if (event.type === "input.requested") open.set(`i:${event.requestId}`, entry);
    else if (event.type === "input.answered" || event.type === "input.cancelled") open.delete(`i:${event.requestId}`);
    // A turn that ends (stopped, steered, failed) takes its unanswered requests with it.
    else if (event.type === "turn.completed" || event.type === "agent.exited") open.clear();
  }
  let alert: RoomAlert | undefined;
  for (const entry of open.values()) alert = roomAlert(entry, context, now) ?? alert;
  return alert;
}
