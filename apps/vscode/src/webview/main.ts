/**
 * The MultiCode chat webview. It runs in the webview, not in the extension: it renders the state the
 * extension posts (see `../webview-protocol.ts`) and posts the person's actions back. Bundled to
 * `dist/webview/chat.js` by esbuild. The other modules only define things; this entry owns the header, the
 * task checklist and the live region, registers every listener in a fixed order, then says it is ready.
 */
import type { HostToWebview } from "../webview-protocol.js";
import { installCommandMenuListeners } from "./command-menu.js";
import { installComposerListeners, refreshModelControls, renderComposer, renderModelControls } from "./composer.js";
import { installConversationListeners, renderConversation, resetActivityToggles, resetConversationSeen, setJoinVisible } from "./conversation.js";
import { chevron, elements, icon, node, renderSignature, setColorScope, warningColor } from "./dom.js";
import { agentStatusLabel, clock, plural, policyLines } from "./format.js";
import { closeFind, installFindListeners, openFind, refreshFind } from "./find.js";
import { insertMention, installMentionListeners, receiveFileResults } from "./mentions.js";
import { installPeopleListeners, renderPeople, resetPeopleSeen, resetPeopleSignature } from "./people.js";
import { closePopover, hidePanel, installPanelListeners, registerPopover, showPanel } from "./popovers.js";
import { fillPrompt, finishSubmit, resetPrompt } from "./prompt.js";
import { finishQueueUpdate, renderQueue, resetQueueSeen, resetQueueSignature } from "./queue.js";
import { agentName, replaceState, state } from "./state.js";
import { installUsageListeners } from "./usage.js";
import { post } from "./vscode-api.js";

let planSignature = '';
// The checklist starts open in a tall sidebar and folded in a short one, so the conversation keeps
// its room; once someone opens or folds it, that choice sticks.
let planChoice: boolean | undefined;
// Folded to one line until someone opens it: that line already says what the agent is doing now.
const planFolded = () => planChoice ?? true;
function renderHeader() {
  const labels = { idle: 'Not connected', reconnecting: 'Reconnecting', starting: 'Connecting', connected: 'Connected', stopping: 'Stopping', error: 'Connection problem' };
  elements.reconnecting.hidden = state.connection !== 'reconnecting';
  elements.dot.className = 'status ' + state.connection;
  elements.dot.setAttribute('aria-label', labels[state.connection] || state.connection);
  elements.dot.title = labels[state.connection] || state.connection;
  // A room that failed before it opened has no label: say so, rather than "Starting room…" over the error.
  const unopened = state.connection === 'error'
    ? (state.mode === 'host' ? 'Room didn’t start' : 'Couldn’t join')
    : (state.mode === 'host' ? 'Starting room…' : 'Joining room…');
  elements.room.textContent = state.connection === 'idle' ? 'MultiCode' : (state.roomLabel || unopened);
  elements.room.title = state.roomId ? 'Room ' + state.roomId : '';
  elements.agentName.textContent = state.connection !== 'idle' && state.agentConfig?.displayName ? state.agentConfig.displayName : '';
  // The policy's warnings stay in the header for as long as they hold; the People panel has the statement.
  const policy = state.connection !== 'idle' ? state.agentConfig?.policy : undefined;
  const warnings = policy?.warnings || [];
  if (warnings.length) {
    const notice = node('span', '', policy?.enforcement === 'partial' ? 'Sandbox partial' : 'Check policy');
    notice.prepend(icon('alert'));
    elements.agentName.append(notice);
  }
  elements.agentName.style.color = warnings.length ? warningColor : '';
  elements.agentName.title = policy ? [...warnings, ...policyLines(policy, agentName())].join('\n') : '';
  elements.back.hidden = !state.canReturnToStart;
  elements.copy.hidden = !(state.mode === 'host' && state.connection === 'connected');
  elements.find.hidden = state.connection === 'idle';
  elements.stop.hidden = !['starting', 'connected', 'reconnecting', 'stopping', 'error'].includes(state.connection);
  const stopLabel = state.mode === 'host' ? 'Stop room' : 'Leave room';
  if (elements.stopLabel.textContent !== stopLabel) elements.stopLabel.textContent = stopLabel;
  elements.stop.title = stopLabel; elements.stop.setAttribute('aria-label', stopLabel);
}
function renderPlan() {
  const plan = state.connection === 'connected' || state.connection === 'reconnecting' ? state.plan : undefined;
  const planCollapsed = planFolded();
  const signature = renderSignature([plan, planCollapsed]);
  if (signature === planSignature) return;
  planSignature = signature;
  const tray = elements.plan;
  if (!plan?.items?.length) { tray.className = 'plan-tray'; tray.replaceChildren(); return; }
  const done = plan.items.filter(item => item.status === 'completed').length;
  const current = plan.items.find(item => item.status === 'in_progress');
  tray.className = 'plan-tray visible' + (planCollapsed ? '' : ' open');
  const toggle = node('button', 'plan-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(!planCollapsed));
  toggle.append(chevron(), icon('plan'), node('strong', '', 'Tasks'), node('span', 'num', done + '/' + plan.items.length));
  // Folded, the line still says what the agent is doing now.
  if (planCollapsed) toggle.append(node('span', 'plan-current', current ? '· ' + (current.activeText || current.text) : ''));
  toggle.addEventListener('click', () => { planChoice = !planCollapsed; renderPlan(); });
  const list = node('ul', 'plan-list');
  list.setAttribute('aria-label', 'Tasks, ' + done + ' of ' + plan.items.length + ' done');
  if (plan.explanation) list.append(node('li', 'plan-explanation', plan.explanation));
  for (const item of plan.items) {
    const step = node('li', 'plan-step ' + item.status);
    const mark = node('span', 'plan-mark');
    if (item.status === 'completed') mark.append(icon('check'));
    const statusLabel = item.status === 'completed' ? 'Done: ' : item.status === 'in_progress' ? 'In progress: ' : 'To do: ';
    step.append(mark, node('span', 'sr-only', statusLabel), node('span', 'plan-text', item.status === 'in_progress' && item.activeText ? item.activeText : item.text));
    list.append(step);
  }
  tray.replaceChildren(toggle, list);
}
// One quiet live region instead of announcing every streamed re-render.
let announcedTurns = '';
let announcedDecisions = new Set<string>();
function announce() {
  const turns = (state.activeTurnIds || []).join(',');
  const messages: string[] = [];
  if (turns !== announcedTurns) {
    if (turns && !announcedTurns) messages.push(agentName() + ' started working');
    else if (!turns && announcedTurns) messages.push(agentName() + ' finished');
    announcedTurns = turns;
  }
  const pending = new Set(state.timeline.filter(item => (item.kind === 'approval' || item.kind === 'input') && item.status === 'pending').map(item => item.id));
  const fresh = [...pending].filter(id => !announcedDecisions.has(id));
  if (fresh.length) messages.push(plural(fresh.length, 'decision', 'decisions') + ' waiting' + (state.canApprove ? ' for you' : ''));
  announcedDecisions = pending;
  if (messages.length) elements.announcer.textContent = messages.join('. ');
}
function render() {
  // Assign the same colors to people, queued prompts and the conversation on the first frame.
  if (setColorScope(state.roomId || state.roomLabel || state.connection)) { resetPeopleSignature(); resetQueueSignature(); }
  renderHeader(); renderModelControls(); renderPeople(); renderPlan(); renderQueue(); renderComposer(); renderConversation();
  refreshFind();
  announce();
}
installPeopleListeners();
window.addEventListener('resize', () => { resetPeopleSignature(); renderPeople(); });
installMentionListeners();
installCommandMenuListeners();
installUsageListeners();
installComposerListeners();
elements.back.addEventListener('click', () => { setJoinVisible(false); post('back'); });
elements.copy.addEventListener('click', () => post('copyInvite'));
const closeRoomActions = () => hidePanel(elements.roomActions, elements.more);
registerPopover('room', closeRoomActions);
installPanelListeners(elements.roomActions, elements.more, () => {
  closePopover('people', 'usage', 'commands', 'mentions');
  showPanel(elements.roomActions, elements.more);
  // The first item it shows: Find, when there is a conversation to search.
  elements.roomActions.querySelector<HTMLButtonElement>('button:not([hidden])')?.focus();
}, closeRoomActions, elements.more);
function dismissRoomActions(event: FocusEvent) {
  const next = event.relatedTarget;
  if (next && next !== elements.more && !elements.roomActions.contains(next as Node)) closeRoomActions();
}
elements.more.addEventListener('focusout', dismissRoomActions);
elements.roomActions.addEventListener('focusout', dismissRoomActions);
for (const [button, action] of [[elements.stop, 'stop'], [elements.output, 'openOutput']] as const) {
  button.addEventListener('click', () => {
    closeRoomActions();
    elements.more.focus();
    post(action);
  });
}
installConversationListeners();
installFindListeners();
elements.find.addEventListener('click', () => { closeRoomActions(); openFind(); });
setInterval(() => {
  for (const time of document.querySelectorAll<HTMLElement>('[data-since]')) {
    const elapsed = Date.now() - Number(time.dataset.since);
    if (elapsed >= 1000) time.textContent = clock(elapsed);
  }
  for (const label of document.querySelectorAll<HTMLElement>('[data-until]')) label.textContent = agentStatusLabel({ kind: label.dataset.statusKind ?? '', text: label.dataset.statusText ?? '', until: Number(label.dataset.until) });
}, 1000);
window.addEventListener('message', (event: MessageEvent<HostToWebview>) => {
  const message = event.data;
  switch (message?.type) {
    case 'fileResults': receiveFileResults(message.requestId, message.files); return;
    case 'insertMention': if (typeof message.file === 'string') insertMention(message.file); return;
    case 'fillComposer': if (typeof message.text === 'string') fillPrompt(message.text); return;
    // The approval mode the picker shows was not applied; put it back to the room's mode.
    case 'actionFailed':
      if (message.action === 'agentMode') refreshModelControls();
      // The checkbox already shows the change that failed; draw the panel again from the room's real roles.
      else if (message.action === 'setRole') { resetPeopleSignature(); renderPeople(); }
      return;
    case 'sendResult':
      if (message.action === 'submit') finishSubmit(message.requestId, message.sent);
      else finishQueueUpdate(message.requestId, message.sent);
      return;
    case 'state':
      if (message.state.connection !== state.connection) closeRoomActions();
      if (message.state.connection === 'idle' || message.state.connection === 'starting' ||
          (state.roomId && message.state.roomId && state.roomId !== message.state.roomId)) {
        resetPrompt();
        resetActivityToggles();
        closeFind();
      }
      if (message.state.connection !== 'idle') setJoinVisible(false);
      if (replaceState(message.state)) { resetConversationSeen(); resetQueueSeen(); resetPeopleSeen(); }
      render();
  }
});
post('ready'); render();
