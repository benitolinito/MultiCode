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
  /** While pending: "Approve this plan?", "Run this command?", the title, or "<agent> wants to continue". The title too
   * for a command that isn't just run (network access, input to one already running): only it says what is asked. */
  heading: string;
  title?: string; command?: string; cwd?: string; reason?: string; summary?: string; toolName?: string; plan?: string;
  files?: ApprovalFileView[]; permissions?: string[]; options?: ApprovalOption[]; arguments?: string; // from the typed `request` only
  /** The title, command, working directory, reason, file paths, permissions, summary or arguments held invisible,
   * control or direction-changing characters, each shown as `<U+202E>`, or a file's text or the plan holds a bidi control
   * or invisible characters ordinary text doesn't use (shown as written), or control characters (spelled out). */
  hiddenCharacters?: true;
  /** Part of what allowing it does is not in this view: the host cut it, or didn't say what a file change writes or what input a running command gets. */
  incomplete?: true;
  /** Why the reviewer can't plainly see what they would allow, a sentence each: `incomplete`, then `hiddenCharacters`.
   * With any, every client shows them above its choices and takes a second step to allow the request. */
  cautions?: string[];
  /** A command asks to run outside the sandbox: every client shows `outsideSandboxWarning`, set apart as a warning. */
  outsideSandbox?: true;
  /** How a command runs otherwise, when that differs from the default, one line each: in the background, or its timeout. */
  runNotes?: string[];
  sessionOption?: ApprovalOption; // the host offers "Allow for this session" (kept out of `options`, whose labels are per decision)
  actorName?: string; // who decided, once settled (clients set it from approvalOutcome)
  session?: true; // allowed for the session, once settled (likewise)
  feedback?: string; // the changes asked for when a plan was sent back, once settled (likewise)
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

/**
 * Characters a browser or terminal draws as nothing, or that reorder the text around them (bidi overrides and isolates,
 * zero-width marks, line and paragraph separators, control characters other than tab and a line's end), so what is shown
 * could differ from what runs.
 */
const hiddenCharacters = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/gu;
/** The control characters among them: never ordinary in a file or a plan, and a terminal acts on them, so spelled out there too. */
const controlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/g;
const spelledOut = (character: string): string => `<U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`;
/** Bidi overrides and isolates: in a file's text or a plan, which are shown as written, they still flag the request. */
const reorderingCharacters = /[\u202a-\u202e\u2066-\u2069]/u;
const pictograph = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]$/u, keycapBase = /^[0-9#*]$/u;
/** A letter or mark of a script that joins with ZWNJ/ZWJ (Arabic, Indic...); not Latin, Greek or Cyrillic, which spoof best. */
const joiningLetter = (character: string): boolean => /^[\p{L}\p{M}]$/u.test(character) && !/^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Common}]$/u.test(character);
/** The whole character before `offset`, a surrogate pair included. */
const characterBefore = (value: string, offset: number): string => {
  const low = value.charCodeAt(offset - 1);
  return low >= 0xdc00 && low <= 0xdfff && offset >= 2 ? value.slice(offset - 2, offset) : value.slice(Math.max(0, offset - 1), offset);
};
/**
 * In prose (a title, reason, summary or a tool's arguments), the hidden characters ordinary text needs: ZWNJ and ZWJ
 * between letters of a joining script (Persian, Hindi), ZWJ inside an emoji sequence, and VS15/VS16 after an emoji.
 */
function proseCharacter(character: string, offset: number, value: string): boolean {
  const before = characterBefore(value, offset), after = String.fromCodePoint(value.codePointAt(offset + character.length) ?? 0);
  if (character === "\u200c" || character === "\u200d") {
    if (joiningLetter(before) && joiningLetter(after)) return true;
    return character === "\u200d" && pictograph.test(before) && /^\p{Extended_Pictographic}$/u.test(after);
  }
  return (character === "\ufe0e" || character === "\ufe0f") && (pictograph.test(before) || keycapBase.test(before));
}
/**
 * `value` with each hidden character spelled out as `<U+202E>`; `found` is called when there was one. `prose` keeps the
 * joiners and emoji selectors ordinary text needs; a command, directory, path or permission shows every one.
 */
function revealed(value: unknown, found: () => void, prose = false): unknown {
  if (typeof value !== "string") return value;
  return value.replace(hiddenCharacters, (character, offset: number) => {
    if (prose && proseCharacter(character, offset, value)) return character;
    found();
    return spelledOut(character);
  });
}
/** A path or name for a line of a message, with every hidden character spelled out as an approval shows it, tabs and line breaks too. */
export function spellOutHidden(value: string): string {
  return value.replace(hiddenCharacters, (character) => spelledOut(character)).replace(/[\t\n\r]/g, (character) => spelledOut(character));
}
/** One line of text or code with its hidden characters spelled out, but for its tabs and what ordinary text needs (see proseCharacter). */
export const spellOutHiddenInText = (value: string): string => revealed(value, () => undefined, true) as string;
/** Invisible characters real text uses one at a time: soft hyphen, Arabic letter mark, ZWSP, ZWNJ, ZWJ, LRM, RLM, word joiner, BOM. */
const ordinaryInvisible = /^[\u00ad\u061c\u200b-\u200f\u2060\ufeff]$/u;
/**
 * Text shown as written (a file's content, an edit, a diff, a plan): flags the request when it holds a bidi control, or
 * invisible characters that could carry a hidden payload (variation selectors outside an emoji, tag characters, Hangul
 * fillers, or a run of zero-width marks). Control characters flag it too, and are spelled out. One mark at a time, and what `proseCharacter` keeps, is ordinary text.
 */
function written(value: string | undefined, found: () => void): string | undefined {
  if (value === undefined) return value;
  const plain = value.replace(controlCharacters, spelledOut);
  if (plain !== value) { found(); return plain; }
  if (reorderingCharacters.test(value)) { found(); return value; }
  let end = -1; // where the last invisible character that prose doesn't need ended
  for (const match of value.matchAll(hiddenCharacters)) {
    const character = match[0], offset = match.index;
    if (proseCharacter(character, offset, value)) continue;
    if (!ordinaryInvisible.test(character) || offset === end) { found(); return value; }
    end = offset + character.length;
  }
  return value;
}

/**
 * One file of a typed request, checked field by field; a known change with a malformed body shows its path only.
 * `missing` is called when what the change writes isn't all in the view.
 */
function fileView(value: unknown, found: () => void, missing: () => void): ApprovalFileView[] {
  const file = record(value);
  if (!file || !text(file.path)) { missing(); return []; }
  const path = text(revealed(file.path, found)) as string, change = raw(file.change);
  const content = written(raw(file.content), found), source = written(raw(file.source), found), diff = written(raw(file.diff), found), cellId = text(revealed(file.cellId, found)), movePath = text(revealed(file.movePath, found));
  if ((change === "create" || change === "overwrite") && content !== undefined) return [{ path, change, content }];
  if (change === "edit") {
    const edits = list(file.edits).flatMap((item) => { const edit = record(item), oldText = written(raw(edit?.oldText), found), newText = written(raw(edit?.newText), found); return oldText === undefined || newText === undefined ? [] : [{ oldText, newText, ...(edit?.replaceAll === true ? { replaceAll: true } : {}) }]; });
    if (edits.length < list(file.edits).length) missing();
    if (edits.length) return [{ path, change, edits }];
  }
  if (change === "notebook-cell" && source === undefined && file.editMode !== "delete") missing();
  if (change === "notebook-cell" && (file.editMode === "replace" || file.editMode === "insert" || file.editMode === "delete")) return [{ path, change, editMode: file.editMode, ...(cellId ? { cellId } : {}), ...(source !== undefined ? { source } : {}) }];
  if (change === "patch" && (file.operation === "add" || file.operation === "delete" || file.operation === "update") && diff !== undefined) {
    // An empty file added or deleted has no lines, and a rename alone changes none.
    if (file.operation === "update" && !diff && !movePath) missing();
    return [{ path, change, operation: file.operation, diff, ...(movePath ? { movePath } : {}) }];
  }
  missing();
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

const runHeading = "Run this command?";
/** The request beside its command, when it asks for more than running it: "Allow Codex to reach x.dev?". */
export const besideCommand = (view: Pick<ApprovalView, "command" | "heading">): string | undefined => view.command && view.heading !== runHeading ? view.heading : undefined;

/** Codex's own words for input to a running command: `write_stdin --session-id 12 'the input'`. */
export const showsCodexInput = (command: string | undefined): boolean => /^write_stdin --session-id \S+ \S/.test(command ?? "");

/** Codex's params for input to a command that already runs. */
const stdin = (details: Record<string, unknown>): boolean => details.kind === "writeStdin";
/** What Codex's own params ask for beside a command, from a host that predates titles for it. */
function askedFor(details: Record<string, unknown>, prose: (value: unknown) => string | undefined): string | undefined {
  const network = record(details.networkApprovalContext);
  return network ? `Allow network access to ${prose(network.host) ?? "an unnamed host"}?` : stdin(details) ? "Send input to a running command" : undefined;
}

export function approvalView(event: Extract<AgentEvent, { type: "approval.requested" }>, agentName = "The agent"): ApprovalView {
  const details: Record<string, unknown> = record(event.details) ?? {};
  const input = record(details.input);
  // A typed request of a kind this version knows wins; anything else falls back to the free-form details.
  const request = record((event as { request?: unknown }).request);
  const typed = request && approvalKinds.includes(request.kind as string) ? request : undefined;
  // Every line describing what a reviewer allows shows its hidden characters. A plan and file contents are shown as
  // written, but a bidi control or a hidden payload in them still flags the request.
  // A terminal client spells control characters out before this runs, and says so (sanitizeTerminalValue).
  let hidden = (event as { hiddenCharacters?: unknown }).hiddenCharacters === true;
  let missing = false;
  const found = () => { hidden = true; }, lost = () => { missing = true; }, shown = (value: unknown) => text(revealed(value, found)), prose = (value: unknown) => text(revealed(value, found, true));
  const toolName = text(typed?.toolName) ?? text(details.toolName), title = prose(typed?.title) ?? prose(details.title) ?? askedFor(details, prose), cwd = shown(typed?.cwd) ?? shown(details.cwd);
  const command = typed ? shown(typed.command)
    : shown(Array.isArray(details.command) ? shellCommand(details.command) : details.command) ?? (toolName === "Bash" ? shown(input?.command) : undefined);
  // How a command runs (Claude's Bash options); a host that predates `request` sent them in the input only.
  const runs = !command ? undefined : typed ?? (toolName === "Bash" && input ? { outsideSandbox: input.dangerouslyDisableSandbox, background: input.run_in_background, timeoutMs: input.timeout } : undefined);
  const outsideSandbox = runs?.outsideSandbox === true, runNotes = commandRunNotes(runs?.background === true, runs?.timeoutMs);
  const isPlan = typed ? typed.kind === "plan" : toolName === "ExitPlanMode";
  const plan = isPlan ? written(text(typed ? typed.plan : input?.plan), found) : undefined;
  const permissions = typed ? list(typed.permissions).flatMap((line) => { const permission = shown(line); if (!permission) lost(); return permission ?? []; }) : [];
  const summary = command ? undefined : prose(details.summary) ?? (permissions.length ? permissions.join("; ") : undefined);
  const reason = prose(typed?.reason) ?? prose(details.reason) ?? prose(details.description);
  const files = typed ? list(typed.files).flatMap((file) => fileView(file, found, lost)) : [], args = typed ? prose(typed.arguments) : undefined, allOptions = typed ? list(typed.options).flatMap(optionView) : [];
  const sessionOption = allOptions.find((option) => option.id === sessionGrantOptionId && option.decision === "accept"), options = allOptions.filter((option) => option.id !== sessionGrantOptionId);
  const approvalKind = typeof event.approvalKind === "string" ? event.approvalKind : "";
  const kind: ApprovalKind = typed ? typed.kind as ApprovalKind : isPlan ? "plan" : command ? (details.networkApprovalContext ? "network" : "command")
    : approvalKind.includes("fileChange") || ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName ?? "") ? "file-change"
    : approvalKind.includes("permissions") ? "permissions" : "tool";
  // The host marks a request it had to cut on the event itself; `details.truncated` is the older, adapter-set form.
  const truncated = event.truncated === true || details.truncated === true;
  const onlyTitled = kind === "network" || stdin(details);
  const heading = isPlan ? "Approve this plan?" : command && !(onlyTitled && title) ? runHeading : title ?? `${agentName} wants to continue`;
  // A tool's arguments, when they are what a file change has, say what it does.
  if (kind === "file-change" && !files.length && !args) lost();
  if (isPlan && !plan) lost();
  if (typed?.kind === "command" && !command && !permissions.length) lost();
  const omittedBytes = truncated && typeof event.omittedBytes === "number" && event.omittedBytes > 0 ? event.omittedBytes : undefined;
  const size = omittedBytes ? ` (≈${Math.max(1, Math.round(omittedBytes / 1024))} KB) was too large to show` : " can't be shown";
  const incomplete = truncated ? `Part of this request${size}. You haven't seen all of it.`
    : stdin(details) && !showsCodexInput(command) ? "The input that this sends to the running command can't be shown. You haven't seen all of it."
    : missing ? isPlan ? "The agent didn't send its plan, so it can't be shown." : `What this changes can't be shown${files.length ? " in full" : ""}. You haven't seen all of it.` : undefined;
  const cautions = [...(incomplete ? [incomplete] : []), ...(hidden ? [hiddenCharactersWarning] : [])];
  return {
    requestId: event.requestId, approvalKind, kind, heading, isPlan, truncated, ...(omittedBytes ? { omittedBytes } : {}),
    ...(title ? { title } : {}), ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), ...(reason ? { reason } : {}),
    ...(summary && summary !== heading ? { summary } : {}), ...(toolName ? { toolName } : {}), ...(plan ? { plan } : {}),
    ...(typed && (files.length || Array.isArray(typed.files)) ? { files } : {}), ...(permissions.length ? { permissions } : {}), ...(options.length ? { options } : {}),
    ...(sessionOption ? { sessionOption } : {}), ...(args ? { arguments: args } : {}), ...(hidden ? { hiddenCharacters: true as const } : {}),
    ...(outsideSandbox ? { outsideSandbox: true as const } : {}), ...(runNotes.length ? { runNotes } : {}),
    ...(incomplete ? { incomplete: true as const } : {}), ...(cautions.length ? { cautions } : {}),
  };
}

/** "10 min", "45 s" or "1500 ms". */
const duration = (milliseconds: number): string => milliseconds % 60_000 === 0 ? `${milliseconds / 60_000} min` : milliseconds % 1000 === 0 ? `${milliseconds / 1000} s` : `${Math.round(milliseconds)} ms`;
/**
 * A command's background and timeout options as lines a reviewer reads; `timeoutMs` is unvalidated. A background
 * command is stopped at its timeout; Claude Code may move a foreground one still running then to the background.
 */
function commandRunNotes(background: boolean, timeoutMs: unknown): string[] {
  const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? duration(timeoutMs) : undefined;
  return [
    ...(background ? ["Runs in the background: it keeps running while the agent carries on."] : []),
    ...(timeout === undefined ? [] : background ? [`Time limit: ${timeout}`] : [`After ${timeout}, Claude Code may move it to the background, where it keeps running.`]),
  ];
}

/**
 * How a resolved approval ended. A withdrawn request was never decided: it expired with its turn. `session`: an accept
 * that made a session grant, or that one answered (then `subject` names the command, as its request was never shown).
 * `feedback`: a plan sent back with the changes asked for (a decline).
 */
export function approvalOutcome(event: Extract<AgentEvent, { type: "approval.resolved" }>): { outcome: "approved" | "denied" | "stopped" | "expired"; reason?: string; actorName?: string; session?: true; subject?: string; feedback?: string } {
  const reason = text(event.reason), actorName = event.withdrawn ? undefined : text(event.actorName), actor = actorName ? { actorName } : {};
  if (event.decision === "accept") { const subject = text(event.subject); return { outcome: "approved", ...actor, ...(event.scope === "session" ? { session: true as const, ...(subject ? { subject } : {}) } : {}) }; }
  const feedback = event.decision === "decline" && !event.withdrawn ? text(event.feedback) : undefined;
  return event.decision !== "cancel" ? { outcome: "denied", ...actor, ...(feedback ? { feedback } : {}) } : { outcome: event.withdrawn ? "expired" : "stopped", ...(reason ? { reason } : {}), ...actor };
}

/** "Ana asked for changes: use SQLite", or "Changes asked for: …" when the host named nobody: a plan sent back, as one line. */
export function planFeedbackText(feedback: string, actorName?: string): string {
  return `${actorName ? `${actorName} asked for changes` : "Changes asked for"}: ${feedback}`;
}

/** "Ana's session grant allowed `npm test`" or "Allowed for the session by Ana": a session-scoped accept as one line. */
export function sessionGrantText(outcome: { actorName?: string; subject?: string }): string {
  const who = outcome.actorName ? `${outcome.actorName}'s session grant` : "A session grant";
  return outcome.subject ? `${who} allowed \`${outcome.subject}\`` : outcome.actorName ? `Allowed for the session by ${outcome.actorName}` : "Allowed for the session";
}

/** What a reviewer is told about a request whose text held hidden characters (`hiddenCharacters`). */
export const hiddenCharactersWarning = "This request contains invisible, control or direction-changing characters: shown as <U+…>, except some in file contents and plans.";

/** What the host is told when a pull request preview's text held hidden characters. */
export const pullRequestHiddenCharactersWarning = "This pull request contains invisible, control or direction-changing characters: shown here as <U+…>, but published as written.";

/**
 * A pull request preview's title, body, note and commit message, as the host checks them before pushing. Participants wrote
 * much of that text (prompts, names), so hidden characters are spelled out as in an approval's prose, under a warning.
 */
export function pullRequestPreviewDetail(preview: { title: string; body: string; commitMessage: string; note?: string }): string {
  let hidden = false;
  const detail = revealed([preview.title, preview.body, ...(preview.note ? [preview.note] : []),
    ...(preview.commitMessage ? ["Commit message", preview.commitMessage] : [])].join("\n\n"), () => { hidden = true; }, true) as string;
  return hidden ? `${pullRequestHiddenCharactersWarning}\n\n${detail}` : detail;
}

/** What a reviewer is told about a command that asks to run outside the sandbox (`outsideSandbox`). */
export const outsideSandboxWarning = "Runs outside the sandbox (dangerouslyDisableSandbox): if allowed, it can read and change anything the host's account can.";

/**
 * The request as multi-line text: the title, then the command and each permission asked for (or the summary), any
 * outside-the-sandbox warning and how the command runs, working directory, reason, files, arguments, and any
 * cautions. Not the plan or what the files hold: `approvalContent` has those.
 */
export function approvalText(view: ApprovalView): string {
  const files = (view.files ?? []).map(fileLine);
  const what = view.command ? [`Command: ${view.command}`, ...(view.permissions ?? [])] : view.permissions?.length ? view.permissions : [view.summary];
  const lines = [view.title, ...what, view.outsideSandbox ? `Warning: ${outsideSandboxWarning}` : undefined, ...(view.runNotes ?? []),
    view.cwd ? `Working directory: ${view.cwd}` : undefined, view.reason, ...files,
    view.arguments ? `Arguments: ${view.arguments}` : undefined, ...(view.cautions ?? [])];
  return (lines.some(Boolean) ? lines : [view.approvalKind]).filter(Boolean).join("\n");
}

/** The plan, then each file's `fileLine` with what the change writes under it: what `approvalText` leaves out, as written. */
export function approvalContent(view: ApprovalView): string {
  return [...(view.plan ? [view.plan] : []), ...(view.files ?? []).flatMap((file) => { const body = fileText(file); return body ? [`${fileLine(file)}\n${body}`] : []; })].join("\n\n");
}

/** What a file change writes, as text lines: content, an edit's old and new text, a cell, or the patch. Unknown changes: none. */
export function fileText(file: ApprovalFileView): string {
  if (file.change === "create" || file.change === "overwrite") return file.content;
  if (file.change === "edit") {
    const { edits } = file;
    return edits.map((edit) => [...(edit.replaceAll && edits.length > 1 ? ["Every occurrence:"] : []), ...edit.oldText.split("\n").map((line) => `- ${line}`), ...edit.newText.split("\n").map((line) => `+ ${line}`)].join("\n")).join("\n");
  }
  if (file.change === "notebook-cell") return file.source ?? "";
  return file.change === "patch" ? file.diff : "";
}

/**
 * Whether `shown`, the text a plan was rendered to, still has every word of it, in its order; it may have more between them.
 * Markdown leaves some of its text out (reference definitions, link titles, a row's extra cells), and a reviewer has to
 * know of all of it. `shown` must not repeat what the plan says once: a repeat could stand in for a word left out.
 */
export function showsEveryWord(plan: string, shown: string): boolean {
  const words = (value: string) => value.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [], drawn = words(shown);
  let at = 0;
  // A list is numbered anew when it is drawn.
  return words(plan.replace(/^([ \t>]*)\d+[.)]/gm, "$1")).every((word) => { while (at < drawn.length && drawn[at] !== word) at += 1; at += 1; return at <= drawn.length; });
}

/** "Edit: src/a.ts", "Delete: old.ts", "Edit: a.ts → b.ts", "Edit notebook: a.ipynb (delete cell c1)": what a file change does, in one line. */
export function fileLine(file: ApprovalFileView): string {
  const verb = file.change === "patch" ? ({ add: "Create", delete: "Delete", update: "Edit" } as const)[file.operation]
    : ({ create: "Create", overwrite: "Overwrite", edit: "Edit", "notebook-cell": "Edit notebook", unknown: "Change" } as const)[file.change];
  const extent = file.change === "notebook-cell" ? ` (${file.editMode} ${file.cellId ? `cell ${file.cellId}` : "a cell"})` : file.change === "edit" && file.edits.length === 1 && file.edits[0]?.replaceAll ? " (every occurrence)" : "";
  return `${verb}: ${file.path}${file.change === "patch" && file.movePath ? ` → ${file.movePath}` : ""}${extent}`;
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

export type DecisionRequest = Extract<AgentEvent, { type: "approval.requested" | "input.requested" }>;
/** Keeps a reader's open decisions in step with decisionTransition; `keep` is what it holds for each one opened. */
export function trackDecisions<T>(open: Map<DecisionKey, T>, event: AgentEvent, keep: (event: DecisionRequest) => T): void {
  const change = decisionTransition(event);
  if (change?.open) open.set(change.open, keep(event as DecisionRequest));
  else if (change?.close) open.delete(change.close);
  else if (change?.closeAll) open.clear();
}
