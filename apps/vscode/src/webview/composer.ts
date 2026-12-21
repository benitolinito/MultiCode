// The composer: model, effort and approval-mode pickers, the prompt's state, and sending.
import { attachedImages, attachmentCount, hasAttachments, installAttachmentListeners } from "./attachments.js";
import { commandKeydown, updateTypedCommand } from "./command-menu.js";
import { elements, icon, node, renderSignature } from "./dom.js";
import { effortLabel, modeOptions, modeTitle } from "./format.js";
import { mentionKeydown, updateMentions } from "./mentions.js";
import { closePopover, panelOpen } from "./popovers.js";
import { beginSubmit, currentSendMode, finishSubmit, updateSendButton } from "./prompt.js";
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
  const signature = renderSignature([models, efforts, selectedModel, selectedEffort, config?.permissionMode, config?.permissionModes, config?.capabilities, enabled, isHost]);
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
  fillSelect(elements.agentMode, modeOptions(config));
  elements.modePicker.classList.toggle('hidden', !config?.permissionMode);
  elements.agentMode.value = config?.permissionMode || 'ask';
  elements.agentMode.title = (modeTitle(config?.permissionMode) || 'Approval mode') + (isHost ? '' : ' (the host sets this)');
  elements.agentMode.disabled = !enabled || !isHost;
  // The mode applies to everyone, so it leads the row with its own icon, and the riskier modes are tinted.
  const mode = config?.permissionMode || 'ask';
  elements.modePicker.dataset.mode = mode;
  elements.modeIcon.replaceChildren(icon(({ ask: 'shield', 'auto-edit': 'autoEdit', plan: 'plan' } as Record<string, string>)[mode] || 'shield'));
  // Participants see the host's mode as a plain label rather than a menu they can't open.
  elements.modePicker.classList.toggle('readonly', enabled && !isHost);
  rememberComposer();
}

/** Rebuilds the pickers even if nothing changed, e.g. to put back a mode the host refused. */
export function refreshModelControls() { modelControlsSignature = ''; renderModelControls(); }
export function renderComposer() {
  const enabled = state.connection === 'connected';
  const busy = Boolean(state.activeTurnIds?.length);
  const offline = state.connection === 'reconnecting';
  // Only once the room has said who you are: until its welcome (a reload that reconnects, say) the roles read false, and a
  // prompter must not lose the prompt box, or a draft, to that.
  const welcomed = (state.participants || []).some(person => person.self);
  const watching = (enabled || offline) && state.mode !== 'host' && welcomed && state.canManageQueue === false;
  // With no room there is nothing to type into: the start screen's buttons are the way in. Nor is there after a
  // failure before the room opened; one that failed later keeps the box, and any draft in it.
  elements.composer.hidden = state.connection === 'idle' || (state.connection === 'error' && !state.roomLabel);
  elements.prompt.disabled = (!enabled && !offline) || watching;
  elements.mention.disabled = !enabled || watching;
  if (!enabled || watching) closePopover('mentions');
  elements.composer.classList.toggle('disabled', !enabled && !offline);
  elements.composer.classList.toggle('watching', watching);
  // Someone who can't prompt gets one quiet line instead of a box and pickers they can't use; the / menu stays. A
  // reviewer still answers approvals and questions, so the line says which they are.
  const host = (state.participants || []).find(person => person.host && !person.self)?.name || 'the host';
  const reviewing = watching && state.canApprove;
  elements.watchingNote.hidden = !watching;
  elements.watchingNote.textContent = watching ? (reviewing ? 'Reviewing' : 'Watching') + ' · ask ' + host + ' to prompt' : '';
  elements.watchingNote.title = !watching ? ''
    : (reviewing ? 'You can answer approvals and questions, follow along, and open the changes.' : 'You can follow along, see usage, and open the changes.')
      + ' Ask ' + host + ' to let you prompt.';
  elements.prompt.title = '';
  elements.prompt.placeholder = !enabled
    ? (offline ? 'Draft a prompt while reconnecting…' : state.connection === 'error' ? 'Not connected' : 'Connecting…')
    : watching
      ? 'You’re watching this room'
      : busy ? 'Queue a prompt for ' + agentName() + '…' : 'Ask ' + agentName() + ' or describe a change…';
  elements.commandsButton.disabled = !enabled;
  if (!enabled) closePopover('commands', 'usage');
  renderUsage();
  updateSendButton();
}
async function submitPrompt() {
  const typed = elements.prompt.value.trim();
  const attaching = hasAttachments();
  if ((!typed && !attaching) || state.connection !== 'connected' || elements.prompt.disabled) return;
  const requestId = beginSubmit();
  if (requestId === undefined) return;
  closePopover('mentions', 'commands');
  // Images still being shrunk are waited for; a prompt that is only images says so in words, since every prompt has text.
  const attached = attachmentCount();
  const images = attaching ? await attachedImages() : [];
  // An image couldn't be shrunk or read and was dropped, with a note under the prompt: the person decides what to send.
  if (images.length < attached) { finishSubmit(requestId, false); return; }
  const text = typed || (images.length > 1 ? 'See the attached images.' : 'See the attached image.');
  post('submit', { requestId, text, model: selectedModel || undefined, effort: selectedEffort || undefined, ...(images.length ? { images } : {}) });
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
    if (state.connection !== 'connected') return;
    updateMentions();
    updateTypedCommand();
  });
  elements.prompt.addEventListener('keydown', event => {
    if (mentionKeydown(event) || commandKeydown(event)) return;
    // Enter while an input method is composing confirms the composition, not the prompt.
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void submitPrompt(); }
    // An open panel takes Escape (popovers.ts closes it); only with none open does it stop the turn, as in Claude Code.
    else if (event.key === 'Escape' && !elements.prompt.value && canInterrupt() && !panelOpen()) { event.preventDefault(); post('interrupt'); }
  });
  elements.model.addEventListener('change', () => { selectedModel = elements.model.value; selectedEffort = ''; refreshModelControls(); publishAgentSettings(); });
  elements.effort.addEventListener('change', () => { selectedEffort = elements.effort.value; refreshModelControls(); publishAgentSettings(); });
  elements.agentMode.addEventListener('change', () => post('agentMode', { mode: elements.agentMode.value }));
  elements.send.addEventListener('click', () => { if (currentSendMode() === 'stop') post('interrupt'); else void submitPrompt(); });
  installAttachmentListeners(updateSendButton);
}
