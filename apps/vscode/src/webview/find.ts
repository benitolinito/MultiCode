// Find in the conversation: Ctrl/Cmd+F or "Find in conversation" opens a bar under the header. Matches are painted with
// the CSS Custom Highlight API, so the conversation's DOM (and its keyed reconciliation) is never touched; a re-render
// finds again and keeps the current match where it can.
import { elements, follower, reducedMotion } from "./dom.js";

/** More matches than this are counted as "1000+" and only the first ones are painted. */
const maxMatches = 1000;
let query = '';
let matches: Range[] = [];
let current = -1;
let refresh: number | undefined;

const highlights = (): HighlightRegistry | undefined => (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;

/** Text nodes a reader can see: not screen-reader-only labels, not the find bar's own field, not hidden elements. */
function* searchableText(root: Node): Generator<Text> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: text => {
      const parent = text.parentElement;
      if (!parent || !text.nodeValue?.trim()) return NodeFilter.FILTER_REJECT;
      if (parent.closest('.sr-only, [hidden], [aria-hidden="true"], script, style, button, svg')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let next = walker.nextNode(); next; next = walker.nextNode()) yield next as Text;
}

/** Every case-insensitive match of `needle` in the conversation, in document order, at most `maxMatches` + 1. */
export function findMatches(root: Node, needle: string): Range[] {
  const found: Range[] = [];
  if (!needle) return found;
  // A case-blind pattern on the text itself, so each match's offsets are the node's own: lowercasing can change a
  // text's length ("İ" becomes two characters), which would put later ranges in the wrong place or past the end.
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  for (const text of searchableText(root)) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text.nodeValue || ''); match; match = pattern.exec(text.nodeValue || '')) {
      const range = document.createRange();
      range.setStart(text, match.index);
      range.setEnd(text, match.index + match[0].length);
      found.push(range);
      if (found.length > maxMatches) return found;
    }
  }
  return found;
}

function paint() {
  const registry = highlights();
  const count = elements.findCount;
  if (!query) count.textContent = '';
  else if (!matches.length) count.textContent = 'No results';
  else count.textContent = (current + 1) + ' of ' + (matches.length > maxMatches ? maxMatches + '+' : matches.length);
  elements.findbar.classList.toggle('empty', Boolean(query) && !matches.length);
  elements.findPrevious.disabled = elements.findNext.disabled = matches.length < 2;
  if (!registry || typeof Highlight === 'undefined') return;
  registry.delete('multicode-find');
  registry.delete('multicode-find-current');
  if (!matches.length) return;
  registry.set('multicode-find', new Highlight(...matches.slice(0, maxMatches)));
  const at = matches[current];
  if (at) registry.set('multicode-find-current', new Highlight(at));
}

/** Opens any folded step or activity around the current match, then scrolls it to the middle of the view. */
function reveal() {
  const range = matches[current];
  if (!range) return;
  for (let parent = range.startContainer.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement && !parent.open) parent.open = true;
  }
  const target = range.startContainer.parentElement;
  follower.release();
  target?.scrollIntoView?.({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
}

function search(keepPlace: boolean) {
  const previous = matches[current];
  matches = findMatches(elements.conversation, query);
  if (!matches.length) current = -1;
  else if (keepPlace && previous) {
    // After a re-render the same match is a new Range; keep the first one at or after where the old one was.
    const after = matches.findIndex(range => range.compareBoundaryPoints(Range.START_TO_START, previous) >= 0);
    current = after === -1 ? matches.length - 1 : after;
  } else current = 0;
  paint();
}

function step(direction: 1 | -1) {
  if (!matches.length) return;
  current = (current + direction + matches.length) % matches.length;
  paint();
  reveal();
}

export function openFind() {
  elements.findbar.hidden = false;
  elements.findInput.focus();
  elements.findInput.select();
  if (query) search(true);
}

export function closeFind() {
  if (elements.findbar.hidden) return;
  elements.findbar.hidden = true;
  query = '';
  elements.findInput.value = '';
  matches = []; current = -1;
  paint();
  elements.prompt.focus();
}

/** The conversation re-rendered: find again, keeping the current match, once the burst of updates settles. */
export function refreshFind() {
  if (elements.findbar.hidden || !query) return;
  if (refresh !== undefined) clearTimeout(refresh);
  refresh = window.setTimeout(() => { refresh = undefined; search(true); }, 150);
}

export function installFindListeners() {
  elements.findInput.addEventListener('input', () => {
    query = elements.findInput.value;
    search(false);
    reveal();
  });
  elements.findInput.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); }
  });
  elements.findNext.addEventListener('click', () => step(1));
  elements.findPrevious.addEventListener('click', () => step(-1));
  elements.findClose.addEventListener('click', closeFind);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f') return;
    event.preventDefault();
    openFind();
  });
}
