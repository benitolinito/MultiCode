// Usage and context: the composer's chips and the Usage panel everyone can open.
import { composerFocus, elements, node } from "./dom.js";
import { closePopover, hidePanel, installPanelListeners, registerPopover, showPanel } from "./popovers.js";
import { agentName, state } from "./state.js";
import { post } from "./vscode-api.js";
// Usage: everyone can see what each person has used in the Usage panel (/ menu, People). The composer shows one chip at
// most, and only when it needs saying: a room billed per token (what it has cost so far), or a prompt limit or spending
// cap that is nearly used up. A plan's room shows none: its prompts aren't billed per token. A host whose billing
// couldn't be read keeps the room's cost in view, as it may well be per token.
export const renderUsage = () => { renderUsageChip(); renderContextChip(); if (!elements.usagePanel.hidden) renderUsagePanel(); };
/** The host's billing, while their room is starting or open; someone who joined isn't paying. */
const hostBilling = () => (state.connection === 'connected' || state.connection === 'starting') && state.mode === 'host' ? state.billing : undefined;
function billingDescription(billing: { label: string; metered: boolean }) {
  return billing.metered
    ? 'This room is billed per token to your ' + billing.label + '. Every prompt, yours and your teammates’, costs money.'
    : 'This room runs on your ' + billing.label + ': prompts count against its usage limits, not billed per token.';
}
function renderUsageChip() {
  const badge = state.connection === 'connected' ? state.usageBadge : undefined;
  const billing = hostBilling();
  const metered = billing?.metered === true;
  const unknownBilling = state.mode === 'host' && !billing;
  const show = metered || badge?.warn === true || (unknownBilling && badge !== undefined);
  elements.usageChip.hidden = !show;
  if (!show) return;
  // Before the first prompt a per-token room has cost nothing yet: the chip already sits where its cost will show. Near a
  // cap it says how close ("≈$4.10 of $5.00"); a narrow sidebar keeps the spend and leaves the cap to the tooltip.
  const [spent, cap] = (badge?.text ?? '$0.00').split(/(?= of )/);
  elements.usageText.replaceChildren(spent ?? '', ...(cap ? [node('span', 'usage-of', cap)] : []));
  const description = [metered ? billingDescription(billing!) : '', badge?.title ?? ''].filter(Boolean).join(' ');
  elements.usageChip.title = description + ' Click for details.';
  elements.usageChip.setAttribute('aria-label', description);
  elements.usageChip.classList.toggle('warn', badge?.warn === true);
  elements.usageChip.classList.toggle('metered', metered);
}
// Context: quiet until half the window is used, then "38% context left", as Claude Code warns before auto-compacting.
// The extension works out canCompact and the token text (contextSummary) in its snapshot.
function renderContextChip() {
  const context = state.connection === 'connected' ? state.context : undefined;
  if (!context || context.percentUsed < 50) {
    elements.contextChip.hidden = true;
    return;
  }
  elements.contextChip.hidden = false;
  const left = Math.max(0, 100 - context.percentUsed);
  // A ring that fills as the context does, with what is left beside it: small enough for a narrow sidebar.
  const radius = 5.25;
  const circumference = 2 * Math.PI * radius;
  const ring = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ring.setAttribute('viewBox', '0 0 16 16');
  ring.setAttribute('class', 'i context-ring');
  ring.setAttribute('aria-hidden', 'true');
  ring.innerHTML = '<circle class="track" cx="8" cy="8" r="' + radius + '"/><circle class="fill" cx="8" cy="8" r="' + radius + '" stroke-dasharray="' + circumference.toFixed(2) + '" stroke-dashoffset="' + (circumference * (1 - Math.min(100, context.percentUsed) / 100)).toFixed(2) + '" transform="rotate(-90 8 8)"/>';
  elements.contextChip.replaceChildren(ring, node('span', '', left + '%'));
  const description = left + '% of ' + agentName() + '’s context left: ' + state.contextSummary + ' used' + (state.canCompact ? '. Type /compact to summarize the conversation and free space.' : '.');
  elements.contextChip.title = description;
  elements.contextChip.setAttribute('aria-label', description);
  elements.contextChip.classList.toggle('warn', left <= 20);
}

const usageRow = (className: string, name: string, value: string | undefined) => {
  const row = node('div', className);
  row.append(node('span', 'usage-name', name), node('span', 'usage-value num', value));
  return row;
};
function renderUsagePanel() {
  // A host before MultiCode 0.7.13 counts by name, so the entries under one name show the same use: one row for them.
  const sameName = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();
  const people = (state.participants || []).filter((person, at, all) => person.usage && all.findIndex(other => sameName(other.name, person.name) && other.usage === person.usage) === at);
  const head = node('div', 'usage-head');
  head.append(node('strong', '', 'Usage'));
  if (state.promptLimit) head.append(node('span', 'usage-limit', state.promptLimit + ' prompts per participant'));
  const rows = node('div', 'usage-rows');
  if (!people.length) rows.append(node('div', 'mention-empty', 'No prompts have run in this room yet.'));
  for (const person of people) rows.append(usageRow('usage-row', person.name + (person.self ? ' (you)' : person.shortId ? ' (' + person.shortId + ')' : ''), person.usage));
  if (state.contextSummary) rows.append(usageRow('usage-row total', 'Context', state.contextSummary));
  if (state.usageSummary && people.length > 1) rows.append(usageRow('usage-row total', 'Room', state.usageSummary));
  if (state.spendLimit) rows.append(usageRow('usage-row total', 'Spending cap', state.spendLimit));
  const foot = node('div', 'usage-foot');
  const billing = hostBilling();
  foot.append(node('span', '', billing ? billingDescription(billing) + (billing.metered ? ' Cost is an estimate.' : ' Cost shown is the API price.') : 'Cost is an estimate; on a plan it’s the API price.'));
  if (state.mode === 'host') {
    const limit = node('button', 'ghost', state.promptLimit ? 'Change limit' : 'Set a limit');
    limit.addEventListener('click', () => { closeUsage(); post('setPromptLimit'); });
    const cap = node('button', 'ghost', state.spendLimit ? 'Change cap' : 'Set a spending cap');
    cap.addEventListener('click', () => { closeUsage(); post('setSpendLimit'); });
    // Together, so they wrap under the note as a pair rather than one by one.
    const actions = node('span', 'usage-actions');
    actions.append(limit, cap);
    foot.append(actions);
  }
  elements.usagePanel.replaceChildren(head, rows, foot);
}
export function openUsage() {
  closePopover('room', 'commands', 'mentions');
  renderUsagePanel();
  showPanel(elements.usagePanel, elements.usageChip);
}
const closeUsage = () => hidePanel(elements.usagePanel, elements.usageChip);
registerPopover('usage', closeUsage);
export const installUsageListeners = () => installPanelListeners(elements.usagePanel, elements.usageChip, openUsage, closeUsage, composerFocus);
