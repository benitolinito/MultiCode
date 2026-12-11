// The composer: model, effort and approval-mode pickers, the prompt's state, and sending.
import { commandKeydown, updateTypedCommand } from "./command-menu.js";
import { elements, icon, node, renderSignature } from "./dom.js";
import { effortLabel } from "./format.js";
import { mentionKeydown, updateMentions } from "./mentions.js";
import { closePopover } from "./popovers.js";
import { clearPrompt, currentSendMode, updateSendButton } from "./prompt.js";
import { agentName, canInterrupt, state } from "./state.js";
import { renderUsage } from "./usage.js";
import { loadComposer, post, saveComposer } from "./vscode-api.js";

let { model: selectedModel, effort: selectedEffort } = loadComposer();
let appliedSharedSettings = '';
let modelControlsSignature = '';
const rememberComposer = () => saveComposer(selectedModel, selectedEffort);
const fillSelect = (select: HTMLSelectElement, options: Array<[value: string, label: string | undefined, title: string]>) => {
  select.replaceChildren(...options.map(([value, label, title]) => { const option = node('option', '', label); option.value = value; option.title = title; return option; }));
};
export function renderModelControls() {
  const config = state.agentConfig;
  const models = Array.isArray(config?.models) ? config.models : [];
  const sharedSettings = (config?.model || '') + '\n' + (config?.effort || '');
  if (sharedSettings !== appliedSharedSettings) {
    appliedSharedSettings = sharedSettings;
    selectedModel = config?.model || '';
    selectedEffort = config?.effort || '';
  }
  const fallbackModel = config?.model || models.find(model => model.isDefault)?.model || models[0]?.model || '';
  if (!selectedModel || (models.length && !models.some(model => model.model === selectedModel))) selectedModel = fallbackModel;
  const selected = models.find(model => model.model === selectedModel);
  const efforts = selected?.supportedReasoningEfforts?.length
    ? selected.supportedReasoningEfforts
    : ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort, description: '' }));
  if (!selectedEffort || !efforts.some(option => option.reasoningEffort === selectedEffort)) {
    selectedEffort = (selectedModel === config?.model ? config?.effort : undefined) || selected?.defaultReasoningEffort || efforts[0]?.reasoningEffort || '';
  }
  const enabled = state.connection === 'connected';
  const isHost = state.mode === 'host';
  const signature = renderSignature([models, efforts, selectedModel, selectedEffort, config?.permissionMode, config?.capabilities, enabled, isHost]);
  if (signature === modelControlsSignature) return;
  modelControlsSignature = signature;
  // Rebuilding options closes an open dropdown, so only do it when something changed.
  const modelOptions = models.length ? models : [{ model: selectedModel, displayName: selectedModel || 'Default model' }];
  fillSelect(elements.model, modelOptions.map(model => [model.model || '', model.displayName || model.model, ('description' in model ? model.description : undefined) || model.displayName || '']));
  elements.model.value = selectedModel;
  elements.model.title = selected?.description || 'Model';
  elements.modelPicker.classList.toggle('hidden', config?.capabilities?.modelSelection === false || !config);
  fillSelect(elements.effort, efforts.map(effort => [effort.reasoningEffort, effortLabel(effort.reasoningEffort), effort.description || effortLabel(effort.reasoningEffort)]));
  elements.effort.value = selectedEffort;
  elements.effort.title = 'Reasoning: ' + (efforts.find(option => option.reasoningEffort === selectedEffort)?.description || effortLabel(selectedEffort));
  elements.effortPicker.classList.toggle('hidden', config?.capabilities?.effortSelection === false || !config);
  elements.modelGroup.classList.toggle('hidden', elements.modelPicker.classList.contains('hidden') && elements.effortPicker.classList.contains('hidden'));
  elements.model.disabled = !enabled;
  elements.effort.disabled = !enabled || !efforts.length;
  const modeLabels: Record<string, string> = { ask: 'Ask first', 'auto-edit': 'Auto-edit', plan: 'Plan' };
  const modeTitles: Record<string, string> = { ask: 'Ask before every edit and command', 'auto-edit': 'Edit workspace files without asking; commands still ask', plan: 'Read-only until someone approves the plan' };
  fillSelect(elements.agentMode, Object.keys(modeLabels).map(mode => [mode, modeLabels[mode], modeTitles[mode] ?? '']));
  elements.modePicker.classList.toggle('hidden', !config?.permissionMode);
  elements.agentMode.value = config?.permissionMode || 'ask';
  elements.agentMode.title = ((config?.permissionMode ? modeTitles[config.permissionMode] : undefined) || 'Approval mode') + (isHost ? '' : ' (the host sets this)');
  elements.agentMode.disabled = !enabled || !isHost;
  // The mode applies to everyone, so it leads the row with its own icon, and the riskier modes are tinted.
  const mode = config?.permissionMode || 'ask';
  elements.modePicker.dataset.mode = mode;
  elements.modeIcon.replaceChildren(icon({ ask: 'shield', 'auto-edit': 'autoEdit', plan: 'plan' }[mode] || 'shield'));
  // Participants see the host's mode as a plain label rather than a menu they can't open.
  elements.modePicker.classList.toggle('readonly', enabled && !isHost);
  rememberComposer();
}
/** Rebuilds the pickers even if nothing changed, e.g. to put back a mode the host refused. */
export function refreshModelControls() { modelControlsSignature = ''; renderModelControls(); }
export function renderComposer() {
  const enabled = state.connection === 'connected';
  const busy = Boolean(state.activeTurnIds?.length);
  const watching = enabled && state.mode !== 'host' && state.canManageQueue === false;
  // With no room there is nothing to type into: the start screen's buttons are the way in.
  elements.composer.hidden = state.connection === 'idle';
  elements.prompt.disabled = !enabled || watching;
  elements.mention.disabled = !enabled || watching;
  if (!enabled || watching) closePopover('mentions');
  elements.composer.classList.toggle('disabled', !enabled);
  elements.composer.classList.toggle('watching', watching);
  elements.prompt.title = watching ? 'The host decides who can prompt. You can still follow along, see usage, and open the changes.' : '';
  elements.prompt.placeholder = !enabled
    ? 'Connecting…'
    : watching
      ? 'You’re watching this room'
      : busy ? 'Queue a prompt for ' + agentName() + '…' : 'Ask ' + agentName() + ' or describe a change…';
  elements.commandsButton.disabled = !enabled;
  if (!enabled) closePopover('commands', 'usage');
  renderUsage();
  updateSendButton();
}
function submitPrompt() {
  const text = elements.prompt.value.trim();
  if (!text || state.connection !== 'connected') return;
  post('submit', { text, model: selectedModel || undefined, effort: selectedEffort || undefined });
  closePopover('mentions', 'commands');
  clearPrompt();
}
const publishAgentSettings = () => {
  rememberComposer();
  if (state.connection === 'connected' && selectedModel && selectedEffort) post('agentSettings', { model: selectedModel, effort: selectedEffort });
};
export function installComposerListeners() {
  elements.prompt.addEventListener('input', () => {
    elements.prompt.style.height = 'auto';
    elements.prompt.style.height = Math.min(elements.prompt.scrollHeight, 200) + 'px';
    updateSendButton();
    updateMentions();
    updateTypedCommand();
  });
  elements.prompt.addEventListener('keydown', event => {
    if (mentionKeydown(event) || commandKeydown(event)) return;
    // Enter while an input method is composing confirms the composition, not the prompt.
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); submitPrompt(); }
    else if (event.key === 'Escape' && !elements.prompt.value && canInterrupt()) { event.preventDefault(); post('interrupt'); }
  });
  elements.model.addEventListener('change', () => { selectedModel = elements.model.value; selectedEffort = ''; refreshModelControls(); publishAgentSettings(); });
  elements.effort.addEventListener('change', () => { selectedEffort = elements.effort.value; refreshModelControls(); publishAgentSettings(); });
  elements.agentMode.addEventListener('change', () => post('agentMode', { mode: elements.agentMode.value }));
  elements.send.addEventListener('click', () => { if (currentSendMode() === 'stop') post('interrupt'); else submitPrompt(); });
}
