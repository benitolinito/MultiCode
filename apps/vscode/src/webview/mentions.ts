// @ file mentions: the host attaches each mentioned file's contents to the prompt.
import { elements, icon, node } from "./dom.js";
import { closePopover, registerPopover } from "./popovers.js";
import { highlightOption, insertPromptText, insertPromptWord, menuKeydown, menuOption, showMenu } from "./prompt.js";
import { state } from "./state.js";
import { post } from "./vscode-api.js";
const mention = { open: false, start: -1, query: '', files: [] as string[], active: 0, requestId: 0, timer: 0 };
function mentionAtCaret() {
  const caret = elements.prompt.selectionStart;
  if (caret !== elements.prompt.selectionEnd) return undefined;
  const match = /(^|\s)@([\p{L}\p{N}_./-]*)$/u.exec(elements.prompt.value.slice(0, caret));
  const query = match?.[2];
  return query === undefined ? undefined : { start: caret - query.length - 1, query };
}
function closeMentions() {
  if (!mention.open && elements.mentions.hidden) return;
  mention.open = false; mention.files = []; mention.requestId++;
  clearTimeout(mention.timer);
  showMenu(elements.mentions, false);
}
export function updateMentions() {
  const token = state.connection === 'connected' ? mentionAtCaret() : undefined;
  if (!token) { closeMentions(); return; }
  mention.start = token.start;
  if (mention.open && token.query === mention.query) return;
  mention.open = true; mention.query = token.query;
  clearTimeout(mention.timer);
  const requestId = ++mention.requestId;
  mention.timer = setTimeout(() => post('fileSearch', { requestId, query: token.query }), token.query ? 90 : 0);
}
function renderMentions() {
  if (!mention.open) return;
  elements.mentions.replaceChildren();
  if (!mention.files.length) {
    elements.mentions.append(node('div', 'mention-empty', mention.query ? 'No files match "' + mention.query + '"' : 'No files found'));
  }
  mention.files.forEach((file, index) => {
    const option = menuOption(mention, elements.mentions, 'mention-', index, 'mention-option', () => chooseMention(file));
    const separator = file.lastIndexOf('/');
    option.append(icon('file'), node('span', 'mention-name', file.slice(separator + 1)));
    if (separator >= 0) option.append(node('span', 'mention-dir', file.slice(0, separator)));
    option.title = file;
    elements.mentions.append(option);
  });
  showMenu(elements.mentions, true);
  highlightOption(elements.mentions, 'mention-', mention.active);
}
/**
 * `@path` as the host reads it: a path with spaces, quotes or other characters
 * a bare mention stops at is quoted, `@"My Notes.md"`, with any `#L` range after
 * the quote. Hosts before quoting leave such a mention as plain text, as before.
 */
export function mentionText(file: string): string {
  const match = /^(.*?)(#L\d+(?:-L?\d+)?)?$/.exec(file);
  const path = match?.[1] || file;
  const lines = match?.[1] ? match[2] ?? '' : '';
  return '@' + (/^[\p{L}\p{N}_.\-/]*[\p{L}\p{N}_\-/]$/u.test(path) ? path : '"' + path + '"') + lines;
}
function chooseMention(file: string) {
  const caret = elements.prompt.selectionStart;
  const after = elements.prompt.value.slice(caret);
  insertPromptText(mention.start, caret, mentionText(file) + (/^\s/.test(after) ? '' : ' '));
  closeMentions();
  elements.prompt.focus();
}
export const mentionKeydown = (event: KeyboardEvent) => menuKeydown(event, mention, mention.files.length, elements.mentions, 'mention-', () => { const file = mention.files[mention.active]; if (file !== undefined) chooseMention(file); }, closeMentions);
registerPopover('mentions', closeMentions);
export function receiveFileResults(requestId: number | undefined, files: string[]) {
  if (!mention.open || requestId !== mention.requestId) return;
  mention.files = Array.isArray(files) ? files.filter(file => typeof file === 'string') : [];
  mention.active = 0;
  renderMentions();
}
/** A file added from the explorer: the prompt is not focused, so append rather than insert at a stale caret. */
export function insertMention(file: string) {
  if (state.connection !== 'connected') return;
  const focused = document.activeElement === elements.prompt;
  const start = focused ? elements.prompt.selectionStart : elements.prompt.value.length;
  const end = focused ? elements.prompt.selectionEnd : start;
  insertPromptWord(mentionText(file) + (/^\s/.test(elements.prompt.value.slice(end)) ? '' : ' '), start, end);
  closeMentions();
}
export function installMentionListeners() {
  elements.mention.addEventListener('click', () => { if (state.connection === 'connected') insertPromptWord('@'); });
  elements.prompt.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== elements.prompt) closePopover('mentions', 'commands'); }, 0));
  elements.prompt.addEventListener('click', updateMentions);
}
