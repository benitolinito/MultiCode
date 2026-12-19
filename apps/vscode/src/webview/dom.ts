// DOM building blocks: the page's elements, icons, person colours, keyed reconciliation and motion.
import { initials } from "./format.js";
import { iconMarkup } from "./icons.js";

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
export const elements = {
  reconnecting: byId('reconnecting'), announcer: byId('announcer'), dot: byId('dot'), back: byId<HTMLButtonElement>('back'),
  more: byId<HTMLButtonElement>('more'), roomActions: byId('roomActions'), stopLabel: byId('stopLabel'),
  room: byId('room'), agentName: byId('agentName'), people: byId<HTMLButtonElement>('people'), peoplePanel: byId('peoplePanel'),
  queue: byId('queue'), plan: byId('plan'), pending: byId<HTMLButtonElement>('pending'), conversation: byId('conversation'), status: byId('status'),
  composer: byId('composer'), prompt: byId<HTMLTextAreaElement>('prompt'), attachments: byId('attachments'),
  model: byId<HTMLSelectElement>('model'), effort: byId<HTMLSelectElement>('effort'), agentMode: byId<HTMLSelectElement>('agentMode'),
  modelPicker: byId<HTMLLabelElement>('modelPicker'), effortPicker: byId<HTMLLabelElement>('effortPicker'), modePicker: byId<HTMLLabelElement>('modePicker'),
  modeIcon: byId('modeIcon'), send: byId<HTMLButtonElement>('send'), copy: byId<HTMLButtonElement>('copy'), stop: byId<HTMLButtonElement>('stop'),
  output: byId<HTMLButtonElement>('output'), mention: byId<HTMLButtonElement>('mention'), mentions: byId('mentions'),
  commands: byId('commands'), commandsButton: byId<HTMLButtonElement>('commandsButton'), watchingNote: byId('watchingNote'),
  usagePanel: byId('usagePanel'), usageChip: byId<HTMLButtonElement>('usageChip'), usageText: byId('usageText'),
  contextChip: byId('contextChip'), modelGroup: byId('modelGroup'),
  find: byId<HTMLButtonElement>('find'), findbar: byId('findbar'), findInput: byId<HTMLInputElement>('findInput'), findCount: byId('findCount'),
  findPrevious: byId<HTMLButtonElement>('findPrevious'), findNext: byId<HTMLButtonElement>('findNext'), findClose: byId<HTMLButtonElement>('findClose'),
};
/** Where focus goes back to after a menu or panel: the prompt, or the / button for someone with no prompt box. */
export const composerFocus = (): HTMLElement => elements.composer.classList.contains('watching') ? elements.commandsButton : elements.prompt;
/** The stylesheet's warning tone, for the few warnings the view colours from script. */
export const warningColor = 'color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg))';
export const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let scrollAnimationFrame: number | undefined = 0;
const renderSignatures = new WeakMap<Element, string | undefined>();
const colorSlots = new Map<string, number>();
const activityScrollState = new Map<string, { scrollTop: number; follow: boolean }>();
let colorScope = '';
export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] { const value = document.createElement(tag); if (className) value.className = className; if (text !== undefined) value.textContent = text; return value; }
export const markdownNode = (className: string, html?: string) => { const value = node('div', className); value.innerHTML = html || ''; return value; };
export const icon = (name: string, className?: string): Element => {
  const holder = document.createElement('span');
  holder.innerHTML = iconMarkup(name, className);
  return holder.firstElementChild as Element;
};
export const glyph = (name: string) => {
  const value = node('span', 'glyph');
  value.append(name === 'spinner' ? icon('spinner', 'spinner') : icon(name));
  return value;
};
export const chevron = () => icon('chevron', 'chev');
/** An icon button (with an optional label) that acts without toggling the card or row it sits in. */
export function actionButton(className: string, iconName: string, ariaLabel: string, title: string, act: () => void, label?: string, labelClass = 'action-label') {
  const button = node('button', className);
  button.append(icon(iconName));
  if (label) button.append(node('span', labelClass, label));
  button.setAttribute('aria-label', ariaLabel);
  button.title = title;
  button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); act(); });
  return button;
}
// Red is left out on purpose: in this view it means errors and deletions.
const chartColors = ['blue', 'green', 'orange', 'purple', 'yellow'];
const personColor = (name: string | undefined) => {
  const key = String(name || '?').toLocaleLowerCase();
  let slot = colorSlots.get(key);
  if (slot === undefined) {
    let hash = 2166136261;
    for (const character of key) { hash ^= character.codePointAt(0)!; hash = Math.imul(hash, 16777619); }
    const used = new Set(colorSlots.values());
    const preferred = (hash >>> 0) % chartColors.length;
    slot = preferred;
    for (let offset = 0; offset < chartColors.length; offset += 1) {
      const candidate = (preferred + offset) % chartColors.length;
      if (!used.has(candidate)) { slot = candidate; break; }
    }
    colorSlots.set(key, slot);
  }
  return 'var(--vscode-charts-' + chartColors[slot] + ')';
};
export const whoDisc = (name: string, className?: string) => {
  const disc = node('span', 'who' + (className ? ' ' + className : ''), initials(name));
  disc.style.setProperty('--who', personColor(name));
  disc.setAttribute('aria-hidden', 'true');
  return disc;
};
/** Another room starts with fresh colours and scroll memory. True when the scope changed. */
export const setColorScope = (next: string) => {
  if (colorScope === next) return false;
  colorScope = next;
  colorSlots.clear();
  activityScrollState.clear();
  return true;
};
export const renderSignature = (value: unknown) => {
  const serialized = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < serialized.length; index += 1) {
    hash ^= serialized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return serialized.length + ':' + (hash >>> 0).toString(36);
};
/** Tags a freshly built conversation child with what it rendered, so reconciliation can keep the live node. */
export const signElement = (element: Element, value: unknown) => { renderSignatures.set(element, renderSignature(value)); };
export const reconcileConversationChildren = (box: HTMLElement, desiredChildren: HTMLElement[]) => {
  const previousKeys = ([...box.children] as HTMLElement[]).map(child => child.dataset.timelineKey || '');
  const desiredKeys = desiredChildren.map(child => child.dataset.timelineKey || '');
  const structureChanged = previousKeys.length !== desiredKeys.length || previousKeys.some((key, index) => key !== desiredKeys[index]);
  const existingByKey = new Map(([...box.children] as HTMLElement[])
    .filter(child => child.dataset.timelineKey)
    .map(child => [child.dataset.timelineKey, child]));
  const reconciled = desiredChildren.map(desired => {
    const existing = existingByKey.get(desired.dataset.timelineKey);
    if (!existing || existing.tagName !== desired.tagName) return desired;
    existingByKey.delete(desired.dataset.timelineKey);
    const desiredSignature = renderSignatures.get(desired);
    if (renderSignatures.get(existing) !== desiredSignature) {
      existing.className = desired.className;
      existing.classList.remove('entering');
      // Through the CSSOM: the page's CSP refuses a style attribute written as markup.
      if (desired.hasAttribute('style')) existing.style.cssText = desired.style.cssText;
      else existing.removeAttribute('style');
      existing.replaceChildren(...desired.childNodes);
      renderSignatures.set(existing, desiredSignature);
    }
    return existing;
  });
  const retained = new Set(reconciled);
  let cursor = box.firstElementChild;
  for (const child of reconciled) {
    if (child === cursor) cursor = cursor.nextElementSibling;
    else box.insertBefore(child, cursor);
  }
  for (const child of [...box.children] as HTMLElement[]) {
    if (!retained.has(child)) child.remove();
  }
  return structureChanged;
};
const rememberActivityScroll = (scroller: HTMLElement) => {
  const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  activityScrollState.set(scroller.dataset.activityId!, { scrollTop: scroller.scrollTop, follow: distanceFromBottom < 28 });
};
export const rememberActivityScrollState = (root: ParentNode) => {
  for (const scroller of root.querySelectorAll<HTMLElement>('.steps[data-activity-id]')) if (scroller.clientHeight !== 0) rememberActivityScroll(scroller);
};
export const syncActivityScrollers = () => {
  for (const scroller of elements.conversation.querySelectorAll<HTMLElement>('.steps[data-activity-id]')) {
    const running = scroller.dataset.running === 'true';
    const saved = activityScrollState.get(scroller.dataset.activityId!);
    if (saved?.follow || (!saved && running)) scroller.scrollTop = scroller.scrollHeight;
    else if (saved) scroller.scrollTop = saved.scrollTop;
    if (scroller.dataset.scrollBound !== 'true') {
      scroller.dataset.scrollBound = 'true';
      scroller.addEventListener('scroll', () => rememberActivityScroll(scroller), { passive: true });
    }
  }
};
/** Records whether someone opened or folded `key`, so the choice survives re-renders. */
export const rememberOpen = (expanded: Set<string>, collapsed: Set<string>, key: string, open: boolean) => {
  if (open) { expanded.add(key); collapsed.delete(key); }
  else { expanded.delete(key); collapsed.add(key); }
};
export const enterOnce = (element: Element, seen: Set<string>, key: string) => {
  if (seen.has(key)) return;
  seen.add(key);
  element.classList.add('entering');
};
const restoreSummaryAnchor = (summary: Element, anchorTop: number) => {
  const shift = summary.getBoundingClientRect().top - anchorTop;
  if (Math.abs(shift) > 0.5) elements.conversation.scrollTop += shift;
};
export const toggleDetailsInPlace = (event: Event, details: HTMLDetailsElement, summary: HTMLElement) => {
  event.preventDefault();
  const opening = details.dataset.motionOpen === undefined ? !details.open : details.dataset.motionOpen !== 'true';
  details.dataset.motionOpen = String(opening);
  const anchorTop = summary.getBoundingClientRect().top;
  summary.focus({ preventScroll: true });
  const startHeight = details.getBoundingClientRect().height;
  details.getAnimations().forEach(animation => animation.cancel());
  if (opening) details.open = true;
  const endHeight = opening ? details.scrollHeight : summary.getBoundingClientRect().height;
  if (reducedMotion.matches || Math.abs(endHeight - startHeight) < 1) {
    details.open = opening;
    delete details.dataset.motionOpen;
    restoreSummaryAnchor(summary, anchorTop);
    return opening;
  }
  details.style.overflow = 'hidden';
  const animation = details.animate(
    [{ height: startHeight + 'px' }, { height: endHeight + 'px' }],
    { duration: opening ? 200 : 160, easing: 'cubic-bezier(.2, .8, .2, 1)' },
  );
  const cleanup = () => {
    if (!opening) details.open = false;
    if (details.dataset.motionOpen === String(opening)) delete details.dataset.motionOpen;
    details.style.removeProperty('overflow');
    restoreSummaryAnchor(summary, anchorTop);
  };
  animation.addEventListener('finish', cleanup, { once: true });
  animation.addEventListener('cancel', () => details.style.removeProperty('overflow'), { once: true });
  return opening;
};
/** Opens or folds `preview` under `row`, keeping `row` where it was on screen (now and after the next frame). */
export const togglePreviewInPlace = (preview: HTMLElement, row: HTMLElement, maxHeight = 380) => {
  const anchorTop = row.getBoundingClientRect().top;
  // This view never sets hidden to 'until-found'.
  const opening = preview.dataset.motionOpen === undefined ? preview.hidden as boolean : preview.dataset.motionOpen !== 'true';
  preview.dataset.motionOpen = String(opening);
  const startHeight = preview.getBoundingClientRect().height;
  preview.getAnimations().forEach(animation => animation.cancel());
  if (opening) preview.hidden = false;
  const endHeight = opening ? Math.min(preview.scrollHeight, maxHeight) : 0;
  row.setAttribute('aria-expanded', String(opening));
  const restore = () => { elements.conversation.scrollTop += row.getBoundingClientRect().top - anchorTop; };
  if (reducedMotion.matches) {
    preview.hidden = !opening;
    delete preview.dataset.motionOpen;
  } else {
    preview.style.overflow = 'hidden';
    const animation = preview.animate(
      [{ height: startHeight + 'px', opacity: opening ? 0 : 1 }, { height: endHeight + 'px', opacity: opening ? 1 : 0 }],
      { duration: opening ? 200 : 150, easing: 'cubic-bezier(.2, .8, .2, 1)' },
    );
    animation.addEventListener('finish', () => {
      preview.hidden = !opening;
      if (preview.dataset.motionOpen === String(opening)) delete preview.dataset.motionOpen;
      preview.style.removeProperty('overflow');
    }, { once: true });
    animation.addEventListener('cancel', () => preview.style.removeProperty('overflow'), { once: true });
  }
  // A file expanded near the bottom of the sidebar should reveal its diff.
  // Keep the filename in view even when the patch needs its own scrollbar.
  const reveal = () => {
    if (!opening || preview.hidden || !preview.classList.contains('diff-preview')) return;
    const box = elements.conversation;
    const viewport = box.getBoundingClientRect();
    const clipped = preview.getBoundingClientRect().bottom - viewport.bottom + 20;
    const available = row.getBoundingClientRect().top - viewport.top - 4;
    box.scrollTop += Math.max(0, Math.min(clipped, available));
  };
  restore();
  requestAnimationFrame(() => {
    restore();
    const animation = preview.getAnimations()[0];
    if (animation) animation.addEventListener('finish', reveal, { once: true });
    else reveal();
  });
  return opening;
};
export const smoothScrollToBottom = (box: HTMLElement) => {
  if (scrollAnimationFrame !== undefined) cancelAnimationFrame(scrollAnimationFrame);
  if (reducedMotion.matches) { box.scrollTop = box.scrollHeight; return; }
  const start = box.scrollTop;
  const target = Math.max(0, box.scrollHeight - box.clientHeight);
  const distance = target - start;
  if (Math.abs(distance) < 1) return;
  const startedAt = performance.now();
  const duration = Math.min(240, Math.max(140, Math.abs(distance) * 0.45));
  const tick = (now: number) => {
    const progress = Math.min(1, (now - startedAt) / duration);
    box.scrollTop = start + distance * (1 - Math.pow(1 - progress, 3));
    if (progress < 1) scrollAnimationFrame = requestAnimationFrame(tick);
    else scrollAnimationFrame = undefined;
  };
  scrollAnimationFrame = requestAnimationFrame(tick);
};
