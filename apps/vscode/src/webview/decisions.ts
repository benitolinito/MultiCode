// Approvals and questions in the conversation, and the pill that jumps to one waiting off-screen.
import type { ApprovalView } from "@multicode/protocol";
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
  if (item.status && item.status !== 'pending') head.append(node('span', 'decision-state ' + item.status, stateLabels[item.status] || item.status));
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
  // The host cut part of the request to send it (approvalView reads the flag and size from the event).
  const truncated = approval.truncated === true;
  if (truncated && pending) {
    const omitted = approval.omittedBytes;
    const size = typeof omitted === 'number' && omitted > 0 ? ' (≈' + Math.max(1, Math.round(omitted / 1024)) + ' KB)' : '';
    body.append(node('div', 'decision-truncated', 'Part of this request' + size + " was too large to show. You haven't seen all of it."));
  }
  if (pending && state.canApprove && item.approval) {
    const requestId = item.approval.requestId;
    const decide = (className: string, label: string, decision: 'accept' | 'decline' | 'cancel') => {
      const button = node('button', className, label);
      button.addEventListener('click', () => post('approval', { requestId, decision }));
      return button;
    };
    const actions = node('div', 'decision-actions');
    const cancel = decide('ghost', 'Stop turn', 'cancel');
    cancel.title = 'Deny and end this turn';
    actions.append(truncated ? allowUnseen(requestId) : decide('', isPlan ? 'Approve plan' : 'Allow', 'accept'), decide('secondary', isPlan ? 'Keep planning' : 'Deny', 'decline'), node('span', 'spacer'), cancel);
    wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to decide.'));
  return wrap;
}

/** Allowing a cut request takes two clicks: the first arms the button (for 5 s, or until the next render), the second sends. */
function allowUnseen(requestId: string | number) {
  const label = 'Allow without seeing all…';
  const button = node('button', '', label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener('click', () => {
    if (timer === undefined) {
      button.textContent = 'Click again to allow';
      button.classList.add('confirming');
      timer = setTimeout(() => { timer = undefined; button.textContent = label; button.classList.remove('confirming'); }, 5_000);
      return;
    }
    clearTimeout(timer);
    post('approval', { requestId, decision: 'accept', acknowledgeTruncated: true });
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
