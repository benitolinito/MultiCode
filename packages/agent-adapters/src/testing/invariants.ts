import type { AgentEvent } from "@multicode/protocol";

export interface EventInvariantOptions {
  /** Accept every agent.error (for scenarios that provoke one on purpose). */
  allowErrors?: boolean;
  /**
   * Recorded stderr texts. An agent.error whose message contains one of them
   * is accepted. Temporary, for fixtures from adapters that still turned
   * stderr into agent.error (until codex-parity-status reroutes it).
   */
  stderrErrors?: readonly string[];
}

/** The item each streamed chunk belongs to, and the event that finishes it. */
const streamedBy: Partial<Record<AgentEvent["type"], AgentEvent["type"]>> = {
  "agent.message.delta": "agent.message.completed",
  "agent.reasoning.delta": "agent.reasoning.completed",
  "command.output": "command.exited",
  "tool.output": "tool.completed",
};
const finishing = new Set(Object.values(streamedBy));

function itemOf(event: AgentEvent): string | undefined {
  return "itemId" in event && typeof event.itemId === "string" ? event.itemId : undefined;
}

/**
 * Provider-neutral rules every adapter's event stream must keep. Throws on
 * the first broken rule, naming it and the event's index.
 */
export function assertEventInvariants(events: readonly AgentEvent[], options: EventInvariantOptions = {}): void {
  let openTurn: string | undefined;
  let exitedAt: number | undefined;
  const finished = new Map<string, number>();
  const approvals = new Map<string, "requested" | "resolved">();
  const inputs = new Map<string, "requested" | "settled">();
  const stderrTexts = (options.stderrErrors ?? []).map((text) => text.trim()).filter(Boolean);

  const broken = (rule: string, index: number, detail: string): never => {
    throw new Error(`Event invariant "${rule}" broken at event ${index} (${JSON.stringify(events[index])}): ${detail}`);
  };

  events.forEach((event, index) => {
    if (exitedAt !== undefined) broken("no events after agent.exited", index, `agent.exited was event ${exitedAt}`);
    switch (event.type) {
      case "turn.started":
        if (openTurn !== undefined) broken("at most one open turn", index, `turn ${openTurn} is still open`);
        openTurn = event.turnId;
        break;
      case "turn.completed":
        if (openTurn !== event.turnId) broken("turn.completed matches an open turn.started", index, openTurn === undefined ? "no turn is open" : `the open turn is ${openTurn}`);
        openTurn = undefined;
        break;
      case "approval.requested": {
        const id = String(event.requestId);
        if (approvals.has(id)) broken("approval and input ids are requested once", index, `approval ${id} was already requested`);
        approvals.set(id, "requested");
        break;
      }
      case "approval.resolved": {
        const id = String(event.requestId);
        const state = approvals.get(id);
        if (state !== "requested") broken("every resolution refers to a request, exactly once", index, state ? `approval ${id} was already resolved` : `approval ${id} was never requested`);
        approvals.set(id, "resolved");
        break;
      }
      case "input.requested":
        if (inputs.has(event.requestId)) broken("approval and input ids are requested once", index, `input ${event.requestId} was already requested`);
        inputs.set(event.requestId, "requested");
        break;
      case "input.answered":
      case "input.cancelled": {
        const state = inputs.get(event.requestId);
        if (state !== "requested") broken("every resolution refers to a request, exactly once", index, state ? `input ${event.requestId} was already answered or cancelled` : `input ${event.requestId} was never requested`);
        inputs.set(event.requestId, "settled");
        break;
      }
      case "agent.exited":
        exitedAt = index;
        break;
      case "agent.error":
        if (!options.allowErrors && !stderrTexts.some((text) => event.message.includes(text))) broken("no agent.error", index, event.message);
        break;
      case "turn.usage":
        if (!(event.tokens >= 0) || (event.costUsd !== undefined && !(event.costUsd >= 0))) broken("usage is not negative", index, "tokens and costUsd must be ≥ 0");
        break;
      case "context.usage":
        if (!(event.usedTokens >= 0) || !(event.windowTokens > 0)) broken("usage is not negative", index, "usedTokens must be ≥ 0 and windowTokens > 0");
        if (event.usedTokens > event.windowTokens) broken("context used fits the window", index, `${event.usedTokens} > ${event.windowTokens}`);
        break;
      default:
        break;
    }
    const itemId = itemOf(event);
    if (itemId === undefined) return;
    const finisher = streamedBy[event.type];
    if (finisher) {
      const at = finished.get(`${finisher}\u0000${itemId}`);
      if (at !== undefined) broken("deltas precede their completed item", index, `item ${itemId} completed at event ${at}`);
    } else if (finishing.has(event.type)) {
      finished.set(`${event.type}\u0000${itemId}`, index);
    }
  });
}
