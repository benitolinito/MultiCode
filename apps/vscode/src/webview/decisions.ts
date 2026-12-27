// Approvals and questions in the conversation, and the pill that jumps to one waiting off-screen.
import type { ApprovalDecision, ApprovalFileView, ApprovalView } from "@multicode/protocol";
import type { WebviewTimelineItem } from "../webview-protocol.js";
import { chevron, elements, icon, markdownNode, node } from "./dom.js";
import { plural } from "./format.js";
import { agentName, state } from "./state.js";
import { post } from "./vscode-api.js";
/** The most a reviewer may write when sending a plan back: protocol's maxPlanFeedbackChars (the webview imports no protocol values). */
export const maxPlanChangesChars = 4_000;
/**
 * "Request changes" drafts by approval item: an entry means the box is open. Kept across re-renders and a failed send
 * (the card turns pending again with the text still there), dropped once the plan is settled.
 */
const changeDrafts = new Map<string, string>();
/** The approval whose changes box had focus, so a re-render that rebuilds the card puts the caret back. */
let focusedChanges: string | undefined;
/** Cards that just sent an answer: until the card turns "Sending…" (a re-render), a double click or a second key sends nothing. */
const sending = new WeakSet<Element>();
/**
 * Posts a decision once per card, with the digest of the request that card shows, whatever arrived since. Its choices are disabled until the re-render that follows; if none comes (the
 * extension didn't take it), they come back after a moment, so a card can never be left unanswerable.
 */
function sendDecision<T extends 'approval' | 'input'>(origin: Element, type: T, payload: Parameters<typeof post<T>>[1]) {
  const card = origin.closest('.decision');
  if (card) {
    if (sending.has(card)) return;
    sending.add(card);
    const choices = [...card.querySelectorAll<HTMLButtonElement>('.decision-actions button:not(:disabled), .decision-own button:not(:disabled), .decision-changes button:not(:disabled)')];
    for (const button of choices) button.disabled = true;
    setTimeout(() => { sending.delete(card); for (const button of choices) if (button.isConnected) button.disabled = false; }, 1_500);
  }
  const digest = card instanceof HTMLElement ? card.dataset.digest : undefined;
  post(type, { ...payload, ...(digest ? { digest } : {}) } as typeof payload);
}

function allowedLabel(item: WebviewTimelineItem) {
  const actor = item.approval?.actorName;
  return 'Allowed' + (item.approval?.session ? ' for the session' : '') + (actor ? ' by ' + actor : '');
}
function decisionShell(item: WebviewTimelineItem, iconName: string, title: string, pending: boolean) {
  // The focus ring means "this is waiting on you"; someone who can only watch sees the same decision without it.
  const wrap = node('div', 'decision' + (pending ? ' pending' + (state.canApprove ? '' : ' observing') : ' settled'));
  const body = node('div', 'decision-body');
  const head = node('div', 'decision-head');
  head.append(icon(iconName), node('div', 'decision-title', title));
  const stateLabels: Record<string, string> = { declined: item.approval?.feedback ? 'Changes requested' : 'Denied', cancelled: 'Stopped', answered: 'Answered', resolving: 'Sending…', expired: 'Expired' };
  // "Allowed by Ana": who decided, when the host says (approvalOutcome via ChatModel); withdrawn requests name nobody.
  const actor = item.status !== 'expired' && item.status !== 'resolving' ? item.approval?.actorName : undefined;
  if (item.status && item.status !== 'pending') head.append(node('span', 'decision-state ' + item.status, item.status === 'approved' ? allowedLabel(item) : (stateLabels[item.status] || item.status) + (actor ? ' by ' + actor : '')));
  body.append(head);
  // Nobody decided: the turn ended, the agent exited, or the agent withdrew it. ChatModel sets the reason (see its `expire`).
  const expiredReason = item.status === 'expired' ? item.expiredReason : undefined;
  if (expiredReason) { const meta = node('div', 'decision-meta', expiredReason); meta.title = expiredReason; body.append(meta); head.title = expiredReason; }
  wrap.append(body);
  wrap.dataset.decision = pending ? 'pending' : '';
  if (item.digest) wrap.dataset.digest = item.digest;
  if (pending && item.replaced) body.append(node('div', 'decision-truncated', 'This request changed after it was first shown. Read it again before you answer.'));
  return { wrap, body };
}

/** `expanded`: someone opened this item before, so a settled plan still shows its text. */
export function renderApproval(item: WebviewTimelineItem, expanded: boolean) {
  const approval: Partial<ApprovalView> = item.approval || {};
  const pending = item.status === 'pending';
  const command = approval.command || '', isPlan = approval.isPlan === true;
  // Network access or input to a running command, beside its command: only the heading says that allowing it does that.
  const asked = command && approval.heading && approval.heading !== runHeading ? approval.heading : '';
  // Permission and execution are independent. Keep a receipt even if the
  // approved command never ran or returned an error.
  if (command && !isPlan && item.status === 'approved') {
    const receipt = node('details', 'receipt');
    const summary = node('summary');
    summary.append(icon('shield'), node('span', 'decision-state approved', allowedLabel(item)), chevron());
    receipt.append(summary);
    if (asked) receipt.append(node('div', 'decision-meta', asked));
    receipt.append(commandBlock(command));
    // The extra access allowing granted along with the command (Codex's permissions for that run), so the record still shows it.
    if (approval.permissions?.length) receipt.append(permissionList(approval.permissions));
    return receipt;
  }
  const title = pending && approval.heading ? approval.heading : isPlan ? 'Plan' : command ? asked || 'Command' : (approval.title || (agentName() + ' wants to continue'));
  const { wrap, body } = decisionShell(item, isPlan ? 'plan' : command ? 'terminal' : 'shield', title, pending);
  if (item.status !== 'pending' && item.status !== 'resolving') changeDrafts.delete(item.id);
  // A plan sent back: what was asked for, as the agent got it, so the room reads why it is planning again.
  if (item.status === 'declined' && approval.feedback) {
    const feedback = node('div', 'decision-feedback', approval.feedback);
    feedback.setAttribute('aria-label', (approval.actorName ? approval.actorName + ' asked for changes: ' : 'Changes asked for: ') + approval.feedback);
    body.append(feedback);
  }
  const permissions = approval.permissions ?? [];
  if (command) body.append(commandBlock(command));
  // Each extra permission on a line of its own, wrapped rather than cut: allowing grants every one of them. A command
  // can ask for some too (Codex's extra access for that run), listed under it.
  if (permissions.length) body.append(permissionList(permissions));
  else if (!command && approval.summary && approval.summary !== approval.title) { const meta = node('div', 'decision-meta', approval.summary); meta.title = approval.summary; body.append(meta); }
  // How the command runs, when that differs from the default (approvalView's outsideSandbox and runNotes); skipping the sandbox first, as a warning.
  if (approval.outsideSandbox === true && pending) body.append(node('div', 'decision-danger', "Runs outside the sandbox (dangerouslyDisableSandbox): if allowed, it can read and change anything the host's account can."));
  if (pending) for (const note of approval.runNotes ?? []) body.append(node('div', 'decision-reason', note));
  if (isPlan && item.planHtml && (pending || expanded)) body.append(markdownNode('markdown', item.planHtml));
  if (approval.cwd && pending) { const cwd = node('div', 'decision-meta decision-logical', approval.cwd); cwd.title = approval.cwd; body.append(cwd); }
  if (approval.reason && pending) body.append(node('div', 'decision-reason', approval.reason));
  // A tool's input as JSON text, for tools no other field describes; scrolls rather than being cut. Drawn in natural
  // reading order, unlike a command: its values are often prose (a message, a prompt), and each sits on its own line of
  // the indented JSON, a bidi paragraph of its own, so right-to-left letters can't swap one value with another.
  if (approval.arguments && pending) body.append(commandBlock(approval.arguments, 'decision-arguments'));
  // The request's text when nothing above describes it; never under a plan, whose body says it all (an older host's
  // plan has no title, and its text is only the request's kind, such as claude.tool.ExitPlanMode).
  if (!command && !approval.summary && !approval.title && !approval.reason && !(isPlan && item.planHtml) && pending && item.text !== approval.cautions?.join('\n')) body.append(node('div', 'decision-reason', item.text));
  // What approvalView says a reviewer can't plainly see: a part the host left out, hidden characters. Above the files.
  const cautions = approval.cautions ?? [];
  if (pending) for (const caution of cautions) body.append(node('div', 'decision-truncated', caution));
  const seen = seenOf(item), wholeFiles = seen.files;
  /** Offers "Allow" again, once a long file is shown whole. */
  let offerAccept = () => {};
  if (pending && approval.files?.length) body.append(renderFiles(approval.files, item.diffHtml, wholeFiles, () => { seen.boxes.clear(); offerAccept(); }));
  const boxUnread = watchBoxes(body, seen.boxes);
  if (pending) cards.set(wrap, seen);
  if (pending && state.canApprove && item.approval) {
    const requestId = item.approval.requestId;
    const decide = (className: string, label: string, decision: 'accept' | 'decline' | 'cancel', scope?: 'session') => {
      const button = node('button', className, label);
      button.addEventListener('click', () => sendDecision(button, 'approval', { requestId, decision, ...(scope ? { scope } : {}) }));
      return button;
    };
    // The agent's own labels when the request names them; the defaults otherwise.
    const label = (decision: ApprovalDecision, fallback: string) => approval.options?.find(option => option.decision === decision)?.label || fallback;
    const actions = node('div', 'decision-actions');
    const cancel = decide('ghost', label('cancel', 'Stop turn'), 'cancel');
    cancel.title = 'Deny and end this turn';
    // The user hasn't plainly seen what they'd allow: part of it is missing, or still folded away under "Show all", or it
    // holds hidden characters, or it changed under them. Allowing then takes two clicks.
    const despite = () => approval.incomplete === true || (approval.files ?? []).some((file, index) => isLong(file) && !wholeFiles.has(index)) ? ' without seeing all…'
      : cautions.length ? ' despite hidden characters…' : item.replaced === true ? ' the changed request…' : '';
    // Lines past the edge of a box that scrolls are unseen too, and so is an end of a tall card that was never on screen.
    // That can only be told once the card is laid out, so on the click.
    const unread = () => boxUnread() || cardUnread(wrap);
    const again = (question: string) => { const where = unread(); return (where ? 'There is more ' + where + '. ' : '') + question; };
    const accept = () => despite() ? confirmTwice(requestId, '', 'Allow' + despite(), () => again('Click again to allow'), true)
      : confirmTwice(requestId, '', label('accept', isPlan ? 'Approve plan' : 'Allow'), () => unread() ? again('Click again to allow') : undefined, false);
    const choices = [accept()];
    // The host offers this exact command for the rest of the session; the description says what that covers. A grant
    // goes on allowing it without asking anyone, so it always takes two clicks.
    const session = approval.sessionOption;
    if (session) {
      const button = confirmTwice(requestId, 'secondary', 'Allow for session' + (despite() || '…'), () => again('Click again to allow for the session'), Boolean(despite()), 'session');
      button.title = (session.description ? session.description + '. ' : '') + 'It trusts whatever the command does each time it runs.';
      choices.push(button);
    }
    choices.push(decide('secondary', label('decline', isPlan ? 'Keep planning' : 'Deny'), 'decline'));
    // A plan can go back with what to change, to a host that takes it (hostFeature.planFeedback); the agent keeps planning.
    const offerChanges = isPlan && state.canRequestPlanChanges;
    let requestChanges: HTMLButtonElement | undefined;
    if (offerChanges) {
      requestChanges = node('button', 'secondary', 'Request changes…');
      requestChanges.title = 'Send the plan back with what to change: ' + agentName() + ' keeps planning';
      requestChanges.setAttribute('aria-haspopup', 'true');
      choices.push(requestChanges);
    }
    // Numbered like Claude Code's permission prompt: 1, 2, 3 answer it from the keyboard (see answerByKey). A two-click
    // choice still takes two presses.
    const number = (button: HTMLButtonElement, key: string) => { button.dataset.key = key; button.setAttribute('aria-keyshortcuts', key); };
    choices.forEach((button, index) => number(button, String(index + 1)));
    offerAccept = () => { const button = accept(); number(button, '1'); actions.querySelector('[data-key="1"]')?.replaceWith(button); };
    // The choices stack as rows (their numbers are the keys); Stop turn sits quietly under them, at the right.
    actions.classList.add('numbered');
    const hints = node('div', 'decision-hints');
    hints.append(cancel);
    actions.append(...choices, hints);
    if (requestChanges) {
      const button = requestChanges;
      const open = () => {
        if (!changeDrafts.has(item.id)) changeDrafts.set(item.id, '');
        focusedChanges = item.id;
        const form = changesForm(item, requestId, () => { form.replaceWith(actions); button.focus({ preventScroll: true }); });
        actions.replaceWith(form);
        focusChanges(form);
      };
      button.addEventListener('click', open);
    }
    if (offerChanges && changeDrafts.has(item.id)) {
      const form = changesForm(item, requestId, () => { form.replaceWith(actions); requestChanges?.focus({ preventScroll: true }); });
      wrap.append(form);
      if (focusedChanges === item.id) focusChanges(form);
    } else wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to decide.'));
  return wrap;
}

/** Puts the caret at the end of the changes box: now when it is on the page, else once a re-render has put it there. */
function focusChanges(form: HTMLElement) {
  const focus = () => {
    const textarea = form.querySelector('textarea');
    if (!textarea || !textarea.isConnected) return;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  };
  if (form.isConnected) focus(); else requestAnimationFrame(focus);
}

/**
 * "Request changes": a box for what the agent should change in its plan, with Send and Cancel. Enter (or Ctrl/Cmd+Enter)
 * sends, Shift+Enter starts a new line, Escape cancels. Sending declines the plan with the text as `feedback`; the agent
 * keeps planning from it in the same turn. `close` puts the choices back.
 */
function changesForm(item: WebviewTimelineItem, requestId: string | number, close: () => void) {
  const form = node('div', 'decision-changes');
  form.setAttribute('role', 'group');
  form.setAttribute('aria-label', 'Request changes to the plan');
  const textarea = node('textarea');
  textarea.value = changeDrafts.get(item.id) ?? '';
  textarea.maxLength = maxPlanChangesChars;
  textarea.rows = 3;
  textarea.placeholder = 'What should ' + agentName() + ' change?';
  textarea.setAttribute('aria-label', 'What ' + agentName() + ' should change in the plan');
  const actions = node('div', 'decision-changes-actions');
  const cancel = node('button', 'secondary', 'Cancel');
  const send = node('button', '', 'Send');
  send.setAttribute('aria-label', 'Send the changes to ' + agentName());
  const update = () => { send.disabled = !textarea.value.trim(); };
  const submit = () => {
    const feedback = textarea.value.trim();
    if (!feedback) return;
    sendDecision(form, 'approval', { requestId, decision: 'decline', feedback });
  };
  const dismiss = () => { changeDrafts.delete(item.id); focusedChanges = undefined; close(); };
  textarea.addEventListener('input', () => { changeDrafts.set(item.id, textarea.value); update(); });
  textarea.addEventListener('focus', () => { focusedChanges = item.id; });
  textarea.addEventListener('blur', () => { if (focusedChanges === item.id) focusedChanges = undefined; });
  textarea.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); }
    else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) { event.preventDefault(); submit(); }
  });
  cancel.addEventListener('click', dismiss);
  send.addEventListener('click', submit);
  update();
  actions.append(cancel, send);
  form.append(textarea, actions);
  return form;
}

/** A permission request's lines, its paths in logical order like a command's, wrapped so no target is hidden. */
function permissionList(permissions: string[]) {
  const list = node('ul', 'decision-permissions decision-logical');
  list.dir = 'ltr';
  for (const line of permissions) list.append(node('li', '', line));
  return list;
}

/**
 * A command, drawn character by character in the order the shell reads it (`decision-logical`): right-to-left letters
 * would otherwise reorder the words between them, so `mv א ב` would read as `mv ב א`. A tool's arguments
 * (`decision-arguments`) keep natural bidi, left to right overall.
 */
function commandBlock(text: string, extraClass?: 'decision-arguments') {
  const pre = node('pre', 'decision-command ' + (extraClass ?? 'decision-logical'), text);
  pre.dir = 'ltr';
  return pre;
}

/** The heading of a command that is only run: approval-view.ts's (the webview imports no protocol values). */
const runHeading = 'Run this command?';
/** Lines of a new or overwritten file shown before "Show all". */
const collapsedFileLines = 40;
const isLong = (file: ApprovalFileView) => (file.change === 'create' || file.change === 'overwrite') && file.content.split('\n').length > collapsedFileLines;
/** What someone went through of the request a card shows: the long files opened with "Show all" and the boxes scrolled to their end, by place in it, and whether the card's first and last lines were on screen. */
interface Seen { files: Set<number>; boxes: Set<number>; start: boolean; end: boolean }
const nothingSeen = (): Seen => ({ files: new Set(), boxes: new Set(), start: false, end: false });
const seenRequests = new Map<string, Seen & { digest: string | undefined }>();
function seenOf(item: WebviewTimelineItem): Seen {
  if (item.status !== 'pending' && item.status !== 'resolving') { seenRequests.delete(item.id); return nothingSeen(); }
  let seen = seenRequests.get(item.id);
  if (!seen || seen.digest !== item.digest) seenRequests.set(item.id, seen = { digest: item.digest, ...nothingSeen() });
  return seen;
}
/** The boxes of a request that scroll when they hold more than fits. */
const scrollBoxes = '.decision-command, .markdown, .decision-diff';
/** Where a box holds more than it shows; a part of a pixel or two is lost to rounding. */
const hiddenIn = (box: HTMLElement) => box.scrollHeight - box.scrollTop - box.clientHeight > 2 ? 'below'
  : box.scrollWidth - box.scrollLeft - box.clientWidth > 2 ? 'to the right' : '';
/** Watches the boxes in `body` being scrolled. Returns where one still holds something nobody scrolled to. */
function watchBoxes(body: HTMLElement, seen: Set<number>): () => string {
  const boxes = [...body.querySelectorAll<HTMLElement>(scrollBoxes)];
  for (const [index, box] of boxes.entries()) box.addEventListener('scroll', () => { if (!hiddenIn(box)) seen.add(index); });
  return () => boxes.map((box, index) => seen.has(index) ? '' : hiddenIn(box)).find(Boolean) ?? '';
}
/** What was seen of the request each pending card shows. */
const cards = new WeakMap<Element, Seen>();
/** Notes which ends of the pending cards are on screen. Call when the conversation has come to rest: a card gliding past wasn't read. */
export function noteDecisionsInView() {
  for (const card of elements.conversation.querySelectorAll('[data-decision="pending"]')) noteInView(card);
}
function noteInView(card: Element): Seen | undefined {
  const seen = cards.get(card), head = card.querySelector('.decision-head'), body = card.querySelector('.decision-body');
  if (!seen || !head || !body) return seen;
  const view = elements.conversation.getBoundingClientRect();
  const visible = (element: Element) => { const { bottom } = element.getBoundingClientRect(); return bottom >= view.top && bottom <= view.bottom; };
  seen.start ||= visible(head);
  seen.end ||= visible(body);
  return seen;
}
/** Where a card taller than the conversation has an end nobody has had on screen. One that fits shows both at once. */
export function cardUnread(card: Element): string {
  const seen = noteInView(card);
  return !seen ? '' : !seen.start ? 'above' : !seen.end ? 'below' : '';
}
const fileVerbs: Record<string, string> = { create: 'Create', overwrite: 'Overwrite', edit: 'Edit', 'notebook-cell': 'Edit notebook', add: 'Create', delete: 'Delete', update: 'Edit' };

/** One diff row in the turn diff's styling, without line numbers (an edit's position isn't known). */
function diffRow(kind: 'add' | 'delete', text: string) {
  const row = node('div', 'diff-line diff-' + kind);
  row.append(node('span', 'diff-marker', kind === 'add' ? '+' : '−'), node('span', 'diff-gutter'), node('span', 'diff-gutter'), node('code', '', text));
  return row;
}

/**
 * What the approval would write: content (collapsed past 40 lines, until it is in `whole`), an edit's old and new text, a notebook cell, and
 * Codex patches (pre-rendered by the extension into `diffHtml`). A change this version doesn't know shows its path only.
 */
function renderFiles(files: ApprovalFileView[], diffHtml: string | undefined, whole: Set<number>, shown: () => void) {
  const list = node('div', 'decision-files');
  for (const [index, file] of files.entries()) {
    const entry = node('div', 'decision-file');
    const verb = fileVerbs[file.change === 'patch' ? file.operation : file.change] || 'Change';
    const heading = node('div', 'decision-meta decision-file-path decision-logical', verb + ': ' + file.path + (file.change === 'patch' && file.movePath ? ' → ' + file.movePath : ''));
    heading.title = heading.textContent;
    entry.append(heading);
    if (file.change === 'create' || file.change === 'overwrite') {
      const lines = file.content.split('\n');
      const pre = node('pre', 'decision-command decision-file-content', isLong(file) && !whole.has(index) ? lines.slice(0, collapsedFileLines).join('\n') : file.content);
      entry.append(pre);
      if (isLong(file) && !whole.has(index)) {
        const more = node('button', 'ghost decision-show-all', 'Show all ' + lines.length + ' lines');
        more.addEventListener('click', () => { pre.textContent = file.content; more.remove(); whole.add(index); shown(); });
        entry.append(more);
      }
    } else if (file.change === 'edit') {
      for (const edit of file.edits) {
        const rows = node('div', 'diff-lines decision-diff');
        for (const line of edit.oldText.split('\n')) rows.append(diffRow('delete', line));
        for (const line of edit.newText.split('\n')) rows.append(diffRow('add', line));
        entry.append(rows);
        if (edit.replaceAll) entry.append(node('div', 'decision-meta', 'Every occurrence'));
      }
    } else if (file.change === 'notebook-cell') {
      entry.append(node('div', 'decision-meta', (file.editMode === 'insert' ? 'Insert a cell' : file.editMode === 'delete' ? 'Delete a cell' : 'Replace a cell') + (file.cellId ? ' (' + file.cellId + ')' : '')));
      if (file.source !== undefined) entry.append(node('pre', 'decision-command decision-file-content', file.source));
    }
    list.append(entry);
  }
  // Patches carry their own file headings, so they render once, after the list.
  if (diffHtml) list.append(markdownNode('decision-diff decision-patches', diffHtml));
  return list;
}

/** A click this soon after the one that armed the button is still part of it: a double click, or a key that bounced. */
const doubleClickMs = 500;
/**
 * An accept that takes two clicks: the first arms the button (for 5 s, or until the next render), the second sends. For a
 * request not all seen, a cut one or one with hidden characters (`acknowledge`, which the host needs for a cut one), and
 * for a session grant. `armed` gives what the armed button says; undefined when one click is enough after all.
 */
function confirmTwice(requestId: string | number, className: string, label: string, armed: () => string | undefined, acknowledge: boolean, scope?: 'session') {
  const button = node('button', className, label);
  let timer: ReturnType<typeof setTimeout> | undefined, armedAt = 0;
  // Enter held down on a button clicks it again and again.
  button.addEventListener('keydown', event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); });
  button.addEventListener('click', event => {
    // `detail` counts the clicks of a double click by the system's own setting, which can be slower; it is 0 or 1 for a key or a screen reader.
    if (timer !== undefined && (event.detail > 1 || performance.now() - armedAt < doubleClickMs)) return;
    const question = timer === undefined ? armed() : undefined;
    if (question) {
      button.textContent = question;
      button.classList.add('confirming');
      elements.announcer.textContent = question;
      armedAt = performance.now();
      timer = setTimeout(() => { timer = undefined; button.textContent = label; button.classList.remove('confirming'); }, 5_000);
      return;
    }
    clearTimeout(timer);
    sendDecision(button, 'approval', { requestId, decision: 'accept', ...(acknowledge ? { acknowledgeTruncated: true } : {}), ...(scope ? { scope } : {}) });
  });
  return button;
}

type QuestionGroup = { question: NonNullable<WebviewTimelineItem['input']>['questions'][number]; group: HTMLInputElement[]; freeform: HTMLTextAreaElement | undefined };
export function renderInput(item: WebviewTimelineItem) {
  const request = item.input;
  const pending = item.status === 'pending';
  const { wrap, body } = decisionShell(item, 'question', pending ? agentName() + ' has a question' : 'Question', pending);
  // One question with one answer to pick reads like an approval: numbered rows, and choosing one answers it.
  const only = request?.questions.length === 1 ? request.questions[0] : undefined;
  if (pending && state.canApprove && request && only && !only.multiSelect && only.options?.length) {
    return renderChoice(wrap, body, request.requestId, only);
  }
  const controls: QuestionGroup[] = [];
  for (const question of request?.questions || []) {
    const section = node('div', 'question');
    section.append(node('strong', '', question.question));
    if (!pending) {
      const answer = request?.answers?.[question.id];
      section.append(node('div', 'decision-reason', Array.isArray(answer) ? answer.join(', ') : (answer || (item.status === 'cancelled' ? 'Cancelled' : 'No answer'))));
      body.append(section);
      continue;
    }
    const group: HTMLInputElement[] = [];
    for (const option of question.options || []) {
      const label = node('label', 'option');
      const control = document.createElement('input');
      control.type = question.multiSelect ? 'checkbox' : 'radio';
      control.name = 'question-' + item.id + '-' + question.id;
      control.value = option.label;
      control.disabled = !state.canApprove;
      const copy = node('span', '', option.label);
      if (option.description) copy.append(node('small', '', option.description));
      label.append(control, copy); section.append(label); group.push(control);
    }
    let freeform: HTMLTextAreaElement | undefined;
    if (question.allowFreeform && state.canApprove) {
      freeform = node('textarea', 'freeform');
      freeform.placeholder = question.options?.length ? 'Or write your own answer' : 'Your answer';
      freeform.setAttribute('aria-label', 'Your own answer to: ' + question.question);
      section.append(freeform);
    }
    controls.push({ question, group, freeform });
    body.append(section);
  }
  if (request && state.canApprove && pending) {
    const actions = node('div', 'decision-actions');
    const submit = node('button', '', 'Send answer');
    // Every question that offers a choice or a box needs an answer first, as in the terminal, so a stray click never
    // sends the agent an empty answer on the room's behalf.
    const answered = (entry: QuestionGroup) => (!entry.group.length && !entry.freeform)
      || entry.group.some(control => control.checked) || Boolean(entry.freeform?.value.trim());
    const update = () => {
      const missing = controls.filter(entry => !answered(entry)).length;
      submit.disabled = missing > 0;
      submit.title = missing ? (controls.length > 1 ? 'Answer every question to send' : 'Choose an answer to send') : '';
    };
    body.addEventListener('change', update);
    body.addEventListener('input', update);
    update();
    submit.addEventListener('click', () => {
      if (!controls.every(answered)) return;
      const answers: Record<string, string | string[]> = {};
      for (const entry of controls) {
        const selected = entry.group.filter(control => control.checked).map(control => control.value);
        const freeform = entry.freeform?.value.trim();
        if (freeform) answers[entry.question.id] = freeform;
        else if (entry.question.multiSelect) answers[entry.question.id] = selected;
        else if (selected[0]) answers[entry.question.id] = selected[0];
      }
      sendDecision(submit, 'input', { requestId: request.requestId, answers });
    });
    actions.append(submit, node('span', 'spacer'), skipButton(request.requestId));
    wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to answer.'));
  return wrap;
}
function skipButton(requestId: string) {
  const skip = node('button', 'ghost', 'Skip');
  skip.title = 'Dismiss without answering';
  skip.addEventListener('click', () => sendDecision(skip, 'input', { requestId, answers: null }));
  return skip;
}
/**
 * A single pick-one question: its options are numbered rows, as on an approval, and a click or the number key sends that
 * answer (the terminal and Claude Code answer the same way). A box for a different answer has its own Send, and Skip
 * sits quietly under the rows, where an approval keeps Stop turn.
 */
function renderChoice(wrap: HTMLElement, body: HTMLElement, requestId: string, question: QuestionGroup['question']) {
  const section = node('div', 'question');
  section.append(node('strong', '', question.question));
  body.append(section);
  const answer = (origin: Element, value: string) => sendDecision(origin, 'input', { requestId, answers: { [question.id]: value } });
  const actions = node('div', 'decision-actions numbered');
  question.options.forEach((option, index) => {
    const row = node('button', 'choice');
    const copy = node('span', 'choice-copy', option.label);
    if (option.description) copy.append(node('small', '', option.description));
    row.append(copy);
    row.dataset.key = String(index + 1);
    if (index < 9) row.setAttribute('aria-keyshortcuts', String(index + 1));
    row.addEventListener('click', () => answer(row, option.label));
    actions.append(row);
  });
  wrap.append(actions);
  if (question.allowFreeform) {
    // Outside the rows, which go inert while reconnecting: a different answer can still be written then, and sent after.
    const own = node('div', 'decision-own');
    const freeform = node('textarea', 'freeform');
    freeform.rows = 1;
    freeform.placeholder = 'Or write your own answer';
    freeform.setAttribute('aria-label', 'Your own answer to: ' + question.question);
    const send = node('button', 'secondary', 'Send');
    const update = () => { send.disabled = !freeform.value.trim(); };
    const submit = () => { const value = freeform.value.trim(); if (value && state.connection === 'connected') answer(send, value); };
    freeform.addEventListener('input', update);
    freeform.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
    });
    send.addEventListener('click', submit);
    update();
    own.append(freeform, send);
    wrap.append(own);
  }
  const hints = node('div', 'decision-actions decision-hints');
  hints.append(skipButton(requestId));
  wrap.append(hints);
  return wrap;
}

/**
 * A number key answers a pending approval with that numbered choice, only while focus is inside its card (the pending
 * pill and Tab both put it there). In a room a stray key must never run a command on the host's machine for everyone,
 * so a key pressed anywhere else, the composer included, does nothing.
 */
export function answerByKey(event: KeyboardEvent) {
  // A held key repeats: never let auto-repeat be the second press of a two-step choice.
  if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || !/^[1-9]$/.test(event.key)) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input, textarea, select, [contenteditable]')) return;
  const decision = target?.closest<HTMLElement>('[data-decision="pending"]');
  const button = decision?.querySelector<HTMLButtonElement>('.decision-actions button[data-key="' + event.key + '"]');
  if (!button || button.disabled || button.closest('[inert]')) return;
  event.preventDefault();
  button.focus({ preventScroll: true });
  button.click();
}

// Decisions first: when one is waiting off-screen, offer a jump to it above the composer.
export function updatePendingPill() {
  const box = elements.conversation;
  const pending = [...box.querySelectorAll('[data-decision="pending"]')];
  const viewport = box.getBoundingClientRect();
  const offscreen = pending.filter(element => {
    // The request may be on screen while the choice buttons are below the fold.
    const rect = (element.querySelector('.decision-actions') || element).getBoundingClientRect();
    return rect.bottom < viewport.top + 24 || rect.top > viewport.bottom - 24;
  });
  const pill = elements.pending;
  if (!offscreen.length) { pill.classList.remove('visible'); return; }
  const label = (state.canApprove ? '' : 'Waiting on ') + plural(pending.length, 'decision', 'decisions') + (state.canApprove ? ' waiting for you' : '');
  pill.classList.toggle('observing', !state.canApprove);
  if (pill.dataset.label !== label) {
    pill.dataset.label = label;
    pill.replaceChildren(icon('shield'), node('span', '', label));
  }
  pill.classList.add('visible');
}
