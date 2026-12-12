// Approvals and questions in the conversation, and the pill that jumps to one waiting off-screen.
import type { ApprovalDecision, ApprovalFileView, ApprovalView } from "@multicode/protocol";
import type { WebviewTimelineItem } from "../webview-protocol.js";
import { elements, icon, markdownNode, node } from "./dom.js";
import { plural } from "./format.js";
import { agentName, state } from "./state.js";
import { post } from "./vscode-api.js";
function decisionShell(item: WebviewTimelineItem, iconName: string, title: string, pending: boolean) {
  // The focus ring means "this is waiting on you"; someone who can only watch sees the same decision without it.
  const wrap = node('div', 'decision' + (pending ? ' pending' + (state.canApprove ? '' : ' observing') : ' settled'));
  const body = node('div', 'decision-body');
  const head = node('div', 'decision-head');
  head.append(icon(iconName), node('div', 'decision-title', title));
  const stateLabels: Record<string, string> = { approved: 'Allowed', declined: 'Denied', cancelled: 'Stopped', answered: 'Answered', resolving: 'Sending…', expired: 'Expired' };
  // "Allowed by Ana": who decided, when the host says (approvalOutcome via ChatModel); withdrawn requests name nobody.
  const actor = item.status !== 'expired' && item.status !== 'resolving' ? item.approval?.actorName : undefined;
  const session = item.status === 'approved' && item.approval?.session ? ' for the session' : '';
  if (item.status && item.status !== 'pending') head.append(node('span', 'decision-state ' + item.status, (stateLabels[item.status] || item.status) + session + (actor ? ' by ' + actor : '')));
  body.append(head);
  // Nobody decided: the turn ended, the agent exited, or the agent withdrew it. ChatModel sets the reason (see its `expire`).
  const expiredReason = item.status === 'expired' ? item.expiredReason : undefined;
  if (expiredReason) { const meta = node('div', 'decision-meta', expiredReason); meta.title = expiredReason; body.append(meta); head.title = expiredReason; }
  wrap.append(body);
  wrap.dataset.decision = pending ? 'pending' : '';
  return { wrap, body };
}

/** `expanded`: someone opened this item before, so a settled plan still shows its text. */
export function renderApproval(item: WebviewTimelineItem, expanded: boolean) {
  const approval: Partial<ApprovalView> = item.approval || {};
  const pending = item.status === 'pending';
  const command = approval.command || '', isPlan = approval.isPlan === true;
  const title = pending && approval.heading ? approval.heading : isPlan ? 'Plan' : command ? 'Command' : (approval.title || (agentName() + ' wants to continue'));
  const { wrap, body } = decisionShell(item, isPlan ? 'plan' : command ? 'terminal' : 'shield', title, pending);
  if (command) body.append(node('pre', 'decision-command', command));
  else if (approval.summary && approval.summary !== approval.title) body.append(node('div', 'decision-meta', approval.summary));
  if (isPlan && item.planHtml && (pending || expanded)) body.append(markdownNode('markdown', item.planHtml));
  if (approval.cwd && pending) { const cwd = node('div', 'decision-meta', approval.cwd); cwd.title = approval.cwd; body.append(cwd); }
  if (approval.reason && pending) body.append(node('div', 'decision-reason', approval.reason));
  if (!command && !approval.summary && !approval.title && !approval.reason && pending) body.append(node('div', 'decision-reason', item.text));
  // The host cut part of the request to send it (approvalView reads the flag and size from the event). Above the files.
  const truncated = approval.truncated === true;
  if (truncated && pending) {
    const omitted = approval.omittedBytes;
    const size = typeof omitted === 'number' && omitted > 0 ? ' (≈' + Math.max(1, Math.round(omitted / 1024)) + ' KB)' : '';
    body.append(node('div', 'decision-truncated', 'Part of this request' + size + " was too large to show. You haven't seen all of it."));
  }
  if (pending && approval.files?.length) body.append(renderFiles(approval.files, item.diffHtml));
  if (pending && state.canApprove && item.approval) {
    const requestId = item.approval.requestId;
    const decide = (className: string, label: string, decision: 'accept' | 'decline' | 'cancel', scope?: 'session') => {
      const button = node('button', className, label);
      button.addEventListener('click', () => post('approval', { requestId, decision, ...(scope ? { scope } : {}) }));
      return button;
    };
    // The agent's own labels when the request names them; the defaults otherwise.
    const label = (decision: ApprovalDecision, fallback: string) => approval.options?.find(option => option.decision === decision)?.label || fallback;
    const actions = node('div', 'decision-actions');
    const cancel = decide('ghost', label('cancel', 'Stop turn'), 'cancel');
    cancel.title = 'Deny and end this turn';
    actions.append(truncated ? allowUnseen(requestId) : decide('', label('accept', isPlan ? 'Approve plan' : 'Allow'), 'accept'));
    // The host offers this exact command for the rest of the session; the description says what that covers.
    const session = approval.sessionOption;
    if (session) {
      const button = truncated ? allowUnseen(requestId, 'session') : decide('secondary', 'Allow for session', 'accept', 'session');
      button.title = (session.description ? session.description + '. ' : '') + 'It trusts whatever the command does each time it runs.';
      actions.append(button);
    }
    actions.append(decide('secondary', label('decline', isPlan ? 'Keep planning' : 'Deny'), 'decline'), node('span', 'spacer'), cancel);
    wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to decide.'));
  return wrap;
}

/** Lines of a new or overwritten file shown before "Show all". */
const collapsedFileLines = 40;
const fileVerbs: Record<string, string> = { create: 'Create', overwrite: 'Overwrite', edit: 'Edit', 'notebook-cell': 'Edit notebook', add: 'Create', delete: 'Delete', update: 'Edit' };

/** One diff row in the turn diff's styling, without line numbers (an edit's position isn't known). */
function diffRow(kind: 'add' | 'delete', text: string) {
  const row = node('div', 'diff-line diff-' + kind);
  row.append(node('span', 'diff-marker', kind === 'add' ? '+' : '−'), node('span', 'diff-gutter'), node('span', 'diff-gutter'), node('code', '', text));
  return row;
}

/**
 * What the approval would write: content (collapsed past 40 lines), an edit's old and new text, a notebook cell, and
 * Codex patches (pre-rendered by the extension into `diffHtml`). A change this version doesn't know shows its path only.
 */
function renderFiles(files: ApprovalFileView[], diffHtml: string | undefined) {
  const list = node('div', 'decision-files');
  for (const file of files) {
    const entry = node('div', 'decision-file');
    const verb = fileVerbs[file.change === 'patch' ? file.operation : file.change] || 'Change';
    const heading = node('div', 'decision-meta decision-file-path', verb + ': ' + file.path + (file.change === 'patch' && file.movePath ? ' → ' + file.movePath : ''));
    heading.title = file.path;
    entry.append(heading);
    if (file.change === 'create' || file.change === 'overwrite') {
      const lines = file.content.split('\n');
      const pre = node('pre', 'decision-command decision-file-content', lines.slice(0, collapsedFileLines).join('\n'));
      entry.append(pre);
      if (lines.length > collapsedFileLines) {
        const more = node('button', 'ghost decision-show-all', 'Show all ' + lines.length + ' lines');
        more.addEventListener('click', () => { pre.textContent = file.content; more.remove(); });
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

/** Allowing a cut request takes two clicks: the first arms the button (for 5 s, or until the next render), the second sends. */
function allowUnseen(requestId: string | number, scope?: 'session') {
  const label = scope ? 'Allow for session without seeing all…' : 'Allow without seeing all…';
  const button = node('button', scope ? 'secondary' : '', label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener('click', () => {
    if (timer === undefined) {
      button.textContent = 'Click again to allow';
      button.classList.add('confirming');
      timer = setTimeout(() => { timer = undefined; button.textContent = label; button.classList.remove('confirming'); }, 5_000);
      return;
    }
    clearTimeout(timer);
    post('approval', { requestId, decision: 'accept', acknowledgeTruncated: true, ...(scope ? { scope } : {}) });
  });
  return button;
}

type QuestionGroup = { question: NonNullable<WebviewTimelineItem['input']>['questions'][number]; group: HTMLInputElement[]; freeform: HTMLTextAreaElement | undefined };
export function renderInput(item: WebviewTimelineItem) {
  const request = item.input;
  const pending = item.status === 'pending';
  const { wrap, body } = decisionShell(item, 'question', pending ? agentName() + ' has a question' : 'Question', pending);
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
      freeform.placeholder = 'Or write your own answer';
      freeform.setAttribute('aria-label', 'Your own answer to: ' + question.question);
      section.append(freeform);
    }
    controls.push({ question, group, freeform });
    body.append(section);
  }
  if (request && state.canApprove && pending) {
    const actions = node('div', 'decision-actions');
    const submit = node('button', '', 'Send answer');
    submit.addEventListener('click', () => {
      const answers: Record<string, string | string[]> = {};
      for (const entry of controls) {
        const selected = entry.group.filter(control => control.checked).map(control => control.value);
        const freeform = entry.freeform?.value.trim();
        if (freeform) answers[entry.question.id] = freeform;
        else if (entry.question.multiSelect) answers[entry.question.id] = selected;
        else if (selected[0]) answers[entry.question.id] = selected[0];
      }
      post('input', { requestId: request.requestId, answers });
    });
    const skip = node('button', 'ghost', 'Skip');
    skip.title = 'Dismiss without answering';
    skip.addEventListener('click', () => post('input', { requestId: request.requestId, answers: null }));
    actions.append(submit, node('span', 'spacer'), skip);
    wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to answer.'));
  return wrap;
}

// Decisions first: when one is waiting off-screen, offer a jump to it above the composer.
export function updatePendingPill() {
  const box = elements.conversation;
  const pending = [...box.querySelectorAll('[data-decision="pending"]')];
  const viewport = box.getBoundingClientRect();
  const offscreen = pending.filter(element => {
    const rect = element.getBoundingClientRect();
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
