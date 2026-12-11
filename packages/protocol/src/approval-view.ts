// The one reading of an approval every client shows, and the one rule for which decisions are open. Pure (room-reducer
// re-exports it). `details` is unvalidated, so every field is checked; digests are over the raw event, not this view.
import type { AgentEvent } from "./index.js";

export type ApprovalKind = "command" | "file-change" | "plan" | "permissions" | "network" | "tool";
export interface ApprovalView {
  requestId: string | number; approvalKind: string; kind: ApprovalKind; isPlan: boolean; truncated: boolean;
  omittedBytes?: number; // roughly how much of a truncated request was left out
  heading: string; // while pending: "Approve this plan?", "Run this command?", the title, or "<agent> wants to continue"
  title?: string; command?: string; cwd?: string; reason?: string; summary?: string; toolName?: string; plan?: string;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
/** A word the shell reads as itself is left alone; anything else is quoted, so argument boundaries show. */
const shellWord = (part: unknown): string => {
  const word = typeof part === "string" ? part : JSON.stringify(part) ?? String(part); // never drop a part
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
};

export function approvalView(event: Extract<AgentEvent, { type: "approval.requested" }>, agentName = "The agent"): ApprovalView {
  const details: Record<string, unknown> = event.details && typeof event.details === "object" ? event.details : {};
  const input = details.input && typeof details.input === "object" ? details.input as Record<string, unknown> : undefined;
  const toolName = text(details.toolName), title = text(details.title), cwd = text(details.cwd);
  const command = text(Array.isArray(details.command) ? details.command.map(shellWord).join(" ") : details.command) ?? (toolName === "Bash" ? text(input?.command) : undefined);
  const isPlan = toolName === "ExitPlanMode", plan = isPlan ? text(input?.plan) : undefined;
  const heading = isPlan ? "Approve this plan?" : command ? "Run this command?" : title ?? `${agentName} wants to continue`;
  const summary = command ? undefined : text(details.summary), reason = text(details.reason) ?? text(details.description);
  const approvalKind = typeof event.approvalKind === "string" ? event.approvalKind : "";
  const kind: ApprovalKind = isPlan ? "plan" : command ? (details.networkApprovalContext ? "network" : "command")
    : approvalKind.includes("fileChange") || ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName ?? "") ? "file-change"
    : approvalKind.includes("permissions") ? "permissions" : "tool";
  // The host marks a request it had to cut on the event itself; `details.truncated` is the older, adapter-set form.
  const truncated = event.truncated === true || details.truncated === true;
  const omittedBytes = truncated && typeof event.omittedBytes === "number" && event.omittedBytes > 0 ? event.omittedBytes : undefined;
  return {
    requestId: event.requestId, approvalKind, kind, heading, isPlan, truncated, ...(omittedBytes ? { omittedBytes } : {}),
    ...(title ? { title } : {}), ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), ...(reason ? { reason } : {}),
    ...(summary && summary !== heading ? { summary } : {}), ...(toolName ? { toolName } : {}), ...(plan ? { plan } : {}),
  };
}

/** How a resolved approval ended. A withdrawn request was never decided: it expired with its turn. */
export function approvalOutcome(event: Extract<AgentEvent, { type: "approval.resolved" }>): { outcome: "approved" | "denied" | "stopped" | "expired"; reason?: string } {
  const reason = text(event.reason);
  return event.decision !== "cancel" ? { outcome: event.decision === "accept" ? "approved" : "denied" } : { outcome: event.withdrawn ? "expired" : "stopped", ...(reason ? { reason } : {}) };
}

/** The request as multi-line text: the title, then the command (or summary), working directory and reason. */
export function approvalText(view: ApprovalView): string {
  const lines = [view.title, view.command ? `Command: ${view.command}` : view.summary, view.cwd ? `Working directory: ${view.cwd}` : undefined, view.reason];
  return (lines.some(Boolean) ? lines : [view.approvalKind]).filter(Boolean).join("\n");
}

/** An approval (`a:`) or question (`i:`) by request ID, for agent events and the client messages answering them. */
export type DecisionKey = `a:${string}` | `i:${string}`;
export const decisionKey = (event: { type: string; requestId: string | number }): DecisionKey => event.type.startsWith("approval.") ? `a:${String(event.requestId)}` : `i:${String(event.requestId)}`;

/** How an agent event opens or closes a decision; any turn end or agent exit closes all. This also defines which answers
 * the host still accepts (RoomHost's digest map, pinned in room-host.test.ts): loosening it loosens the host's checks. */
export function decisionTransition(event: AgentEvent): { open?: DecisionKey; close?: DecisionKey; closeAll?: true } | undefined {
  if (event.type === "approval.requested" || event.type === "input.requested") return { open: decisionKey(event) };
  if (event.type === "approval.resolved" || event.type === "input.answered" || event.type === "input.cancelled") return { close: decisionKey(event) };
  return event.type === "turn.completed" || event.type === "agent.exited" ? { closeAll: true } : undefined;
}

type DecisionRequest = Extract<AgentEvent, { type: "approval.requested" | "input.requested" }>;
/** Keeps a reader's open decisions in step with decisionTransition; `keep` is what it holds for each one opened. */
export function trackDecisions<T>(open: Map<DecisionKey, T>, event: AgentEvent, keep: (event: DecisionRequest) => T): void {
  const change = decisionTransition(event);
  if (change?.open) open.set(change.open, keep(event as DecisionRequest));
  else if (change?.close) open.delete(change.close);
  else if (change?.closeAll) open.clear();
}
