// The prompt box and its Send/Stop button, shared by the composer, the @ mentions and the / menu.
import { elements, icon, node } from "./dom.js";
import { canInterrupt, state } from "./state.js";
export function insertPromptText(start: number, end: number, text: string) {
  const value = elements.prompt.value;
  elements.prompt.value = value.slice(0, start) + text + value.slice(end);
  const caret = start + text.length;
  elements.prompt.setSelectionRange(caret, caret);
  elements.prompt.dispatchEvent(new Event('input'));
}
/** Inserts `text` at the caret (or `start`..`end`), with a space before it unless one is there already. */
export function insertPromptWord(text: string, start = elements.prompt.selectionStart, end = elements.prompt.selectionEnd) {
  const before = elements.prompt.value.slice(0, start);
  elements.prompt.focus();
  insertPromptText(start, end, (before && !/\s$/.test(before) ? ' ' : '') + text);
}
export function clearPrompt() {
  elements.prompt.value = ''; elements.prompt.style.height = ''; updateSendButton();
}

let sendButtonMode = '';
export const currentSendMode = () => sendButtonMode;
export function updateSendButton() {
  const hasText = Boolean(elements.prompt.value.trim());
  const mode = !hasText && canInterrupt() ? 'stop' : 'send';
  if (mode !== sendButtonMode) {
    sendButtonMode = mode;
    elements.send.replaceChildren(icon(mode));
    elements.send.classList.toggle('stopping', mode === 'stop');
  }
  const label = mode === 'stop' ? 'Stop the current turn (Esc)' : (state.activeTurnIds?.length ? 'Add to queue (Enter)' : 'Send (Enter)');
  elements.send.title = label;
  elements.send.setAttribute('aria-label', label);
  elements.send.disabled = mode === 'send' && (state.connection !== 'connected' || !hasText);
}

// The @ and / menus: a listbox under the prompt, driven by the arrow keys, Enter or Tab, and Escape.
interface PromptMenu { open: boolean; active: number }
/** Shows or hides a menu's listbox; hiding empties it and tells the prompt its popup is gone. */
export function showMenu(box: HTMLElement, shown: boolean) {
  box.hidden = !shown;
  elements.prompt.setAttribute('aria-expanded', String(shown));
  if (!shown) { box.replaceChildren(); elements.prompt.removeAttribute('aria-activedescendant'); }
}
export function highlightOption(box: HTMLElement, prefix: string, active: number) {
  for (const option of box.querySelectorAll('[role="option"]')) option.setAttribute('aria-selected', String(option.id === prefix + active));
  const current = document.getElementById(prefix + active);
  if (current) { elements.prompt.setAttribute('aria-activedescendant', current.id); current.scrollIntoView({ block: 'nearest' }); }
  else elements.prompt.removeAttribute('aria-activedescendant');
}
export function menuOption(menu: PromptMenu, box: HTMLElement, prefix: string, index: number, className: string, choose: () => void) {
  const option = node('div', className);
  option.id = prefix + index;
  option.setAttribute('role', 'option');
  // mousedown keeps focus in the textarea.
  option.addEventListener('mousedown', event => { event.preventDefault(); choose(); });
  option.addEventListener('mousemove', () => { if (menu.active !== index) { menu.active = index; highlightOption(box, prefix, index); } });
  return option;
}
/** True when the key belonged to the open menu. */
export function menuKeydown(event: KeyboardEvent, menu: PromptMenu, count: number, box: HTMLElement, prefix: string, choose: () => void, close: () => void) {
  if (!menu.open || event.isComposing) return false;
  if (event.key === 'ArrowDown' && count) { menu.active = (menu.active + 1) % count; highlightOption(box, prefix, menu.active); }
  else if (event.key === 'ArrowUp' && count) { menu.active = (menu.active - 1 + count) % count; highlightOption(box, prefix, menu.active); }
  else if ((event.key === 'Enter' || event.key === 'Tab') && count && !event.shiftKey) choose();
  else if (event.key === 'Escape') close();
  else return false;
  event.preventDefault();
  return true;
}
