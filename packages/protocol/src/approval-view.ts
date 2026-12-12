// The one reading of an approval every client shows, and the one rule for which decisions are open. Pure (room-reducer
// re-exports it). `details` is unvalidated, so every field is checked; digests are over the raw event, not this view.
import type { AgentEvent, ApprovalDecision, ApprovalFileChange, ApprovalOption } from "./index.js";

export type ApprovalKind = "command" | "file-change" | "plan" | "permissions" | "network" | "tool";
const approvalKinds: readonly string[] = ["command", "file-change", "plan", "permissions", "network", "tool"] satisfies ApprovalKind[];
/** A file change as clients show it; a `change` this version doesn't know becomes "unknown" and shows its path only. */
export type ApprovalFileView = ApprovalFileChange | { path: string; change: "unknown" };
export interface ApprovalView {
  requestId: string | number; approvalKind: string; kind: ApprovalKind; isPlan: boolean; truncated: boolean;
  omittedBytes?: number; // roughly how much of a truncated request was left out
  heading: string; // while pending: "Approve this plan?", "Run this command?", the title, or "<agent> wants to continue"
  title?: string; command?: string; cwd?: string; reason?: string; summary?: string; toolName?: string; plan?: string;
  files?: ApprovalFileView[]; permissions?: string[]; options?: ApprovalOption[]; // from the typed `request` only
  sessionOption?: ApprovalOption; // the host offers "Allow for this session" (kept out of `options`, whose labels are per decision)
  actorName?: string; // who decided, once settled (clients set it from approvalOutcome)
  session?: true; // allowed for the session, once settled (likewise)
}

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const raw = (value: unknown): string | undefined => typeof value === "string" ? value : undefined; // content keeps its whitespace
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
/** A word the shell reads as itself is left alone; anything else is quoted, so argument boundaries show. */
const shellWord = (part: unknown): string => {
  const word = typeof part === "string" ? part : JSON.stringify(part) ?? String(part); // never drop a part
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
};
/** A command Codex sent as an argument array (the legacy form), as one line a person can read. */
export const shellCommand = (parts: unknown[]): string => parts.map(shellWord).join(" ");

/** One file of a typed request, checked field by field; a known change with a malformed body shows its path only. */
function fileView(value: unknown): ApprovalFileView[] {
  const file = record(value), path = text(file?.path), change = raw(file?.change);
  if (!file || !path) return [];
  const content = raw(file.content), source = raw(file.source), diff = raw(file.diff), cellId = text(file.cellId), movePath = text(file.movePath);
  if ((change === "create" || change === "overwrite") && content !== undefined) return [{ path, change, content }];
  if (change === "edit") {
    const edits = list(file.edits).flatMap((item) => { const edit = record(item), oldText = raw(edit?.oldText), newText = raw(edit?.newText); return oldText === undefined || newText === undefined ? [] : [{ oldText, newText, ...(edit?.replaceAll === true ? { replaceAll: true } : {}) }]; });
    if (edits.length) return [{ path, change, edits }];
  }
  if (change === "notebook-cell" && (file.editMode === "replace" || file.editMode === "insert" || file.editMode === "delete")) return [{ path, change, editMode: file.editMode, ...(cellId ? { cellId } : {}), ...(source !== undefined ? { source } : {}) }];
  if (change === "patch" && (file.operation === "add" || file.operation === "delete" || file.operation === "update") && diff !== undefined) return [{ path, change, operation: file.operation, diff, ...(movePath ? { movePath } : {}) }];
  return [{ path, change: "unknown" }];
}

/** The option id a host adds to a request it would let a reviewer allow for the rest of the session. */
export const sessionGrantOptionId = "accept-session";

const decisions: readonly string[] = ["accept", "decline", "cancel"] satisfies ApprovalDecision[];
export const isApprovalDecision = (value: unknown): value is ApprovalDecision => decisions.includes(value as string);
function optionView(value: unknown): ApprovalOption[] {
  const option = record(value), id = text(option?.id), label = text(option?.label), description = text(option?.description);
  return option && id && label && isApprovalDecision(option.decision) ? [{ id, decision: option.decision, label, ...(description ? { description } : {}) }] : [];
}

export function approvalView(event: Extract<AgentEvent, { type: "approval.requested" }>, agentName = "The agent"): ApprovalView {
  const details: Record<string, unknown> = record(event.details) ?? {};
  const input = record(details.input);
  // A typed request of a kind this version knows wins; anything else falls back to the free-form details.
  const request = record((event as { request?: unknown }).request);
  const typed = request && approvalKinds.includes(request.kind as string) ? request : undefined;
  const toolName = text(typed?.toolName) ?? text(details.toolName), title = text(typed?.title) ?? text(details.title), cwd = text(typed?.cwd) ?? text(details.cwd);
  const command = typed ? text(typed.command)
    : text(Array.isArray(details.command) ? shellCommand(details.command) : details.command) ?? (toolName === "Bash" ? text(input?.command) : undefined);
  const isPlan = typed ? typed.kind === "plan" : toolName === "ExitPlanMode";
  const plan = isPlan ? text(typed ? typed.plan : input?.plan) : undefined;
  const heading = isPlan ? "Approve this plan?" : command ? "Run this command?" : title ?? `${agentName} wants to continue`;
  const permissions = typed ? list(typed.permissions).flatMap((line) => text(line) ?? []) : [];
  const summary = command ? undefined : text(details.summary) ?? (permissions.length ? permissions.join("; ") : undefined);
  const reason = text(typed?.reason) ?? text(details.reason) ?? text(details.description);
  const files = typed ? list(typed.files).flatMap(fileView) : [], allOptions = typed ? list(typed.options).flatMap(optionView) : [];
  const sessionOption = allOptions.find((option) => option.id === sessionGrantOptionId && option.decision === "accept"), options = allOptions.filter((option) => option.id !== sessionGrantOptionId);
  const approvalKind = typeof event.approvalKind === "string" ? event.approvalKind : "";
  const kind: ApprovalKind = typed ? typed.kind as ApprovalKind : isPlan ? "plan" : command ? (details.networkApprovalContext ? "network" : "command")
    : approvalKind.includes("fileChange") || ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName ?? "") ? "file-change"
    : approvalKind.includes("permissions") ? "permissions" : "tool";
  // The host marks a request it had to cut on the event itself; `details.truncated` is the older, adapter-set form.
  const truncated = event.truncated === true || details.truncated === true;
  const omittedBytes = truncated && typeof event.omittedBytes === "number" && event.omittedBytes > 0 ? event.omittedBytes : undefined;
  return {
    requestId: event.requestId, approvalKind, kind, heading, isPlan, truncated, ...(omittedBytes ? { omittedBytes } : {}),
    ...(title ? { title } : {}), ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), ...(reason ? { reason } : {}),
    ...(summary && summary !== heading ? { summary } : {}), ...(toolName ? { toolName } : {}), ...(plan ? { plan } : {}),
    ...(typed && (files.length || Array.isArray(typed.files)) ? { files } : {}), ...(permissions.length ? { permissions } : {}), ...(options.length ? { options } : {}),
    ...(sessionOption ? { sessionOption } : {}),
  };
}

/**
 * How a resolved approval ended. A withdrawn request was never decided: it expired with its turn. `session`: an accept
 * that made a session grant, or that one answered (then `subject` names the command, as its request was never shown).
 */
export function approvalOutcome(event: Extract<AgentEvent, { type: "approval.resolved" }>): { outcome: "approved" | "denied" | "stopped" | "expired"; reason?: string; actorName?: string; session?: true; subject?: string } {
  const reason = text(event.reason), actorName = event.withdrawn ? undefined : text(event.actorName), actor = actorName ? { actorName } : {};
  if (event.decision === "accept") { const subject = text(event.subject); return { outcome: "approved", ...actor, ...(event.scope === "session" ? { session: true as const, ...(subject ? { subject } : {}) } : {}) }; }
  return event.decision !== "cancel" ? { outcome: "denied", ...actor } : { outcome: event.withdrawn ? "expired" : "stopped", ...(reason ? { reason } : {}), ...actor };
}

/** "Ana's session grant allowed `npm test`" or "Allowed for the session by Ana": a session-scoped accept as one line. */
export function sessionGrantText(outcome: { actorName?: string; subject?: string }): string {
  const who = outcome.actorName ? `${outcome.actorName}'s session grant` : "A session grant";
  return outcome.subject ? `${who} allowed \`${outcome.subject}\`` : outcome.actorName ? `Allowed for the session by ${outcome.actorName}` : "Allowed for the session";
}

/** The request as multi-line text: the title, then the command (or summary), working directory, reason and files. */
export function approvalText(view: ApprovalView): string {
  const files = (view.files ?? []).map(fileLine);
  const lines = [view.title, view.command ? `Command: ${view.command}` : view.summary, view.cwd ? `Working directory: ${view.cwd}` : undefined, view.reason, ...files];
  return (lines.some(Boolean) ? lines : [view.approvalKind]).filter(Boolean).join("\n");
}

/** "Edit: src/a.ts", "Delete: old.ts", "Edit: a.ts → b.ts": what a file change does, in one line. */
export function fileLine(file: ApprovalFileView): string {
  const verb = file.change === "patch" ? ({ add: "Create", delete: "Delete", update: "Edit" } as const)[file.operation]
    : ({ create: "Create", overwrite: "Overwrite", edit: "Edit", "notebook-cell": "Edit notebook", unknown: "Change" } as const)[file.change];
  return `${verb}: ${file.path}${file.change === "patch" && file.movePath ? ` → ${file.movePath}` : ""}`;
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
