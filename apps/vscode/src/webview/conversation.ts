// The conversation: messages, grouped agent activity, decisions and changes, reconciled in place by key.
import type { WebviewTimelineItem } from "../webview-protocol.js";
import { hasChanges, renderChanges, renderPlainDiff } from "./changes.js";
import { answerByKey, cardUnread, noteDecisionsInView, renderApproval, renderInput, updatePendingPill } from "./decisions.js";
import { actionButton, chevron, elements, enterOnce, follower, glyph, icon, markdownNode, node, reconcileConversationChildren, reducedMotion, rememberActivityScrollState, rememberOpen, renderSignature, signElement, syncActivityScrollers, toggleDetailsInPlace, whoDisc } from "./dom.js";
import { activitySummary, agentStatusLabel, clock, isActivity, isFailure, messageTime, plural, shortDuration, stepPresentation } from "./format.js";
import { agentName, agentStatus, state, type AgentStatusView } from "./state.js";
import { post } from "./vscode-api.js";

let joinVisible = false;
let conversationRenderVersion = 0;
const expandedActivities = new Set<string>();
const collapsedActivities = new Set<string>();
const expandedSteps = new Set<string>();
const collapsedSteps = new Set<string>();
const seenActivitySteps = new Set<string>();
const seenTimelineItems = new Set<string>();
export const resetConversationSeen = () => { seenTimelineItems.clear(); seenActivitySteps.clear(); };
export function resetActivityToggles() {
  expandedActivities.clear();
  collapsedActivities.clear();
  expandedSteps.clear();
  collapsedSteps.clear();
}
export const setJoinVisible = (visible: boolean) => { joinVisible = visible; };
// Opening or folding a step or an activity by hand sticks across re-renders; the step scrollers follow after.
function rememberToggles(details: HTMLDetailsElement, summary: HTMLElement, expanded: Set<string>, collapsed: Set<string>, key: string) {
  const remember = (open: boolean) => rememberOpen(expanded, collapsed, key, open);
  summary.addEventListener('click', event => { remember(toggleDetailsInPlace(event, details, summary)); requestAnimationFrame(syncActivityScrollers); });
  // Setting open on a running activity also queues a toggle event. Only a
  // deliberate change should keep that activity expanded after the turn.
  let previous = details.open;
  details.addEventListener('toggle', () => {
    if (previous !== details.open) remember(details.open);
    previous = details.open;
  });
}
const liveTime = (className: string, since: number) => {
  const elapsed = Date.now() - since;
  const time = node('span', className + ' num', elapsed >= 1000 ? clock(elapsed) : '');
  time.dataset.since = String(since);
  return time;
};
// A step reads as a quiet verb and a bright target ("Ran" then "npm test"); the text is unchanged for screen readers.
// A shell command's target is set in the editor font, since it is literally code.
function labelNode(className: string, label: string, code = false, note = '') {
  const element = node('span', className);
  const space = label.indexOf(' ');
  if (space < 1) element.textContent = label;
  else element.append(node('span', 'label-verb', label.slice(0, space)), ' ', node('span', 'label-target' + (code ? ' code' : ''), label.slice(space + 1)));
  // A note such as " · failed (exit 1)" is prose, never part of the command.
  if (note) element.append(node('span', 'label-note', note));
  return element;
}
function renderStep(item: WebviewTimelineItem, standalone = false) {
  const stepFailed = isFailure(item);
  const stepRunning = item.status === 'running';
  const entering = !seenActivitySteps.has(item.id);
  seenActivitySteps.add(item.id);
  const step = node('details', 'step' + (standalone ? ' activity' : '') + (stepFailed ? ' failed' : '') + (stepRunning ? ' running' : '') + (entering ? ' entering' : ''));
  // A lone running command opens once it has output to watch; an empty "Waiting for output…" box is only noise.
  if (((stepFailed || (standalone && stepRunning && item.text)) && !collapsedSteps.has(item.id)) || expandedSteps.has(item.id)) step.setAttribute('open', '');
  const presentation = stepPresentation(item, stepRunning);
  const note = !stepFailed ? '' : item.status === 'interrupted' ? ' · interrupted' : ' · failed' + (item.status?.startsWith('exit') ? ' (' + item.status + ')' : '');
  const label = presentation.label + note;
  const summary = node('summary');
  summary.title = presentation.detail || label;
  let time;
  if (stepRunning) {
    const since = Date.parse(item.timestamp);
    time = Number.isFinite(since) ? liveTime('step-time', since) : node('span', 'step-time');
  } else time = node('span', 'step-time num', item.durationMs !== undefined && item.durationMs >= 1000 ? shortDuration(item.durationMs) : '');
  const mark = stepRunning ? 'spinner' : stepFailed ? 'alert' : standalone ? 'check' : presentation.glyph;
  summary.append(glyph(mark), labelNode(standalone ? 'step-label activity-label' : 'step-label', presentation.label, presentation.category === 'command', note), time, chevron());
  rememberToggles(step, summary, expandedSteps, collapsedSteps, item.id);
  if (item.kind === 'reasoning') step.append(summary, markdownNode('step-markdown markdown', item.markdownHtml || '<p>No reasoning summary.</p>'));
  else {
    // Only real shell commands get a prompt line; tool steps show their target instead.
    const shell = !item.id.startsWith('tool:') || item.title === 'Shell command';
    const command = shell ? (item.id.startsWith('tool:') ? (presentation.detail || '') : (item.command || '')) : '';
    const header = command ? '$ ' + command + '\n' : '';
    const body = item.text || (stepRunning ? 'Waiting for output…' : (shell ? 'No output.' : (presentation.detail || 'Done.')));
    step.append(summary, node('pre', 'step-output', header + body));
  }
  return step;
}
function renderActivity(items: WebviewTimelineItem[], running: boolean, activityId: string, latestChanges: string | undefined) {
  const failed = items.some(isFailure);
  const times = items.map(item => Date.parse(item.startedAt || item.timestamp)).filter(Number.isFinite);
  const startedAt = times.length ? Math.min(...times) : NaN;
  const finishedTimes = items.map(item => Date.parse(item.finishedAt || '')).filter(Number.isFinite);
  const finishedAt = finishedTimes.length ? Math.max(...finishedTimes) : NaN;
  const diff = [...items].reverse().find(item => item.kind === 'diff');
  const steps = items.filter(item => item.kind !== 'diff');
  const current = running ? [...steps].reverse().find(item => item.status === 'running') : undefined;
  const fragment: HTMLElement[] = [];
  // Thinking on its own reads like Claude Code's extension: a dotted "Thought for 2s" line that opens to the thought.
  if (steps.length && steps.every(item => item.kind === 'reasoning')) for (const item of steps) fragment.push(renderThought(item));
  else if (steps.length === 1) fragment.push(renderStep(steps[0]!, true));
  else if (steps.length) {
    const details = node('details', 'activity' + (running ? ' running' : '') + (failed ? ' failed' : ''));
    if ((running && !collapsedActivities.has(activityId)) || (!running && expandedActivities.has(activityId))) details.setAttribute('open', '');
    let label;
    let timeNode;
    if (running) {
      label = current ? stepPresentation(current, true).label : 'Working';
      timeNode = Number.isFinite(startedAt) ? liveTime('activity-time', startedAt) : node('span');
    } else {
      label = activitySummary(items, diff);
      if (failed) label += ' · ' + plural(items.filter(isFailure).length, 'step', 'steps') + ' failed';
      // A step that took under a second says nothing worth reading; longer ones show their time.
      timeNode = node('span', 'activity-time num', Number.isFinite(startedAt) && Number.isFinite(finishedAt) && finishedAt - startedAt >= 1000 ? clock(finishedAt - startedAt) : '');
    }
    const summary = node('summary');
    summary.append(glyph(running ? 'spinner' : (failed ? 'alert' : 'check')));
    if (running) {
      // Open, the running step below carries the live label; collapsed, the summary does.
      summary.append(node('span', 'activity-label when-open', 'Working · ' + plural(steps.length, 'step', 'steps')), labelNode('activity-label when-closed', label));
    } else summary.append(labelNode('activity-label', label));
    summary.append(timeNode, chevron());
    summary.setAttribute('aria-label', label + ', ' + plural(steps.length, 'step', 'steps'));
    rememberToggles(details, summary, expandedActivities, collapsedActivities, activityId);
    const list = node('div', 'steps');
    list.dataset.activityId = activityId;
    list.dataset.running = String(running);
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'Agent steps');
    for (const item of steps) list.append(renderStep(item));
    details.append(summary, list);
    fragment.push(details);
  }
  // The turn's file changes are a row of their own, so they don't read as the output of the step above them.
  const changes = diff && hasChanges(diff) ? renderChanges(diff, diff.id === latestChanges)
    : diff && diff.text && diff.text !== 'No tracked workspace changes.' ? renderPlainDiff(diff) : undefined;
  return { rows: fragment, changes };
}
function renderThought(item: WebviewTimelineItem) {
  const running = item.status === 'running';
  const label = running ? (item.headline ? item.headline + '…' : 'Thinking…') : 'Thought for ' + clock(item.durationMs || 0);
  const text = (item.text || '').trim();
  const dot = node('span', 'dot');
  // Some models keep their thinking private; then there's nothing to open.
  if (!text) {
    const row = node('div', 'thought' + (running ? ' running' : ''));
    row.append(dot, node('span', 'thought-label', label));
    return row;
  }
  const details = node('details', 'thought' + (running ? ' running' : ''));
  if (expandedSteps.has(item.id)) details.setAttribute('open', '');
  const summary = node('summary');
  summary.append(dot, node('span', 'thought-label', label), chevron());
  summary.addEventListener('click', event => {
    if (toggleDetailsInPlace(event, details, summary)) expandedSteps.add(item.id); else expandedSteps.delete(item.id);
  });
  details.append(summary, markdownNode('thought-body markdown', item.markdownHtml));
  return details;
}
function renderItem(item: WebviewTimelineItem, latestChanges: string | undefined, continued: boolean) {
  // In a room, "is that mine?" and "who hosts?" are what people scan prompts for.
  const authorId = item.authorId;
  const author = authorId && item.kind === 'user' ? state.participants.find(person => person.ids.includes(authorId)) : undefined;
  const role = author?.self ? 'You' : author?.host ? 'Host' : '';
  const wrap = node('article', 'item ' + item.kind + (item.kind === 'system' && item.status === 'warning' ? ' warning' : ''));
  wrap.dataset.timelineKey = item.id;
  const busy = Boolean(state.activeTurnIds?.length);
  const forgotten = Boolean(item.turnId && state.forgottenTurnIds?.includes(item.turnId));
  // A rewind to a prompt goes back to before its turn: offered once the turn is over, while nothing runs.
  const rewindable = item.kind === 'user' && Boolean(item.turnId) && item.status !== 'steered' && !forgotten && state.canRewindConversation
    && state.connection === 'connected' && !busy;
  signElement(wrap, [item, continued, role, state.agentConfig?.displayName, item.id === latestChanges, state.canApprove, forgotten, rewindable,
    item.kind === 'diff' ? [state.connection, busy, state.undoableTurnId, state.undoneTurnIds, state.acceptedFiles] : item.kind === 'approval' ? state.canRequestPlanChanges : null]);
  if (forgotten) wrap.classList.add('forgotten');
  enterOnce(wrap, seenTimelineItems, item.id);
  if (item.kind === 'input') { wrap.append(renderInput(item)); return wrap; }
  if (item.kind === 'approval') { wrap.append(renderApproval(item, expandedSteps.has(item.id))); return wrap; }
  if (item.kind === 'user' || item.kind === 'assistant') {
    const human = item.kind === 'user';
    const name = item.title || (human ? 'You' : agentName());
    const body = markdownNode(human ? 'bubble markdown' : 'markdown', item.markdownHtml);
    // The agent's reply reads straight on from the prompt box above it, as in Claude Code: no avatar or name row.
    // Screen readers still hear who is speaking.
    if (!human) {
      body.title = messageTime(item.timestamp).full;
      if (continued) wrap.classList.add('continued');
      wrap.append(node('span', 'sr-only', name), body);
      return wrap;
    }
    const byline = node('div', 'byline');
    byline.append(whoDisc(item.authorName ?? name), node('strong', '', name));
    if (item.status === 'steered') {
      const steer = node('span', 'steered', 'Steered ' + agentName());
      steer.prepend(icon('steer'));
      byline.append(steer);
    } else if (role) byline.append(node('span', 'role', role));
    const formatted = messageTime(item.timestamp);
    const time = node('time', '', formatted.short);
    time.dateTime = item.timestamp; time.title = formatted.full;
    byline.append(time);
    if (forgotten) byline.append(node('span', 'forgotten-label', 'Forgotten'));
    else if (rewindable) {
      const promptId = item.id.replace(/^prompt:/, '');
      byline.append(actionButton('rewind-prompt', 'undo', 'Rewind to before this prompt', 'Rewind the conversation and files to before this prompt, then edit it', () => post('rewindToPrompt', { promptId })));
    }
    if (forgotten) wrap.title = agentName() + ' no longer remembers this turn: it was rewound';
    wrap.append(byline, body);
    // Only the host and the agent see an attached image; everyone else learns that there was one.
    if (item.images) {
      const attached = node('div', 'prompt-attachments', item.images === 1 ? '1 image' : item.images + ' images');
      attached.prepend(icon('image'));
      wrap.append(attached);
    }
    return wrap;
  }
  if (item.kind === 'diff') {
    wrap.append(hasChanges(item) ? renderChanges(item, item.id === latestChanges) : renderPlainDiff(item));
    return wrap;
  }
  if (item.kind === 'error') {
    const text = node('div', 'error-text', (item.title ? item.title + ': ' : '') + item.text);
    wrap.setAttribute('role', 'alert');
    wrap.append(icon('alert'), text);
    return wrap;
  }
  const notice = node('span', '', (item.title ? item.title + ': ' : '') + item.text);
  // A plain notice is cut to one line; the full text stays on hover.
  notice.title = notice.textContent ?? '';
  wrap.append(notice);
  return wrap;
}
function renderEmpty() {
  const empty = node('section', 'empty');
  empty.dataset.timelineKey = 'empty';
  signElement(empty, ['empty', joinVisible]);
  const logo = node('img');
  logo.src = document.body.dataset.logo ?? '';
  logo.alt = '';
  empty.append(logo, node('h2', '', 'Share a coding agent with your team'));
  const hostHint = node('p', '', 'Run Codex or Claude in this workspace.');
  const joinHint = node('p', '', 'Join without an agent or a local clone.');
  const actions = node('div', 'actions');
  const host = node('button', '', 'Host a room'); host.addEventListener('click', () => post('host'));
  const join = node('button', 'secondary', 'Join a room');
  join.setAttribute('aria-expanded', String(joinVisible));
  join.addEventListener('click', () => { joinVisible = !joinVisible; renderConversation(); if (joinVisible) requestAnimationFrame(() => elements.conversation.querySelector<HTMLInputElement>('.join-form input')?.focus()); });
  host.prepend(icon('brackets'));
  join.prepend(icon('link'));
  actions.append(host, hostHint, join, joinHint);
  empty.append(actions);
  const form = node('div', 'join-form' + (joinVisible ? ' visible' : ''));
  const input = node('input');
  input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false;
  input.placeholder = 'Paste the invite message or token'; input.setAttribute('aria-label', 'Invite message or token');
  // A one-line field would drop a pasted message's line breaks and run its lines together; spaces keep the token apart.
  input.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text/plain');
    if (!text || !/[\r\n]/.test(text)) return;
    event.preventDefault();
    input.setRangeText(text.replace(/\s+/g, ' ').trim(), input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, 'end');
    submit.disabled = !input.value.trim();
  });
  input.addEventListener('input', () => { submit.disabled = !input.value.trim(); });
  const submit = node('button', '', 'Join');
  submit.disabled = true;
  submit.addEventListener('click', () => post('join', { token: input.value }));
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) submit.click(); });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    joinVisible = false;
    renderConversation();
    elements.conversation.querySelector<HTMLButtonElement>('.actions .secondary')?.focus();
  });
  form.append(input, submit); empty.append(form);
  return empty;
}
// Only show the next step until a real conversation begins.
function roomGuide() {
  const host = state.mode === 'host';
  const alone = state.participants.length <= 1;
  const guide = node('section', 'room-guide');
  guide.dataset.timelineKey = 'guide';
  signElement(guide, [host, alone, state.canManageQueue, agentName()]);
  const title = host && alone ? 'Invite a teammate' : 'Your shared session';
  // Invite lives in the header. Where a narrow sidebar folds that to an icon, chat.css shows this labelled one instead.
  const hint = host && alone ? 'They can steer ' + agentName() + ' with you, or watch from a browser.'
    : state.canManageQueue ? 'Send the first prompt. Everyone here can follow ' + agentName() + ' as it works.'
    : 'You can follow the conversation and inspect files as they change.';
  guide.append(icon('people'), node('h2', '', title), node('p', '', hint));
  if (host && alone) {
    const invite = node('button', 'guide-invite', 'Invite');
    invite.addEventListener('click', () => post('copyInvite'));
    guide.append(invite);
  }
  return guide;
}
// After a room stops or fails: the way back to Host and Join, where the conversation ends.
function roomEnd() {
  const end = node('div', 'room-end');
  end.dataset.timelineKey = 'end';
  signElement(end, []);
  const back = node('button', 'secondary', 'Back to start');
  back.addEventListener('click', () => elements.back.click());
  end.append(back);
  return end;
}
// The status row pinned above the composer, as in Claude Code: whose turn is running ("Working on Ada’s prompt…"),
// or the agent's status (a retry, a usage limit) with a live countdown. Times live in the timeline rows, not here.
type StatusRow = { label: string; status: AgentStatusView | undefined };
let statusSignature: string | undefined;
function renderStatus(row: StatusRow | undefined) {
  const bar = elements.status;
  const signature = renderSignature([row]);
  if (signature === statusSignature) return;
  statusSignature = signature;
  if (!row) { bar.hidden = true; bar.replaceChildren(); return; }
  const { label, status } = row;
  bar.hidden = false;
  bar.className = 'agent-status' + (status?.tone === 'warning' ? ' warning' : '');
  const spark = node('span', 'agent-status-spark');
  spark.setAttribute('aria-hidden', 'true');
  const text = node('span', 'agent-status-label', status ? agentStatusLabel(status) : label);
  if (status?.until !== undefined) Object.assign(text.dataset, { until: String(status.until), statusKind: status.kind, statusText: status.text });
  bar.replaceChildren(spark, text);
}
// A conversation segment: one timeline item, or a run of consecutive agent work.
type Segment = { item: WebviewTimelineItem; activity?: undefined } | { item?: undefined; activity: [WebviewTimelineItem, ...WebviewTimelineItem[]] };
export function renderConversation() {
  const box = elements.conversation;
  rememberActivityScrollState(box);
  const renderVersion = ++conversationRenderVersion;
  const previousScrollTop = box.scrollTop;
  const following = follower.hold();
  const children = () => [...box.children] as HTMLElement[];
  const previousRects = new Map(children().filter(child => child.dataset.timelineKey).map(child => [child.dataset.timelineKey, child.getBoundingClientRect()]));
  const anchor = children().find(child => child.offsetTop + child.offsetHeight > previousScrollTop);
  const anchorKey = anchor?.dataset.timelineKey;
  const anchorOffset = anchor ? anchor.offsetTop - previousScrollTop : 0;
  const desiredChildren: HTMLElement[] = [];
  let statusRow: StatusRow | undefined;
  if (state.connection === 'idle' && state.timeline.length <= 1) desiredChildren.push(renderEmpty());
  else {
    const timeline = state.timeline;
    const latestChanges = [...timeline].reverse().find(item => item.kind === 'diff' && hasChanges(item))?.id;
    // Group consecutive agent work. Groups are keyed by their first item so a turn
    // split by an approval still yields unique keys.
    const groups: Segment[] = [];
    for (const item of timeline) {
      // The header already identifies the room. Keep the receipt in the model for the closed-room history.
      if (item.kind === 'system' && item.status === 'connected' && state.mode) continue;
      const run = groups[groups.length - 1]?.activity;
      if (isActivity(item) && run && (!run[0].turnId || !item.turnId || item.turnId === run[0].turnId)) run.push(item);
      else groups.push(isActivity(item) ? { activity: [item] } : { item });
    }
    const active = new Set(state.activeTurnIds || []);
    const lastGroupIndex = groups.length - 1;
    // A tool or permission receipt can split one reply; a reply that carries on the same turn is marked continued.
    let lastReply: WebviewTimelineItem | undefined;
    groups.forEach((group, index) => {
      if (group.item) {
        const item = group.item;
        const continued = item.kind === 'assistant' && !!item.turnId && item.turnId === lastReply?.turnId && item.title === lastReply.title;
        desiredChildren.push(renderItem(item, latestChanges, continued));
        if (item.kind === 'assistant') lastReply = item;
        else if (item.kind !== 'approval') lastReply = undefined;
        return;
      }
      const activity = group.activity;
      const turnId = activity.find(item => item.turnId)?.turnId;
      if (turnId && turnId !== lastReply?.turnId) lastReply = undefined;
      const running = activity.some(item => item.status === 'running') || Boolean(turnId && active.has(turnId) && index === lastGroupIndex);
      const activityId = 'activity:' + activity[0].id;
      const { rows, changes } = renderActivity(activity, running, activityId, latestChanges);
      if (rows.length) {
        const wrap = node('article', 'item activity' + (activity.every(item => item.kind === 'reasoning') ? ' thought-item' : ''));
        wrap.dataset.timelineKey = activityId;
        // The whole run, diff included: the summary counts edited files from it.
        signElement(wrap, [activity, running]);
        enterOnce(wrap, seenTimelineItems, activityId);
        wrap.append(...rows);
        desiredChildren.push(wrap);
      }
      if (changes) {
        const changesKey = activityId + ':changes';
        const wrap = node('article', 'item diff');
        wrap.dataset.timelineKey = changesKey;
        signElement(wrap, [activity.filter(item => item.kind === 'diff'), latestChanges, state.canApprove, state.connection, active.size > 0, state.undoableTurnId, state.undoneTurnIds, state.acceptedFiles]);
        enterOnce(wrap, seenTimelineItems, changesKey);
        wrap.append(changes);
        desiredChildren.push(wrap);
      }
    });
    if (state.connection === 'connected' && !active.size && !state.queue.length &&
        timeline.every(item => item.kind === 'system' && (!item.status || item.status === 'connected'))) desiredChildren.push(roomGuide());
    if (state.canReturnToStart) desiredChildren.push(roomEnd());
    // A pending decision has its own focus ring and pill, so the status row steps aside until it is settled.
    const pendingDecision = timeline.some(item => (item.kind === 'approval' || item.kind === 'input') && item.status === 'pending');
    if (state.connection === 'connected' && active.size && !pendingDecision) {
      const lastTimeline = timeline[timeline.length - 1];
      const streaming = lastTimeline?.kind === 'assistant' && lastTimeline.status !== 'completed';
      // The timeline already names the step that is running; this row speaks for the whole turn.
      const label = streaming ? 'Writing' : state.activePrompt?.name ? 'Working on ' + (state.activePrompt.author ?? state.activePrompt.name) + '’s prompt' : 'Working';
      statusRow = { label: label.endsWith('…') ? label : label + '…', status: agentStatus() };
    }
  }
  renderStatus(statusRow);
  const structureChanged = reconcileConversationChildren(box, desiredChildren);
  // Don't rebuild pending question forms on a transport change. Retain answers
  // and let the user finish reviewing the request while sending is unavailable.
  for (const bar of box.querySelectorAll<HTMLElement>('[data-decision="pending"] :is(.decision-actions, .decision-own > button)')) {
    bar.inert = state.connection === 'reconnecting';
  }
  syncActivityScrollers();
  const restoreScroll = () => {
    if (renderVersion !== conversationRenderVersion || following) return;
    const restoredAnchor = anchorKey ? children().find(child => child.dataset.timelineKey === anchorKey) : undefined;
    box.scrollTop = restoredAnchor ? restoredAnchor.offsetTop - anchorOffset : previousScrollTop;
  };
  restoreScroll();
  requestAnimationFrame(() => {
    if (renderVersion !== conversationRenderVersion) return;
    // Not put off by a stream that draws again and again under someone who is reading.
    if (restTimer === undefined) noteViewAtRest();
    if (following) {
      // Someone who scrolled up since the content changed stays where they went.
      if (follower.held()) follower.scroll(structureChanged);
      updatePendingPill();
      return;
    }
    restoreScroll();
    updatePendingPill();
    if (reducedMotion.matches || !structureChanged) return;
    for (const child of children()) {
      const previousRect = previousRects.get(child.dataset.timelineKey);
      if (!previousRect || child.classList.contains('entering')) continue;
      const deltaY = previousRect.top - child.getBoundingClientRect().top;
      if (Math.abs(deltaY) < 1 || Math.abs(deltaY) > box.clientHeight) continue;
      child.animate([{ transform: 'translateY(' + deltaY + 'px)' }, { transform: 'translateY(0)' }], { duration: 180, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    }
  });
}
let restTimer: ReturnType<typeof setTimeout> | undefined;
/** Tells the pending cards what is on screen once nothing has scrolled for a moment. */
function noteViewAtRest() {
  clearTimeout(restTimer);
  restTimer = setTimeout(() => { restTimer = undefined; if (!follower.held()) noteDecisionsInView(); }, 120);
}
export function installConversationListeners() {
  follower.installListeners();
  elements.pending.addEventListener('click', () => {
    const target = elements.conversation.querySelector<HTMLElement>('[data-decision="pending"]');
    if (!target) return;
    const actions = target.querySelector<HTMLElement>('.decision-actions');
    const tall = target.offsetHeight > elements.conversation.clientHeight;
    // A tall card is read from its first line; from there the pill leads on to its choices.
    const fromStart = tall && cardUnread(target) === 'above';
    const destination = actions && tall && !fromStart ? actions : target;
    follower.release();
    destination.scrollIntoView({ block: fromStart ? 'start' : 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash');
    destination.querySelector<HTMLElement>('button, input, textarea')?.focus({ preventScroll: true });
  });
  document.addEventListener('keydown', answerByKey);
  // A wrapped composer or a newly expanded queue also changes the visible area.
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updatePendingPill).observe(elements.conversation);
  elements.conversation.addEventListener('scroll', () => { updatePendingPill(); noteViewAtRest(); }, { passive: true });
  // The extension decides what a chat link may open. Stop the click here, in the capture phase,
  // so VS Code's own webview link handler (which ignores preventDefault) never opens it as well.
  elements.conversation.addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('.markdown a[href]') : null;
    if (!link) return;
    const href = link.getAttribute('href');
    if (!href || href.startsWith('#')) return;
    event.preventDefault();
    event.stopPropagation();
    post('openLink', { href });
  }, true);
}
