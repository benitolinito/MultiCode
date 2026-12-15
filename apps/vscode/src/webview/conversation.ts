// The conversation: messages, grouped agent activity, decisions and changes, reconciled in place by key.
import type { WebviewTimelineItem } from "../webview-protocol.js";
import { renderChanges, renderPlainDiff } from "./changes.js";
import { renderApproval, renderInput, updatePendingPill } from "./decisions.js";
import { chevron, elements, enterOnce, glyph, icon, markdownNode, node, reconcileConversationChildren, reducedMotion, rememberActivityScrollState, rememberOpen, setColorScope, signElement, smoothScrollToBottom, syncActivityScrollers, toggleDetailsInPlace, whoDisc } from "./dom.js";
import { activitySummary, agentStatusLabel, clock, isActivity, isFailure, messageTime, plural, shortDuration, stepPresentation } from "./format.js";
import { resetPeopleSignature } from "./people.js";
import { resetQueueSignature } from "./queue.js";
import { agentStatus, state, type AgentStatusView } from "./state.js";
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
export const setJoinVisible = (visible: boolean) => { joinVisible = visible; };
// Opening or folding a step or an activity by hand sticks across re-renders; the step scrollers follow after.
function rememberToggles(details: HTMLDetailsElement, summary: HTMLElement, expanded: Set<string>, collapsed: Set<string>, key: string) {
  const remember = (open: boolean) => rememberOpen(expanded, collapsed, key, open);
  summary.addEventListener('click', event => { remember(toggleDetailsInPlace(event, details, summary)); requestAnimationFrame(syncActivityScrollers); });
  details.addEventListener('toggle', () => remember(details.open));
}
const liveTime = (className: string, since: number) => {
  const time = node('span', className + ' num', clock(Date.now() - since));
  time.dataset.since = String(since);
  return time;
};
function renderStep(item: WebviewTimelineItem) {
  const stepFailed = isFailure(item);
  const stepRunning = item.status === 'running';
  const entering = !seenActivitySteps.has(item.id);
  seenActivitySteps.add(item.id);
  const step = node('details', 'step' + (stepFailed ? ' failed' : '') + (stepRunning ? ' running' : '') + (entering ? ' entering' : ''));
  if ((stepFailed && !collapsedSteps.has(item.id)) || expandedSteps.has(item.id)) step.setAttribute('open', '');
  const presentation = stepPresentation(item, stepRunning);
  let label = presentation.label;
  if (stepFailed) label += item.status === 'interrupted' ? ' · interrupted' : ' · failed' + (item.status?.startsWith('exit') ? ' (' + item.status + ')' : '');
  const summary = node('summary');
  summary.title = presentation.detail || label;
  let time;
  if (stepRunning) {
    const since = Date.parse(item.timestamp);
    time = Number.isFinite(since) ? liveTime('step-time', since) : node('span', 'step-time');
  } else time = node('span', 'step-time num', item.durationMs !== undefined ? shortDuration(item.durationMs) : '');
  summary.append(glyph(stepRunning ? 'spinner' : (stepFailed ? 'alert' : presentation.glyph)), node('span', 'step-label', label), time, chevron());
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
      timeNode = node('span', 'activity-time num', Number.isFinite(startedAt) && Number.isFinite(finishedAt) ? clock(finishedAt - startedAt) : '');
    }
    const summary = node('summary');
    summary.append(glyph(running ? 'spinner' : (failed ? 'alert' : 'check')));
    if (running) {
      // Open, the running step below carries the live label; collapsed, the summary does.
      summary.append(node('span', 'activity-label when-open', 'Working · ' + plural(steps.length, 'step', 'steps')), node('span', 'activity-label when-closed', label));
    } else summary.append(node('span', 'activity-label', label));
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
  if (diff?.changes?.files?.length) fragment.push(renderChanges(diff, diff.id === latestChanges));
  else if (diff && diff.text && diff.text !== 'No tracked workspace changes.') fragment.push(renderPlainDiff(diff));
  return fragment;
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
function renderItem(item: WebviewTimelineItem, latestChanges: string | undefined) {
  const wrap = node('article', 'item ' + item.kind + (item.kind === 'system' && item.status === 'warning' ? ' warning' : ''));
  wrap.dataset.timelineKey = item.id;
  signElement(wrap, [item, state.agentConfig?.displayName, item.id === latestChanges, state.canApprove, state.connection, state.undoableTurnId, state.undoneTurnIds, state.acceptedFiles]);
  enterOnce(wrap, seenTimelineItems, item.id);
  if (item.kind === 'input') { wrap.append(renderInput(item)); return wrap; }
  if (item.kind === 'approval') { wrap.append(renderApproval(item, expandedSteps.has(item.id))); return wrap; }
  if (item.kind === 'user') {
    const name = item.title || 'You';
    const byline = node('div', 'byline');
    const formatted = messageTime(item.timestamp);
    const time = node('time', '', formatted.short);
    time.dateTime = item.timestamp; time.title = formatted.full;
    byline.append(whoDisc(name), node('strong', '', name), time);
    wrap.append(byline, markdownNode('bubble markdown', item.markdownHtml));
    return wrap;
  }
  if (item.kind === 'assistant') {
    const body = markdownNode('markdown', item.markdownHtml);
    body.title = messageTime(item.timestamp).full;
    wrap.append(body);
    return wrap;
  }
  if (item.kind === 'diff') {
    wrap.append(item.changes?.files?.length ? renderChanges(item, item.id === latestChanges) : renderPlainDiff(item));
    return wrap;
  }
  if (item.kind === 'error') {
    const text = node('div', 'error-text', (item.title ? item.title + ': ' : '') + item.text);
    wrap.setAttribute('role', 'alert');
    wrap.append(icon('alert'), text);
    return wrap;
  }
  wrap.append(node('span', '', (item.title ? item.title + ': ' : '') + item.text));
  return wrap;
}
function renderEmpty() {
  const empty = node('section', 'empty');
  empty.dataset.timelineKey = 'empty';
  signElement(empty, ['empty', joinVisible]);
  const logo = node('img');
  logo.src = document.body.dataset.logo ?? '';
  logo.alt = '';
  empty.append(logo, node('h2', '', 'Share a coding agent with your team'), node('p', '', 'Host a Codex or Claude room from this workspace, or join a teammate’s room with their invite.'));
  const actions = node('div', 'actions');
  const host = node('button', '', 'Host a room'); host.addEventListener('click', () => post('host'));
  const join = node('button', 'secondary', 'Join a room');
  join.setAttribute('aria-expanded', String(joinVisible));
  join.addEventListener('click', () => { joinVisible = !joinVisible; renderConversation(); if (joinVisible) requestAnimationFrame(() => elements.conversation.querySelector<HTMLInputElement>('.join-form input')?.focus()); });
  actions.append(host, join); empty.append(actions);
  const form = node('div', 'join-form' + (joinVisible ? ' visible' : ''));
  const input = node('input'); input.placeholder = 'Paste the invite message or token'; input.setAttribute('aria-label', 'Invite message or token'); input.spellcheck = false;
  // A one-line field would drop a pasted message's line breaks and run its lines together; spaces keep the token apart.
  input.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text/plain');
    if (!text || !/[\r\n]/.test(text)) return;
    event.preventDefault();
    input.setRangeText(text.replace(/\s+/g, ' ').trim(), input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, 'end');
  });
  const submit = node('button', '', 'Join'); submit.addEventListener('click', () => post('join', { token: input.value }));
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) submit.click(); });
  form.append(input, submit); empty.append(form);
  return empty;
}
// The working line: "Working", or the agent's status (a retry, a usage limit) with a live countdown.
function renderWorking(since: number, label: string, status: AgentStatusView | undefined) {
  const wrap = node('article', 'item activity');
  wrap.dataset.timelineKey = 'working';
  signElement(wrap, ['working', since, label, status]);
  const details = node('details', 'activity running' + (status?.tone === 'warning' ? ' warning' : ''));
  const summary = node('summary');
  summary.tabIndex = -1;
  const text = node('span', 'activity-label', status ? agentStatusLabel(status) : label);
  if (status?.until !== undefined) Object.assign(text.dataset, { until: String(status.until), statusKind: status.kind, statusText: status.text });
  summary.append(glyph('spinner'), text, Number.isFinite(since) ? liveTime('activity-time', since) : node('span'));
  summary.addEventListener('click', event => event.preventDefault());
  details.append(summary);
  wrap.append(details);
  return wrap;
}
// A conversation segment: one timeline item, or a run of consecutive agent work.
type Segment = { item: WebviewTimelineItem; activity?: undefined } | { item?: undefined; activity: [WebviewTimelineItem, ...WebviewTimelineItem[]] };
export function renderConversation() {
  const box = elements.conversation;
  rememberActivityScrollState(box);
  if (setColorScope(state.roomId || state.roomLabel || state.connection)) { resetPeopleSignature(); resetQueueSignature(); }
  const renderVersion = ++conversationRenderVersion;
  const previousScrollTop = box.scrollTop;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const children = () => [...box.children] as HTMLElement[];
  const previousRects = new Map(children().filter(child => child.dataset.timelineKey).map(child => [child.dataset.timelineKey, child.getBoundingClientRect()]));
  const anchor = children().find(child => child.offsetTop + child.offsetHeight > previousScrollTop);
  const anchorKey = anchor?.dataset.timelineKey;
  const anchorOffset = anchor ? anchor.offsetTop - previousScrollTop : 0;
  const desiredChildren: HTMLElement[] = [];
  if (state.connection === 'idle' && state.timeline.length <= 1) desiredChildren.push(renderEmpty());
  else {
    const timeline = state.timeline;
    const latestChanges = [...timeline].reverse().find(item => item.kind === 'diff' && item.changes?.files?.length)?.id;
    // Group consecutive agent work. Groups are keyed by their first item so a turn
    // split by an approval still yields unique keys.
    const groups: Segment[] = [];
    for (const item of timeline) {
      const run = groups[groups.length - 1]?.activity;
      if (isActivity(item) && run && (!run[0].turnId || !item.turnId || item.turnId === run[0].turnId)) run.push(item);
      else groups.push(isActivity(item) ? { activity: [item] } : { item });
    }
    const active = new Set(state.activeTurnIds || []);
    const lastGroupIndex = groups.length - 1;
    groups.forEach((group, index) => {
      if (group.item) { desiredChildren.push(renderItem(group.item, latestChanges)); return; }
      const activity = group.activity;
      const turnId = activity.find(item => item.turnId)?.turnId;
      const running = activity.some(item => item.status === 'running') || Boolean(turnId && active.has(turnId) && index === lastGroupIndex);
      const activityId = 'activity:' + activity[0].id;
      const wrap = node('article', 'item activity' + (activity.every(item => item.kind === 'reasoning') ? ' thought-item' : ''));
      wrap.dataset.timelineKey = activityId;
      signElement(wrap, [activity, running, activity.some(item => item.id === latestChanges) ? latestChanges : '', activity.some(item => item.kind === 'diff') ? [state.canApprove, state.connection, state.undoableTurnId, state.undoneTurnIds, state.acceptedFiles] : '']);
      enterOnce(wrap, seenTimelineItems, activityId);
      wrap.append(...renderActivity(activity, running, activityId, latestChanges));
      desiredChildren.push(wrap);
    });
    const lastChild = desiredChildren[desiredChildren.length - 1];
    const pendingDecision = timeline.some(item => (item.kind === 'approval' || item.kind === 'input') && item.status === 'pending');
    const lastIsRunningActivity = lastChild?.querySelector?.(':scope > details.activity.running, :scope > .thought.running');
    const status = agentStatus();
    if (active.size && !pendingDecision && (!lastIsRunningActivity || status)) {
      const turnTimes = timeline.filter(item => item.turnId && active.has(item.turnId)).map(item => Date.parse(item.startedAt || item.timestamp)).filter(Number.isFinite);
      const lastTimeline = timeline[timeline.length - 1];
      const streaming = lastTimeline?.kind === 'assistant' && lastTimeline.status !== 'completed';
      desiredChildren.push(renderWorking(turnTimes.length ? Math.min(...turnTimes) : NaN, streaming ? 'Writing' : 'Working', status));
    }
  }
  const structureChanged = reconcileConversationChildren(box, desiredChildren);
  syncActivityScrollers();
  const restoreScroll = () => {
    if (renderVersion !== conversationRenderVersion || nearBottom) return;
    const restoredAnchor = anchorKey ? children().find(child => child.dataset.timelineKey === anchorKey) : undefined;
    box.scrollTop = restoredAnchor ? restoredAnchor.offsetTop - anchorOffset : previousScrollTop;
  };
  restoreScroll();
  requestAnimationFrame(() => {
    if (renderVersion !== conversationRenderVersion) return;
    if (nearBottom) {
      if (structureChanged) smoothScrollToBottom(box);
      else box.scrollTop = box.scrollHeight;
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
export function installConversationListeners() {
  elements.pending.addEventListener('click', () => {
    const target = elements.conversation.querySelector<HTMLElement>('[data-decision="pending"]');
    if (!target) return;
    target.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash');
    target.querySelector<HTMLElement>('button, input, textarea')?.focus({ preventScroll: true });
  });
  elements.conversation.addEventListener('scroll', () => updatePendingPill(), { passive: true });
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
