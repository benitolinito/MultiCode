// Usage and context: the composer's chips and the Usage panel everyone can open.
import { elements, node } from "./dom.js";
import { closePopover, hidePanel, installPanelListeners, registerPopover, showPanel } from "./popovers.js";
import { agentName, state } from "./state.js";
import { post } from "./vscode-api.js";
// Usage: everyone can see what each person has used; the chip in the composer opens it.
export const renderUsage = () => { renderUsageChip(); renderContextChip(); renderBillingChip(); if (!elements.usagePanel.hidden) renderUsagePanel(); };
// Billing: the host always sees who pays for the room's prompts, and per-token billing stands out.
export function billingChipText(label: string): string {
  if (/^company gateway/i.test(label)) return 'Gateway';
  if (/api key/i.test(label)) return 'API key';
  return label.replace(/^(Claude|ChatGPT)\s+(?=\S+ plan$)/, '');
}
function renderBillingChip() {
  const billing = state.connection === 'connected' || state.connection === 'starting' ? state.billing : undefined;
  elements.billingChip.hidden = !billing;
  if (!billing) return;
  elements.billingText.textContent = billingChipText(billing.label);
  const description = billing.metered ? 'This room is billed per token to your ' + billing.label + '. Every prompt, yours and your teammates’, costs money.' : 'This room runs on your ' + billing.label + ': prompts count against its usage limits, not billed per token.';
  elements.billingChip.title = description;
  elements.billingChip.setAttribute('aria-label', description);
  elements.billingChip.classList.toggle('metered', billing.metered);
}
function renderUsageChip() {
  const badge = state.connection === 'connected' ? state.usageBadge : undefined;
  elements.usageChip.hidden = !badge;
  if (!badge) return;
  elements.usageText.textContent = badge.text;
  elements.usageChip.title = badge.title + ' Click for details.';
  elements.usageChip.setAttribute('aria-label', badge.title);
  elements.usageChip.classList.toggle('warn', Boolean(badge.warn));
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
  const people = (state.participants || []).filter(person => person.usage);
  const head = node('div', 'usage-head');
  head.append(node('strong', '', 'Usage'), node('span', 'usage-limit', state.promptLimit ? state.promptLimit + ' prompts per participant' : 'No prompt limit'));
  const rows = node('div', 'usage-rows');
  if (!people.length) rows.append(node('div', 'mention-empty', 'No prompts have run in this room yet.'));
  for (const person of people) rows.append(usageRow('usage-row', person.name + (person.self ? ' (you)' : ''), person.usage));
  if (state.contextSummary) rows.append(usageRow('usage-row total', 'Context', state.contextSummary));
  if (state.usageSummary && people.length > 1) rows.append(usageRow('usage-row total', 'Room', state.usageSummary));
  if (state.spendLimit) rows.append(usageRow('usage-row total', 'Spending cap', state.spendLimit));
  const foot = node('div', 'usage-foot');
  foot.append(node('span', '', 'Cost is an estimate; on a plan it’s the API price.'));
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
export const installUsageListeners = () => installPanelListeners(elements.usagePanel, elements.usageChip, openUsage, closeUsage, elements.prompt);
