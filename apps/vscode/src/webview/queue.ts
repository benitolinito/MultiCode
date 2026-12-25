// "Up next": the queued prompts, with steer, edit and remove for those who may manage the queue.
import { actionButton, elements, enterOnce, icon, node, renderSignature, whoDisc } from "./dom.js";
import { effortLabel } from "./format.js";
import { agentName, state } from "./state.js";
import { post } from "./vscode-api.js";
let queueSignature = '';
let editingQueuePromptId = '';
let queuedPromptDraft = '';
let nextUpdate = 0;
let saving: { requestId: number; draft: string } | undefined;
function closeEditor() {
  editingQueuePromptId = ''; queuedPromptDraft = ''; saving = undefined;
}
export function finishQueueUpdate(requestId: number, sent: boolean) {
  if (saving?.requestId !== requestId) return;
  if (sent && saving.draft === queuedPromptDraft) closeEditor();
  saving = undefined;
  renderQueue();
}
const seenQueueItems = new Set<string>();
export const resetQueueSeen = () => seenQueueItems.clear();
/** Forces the next renderQueue to rebuild (a new room's colours). */
export const resetQueueSignature = () => { queueSignature = ''; };

export function renderQueue() {
  const count = state.queue.length;
  if (editingQueuePromptId && (!state.canManageQueue || !state.queue.some(item => item.id === editingQueuePromptId))) closeEditor();
  const online = state.connection === 'connected';
  const steering = state.agentConfig?.capabilities?.steering !== false;
  const signature = renderSignature([state.queue, online, state.canManageQueue, editingQueuePromptId, saving?.requestId, Boolean(state.activeTurnIds?.length), steering]);
  if (signature === queueSignature) return;
  queueSignature = signature;
  const activeEditor = elements.queue.querySelector('textarea');
  const selection: [number, number] | undefined = activeEditor && document.activeElement === activeEditor ? [activeEditor.selectionStart, activeEditor.selectionEnd] : undefined;
  elements.queue.className = count ? 'visible' : '';
  elements.queue.replaceChildren();
  if (!count) return;

  // One quiet label; the row actions (Steer, Edit, Remove) wait for hover or focus.
  const head = node('div', 'queue-head');
  head.append(node('span', '', 'Up next'), node('span', 'num', String(count)));
  const list = node('div', 'queue-list');
  list.setAttribute('role', 'list');
  state.queue.forEach((item, index) => {
    const entry = node('div', 'queue-item');
    entry.setAttribute('role', 'listitem');
    enterOnce(entry, seenQueueItems, item.id);
    const row = node('div', 'queue-row');
    const text = node('span', 'queue-text', item.text), by = item.author ?? item.name;
    const settings = [item.model, item.effort ? effortLabel(item.effort) : ''].filter(Boolean).join(' · ');
    text.title = by + ': ' + item.text + (settings ? '\n' + settings : '');
    const disc = whoDisc(item.name);
    disc.title = by;
    const editing = state.canManageQueue && editingQueuePromptId === item.id;
    const author = node('strong', 'queue-author', by);
    author.title = by;
    // More than a name (an id, who edited it) takes a line of its own, so the prompt's text keeps its place.
    if (item.author) row.classList.add('credited');
    row.append(disc, author);
    if (!editing) row.append(text);
    else row.append(node('span', 'queue-text queue-editing', 'Editing prompt'));
    if (online && state.canManageQueue && !editing) {
      const actions = node('div', 'queue-actions');
      // Steer only means something while a turn runs; between turns the row offers Edit and Remove alone.
      if (steering && state.activeTurnIds?.length) {
        // The next prompt keeps Steer in view while a turn runs, so the room can find it; the rest show it on hover.
        if (index === 0) entry.classList.add('leads');
        const steer = node('button', 'steer', 'Steer');
        steer.prepend(icon('steer'));
        steer.title = 'Send this into the turn that is running now';
        steer.setAttribute('aria-label', 'Steer ' + agentName() + ' with the prompt from ' + by);
        steer.addEventListener('click', () => post('queueSteer', { promptId: item.id }));
        actions.append(steer);
      }
      actions.append(
        actionButton('icon', 'pencil', 'Edit queued prompt from ' + by, 'Edit', () => { closeEditor(); editingQueuePromptId = item.id; queuedPromptDraft = item.text; renderQueue(); }),
        actionButton('icon', 'x', 'Remove queued prompt from ' + by, 'Remove', () => post('queueRemove', { promptId: item.id })),
      );
      row.append(actions);
    }
    entry.append(row);

    if (state.canManageQueue && editingQueuePromptId === item.id) {
      const editor = node('div', 'queue-editor');
      const textarea = node('textarea');
      textarea.value = queuedPromptDraft;
      textarea.setAttribute('aria-label', 'Edit queued prompt');
      const editorActions = node('div', 'queue-editor-actions');
      const cancel = node('button', 'secondary', 'Cancel');
      const save = node('button', '', saving ? 'Saving…' : 'Save');
      const close = () => { closeEditor(); renderQueue(); };
      const commit = () => {
        const value = queuedPromptDraft.trim();
        if (!value || !online || saving) return;
        saving = { requestId: ++nextUpdate, draft: queuedPromptDraft };
        post('queueUpdate', { requestId: saving.requestId, promptId: item.id, text: value, model: item.model, effort: item.effort });
        renderQueue();
      };
      textarea.addEventListener('input', () => { queuedPromptDraft = textarea.value; save.disabled = Boolean(saving) || !online || !queuedPromptDraft.trim(); });
      textarea.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); commit(); }
      });
      cancel.addEventListener('click', close);
      save.disabled = Boolean(saving) || !online || !queuedPromptDraft.trim();
      save.addEventListener('click', commit);
      editorActions.append(cancel, save);
      editor.append(textarea, editorActions);
      entry.append(editor);
      requestAnimationFrame(() => {
        textarea.focus({ preventScroll: true });
        if (selection) textarea.setSelectionRange(selection[0], selection[1]);
        else textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      });
    }
    list.append(entry);
  });
  elements.queue.append(head, list);
}
