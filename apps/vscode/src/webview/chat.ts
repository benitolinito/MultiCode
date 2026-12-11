/**
 * The MultiCode chat webview. It runs in the webview, not in the extension:
 * it renders the state the extension posts (see `../webview-protocol.ts`) and
 * posts the person's actions back. Bundled to `dist/webview/chat.js` by esbuild.
 */
import type { HostToWebview, WebviewMessage, WebviewState, WebviewTimelineItem } from "../webview-protocol.js";

interface ComposerState { model?: unknown; effort?: unknown }
declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
  getState(): ComposerState | undefined;
  setState(state: ComposerState): void;
};

const vscode = acquireVsCodeApi();
const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const elements = {
  progress: byId('progress'),
  announcer: byId('announcer'),
  dot: byId('dot'),
  back: byId<HTMLButtonElement>('back'),
  room: byId('room'),
  agentName: byId('agentName'),
  people: byId<HTMLButtonElement>('people'),
  peoplePanel: byId('peoplePanel'),
  queue: byId('queue'),
  plan: byId('plan'),
  pending: byId<HTMLButtonElement>('pending'),
  conversation: byId('conversation'),
  composer: byId('composer'),
  prompt: byId<HTMLTextAreaElement>('prompt'),
  model: byId<HTMLSelectElement>('model'),
  effort: byId<HTMLSelectElement>('effort'),
  agentMode: byId<HTMLSelectElement>('agentMode'),
  modelPicker: byId<HTMLLabelElement>('modelPicker'),
  effortPicker: byId<HTMLLabelElement>('effortPicker'),
  modePicker: byId<HTMLLabelElement>('modePicker'),
  modeIcon: byId('modeIcon'),
  send: byId<HTMLButtonElement>('send'),
  copy: byId<HTMLButtonElement>('copy'),
  stop: byId<HTMLButtonElement>('stop'),
  output: byId<HTMLButtonElement>('output'),
  mention: byId<HTMLButtonElement>('mention'),
  mentions: byId('mentions'),
  commands: byId('commands'),
  commandsButton: byId<HTMLButtonElement>('commandsButton'),
  usagePanel: byId('usagePanel'),
  usageChip: byId<HTMLButtonElement>('usageChip'),
  usageText: byId('usageText'),
  contextChip: byId('contextChip'),
  modelGroup: byId('modelGroup'),
};
let state: WebviewState = {
  connection: 'idle',
  participants: [],
  queue: [],
  activeTurnIds: [],
  timeline: [],
  canApprove: false,
  canManageQueue: false,
  canCompact: false,
  canReturnToStart: false,
  undoneTurnIds: [],
  acceptedFiles: [],
};
const savedComposer = vscode.getState() || {};
let selectedModel = typeof savedComposer.model === 'string' ? savedComposer.model : '';
let selectedEffort = typeof savedComposer.effort === 'string' ? savedComposer.effort : '';
let appliedSharedSettings = '';
let modelControlsSignature = '';
let queueSignature = '';
let planSignature = '';
// The checklist starts open in a tall sidebar and folded in a short one, so the conversation keeps
// its room; once someone opens or folds it, that choice sticks.
let planChoice: boolean | undefined;
const planFolded = () => planChoice ?? window.innerHeight < 760;
let peopleSignature = '';
let joinVisible = false;
let editingQueuePromptId = '';
let queuedPromptDraft = '';
const expandedActivities = new Set<string>();
const collapsedActivities = new Set<string>();
const expandedSteps = new Set<string>();
const collapsedSteps = new Set<string>();
const expandedChangeCards = new Set<string>();
const collapsedChangeCards = new Set<string>();
const expandedDiffFiles = new Set<string>();
const seenActivitySteps = new Set<string>();
const seenTimelineItems = new Set<string>();
const seenQueueItems = new Set<string>();
const seenParticipants = new Set<string>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let conversationRenderVersion = 0;
let scrollAnimationFrame: number | undefined = 0;
const renderSignatures = new WeakMap<Element, string | undefined>();
const colorSlots = new Map<string, number>();
const activityScrollState = new Map<string, { scrollTop: number; follow: boolean }>();
let colorScope = '';

function post<T extends WebviewMessage['type']>(type: T, extra?: Omit<Extract<WebviewMessage, { type: T }>, 'type'>): void {
  vscode.postMessage({ type, ...extra } as WebviewMessage);
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] { const value = document.createElement(tag); if (className) value.className = className; if (text !== undefined) value.textContent = text; return value; }
const markdownNode = (className: string, html?: string) => { const value = node('div', className); value.innerHTML = html || ''; return value; };

const iconPaths: Record<string, string> = {
  read: '<path d="M2 3.5c1.9-.1 3.4.4 5 1.5v8.5c-1.6-1.1-3.1-1.6-5-1.5zM14 3.5c-1.9-.1-3.4.4-5 1.5v8.5c1.6-1.1 3.1-1.6 5-1.5z"/>',
  search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>',
  terminal: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="m4.5 6.5 2 1.75-2 1.75M8.5 10h3"/>',
  thinking: '<path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1"/><circle cx="8" cy="8" r="2.2"/>',
  edit: '<path d="m2.75 11.25-.5 2.5 2.5-.5 7.9-7.9-2-2zM9.6 4.4l2 2"/>',
  agent: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3.5 13.5c.6-2.3 2.4-3.6 4.5-3.6s3.9 1.3 4.5 3.6"/>',
  tool: '<path d="M10.2 2.4a3.2 3.2 0 0 0-3.9 4.1L2.6 10.2a1.3 1.3 0 0 0 1.8 1.8l3.7-3.7a3.2 3.2 0 0 0 4.1-3.9l-1.9 1.9-1.6-.4-.4-1.6z"/>',
  autoEdit: '<path d="m3 4 4 4-4 4M8.5 4l4 4-4 4"/>',
  gauge: '<path d="M2.6 11.5a5.6 5.6 0 1 1 10.8 0"/><path d="m8 9.5 2.4-3"/>',
  limit: '<circle cx="8" cy="8" r="6.25"/><path d="M3.6 12.4l8.8-8.8"/>',
  pullRequest: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="12.5" r="1.5"/><path d="M4.5 5v6M11.5 11V6.5A2 2 0 0 0 9.5 4.5H7M8.5 3 7 4.5 8.5 6"/>',
  link: '<path d="M6.5 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8M9.5 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8"/>',
  logs: '<path d="M3 3.5h10M3 6.5h10M3 9.5h6M3 12.5h8"/>',
  plan: '<path d="M5.5 4h7.5M5.5 8h7.5M5.5 12h7.5"/><circle cx="2.75" cy="4" r=".6"/><circle cx="2.75" cy="8" r=".6"/><circle cx="2.75" cy="12" r=".6"/>',
  shield: '<path d="M8 1.75 13.25 4v3.6c0 3-2 5-5.25 6.65C4.75 12.6 2.75 10.6 2.75 7.6V4z"/><path d="m5.75 8 1.6 1.6 3-3.2"/>',
  question: '<circle cx="8" cy="8" r="6.25"/><path d="M6.2 6.2a1.9 1.9 0 0 1 3.7.6c0 1.3-1.9 1.6-1.9 2.8M8 11.6v.1"/>',
  alert: '<circle cx="8" cy="8" r="6.25"/><path d="M8 4.75v3.75M8 11.1v.1"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
  x: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
  pencil: '<path d="m2.75 11.25-.5 2.5 2.5-.5 7.9-7.9-2-2zM9.6 4.4l2 2"/>',
  steer: '<path d="M3 3v4.5a2.5 2.5 0 0 0 2.5 2.5H13M10 7l3 3-3 3"/>',
  chevron: '<path d="m6 4 4 4-4 4"/>',
  files: '<path d="M4 1.75h5l3 3v9.5H4z"/><path d="M9 1.75v3h3M6 9h4M8 7v4"/>',
  stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1.25"/>',
  send: '<path d="M8 13V3.5M4 7.5l4-4 4 4"/>',
  spinner: '<circle class="track" cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5"/>',
  undo: '<path d="M5.5 3.5 2.5 6.5l3 3"/><path d="M2.75 6.5h6.5a3.75 3.75 0 0 1 0 7.5H6.5"/>',
  discard: '<path d="M4.5 3.5 2 6l2.5 2.5"/><path d="M2.5 6h7a3.5 3.5 0 0 1 0 7H8"/>',
  file: '<path d="M4 1.75h5l3 3v9.5H4z"/><path d="M9 1.75v3h3"/>',
  eye: '<path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z"/><circle cx="8" cy="8" r="2"/>',
  people: '<circle cx="6" cy="5.5" r="2.25"/><path d="M1.75 13.25c.4-2.3 2.1-3.75 4.25-3.75s3.85 1.45 4.25 3.75"/><path d="M10.5 3.4a2.1 2.1 0 0 1 0 4.2M12 9.8c1.2.5 2 1.7 2.25 3.45"/>',
};
const icon = (name: string, className?: string): Element => {
  const holder = document.createElement('span');
  holder.innerHTML = '<svg class="i' + (className ? ' ' + className : '') + '" viewBox="0 0 16 16" aria-hidden="true">' + (iconPaths[name] || iconPaths.tool) + '</svg>';
  return holder.firstElementChild as Element;
};
const glyph = (name: string) => {
  const value = node('span', 'glyph');
  value.append(name === 'spinner' ? icon('spinner', 'spinner') : icon(name));
  return value;
};
const chevron = () => icon('chevron', 'chev');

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
const initials = (name: string) => String(name || '').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join('') || '?';
const whoDisc = (name: string, className?: string) => {
  const disc = node('span', 'who' + (className ? ' ' + className : ''), initials(name));
  disc.style.setProperty('--who', personColor(name));
  disc.setAttribute('aria-hidden', 'true');
  return disc;
};

const renderSignature = (value: unknown) => {
  const serialized = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < serialized.length; index += 1) {
    hash ^= serialized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return serialized.length + ':' + (hash >>> 0).toString(36);
};
const reconcileConversationChildren = (box: HTMLElement, desiredChildren: HTMLElement[]) => {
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
      const desiredStyle = desired.getAttribute('style');
      if (desiredStyle === null) existing.removeAttribute('style');
      else existing.setAttribute('style', desiredStyle);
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
const rememberActivityScrollState = (root: ParentNode) => {
  for (const scroller of root.querySelectorAll<HTMLElement>('.steps[data-activity-id]')) {
    if (scroller.clientHeight === 0) continue;
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    activityScrollState.set(scroller.dataset.activityId!, { scrollTop: scroller.scrollTop, follow: distanceFromBottom < 28 });
  }
};
const syncActivityScrollers = () => {
  for (const scroller of elements.conversation.querySelectorAll<HTMLElement>('.steps[data-activity-id]')) {
    const activityId = scroller.dataset.activityId!;
    const running = scroller.dataset.running === 'true';
    const saved = activityScrollState.get(activityId);
    if (saved?.follow || (!saved && running)) scroller.scrollTop = scroller.scrollHeight;
    else if (saved) scroller.scrollTop = saved.scrollTop;
    if (scroller.dataset.scrollBound !== 'true') {
      scroller.dataset.scrollBound = 'true';
      scroller.addEventListener('scroll', () => {
        const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        activityScrollState.set(activityId, { scrollTop: scroller.scrollTop, follow: distanceFromBottom < 28 });
      }, { passive: true });
    }
  }
};
const enterOnce = (element: Element, seen: Set<string>, key: string) => {
  if (seen.has(key)) return;
  seen.add(key);
  element.classList.add('entering');
};
const restoreSummaryAnchor = (summary: Element, anchorTop: number) => {
  const shift = summary.getBoundingClientRect().top - anchorTop;
  if (Math.abs(shift) > 0.5) elements.conversation.scrollTop += shift;
};
const toggleDetailsInPlace = (event: Event, details: HTMLDetailsElement, summary: HTMLElement) => {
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
const togglePreviewInPlace = (preview: HTMLElement, row: Element, maxHeight = 380) => {
  // This view never sets hidden to 'until-found'.
  const opening = preview.dataset.motionOpen === undefined ? preview.hidden as boolean : preview.dataset.motionOpen !== 'true';
  preview.dataset.motionOpen = String(opening);
  const startHeight = preview.getBoundingClientRect().height;
  preview.getAnimations().forEach(animation => animation.cancel());
  if (opening) preview.hidden = false;
  const endHeight = opening ? Math.min(preview.scrollHeight, maxHeight) : 0;
  row.setAttribute('aria-expanded', String(opening));
  if (reducedMotion.matches) {
    preview.hidden = !opening;
    delete preview.dataset.motionOpen;
    return opening;
  }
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
  return opening;
};
const smoothScrollToBottom = (box: HTMLElement) => {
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

const agentName = () => state.agentConfig?.displayName || 'the agent';
const isActivity = (item: WebviewTimelineItem) => item.kind === 'reasoning' || item.kind === 'command' || (item.kind === 'diff' && item.turnId);
const isFailure = (item: WebviewTimelineItem) => item.kind === 'command' && (item.status?.startsWith('exit') || item.status === 'failed' || item.status === 'interrupted');
const clock = (milliseconds: number) => {
  const seconds = Math.max(0, Math.floor((milliseconds || 0) / 1000));
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ' + (seconds % 60) + 's';
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
};
const shortDuration = (milliseconds: number) => {
  if (!Number.isFinite(milliseconds)) return '';
  if (milliseconds < 10000) return (Math.max(0, milliseconds) / 1000).toFixed(1) + 's';
  return clock(milliseconds);
};
const liveTime = (className: string, since: number) => {
  const time = node('span', className + ' num', clock(Date.now() - since));
  time.dataset.since = String(since);
  return time;
};
const baseName = (path: string | undefined) => String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
const shortCommand = (command: string | undefined) => {
  const compact = (command || 'command').replace(/\s+/g, ' ').trim();
  return compact.length > 80 ? compact.slice(0, 77) + '…' : compact;
};
const plural = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);
const messageTime = (timestamp: string) => {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return { short: '', full: '' };
  return {
    short: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date),
    full: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date),
  };
};

// How a step reads in an activity: its glyph, its summary category, and its label.
interface StepPresentation { glyph: string; category: 'read' | 'search' | 'command' | 'edit' | 'other' | 'thinking'; label: string; detail?: string; file?: string }
// Turns a shell command into a readable step: reads and searches get their own verbs.
const commandPresentation = (command: string | undefined, running: boolean): StepPresentation => {
  const compact = shortCommand(command);
  const lower = compact.toLowerCase();
  const isRead = ['cat ', 'sed ', 'head ', 'tail ', 'bat ', 'nl '].some(prefix => lower.startsWith(prefix) || lower.includes(' ' + prefix));
  const pathToken = compact.split(' ').find(token => token.includes('/') || /\.[a-z0-9]+$/i.test(token));
  const cleanPath = pathToken?.replace(/^['\"]+|['\",;:)]+$/g, '');
  if (isRead && cleanPath && !cleanPath.startsWith('-')) return { glyph: 'read', category: 'read', label: (running ? 'Reading ' : 'Read ') + baseName(cleanPath), detail: compact };
  const searchMatch = /(?:^|\s|&&\s*|\|\s*)(rg|grep|git grep|fd|find)\s+(.*)$/.exec(compact);
  if (searchMatch) {
    const query = searchMatch[2].split(' ').find(token => token && !token.startsWith('-'))?.replace(/^['\"]+|['\",;]+$/g, '');
    return { glyph: 'search', category: 'search', label: (running ? 'Searching for ' : 'Searched for ') + (query || 'matches'), detail: compact };
  }
  return { glyph: 'terminal', category: 'command', label: (running ? 'Running ' : 'Ran ') + compact, detail: compact };
};
// Claude tools arrive as a display name plus a "Display name: value" summary.
const toolPresentation = (item: WebviewTimelineItem, running: boolean): StepPresentation => {
  const title = item.title || 'Tool';
  let summary = item.command || '';
  const subagent = summary.startsWith('Subagent · ');
  if (subagent) summary = summary.slice('Subagent · '.length);
  const value = summary.startsWith(title + ': ') ? summary.slice(title.length + 2) : (summary === title ? '' : summary);
  let presentation: StepPresentation;
  switch (title) {
    case 'Shell command': presentation = commandPresentation(value, running); break;
    case 'Read file': presentation = { glyph: 'read', category: 'read', label: (running ? 'Reading ' : 'Read ') + (baseName(value) || 'a file') }; break;
    case 'Edit file': presentation = { glyph: 'edit', category: 'edit', label: (running ? 'Editing ' : 'Edited ') + (baseName(value) || 'a file'), file: value }; break;
    case 'Write file': presentation = { glyph: 'edit', category: 'edit', label: (running ? 'Writing ' : 'Wrote ') + (baseName(value) || 'a file'), file: value }; break;
    case 'Find files': presentation = { glyph: 'search', category: 'search', label: (running ? 'Finding ' : 'Found ') + (value || 'files') }; break;
    case 'Search files': presentation = { glyph: 'search', category: 'search', label: (running ? 'Searching for ' : 'Searched for ') + (value || 'matches') }; break;
    case 'Plan approval': presentation = { glyph: 'plan', category: 'other', label: running ? 'Proposing a plan' : 'Proposed a plan' }; break;
    case 'Question': presentation = { glyph: 'question', category: 'other', label: running ? 'Asking a question' : 'Asked a question' }; break;
    case 'Task': case 'Agent': presentation = { glyph: 'agent', category: 'other', label: (running ? 'Delegating ' : 'Delegated ') + (value || 'a task') }; break;
    default: presentation = { glyph: 'tool', category: 'other', label: title + (value ? ' · ' + value : '') };
  }
  if (subagent) presentation = { ...presentation, glyph: 'agent', label: 'Subagent · ' + presentation.label };
  return { ...presentation, detail: title === 'Shell command' ? value : (value || title) };
};
const stepPresentation = (item: WebviewTimelineItem, running: boolean): StepPresentation => {
  // Like Codex, say what the agent is thinking about; like Claude Code, keep the thought itself folded away.
  if (item.kind === 'reasoning') {
    const label = item.headline ? (running ? item.headline + '…' : 'Thought · ' + item.headline) : (running ? 'Thinking' : 'Thought');
    return { glyph: 'thinking', category: 'thinking', label };
  }
  if (item.id.startsWith('tool:')) return toolPresentation(item, running);
  return commandPresentation(item.command, running);
};
const activitySummary = (items: WebviewTimelineItem[], diff: WebviewTimelineItem | undefined) => {
  const counts = { read: 0, search: 0, command: 0, edit: new Set<string>(), other: 0, thinking: 0 };
  for (const item of items) {
    if (item.kind === 'diff') continue;
    const presentation = stepPresentation(item, false);
    if (presentation.category === 'edit') counts.edit.add(presentation.file || item.id);
    else counts[presentation.category] += 1;
  }
  const edited = diff?.changes?.files?.length || counts.edit.size;
  const parts: string[] = [];
  if (counts.read) parts.push('read ' + plural(counts.read, 'file', 'files'));
  if (edited) parts.push('edited ' + plural(edited, 'file', 'files'));
  if (counts.search) parts.push(plural(counts.search, 'search', 'searches'));
  if (counts.command) parts.push('ran ' + plural(counts.command, 'command', 'commands'));
  if (counts.other) parts.push(plural(counts.other, 'other step', 'other steps'));
  const label = parts.length ? parts.join(', ') : (counts.thinking ? 'thought' : 'worked');
  return label[0].toUpperCase() + label.slice(1);
};
const effortLabel = (effort: string) => ({ none: 'No reasoning', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' } as Record<string, string>)[effort] || effort;
const rememberComposer = () => vscode.setState({ model: selectedModel, effort: selectedEffort });

function renderModelControls() {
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
  elements.model.replaceChildren();
  const modelOptions = models.length ? models : [{ model: selectedModel, displayName: selectedModel || 'Default model' }];
  for (const model of modelOptions) {
    const option = node('option', '', model.displayName || model.model); option.value = model.model || ''; option.title = ('description' in model ? model.description : undefined) || model.displayName || '';
    elements.model.append(option);
  }
  elements.model.value = selectedModel;
  elements.model.title = selected?.description || 'Model';
  elements.modelPicker.classList.toggle('hidden', config?.capabilities?.modelSelection === false || !config);

  elements.effort.replaceChildren();
  for (const effort of efforts) {
    const option = node('option', '', effortLabel(effort.reasoningEffort)); option.value = effort.reasoningEffort; option.title = effort.description || effortLabel(effort.reasoningEffort);
    elements.effort.append(option);
  }
  elements.effort.value = selectedEffort;
  elements.effort.title = 'Reasoning: ' + (efforts.find(option => option.reasoningEffort === selectedEffort)?.description || effortLabel(selectedEffort));
  elements.effortPicker.classList.toggle('hidden', config?.capabilities?.effortSelection === false || !config);
  elements.modelGroup.classList.toggle('hidden', elements.modelPicker.classList.contains('hidden') && elements.effortPicker.classList.contains('hidden'));
  elements.model.disabled = !enabled;
  elements.effort.disabled = !enabled || !efforts.length;

  const modeLabels: Record<string, string> = { ask: 'Ask first', 'auto-edit': 'Auto-edit', plan: 'Plan' };
  const modeTitles: Record<string, string> = { ask: 'Ask before every edit and command', 'auto-edit': 'Edit workspace files without asking; commands still ask', plan: 'Read-only until someone approves the plan' };
  elements.agentMode.replaceChildren();
  for (const mode of Object.keys(modeLabels)) { const option = node('option', '', modeLabels[mode]); option.value = mode; option.title = modeTitles[mode]; elements.agentMode.append(option); }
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

function renderHeader() {
  const labels = { idle: 'Not connected', starting: 'Connecting', connected: 'Connected', stopping: 'Stopping', error: 'Connection problem' };
  elements.dot.className = 'status ' + state.connection;
  elements.dot.setAttribute('aria-label', labels[state.connection] || state.connection);
  elements.dot.title = labels[state.connection] || state.connection;
  elements.room.textContent = state.connection === 'idle'
    ? 'MultiCode'
    : (state.roomLabel || (state.mode === 'host' ? 'Starting room…' : 'Joining room…'));
  elements.room.title = state.roomId ? 'Room ' + state.roomId : '';
  elements.agentName.textContent = state.connection !== 'idle' && state.agentConfig?.displayName ? state.agentConfig.displayName : '';
  elements.back.hidden = !state.canReturnToStart;
  elements.copy.hidden = !(state.mode === 'host' && state.connection === 'connected');
  elements.stop.hidden = !['starting', 'connected', 'stopping', 'error'].includes(state.connection);
  const stopLabel = state.mode === 'host' ? 'Stop room' : 'Leave room';
  elements.stop.title = stopLabel; elements.stop.setAttribute('aria-label', stopLabel);
}

function renderPeople() {
  const cap = window.innerWidth <= 340 ? 2 : 4;
  const signature = renderSignature([state.participants, cap, state.usageSummary]);
  if (signature === peopleSignature) return;
  peopleSignature = signature;
  elements.people.replaceChildren();
  const visible = state.participants.length > cap + 1 ? state.participants.slice(0, cap) : state.participants;
  // The discs are a summary; the button opens the People panel with each person's role.
  for (const person of visible) {
    const disc = whoDisc(person.name, person.host ? 'is-host' : '');
    enterOnce(disc, seenParticipants, person.name);
    elements.people.append(disc);
  }
  const hidden = state.participants.slice(visible.length);
  if (hidden.length) elements.people.append(node('span', 'who more', '+' + hidden.length));
  const count = state.participants.length;
  const label = plural(count, 'person', 'people') + ' in this room: ' + state.participants.map(person => person.name + (person.host ? ' (host)' : '')).join(', ');
  elements.people.setAttribute('aria-label', label + '. Show people' + (state.mode === 'host' ? ' and roles' : ''));
  elements.people.title = label + (state.usageSummary ? '\nThis room: ' + state.usageSummary : '');
  if (!count) closePeople();
  else if (!elements.peoplePanel.hidden) renderPeoplePanel();
}

// People: who is here and what each person may do. The host can change it.
function roleSummary(person: WebviewState['participants'][number]) {
  if (person.host) return 'Host';
  if (person.canReview) return person.canPrompt ? 'Can prompt and review' : 'Can review';
  return person.canPrompt ? 'Can prompt' : 'Watching';
}
function renderPeoplePanel() {
  const isHost = state.mode === 'host' && state.connection === 'connected';
  const head = node('div', 'people-head');
  head.append(node('strong', '', 'People'), node('span', '', plural(state.participants.length, 'person', 'people')));
  const rows: HTMLElement[] = [];
  for (const person of state.participants) {
    const row = node('div', 'person');
    const name = node('div', 'person-name', person.name);
    if (person.self) name.append(node('span', '', ' (you)'));
    const disc = whoDisc(person.name, person.host ? 'is-host' : '');
    row.append(disc, name);
    const detail = [roleSummary(person), !person.host && !person.synced ? 'syncing' : '', person.usage || ''].filter(Boolean).join(' · ');
    row.append(node('div', 'person-detail', detail));
    if (isHost && !person.host) {
      const roles = node('div', 'person-roles');
      const toggle = (capability: string, text: string, checked: boolean, hint: string) => {
        const label = node('label');
        const box = node('input');
        box.type = 'checkbox';
        box.checked = checked;
        box.title = hint;
        box.addEventListener('change', () => post('setRole', { participantIds: person.ids, capability, grant: box.checked }));
        label.append(box, document.createTextNode(text));
        label.title = hint;
        return label;
      };
      roles.append(
        toggle('prompter', 'Can prompt', person.canPrompt, 'Send prompts, and edit, steer, or stop queued ones'),
        toggle('reviewer', 'Can review', person.canReview, 'Approve commands, edits, and plans; undo and accept changes'),
      );
      row.append(roles);
    }
    rows.push(row);
  }
  const foot = node('div', 'people-foot', isHost ? 'Changes apply right away. Everyone can watch.' : 'The host decides who can prompt and review.');
  elements.peoplePanel.replaceChildren(head, ...rows, foot);
}
function openPeople() {
  if (!state.participants.length) return;
  closeUsage(); closeCommands(); closeMentions();
  renderPeoplePanel();
  elements.peoplePanel.hidden = false;
  elements.people.setAttribute('aria-expanded', 'true');
  elements.peoplePanel.querySelector<HTMLElement>('input')?.focus();
}
function closePeople() {
  if (elements.peoplePanel.hidden) return;
  elements.peoplePanel.hidden = true;
  elements.people.setAttribute('aria-expanded', 'false');
}
elements.people.addEventListener('click', () => { if (elements.peoplePanel.hidden) openPeople(); else closePeople(); });
document.addEventListener('mousedown', event => {
  if (!elements.peoplePanel.hidden && !elements.peoplePanel.contains(event.target as Node) && !elements.people.contains(event.target as Node)) closePeople();
});
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !elements.peoplePanel.hidden) { closePeople(); elements.people.focus(); } });

function renderPlan() {
  const plan = state.connection === 'connected' ? state.plan : undefined;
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

function renderQueue() {
  const count = state.queue.length;
  if (editingQueuePromptId && !state.queue.some(item => item.id === editingQueuePromptId)) { editingQueuePromptId = ''; queuedPromptDraft = ''; }
  const steering = state.agentConfig?.capabilities?.steering !== false;
  const signature = renderSignature([state.queue, state.canManageQueue, editingQueuePromptId, Boolean(state.activeTurnIds?.length), steering]);
  if (signature === queueSignature) return;
  queueSignature = signature;
  const activeEditor = elements.queue.querySelector('textarea');
  const selection = activeEditor && document.activeElement === activeEditor ? [activeEditor.selectionStart, activeEditor.selectionEnd] : undefined;
  elements.queue.className = count ? 'visible' : '';
  elements.queue.replaceChildren();
  if (!count) return;

  const head = node('div', 'queue-head');
  head.append(node('strong', '', 'Up next'), node('span', 'num', String(count)), node('span', 'spacer'), node('span', '', 'Runs in order'));
  const list = node('div', 'queue-list');
  list.setAttribute('role', 'list');
  for (const item of state.queue) {
    const entry = node('div', 'queue-item');
    entry.setAttribute('role', 'listitem');
    enterOnce(entry, seenQueueItems, item.id);
    const row = node('div', 'queue-row');
    const text = node('span', 'queue-text', item.text);
    const settings = [item.model, item.effort ? effortLabel(item.effort) : ''].filter(Boolean).join(' · ');
    text.title = item.name + ': ' + item.text + (settings ? '\n' + settings : '');
    const disc = whoDisc(item.name);
    disc.title = item.name;
    const editing = state.canManageQueue && editingQueuePromptId === item.id;
    row.append(disc, editing ? node('span', 'queue-text queue-editing', 'Editing ' + item.name + '’s prompt') : text);
    if (state.canManageQueue && !editing) {
      const actions = node('div', 'queue-actions');
      if (steering) {
        const steer = node('button', 'steer', 'Steer');
        steer.prepend(icon('steer'));
        steer.title = state.activeTurnIds?.length ? 'Send this into the turn that is running now' : 'Steering works while the agent is running';
        steer.disabled = !state.activeTurnIds?.length;
        steer.addEventListener('click', () => post('queueSteer', { promptId: item.id }));
        actions.append(steer);
      }
      const edit = node('button', 'icon'); edit.append(icon('pencil'));
      edit.title = 'Edit'; edit.setAttribute('aria-label', 'Edit queued prompt from ' + item.name);
      edit.addEventListener('click', () => { editingQueuePromptId = item.id; queuedPromptDraft = item.text; renderQueue(); });
      const remove = node('button', 'icon'); remove.append(icon('x'));
      remove.title = 'Remove'; remove.setAttribute('aria-label', 'Remove queued prompt from ' + item.name);
      remove.addEventListener('click', () => post('queueRemove', { promptId: item.id }));
      actions.append(edit, remove);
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
      const save = node('button', '', 'Save');
      const close = () => { editingQueuePromptId = ''; queuedPromptDraft = ''; renderQueue(); };
      const commit = () => {
        const value = queuedPromptDraft.trim();
        if (!value) return;
        post('queueUpdate', { promptId: item.id, text: value, model: item.model, effort: item.effort });
        close();
      };
      textarea.addEventListener('input', () => { queuedPromptDraft = textarea.value; save.disabled = !queuedPromptDraft.trim(); });
      textarea.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); commit(); }
      });
      cancel.addEventListener('click', close);
      save.disabled = !queuedPromptDraft.trim();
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
  }
  elements.queue.append(head, list);
}

function renderStep(item: WebviewTimelineItem) {
  const stepFailed = isFailure(item);
  const stepRunning = item.status === 'running';
  const entering = !seenActivitySteps.has(item.id);
  seenActivitySteps.add(item.id);
  const step = node('details', 'step' + (stepFailed ? ' failed' : '') + (stepRunning ? ' running' : '') + (entering ? ' entering' : ''));
  if ((stepFailed && !collapsedSteps.has(item.id)) || expandedSteps.has(item.id)) step.setAttribute('open', '');
  const presentation = stepPresentation(item, stepRunning);
  let label = presentation.label;
  if (stepFailed) label += item.status === 'interrupted' ? ' · interrupted' : ' · failed' + (item.status?.startsWith('exit') ? ' (' + item.status + ')' : '');
  const summary = node('summary');
  summary.title = presentation.detail || label;
  let time;
  if (stepRunning) {
    const since = Date.parse(item.timestamp);
    time = Number.isFinite(since) ? liveTime('step-time', since) : node('span', 'step-time');
  } else time = node('span', 'step-time num', item.durationMs !== undefined ? shortDuration(item.durationMs) : '');
  summary.append(glyph(stepRunning ? 'spinner' : (stepFailed ? 'alert' : presentation.glyph)), node('span', 'step-label', label), time, chevron());
  const remember = (open: boolean) => {
    if (open) { expandedSteps.add(item.id); collapsedSteps.delete(item.id); }
    else { expandedSteps.delete(item.id); collapsedSteps.add(item.id); }
  };
  summary.addEventListener('click', event => {
    remember(toggleDetailsInPlace(event, step, summary));
    requestAnimationFrame(syncActivityScrollers);
  });
  step.addEventListener('toggle', () => remember(step.open));
  if (item.kind === 'reasoning') step.append(summary, markdownNode('step-markdown markdown', item.markdownHtml || '<p>No reasoning summary.</p>'));
  else {
    // Only real shell commands get a prompt line; tool steps show their target instead.
    const shell = !item.id.startsWith('tool:') || item.title === 'Shell command';
    const command = shell ? (item.id.startsWith('tool:') ? (presentation.detail || '') : (item.command || '')) : '';
    const header = command ? '$ ' + command + '\n' : '';
    const body = item.text || (stepRunning ? 'Waiting for output…' : (shell ? 'No output.' : (presentation.detail || 'Done.')));
    step.append(summary, node('pre', 'step-output', header + body));
  }
  return step;
}

function renderChanges(item: WebviewTimelineItem, latest: boolean) {
  const key = item.id;
  const files = item.changes!.files;
  // A div rather than <details>: the Review button cannot live inside a <summary>.
  const details = node('div', 'changes');
  const open = expandedChangeCards.has(key) || (latest && !collapsedChangeCards.has(key));
  const head = node('div', 'changes-head');
  const summary = node('button', 'changes-toggle');
  summary.setAttribute('aria-expanded', String(open));
  const totals = node('span', 'totals num');
  totals.append(node('span', 'add', '+' + item.changes!.additions), node('span', 'del', '−' + item.changes!.deletions));
  const review = node('button', 'secondary review');
  review.append(icon('eye'), node('span', 'action-label review-label', 'Review'));
  review.setAttribute('aria-label', 'Review');
  review.title = 'Open Source Control';
  review.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('reviewChanges'); });
  summary.append(glyph('files'), node('span', 'changes-title', plural(files.length, 'file', 'files') + ' changed'), totals, node('span', 'spacer'), chevron());
  const pullRequest = latest && state.mode === 'host' && state.connection === 'connected' ? node('button', 'secondary pull-request') : undefined;
  if (pullRequest) {
    // In a narrow sidebar the label folds away and the icon stays, so the "N files changed" title keeps its room.
    pullRequest.append(icon('pullRequest'), node('span', 'action-label', 'Pull request'));
    pullRequest.setAttribute('aria-label', 'Pull request');
    pullRequest.title = "Open a draft pull request with the room's changes, crediting everyone who prompted";
    pullRequest.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('openPullRequest'); });
  }
  summary.setAttribute('aria-label', plural(files.length, 'file', 'files') + ' changed, ' + item.changes!.additions + ' additions, ' + item.changes!.deletions + ' deletions');
  head.append(summary);
  const turnUndone = Boolean(item.turnId && (state.undoneTurnIds || []).includes(item.turnId));
  if (turnUndone) {
    head.append(node('span', 'undone-label', 'Undone'));
  } else if (item.turnId && item.turnId === state.undoableTurnId && state.canApprove) {
    const undo = node('button', 'secondary undo');
    undo.append(icon('undo'), node('span', 'action-label', 'Undo'));
    undo.setAttribute('aria-label', 'Undo');
    undo.title = 'Undo the files this turn changed';
    undo.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('undoTurn', { turnId: item.turnId }); });
    head.append(undo);
  }
  head.append(review);
  if (pullRequest) head.append(pullRequest);
  // Diffs are against HEAD, so per-file accept and revert only act on the newest card.
  const fileActions = latest && !turnUndone && state.canApprove && state.connection === 'connected';
  const accepted = new Set(state.acceptedFiles || []);
  const remember = (isOpen: boolean) => {
    if (isOpen) { expandedChangeCards.add(key); collapsedChangeCards.delete(key); }
    else { expandedChangeCards.delete(key); collapsedChangeCards.add(key); }
  };

  const list = node('div', 'change-files');
  const template = node('div');
  template.innerHTML = item.diffHtml || '';
  const sections = new Map([...template.querySelectorAll('.diff-file-preview')].map(section => [section.querySelector('.diff-file-heading')?.textContent || '', section]));
  for (const file of files) {
    const entry = node('div', 'change-file-entry');
    const line = node('div', 'change-file-row');
    const row = node('button', 'change-file');
    line.append(row);
    if (fileActions) {
      const actions = node('div', 'file-actions');
      if (!accepted.has(file.path)) {
        const accept = node('button', 'icon file-action');
        accept.append(icon('check'));
        accept.title = 'Accept (stage) ' + file.path;
        accept.setAttribute('aria-label', 'Accept ' + file.path);
        accept.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('acceptFile', { file: file.path }); });
        actions.append(accept);
      }
      const revert = node('button', 'icon file-action danger');
      revert.append(icon('discard'));
      revert.title = 'Discard changes to ' + file.path;
      revert.setAttribute('aria-label', 'Discard changes to ' + file.path);
      revert.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('revertFile', { file: file.path }); });
      actions.append(revert);
      line.append(actions);
    }
    const section = sections.get(file.path);
    const separator = file.path.lastIndexOf('/');
    const path = node('span', 'change-path');
    if (separator >= 0) path.append(node('span', 'change-file-dir', file.path.slice(0, separator + 1)));
    path.append(node('span', 'change-file-name', file.path.slice(separator + 1)));
    path.title = file.path;
    row.append(section ? chevron() : node('span'), path);
    if (accepted.has(file.path)) {
      // Its own grid column, so the counts stay aligned with the other rows.
      const badge = node('span', 'file-accepted');
      badge.append(icon('check'), node('span', '', 'Staged'));
      row.classList.add('staged');
      row.append(badge);
    }
    if (file.binary) row.append(node('span', 'change-binary', 'Binary'));
    else row.append(node('span', 'change-count add num', file.additions ? '+' + file.additions : ''), node('span', 'change-count del num', file.deletions ? '−' + file.deletions : ''));
    if (section) {
      const previewKey = key + ':' + file.path;
      const preview = node('div', 'diff-preview');
      preview.append(section.cloneNode(true));
      const isOpen = expandedDiffFiles.has(previewKey);
      preview.hidden = !isOpen;
      row.setAttribute('aria-expanded', String(isOpen));
      row.title = 'Show changes in ' + file.path;
      row.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        const anchorTop = row.getBoundingClientRect().top;
        if (togglePreviewInPlace(preview, row)) expandedDiffFiles.add(previewKey); else expandedDiffFiles.delete(previewKey);
        row.focus({ preventScroll: true });
        const restore = () => { elements.conversation.scrollTop += row.getBoundingClientRect().top - anchorTop; };
        restore(); requestAnimationFrame(restore);
      });
      entry.append(line, preview);
    } else {
      row.title = 'Open ' + file.path;
      row.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('openChangedFile', { file: file.path }); });
      entry.append(line);
    }
    list.append(entry);
  }
  const truncated = template.querySelector('.diff-preview-truncated');
  if (truncated) list.append(truncated.cloneNode(true));
  list.hidden = !open;
  summary.addEventListener('click', () => {
    const anchorTop = summary.getBoundingClientRect().top;
    remember(togglePreviewInPlace(list, summary, 4000));
    const restore = () => { elements.conversation.scrollTop += summary.getBoundingClientRect().top - anchorTop; };
    restore(); requestAnimationFrame(restore);
  });
  details.append(head, list);
  return details;
}

function renderPlainDiff(item: WebviewTimelineItem) {
  const details = node('details', 'plain');
  const summary = node('summary', '', (item.title || 'Workspace changes') + (item.status && item.status !== 'completed' ? ' · ' + item.status : ''));
  summary.addEventListener('click', event => toggleDetailsInPlace(event, details, summary));
  details.append(summary, node('pre', '', item.text));
  return details;
}

function renderActivity(items: WebviewTimelineItem[], running: boolean, activityId: string, latestChanges: string | undefined) {
  const failed = items.some(isFailure);
  const times = items.map(item => Date.parse(item.startedAt || item.timestamp)).filter(Number.isFinite);
  const startedAt = times.length ? Math.min(...times) : NaN;
  const finishedTimes = items.map(item => Date.parse(item.finishedAt || '')).filter(Number.isFinite);
  const finishedAt = finishedTimes.length ? Math.max(...finishedTimes) : NaN;
  const diff = [...items].reverse().find(item => item.kind === 'diff');
  const steps = items.filter(item => item.kind !== 'diff');
  const current = running ? [...steps].reverse().find(item => item.status === 'running') : undefined;
  const fragment: HTMLElement[] = [];

  // Thinking on its own reads like Claude Code's extension: a dotted "Thought for 2s" line that opens to the thought.
  if (steps.length && steps.every(item => item.kind === 'reasoning')) for (const item of steps) fragment.push(renderThought(item));
  else if (steps.length) {
    const details = node('details', 'activity' + (running ? ' running' : '') + (failed ? ' failed' : ''));
    if ((running && !collapsedActivities.has(activityId)) || (!running && expandedActivities.has(activityId))) details.setAttribute('open', '');
    let label;
    let timeNode;
    if (running) {
      label = current ? stepPresentation(current, true).label : 'Working';
      timeNode = Number.isFinite(startedAt) ? liveTime('activity-time', startedAt) : node('span');
    } else {
      label = activitySummary(items, diff);
      if (failed) label += ' · ' + plural(items.filter(isFailure).length, 'step', 'steps') + ' failed';
      timeNode = node('span', 'activity-time num', Number.isFinite(startedAt) && Number.isFinite(finishedAt) ? clock(finishedAt - startedAt) : '');
    }
    const summary = node('summary');
    summary.append(glyph(running ? 'spinner' : (failed ? 'alert' : 'check')));
    if (running) {
      // Open, the running step below carries the live label; collapsed, the summary does.
      summary.append(node('span', 'activity-label when-open', 'Working · ' + plural(steps.length, 'step', 'steps')), node('span', 'activity-label when-closed', label));
    } else summary.append(node('span', 'activity-label', label));
    summary.append(timeNode, chevron());
    summary.setAttribute('aria-label', label + ', ' + plural(steps.length, 'step', 'steps'));
    const remember = (open: boolean) => {
      if (open) { expandedActivities.add(activityId); collapsedActivities.delete(activityId); }
      else { expandedActivities.delete(activityId); collapsedActivities.add(activityId); }
    };
    summary.addEventListener('click', event => {
      remember(toggleDetailsInPlace(event, details, summary));
      requestAnimationFrame(syncActivityScrollers);
    });
    details.addEventListener('toggle', () => remember(details.open));
    const list = node('div', 'steps');
    list.dataset.activityId = activityId;
    list.dataset.running = String(running);
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'Agent steps');
    for (const item of steps) list.append(renderStep(item));
    details.append(summary, list);
    fragment.push(details);
  }
  if (diff?.changes?.files?.length) fragment.push(renderChanges(diff, diff.id === latestChanges));
  else if (diff && diff.text && diff.text !== 'No tracked workspace changes.') fragment.push(renderPlainDiff(diff));
  return fragment;
}

function renderThought(item: WebviewTimelineItem) {
  const running = item.status === 'running';
  const label = running ? (item.headline ? item.headline + '…' : 'Thinking…') : 'Thought for ' + clock(item.durationMs || 0);
  const text = (item.text || '').trim();
  const dot = node('span', 'dot');
  // Some models keep their thinking private; then there's nothing to open.
  if (!text) {
    const row = node('div', 'thought' + (running ? ' running' : ''));
    row.append(dot, node('span', 'thought-label', label));
    return row;
  }
  const details = node('details', 'thought' + (running ? ' running' : ''));
  if (expandedSteps.has(item.id)) details.setAttribute('open', '');
  const summary = node('summary');
  summary.append(dot, node('span', 'thought-label', label), chevron());
  summary.addEventListener('click', event => {
    if (toggleDetailsInPlace(event, details, summary)) expandedSteps.add(item.id); else expandedSteps.delete(item.id);
  });
  details.append(summary, markdownNode('thought-body markdown', item.markdownHtml));
  return details;
}

function decisionShell(item: WebviewTimelineItem, iconName: string, title: string, pending: boolean) {
  // The focus ring means "this is waiting on you"; someone who can only watch sees the same decision without it.
  const wrap = node('div', 'decision' + (pending ? ' pending' + (state.canApprove ? '' : ' observing') : ' settled'));
  const body = node('div', 'decision-body');
  const head = node('div', 'decision-head');
  head.append(icon(iconName), node('div', 'decision-title', title));
  const stateLabels: Record<string, string> = { approved: 'Allowed', declined: 'Denied', cancelled: 'Stopped', answered: 'Answered', resolving: 'Sending…' };
  if (item.status && item.status !== 'pending') head.append(node('span', 'decision-state ' + item.status, stateLabels[item.status] || item.status));
  body.append(head);
  wrap.append(body);
  return { wrap, body };
}

function renderApproval(item: WebviewTimelineItem) {
  const approval: Partial<NonNullable<WebviewTimelineItem['approval']>> = item.approval || {};
  const pending = item.status === 'pending';
  const command = typeof approval.command === 'string' && approval.command ? approval.command : '';
  const isPlan = approval.toolName === 'ExitPlanMode';
  const title = isPlan ? (pending ? 'Approve this plan?' : 'Plan')
    : command ? (pending ? 'Run this command?' : 'Command')
    : (approval.title || (agentName() + ' wants to continue'));
  const { wrap, body } = decisionShell(item, isPlan ? 'plan' : command ? 'terminal' : 'shield', title, pending);
  wrap.dataset.decision = pending ? 'pending' : '';
  if (command) body.append(node('pre', 'decision-command', command));
  else if (approval.summary && approval.summary !== approval.title) body.append(node('div', 'decision-meta', approval.summary));
  if (isPlan && item.planHtml && (pending || expandedSteps.has(item.id))) body.append(markdownNode('markdown', item.planHtml));
  if (approval.cwd && pending) { const cwd = node('div', 'decision-meta', approval.cwd); cwd.title = approval.cwd; body.append(cwd); }
  if (approval.reason && pending) body.append(node('div', 'decision-reason', approval.reason));
  if (!command && !approval.summary && !approval.title && !approval.reason && pending) body.append(node('div', 'decision-reason', item.text));
  if (pending && state.canApprove && item.approval) {
    const actions = node('div', 'decision-actions');
    const allow = node('button', '', isPlan ? 'Approve plan' : 'Allow');
    allow.addEventListener('click', () => post('approval', { requestId: item.approval!.requestId, decision: 'accept' }));
    const deny = node('button', 'secondary', isPlan ? 'Keep planning' : 'Deny');
    deny.addEventListener('click', () => post('approval', { requestId: item.approval!.requestId, decision: 'decline' }));
    const cancel = node('button', 'ghost', 'Stop turn');
    cancel.title = 'Deny and end this turn';
    cancel.addEventListener('click', () => post('approval', { requestId: item.approval!.requestId, decision: 'cancel' }));
    actions.append(allow, deny, node('span', 'spacer'), cancel);
    wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to decide.'));
  return wrap;
}

type QuestionGroup = { question: NonNullable<WebviewTimelineItem['input']>['questions'][number]; group: HTMLInputElement[]; freeform: HTMLTextAreaElement | undefined };
function renderInput(item: WebviewTimelineItem) {
  const request = item.input;
  const pending = item.status === 'pending';
  const { wrap, body } = decisionShell(item, 'question', pending ? agentName() + ' has a question' : 'Question', pending);
  wrap.dataset.decision = pending ? 'pending' : '';
  const controls: QuestionGroup[] = [];
  for (const question of request?.questions || []) {
    const section = node('div', 'question');
    section.append(node('strong', '', question.question));
    if (!pending) {
      const answer = request?.answers?.[question.id];
      section.append(node('div', 'decision-reason', Array.isArray(answer) ? answer.join(', ') : (answer || (item.status === 'cancelled' ? 'Cancelled' : 'No answer'))));
      body.append(section);
      continue;
    }
    const group: HTMLInputElement[] = [];
    for (const option of question.options || []) {
      const label = node('label', 'option');
      const control = document.createElement('input');
      control.type = question.multiSelect ? 'checkbox' : 'radio';
      control.name = 'question-' + item.id + '-' + question.id;
      control.value = option.label;
      control.disabled = !state.canApprove;
      const copy = node('span', '', option.label);
      if (option.description) copy.append(node('small', '', option.description));
      label.append(control, copy); section.append(label); group.push(control);
    }
    let freeform: HTMLTextAreaElement | undefined;
    if (question.allowFreeform && state.canApprove) {
      freeform = node('textarea', 'freeform');
      freeform.placeholder = 'Or write your own answer';
      freeform.setAttribute('aria-label', 'Your own answer to: ' + question.question);
      section.append(freeform);
    }
    controls.push({ question, group, freeform });
    body.append(section);
  }
  if (request && state.canApprove && pending) {
    const actions = node('div', 'decision-actions');
    const submit = node('button', '', 'Send answer');
    submit.addEventListener('click', () => {
      const answers: Record<string, string | string[]> = {};
      for (const entry of controls) {
        const selected = entry.group.filter(control => control.checked).map(control => control.value);
        const freeform = entry.freeform?.value.trim();
        if (freeform) answers[entry.question.id] = freeform;
        else if (entry.question.multiSelect) answers[entry.question.id] = selected;
        else if (selected[0]) answers[entry.question.id] = selected[0];
      }
      post('input', { requestId: request.requestId, answers });
    });
    const skip = node('button', 'ghost', 'Skip');
    skip.title = 'Dismiss without answering';
    skip.addEventListener('click', () => post('input', { requestId: request.requestId, answers: null }));
    actions.append(submit, node('span', 'spacer'), skip);
    wrap.append(actions);
  } else if (pending) wrap.append(node('div', 'decision-waiting', 'Waiting for the host or a reviewer to answer.'));
  return wrap;
}

function renderItem(item: WebviewTimelineItem, latestChanges: string | undefined) {
  const wrap = node('article', 'item ' + item.kind);
  wrap.dataset.timelineKey = item.id;
  renderSignatures.set(wrap, renderSignature([item, state.agentConfig?.displayName, item.id === latestChanges, state.canApprove, state.connection, state.undoableTurnId, state.undoneTurnIds, state.acceptedFiles]));
  enterOnce(wrap, seenTimelineItems, item.id);
  if (item.kind === 'input') { wrap.append(renderInput(item)); return wrap; }
  if (item.kind === 'approval') { wrap.append(renderApproval(item)); return wrap; }
  if (item.kind === 'user') {
    const name = item.title || 'You';
    const byline = node('div', 'byline');
    const formatted = messageTime(item.timestamp);
    const time = node('time', '', formatted.short);
    time.dateTime = item.timestamp; time.title = formatted.full;
    byline.append(whoDisc(name), node('strong', '', name), time);
    wrap.append(byline, markdownNode('bubble markdown', item.markdownHtml));
    return wrap;
  }
  if (item.kind === 'assistant') {
    const body = markdownNode('markdown', item.markdownHtml);
    body.title = messageTime(item.timestamp).full;
    wrap.append(body);
    return wrap;
  }
  if (item.kind === 'diff') {
    wrap.append(item.changes?.files?.length ? renderChanges(item, item.id === latestChanges) : renderPlainDiff(item));
    return wrap;
  }
  if (item.kind === 'error') {
    const text = node('div', 'error-text', (item.title ? item.title + ': ' : '') + item.text);
    wrap.setAttribute('role', 'alert');
    wrap.append(icon('alert'), text);
    return wrap;
  }
  wrap.append(node('span', '', (item.title ? item.title + ': ' : '') + item.text));
  return wrap;
}

function renderEmpty() {
  const empty = node('section', 'empty');
  empty.dataset.timelineKey = 'empty';
  renderSignatures.set(empty, renderSignature(['empty', joinVisible]));
  const logo = node('img');
  logo.src = document.body.dataset.logo ?? '';
  logo.alt = '';
  empty.append(logo, node('h2', '', 'One agent, your whole team'), node('p', '', 'Host a Codex or Claude room from this workspace, or join a teammate’s room with their invite.'));
  const actions = node('div', 'actions');
  const host = node('button', '', 'Host a room'); host.addEventListener('click', () => post('host'));
  const join = node('button', 'secondary', 'Join a room');
  join.setAttribute('aria-expanded', String(joinVisible));
  join.addEventListener('click', () => { joinVisible = !joinVisible; renderConversation(); if (joinVisible) requestAnimationFrame(() => elements.conversation.querySelector<HTMLInputElement>('.join-form input')?.focus()); });
  actions.append(host, join); empty.append(actions);
  const form = node('div', 'join-form' + (joinVisible ? ' visible' : ''));
  const input = node('input'); input.placeholder = 'Paste invite code'; input.setAttribute('aria-label', 'Invite code'); input.spellcheck = false;
  const submit = node('button', '', 'Join'); submit.addEventListener('click', () => post('join', { token: input.value }));
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) submit.click(); });
  form.append(input, submit); empty.append(form);
  return empty;
}

function renderWorking(since: number, label: string) {
  const wrap = node('article', 'item activity');
  wrap.dataset.timelineKey = 'working';
  renderSignatures.set(wrap, renderSignature(['working', since, label]));
  const details = node('details', 'activity running');
  const summary = node('summary');
  summary.tabIndex = -1;
  summary.append(glyph('spinner'), node('span', 'activity-label', label), Number.isFinite(since) ? liveTime('activity-time', since) : node('span'));
  summary.addEventListener('click', event => event.preventDefault());
  details.append(summary);
  wrap.append(details);
  return wrap;
}

// A conversation segment: one timeline item, or a run of consecutive agent work.
type Segment = { item: WebviewTimelineItem; activity?: undefined } | { item?: undefined; activity: WebviewTimelineItem[] };
function renderConversation() {
  const box = elements.conversation;
  rememberActivityScrollState(box);
  const nextColorScope = state.roomId || state.roomLabel || state.connection;
  if (colorScope !== nextColorScope) {
    colorScope = nextColorScope;
    colorSlots.clear();
    activityScrollState.clear();
    peopleSignature = ''; queueSignature = '';
  }
  const renderVersion = ++conversationRenderVersion;
  const previousScrollTop = box.scrollTop;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const children = () => [...box.children] as HTMLElement[];
  const previousRects = new Map(children().filter(child => child.dataset.timelineKey).map(child => [child.dataset.timelineKey, child.getBoundingClientRect()]));
  const anchor = children().find(child => child.offsetTop + child.offsetHeight > previousScrollTop);
  const anchorKey = anchor?.dataset.timelineKey;
  const anchorOffset = anchor ? anchor.offsetTop - previousScrollTop : 0;
  const desiredChildren: HTMLElement[] = [];
  if (state.connection === 'idle' && state.timeline.length <= 1) desiredChildren.push(renderEmpty());
  else {
    const timeline = state.timeline;
    const latestChanges = [...timeline].reverse().find(item => item.kind === 'diff' && item.changes?.files?.length)?.id;
    // Group consecutive agent work. Groups are keyed by their first item so a turn
    // split by an approval still yields unique keys.
    const groups: Segment[] = [];
    for (let index = 0; index < timeline.length;) {
      const item = timeline[index];
      if (!isActivity(item)) { groups.push({ item }); index += 1; continue; }
      const activity = [item];
      let next = index + 1;
      while (next < timeline.length && isActivity(timeline[next]) && (!item.turnId || !timeline[next].turnId || timeline[next].turnId === item.turnId)) {
        activity.push(timeline[next]);
        next += 1;
      }
      groups.push({ activity });
      index = next;
    }
    const active = new Set(state.activeTurnIds || []);
    const lastGroupIndex = groups.length - 1;
    groups.forEach((group, index) => {
      if (group.item) { desiredChildren.push(renderItem(group.item, latestChanges)); return; }
      const activity = group.activity;
      const turnId = activity.find(item => item.turnId)?.turnId;
      const running = activity.some(item => item.status === 'running') || Boolean(turnId && active.has(turnId) && index === lastGroupIndex);
      const activityId = 'activity:' + activity[0].id;
      const wrap = node('article', 'item activity' + (activity.every(item => item.kind === 'reasoning') ? ' thought-item' : ''));
      wrap.dataset.timelineKey = activityId;
      renderSignatures.set(wrap, renderSignature([activity, running, activity.some(item => item.id === latestChanges) ? latestChanges : '', activity.some(item => item.kind === 'diff') ? [state.canApprove, state.connection, state.undoableTurnId, state.undoneTurnIds, state.acceptedFiles] : '']));
      enterOnce(wrap, seenTimelineItems, activityId);
      wrap.append(...renderActivity(activity, running, activityId, latestChanges));
      desiredChildren.push(wrap);
    });
    const lastChild = desiredChildren[desiredChildren.length - 1];
    const pendingDecision = timeline.some(item => (item.kind === 'approval' || item.kind === 'input') && item.status === 'pending');
    const lastIsRunningActivity = lastChild?.querySelector?.(':scope > details.activity.running, :scope > .thought.running');
    if (active.size && !pendingDecision && !lastIsRunningActivity) {
      const turnTimes = timeline.filter(item => item.turnId && active.has(item.turnId)).map(item => Date.parse(item.startedAt || item.timestamp)).filter(Number.isFinite);
      const lastTimeline = timeline[timeline.length - 1];
      const streaming = lastTimeline?.kind === 'assistant' && lastTimeline.status !== 'completed';
      desiredChildren.push(renderWorking(turnTimes.length ? Math.min(...turnTimes) : NaN, streaming ? 'Writing' : 'Working'));
    }
  }
  const structureChanged = reconcileConversationChildren(box, desiredChildren);
  syncActivityScrollers();
  const restoreScroll = () => {
    if (renderVersion !== conversationRenderVersion || nearBottom) return;
    const restoredAnchor = anchorKey ? children().find(child => child.dataset.timelineKey === anchorKey) : undefined;
    box.scrollTop = restoredAnchor ? restoredAnchor.offsetTop - anchorOffset : previousScrollTop;
  };
  restoreScroll();
  requestAnimationFrame(() => {
    if (renderVersion !== conversationRenderVersion) return;
    if (nearBottom) {
      if (structureChanged) smoothScrollToBottom(box);
      else box.scrollTop = box.scrollHeight;
      updatePendingPill();
      return;
    }
    restoreScroll();
    updatePendingPill();
    if (reducedMotion.matches || !structureChanged) return;
    for (const child of children()) {
      const previousRect = previousRects.get(child.dataset.timelineKey);
      if (!previousRect || child.classList.contains('entering')) continue;
      const deltaY = previousRect.top - child.getBoundingClientRect().top;
      if (Math.abs(deltaY) < 1 || Math.abs(deltaY) > box.clientHeight) continue;
      child.animate([{ transform: 'translateY(' + deltaY + 'px)' }, { transform: 'translateY(0)' }], { duration: 180, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    }
  });
}

// Decisions first: when one is waiting off-screen, offer a jump to it above the composer.
function updatePendingPill() {
  const box = elements.conversation;
  const pending = [...box.querySelectorAll('[data-decision="pending"]')];
  const viewport = box.getBoundingClientRect();
  const offscreen = pending.filter(element => {
    const rect = element.getBoundingClientRect();
    return rect.bottom < viewport.top + 24 || rect.top > viewport.bottom - 24;
  });
  const pill = elements.pending;
  if (!offscreen.length) { pill.classList.remove('visible'); return; }
  const label = (state.canApprove ? '' : 'Waiting on ') + plural(pending.length, 'decision', 'decisions') + (state.canApprove ? ' waiting for you' : '');
  pill.classList.toggle('observing', !state.canApprove);
  if (pill.dataset.label !== label) {
    pill.dataset.label = label;
    pill.replaceChildren(icon('shield'), node('span', '', label));
  }
  pill.classList.add('visible');
}

function renderComposer() {
  const enabled = state.connection === 'connected';
  const busy = Boolean(state.activeTurnIds?.length);
  const watching = enabled && state.mode !== 'host' && state.canManageQueue === false;
  // With no room there is nothing to type into: the start screen's buttons are the way in.
  elements.composer.hidden = state.connection === 'idle';
  elements.prompt.disabled = !enabled || watching;
  elements.mention.disabled = !enabled || watching;
  if (!enabled || watching) closeMentions();
  elements.composer.classList.toggle('disabled', !enabled);
  elements.composer.classList.toggle('watching', watching);
  elements.prompt.title = watching ? 'The host decides who can prompt. You can still follow along, see usage, and open the changes.' : '';
  elements.prompt.placeholder = !enabled
    ? 'Connecting…'
    : watching
      ? 'You’re watching this room'
      : busy ? 'Queue a prompt for ' + agentName() + '…' : 'Ask ' + agentName() + ' or describe a change…';
  elements.commandsButton.disabled = !enabled;
  if (!enabled) { closeCommands(); closeUsage(); }
  renderUsageChip();
  renderContextChip();
  if (!elements.usagePanel.hidden) renderUsagePanel();
  updateSendButton();
}

// While a turn runs, an empty composer turns Send into Stop for anyone allowed to prompt, as in other agent sidebars.
const canInterrupt = () => state.connection === 'connected' && (state.mode === 'host' || state.canManageQueue) && Boolean(state.activeTurnIds?.length) && state.agentConfig?.capabilities?.interruption !== false;
let sendButtonMode = '';
function updateSendButton() {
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
  renderHeader(); renderModelControls(); renderPeople(); renderPlan(); renderQueue(); renderComposer(); renderConversation();
  elements.progress.classList.toggle('active', state.connection === 'connected' && Boolean(state.activeTurnIds?.length));
  announce();
}
window.addEventListener('resize', () => { if (planChoice === undefined) renderPlan(); const before = peopleSignature; peopleSignature = ''; renderPeople(); if (!peopleSignature) peopleSignature = before; });

// @ file mentions: the host attaches each mentioned file's contents to the prompt.
interface MentionMenu { open: boolean; start: number; query: string; files: string[]; active: number; requestId: number; timer: number }
const mention: MentionMenu = { open: false, start: -1, query: '', files: [], active: 0, requestId: 0, timer: 0 };
function mentionAtCaret() {
  const caret = elements.prompt.selectionStart;
  if (caret !== elements.prompt.selectionEnd) return undefined;
  const match = /(^|\s)@([\w.\-\/]*)$/.exec(elements.prompt.value.slice(0, caret));
  return match ? { start: caret - match[2].length - 1, query: match[2] } : undefined;
}
function closeMentions() {
  if (!mention.open && elements.mentions.hidden) return;
  mention.open = false; mention.files = []; mention.requestId++;
  clearTimeout(mention.timer);
  elements.mentions.hidden = true;
  elements.mentions.replaceChildren();
  elements.prompt.setAttribute('aria-expanded', 'false');
  elements.prompt.removeAttribute('aria-activedescendant');
}
function updateMentions() {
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
    const option = node('div', 'mention-option');
    option.id = 'mention-' + index;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(index === mention.active));
    const separator = file.lastIndexOf('/');
    option.append(icon('file'), node('span', 'mention-name', file.slice(separator + 1)));
    if (separator >= 0) option.append(node('span', 'mention-dir', file.slice(0, separator)));
    option.title = file;
    // mousedown keeps focus in the textarea.
    option.addEventListener('mousedown', event => { event.preventDefault(); chooseMention(file); });
    option.addEventListener('mousemove', () => { if (mention.active !== index) { mention.active = index; highlightMention(); } });
    elements.mentions.append(option);
  });
  elements.mentions.hidden = false;
  elements.prompt.setAttribute('aria-expanded', 'true');
  highlightMention();
}
function highlightMention() {
  for (const option of elements.mentions.querySelectorAll('.mention-option')) option.setAttribute('aria-selected', String(option.id === 'mention-' + mention.active));
  const active = document.getElementById('mention-' + mention.active);
  if (active) { elements.prompt.setAttribute('aria-activedescendant', active.id); active.scrollIntoView({ block: 'nearest' }); }
  else elements.prompt.removeAttribute('aria-activedescendant');
}
function insertPromptText(start: number, end: number, text: string) {
  const value = elements.prompt.value;
  elements.prompt.value = value.slice(0, start) + text + value.slice(end);
  const caret = start + text.length;
  elements.prompt.setSelectionRange(caret, caret);
  elements.prompt.dispatchEvent(new Event('input'));
}
function chooseMention(file: string) {
  const caret = elements.prompt.selectionStart;
  const after = elements.prompt.value.slice(caret);
  insertPromptText(mention.start, caret, '@' + file + (/^\s/.test(after) ? '' : ' '));
  closeMentions();
  elements.prompt.focus();
}
function mentionKeydown(event: KeyboardEvent) {
  if (!mention.open || event.isComposing) return false;
  const count = mention.files.length;
  if (event.key === 'ArrowDown' && count) { mention.active = (mention.active + 1) % count; highlightMention(); }
  else if (event.key === 'ArrowUp' && count) { mention.active = (mention.active - 1 + count) % count; highlightMention(); }
  else if ((event.key === 'Enter' || event.key === 'Tab') && count && !event.shiftKey) chooseMention(mention.files[mention.active]);
  else if (event.key === 'Escape') closeMentions();
  else return false;
  event.preventDefault();
  return true;
}
elements.mention.addEventListener('click', () => {
  if (state.connection !== 'connected') return;
  const start = elements.prompt.selectionStart;
  const before = elements.prompt.value.slice(0, start);
  elements.prompt.focus();
  insertPromptText(start, elements.prompt.selectionEnd, (before && !/\s$/.test(before) ? ' ' : '') + '@');
});
elements.prompt.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== elements.prompt) { closeMentions(); closeCommands(); } }, 0));
elements.prompt.addEventListener('click', updateMentions);

// The / menu: the room's features (usage, limits, pull requests…) without leaving the composer, as in Claude Code.
interface RoomCommand { id: string; label: string; detail: string; icon: string; run: () => void }
interface CommandMenu { open: boolean; typed: boolean; query: string; items: RoomCommand[]; active: number }
const commandMenu: CommandMenu = { open: false, typed: false, query: '', items: [], active: 0 };
function roomCommands(): RoomCommand[] {
  const host = state.mode === 'host';
  return [
    { id: 'usage', label: 'Usage', detail: 'Prompts, tokens, and cost per person', icon: 'gauge', run: () => openUsage() },
    { id: 'people', label: host ? 'People and roles' : 'People', detail: host ? 'Choose who can prompt and review' : 'Who is here and what they can do', icon: 'people', run: () => openPeople() },
    host && { id: 'limit', label: 'Limit prompts', detail: state.promptLimit ? 'Now ' + state.promptLimit + ' per participant' : 'Cap prompts per participant', icon: 'limit', run: () => post('setPromptLimit') },
    host && { id: 'pr', label: 'Open pull request', detail: 'A draft with the room’s changes', icon: 'pullRequest', run: () => post('openPullRequest') },
    { id: 'review', label: 'Review changes', detail: 'Open Source Control', icon: 'files', run: () => post('reviewChanges') },
    host && state.undoableTurnId && { id: 'undo', label: 'Undo turn', detail: 'Put back the files the latest turn changed; undo again to go further back', icon: 'undo', run: () => post('undoTurn', { turnId: state.undoableTurnId }) },
    canInterrupt() && { id: 'stop', label: 'Stop the agent', detail: 'End the current turn', icon: 'stop', run: () => post('interrupt') },
    state.canCompact && { id: 'compact', label: 'Compact conversation', detail: state.context ? 'Context ' + state.context.percentUsed + '% full' : 'Summarize to free context', icon: 'thinking', run: () => post('submit', { text: '/compact' }) },
    { id: 'mention', label: 'Mention a file', detail: 'Attach a file (@)', icon: 'file', run: () => elements.mention.click() },
    host && { id: 'invite', label: 'Copy invite', detail: 'Share the room', icon: 'link', run: () => post('copyInvite') },
    { id: 'logs', label: 'Show logs', detail: 'MultiCode output', icon: 'logs', run: () => post('openOutput') },
  ].filter((item): item is RoomCommand => Boolean(item));
}
function closeCommands() {
  if (!commandMenu.open && elements.commands.hidden) return;
  commandMenu.open = false;
  elements.commands.hidden = true;
  elements.commands.replaceChildren();
  elements.commandsButton.setAttribute('aria-expanded', 'false');
  elements.prompt.setAttribute('aria-expanded', 'false');
  elements.prompt.removeAttribute('aria-activedescendant');
}
function renderCommands() {
  const query = commandMenu.query.toLowerCase();
  // Commands whose name starts with what was typed come first, so /pr is the pull request, not "Limit prompts".
  commandMenu.items = roomCommands()
    .filter(item => !query || item.id.startsWith(query) || item.label.toLowerCase().split(' ').some(word => word.startsWith(query)))
    .sort((a, b) => Number(Boolean(query) && b.id.startsWith(query)) - Number(Boolean(query) && a.id.startsWith(query)));
  // A prompt that merely starts with "/" (a path, say) isn't swallowed by the menu.
  if (commandMenu.typed && !commandMenu.items.length) { closeCommands(); return; }
  commandMenu.active = Math.min(commandMenu.active, Math.max(0, commandMenu.items.length - 1));
  elements.commands.replaceChildren();
  commandMenu.items.forEach((item, index) => {
    const option = node('div', 'mention-option command-option');
    option.id = 'command-' + index;
    option.setAttribute('role', 'option');
    option.append(icon(item.icon), node('span', 'mention-name', item.label), node('span', 'mention-dir', item.detail));
    option.addEventListener('mousedown', event => { event.preventDefault(); runCommand(item); });
    option.addEventListener('mousemove', () => { if (commandMenu.active !== index) { commandMenu.active = index; highlightCommand(); } });
    elements.commands.append(option);
  });
  commandMenu.open = true;
  elements.commands.hidden = false;
  elements.commandsButton.setAttribute('aria-expanded', 'true');
  elements.prompt.setAttribute('aria-expanded', 'true');
  highlightCommand();
}
function highlightCommand() {
  for (const option of elements.commands.querySelectorAll('.command-option')) option.setAttribute('aria-selected', String(option.id === 'command-' + commandMenu.active));
  const active = document.getElementById('command-' + commandMenu.active);
  if (active) { elements.prompt.setAttribute('aria-activedescendant', active.id); active.scrollIntoView({ block: 'nearest' }); }
}
function openCommands(typed: boolean) {
  if (state.connection !== 'connected') return;
  closeMentions(); closeUsage();
  commandMenu.typed = typed; commandMenu.active = 0;
  commandMenu.query = typed ? elements.prompt.value.slice(1) : '';
  renderCommands();
}
function runCommand(item: RoomCommand) {
  if (commandMenu.typed) { elements.prompt.value = ''; elements.prompt.style.height = ''; updateSendButton(); }
  closeCommands();
  elements.prompt.focus();
  item.run();
}
function updateTypedCommand() {
  const value = elements.prompt.value;
  if (/^\/[a-z-]*$/i.test(value) && elements.prompt.selectionStart === value.length) openCommands(true);
  else if (commandMenu.typed) closeCommands();
}
function commandKeydown(event: KeyboardEvent) {
  if (!commandMenu.open || event.isComposing) return false;
  const count = commandMenu.items.length;
  if (event.key === 'ArrowDown' && count) { commandMenu.active = (commandMenu.active + 1) % count; highlightCommand(); }
  else if (event.key === 'ArrowUp' && count) { commandMenu.active = (commandMenu.active - 1 + count) % count; highlightCommand(); }
  else if ((event.key === 'Enter' || event.key === 'Tab') && count && !event.shiftKey) runCommand(commandMenu.items[commandMenu.active]);
  else if (event.key === 'Escape') closeCommands();
  else return false;
  event.preventDefault();
  return true;
}
elements.commandsButton.addEventListener('mousedown', event => event.preventDefault());
elements.commandsButton.addEventListener('click', () => { if (commandMenu.open) closeCommands(); else { elements.prompt.focus(); openCommands(false); } });

// Usage: everyone can see what each person has used; the chip in the composer opens it.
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

function renderUsagePanel() {
  const people = (state.participants || []).filter(person => person.usage);
  const head = node('div', 'usage-head');
  head.append(node('strong', '', 'Usage'), node('span', 'usage-limit', state.promptLimit ? state.promptLimit + ' prompts per participant' : 'No prompt limit'));
  const rows = node('div', 'usage-rows');
  if (!people.length) rows.append(node('div', 'mention-empty', 'No prompts have run in this room yet.'));
  for (const person of people) {
    const row = node('div', 'usage-row');
    row.append(node('span', 'usage-name', person.name + (person.self ? ' (you)' : '')), node('span', 'usage-value num', person.usage));
    rows.append(row);
  }
  if (state.contextSummary) {
    const context = node('div', 'usage-row total');
    context.append(node('span', 'usage-name', 'Context'), node('span', 'usage-value num', state.contextSummary));
    rows.append(context);
  }
  if (state.usageSummary && people.length > 1) {
    const total = node('div', 'usage-row total');
    total.append(node('span', 'usage-name', 'Room'), node('span', 'usage-value num', state.usageSummary));
    rows.append(total);
  }
  const foot = node('div', 'usage-foot');
  foot.append(node('span', '', 'Cost is an estimate; on a plan it’s the API price.'));
  if (state.mode === 'host') {
    const limit = node('button', 'ghost', state.promptLimit ? 'Change limit' : 'Set a limit');
    limit.addEventListener('click', () => { closeUsage(); post('setPromptLimit'); });
    foot.append(limit);
  }
  elements.usagePanel.replaceChildren(head, rows, foot);
}
function openUsage() {
  closeCommands(); closeMentions();
  renderUsagePanel();
  elements.usagePanel.hidden = false;
  elements.usageChip.setAttribute('aria-expanded', 'true');
}
function closeUsage() {
  if (elements.usagePanel.hidden) return;
  elements.usagePanel.hidden = true;
  elements.usageChip.setAttribute('aria-expanded', 'false');
}
elements.usageChip.addEventListener('click', () => { if (elements.usagePanel.hidden) openUsage(); else closeUsage(); });
document.addEventListener('mousedown', event => {
  if (!elements.usagePanel.hidden && !elements.usagePanel.contains(event.target as Node) && !elements.usageChip.contains(event.target as Node)) closeUsage();
});
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !elements.usagePanel.hidden) { closeUsage(); elements.prompt.focus(); } });


function submitPrompt() {
  const text = elements.prompt.value.trim();
  if (!text || state.connection !== 'connected') return;
  post('submit', { text, model: selectedModel || undefined, effort: selectedEffort || undefined });
  closeMentions(); closeCommands();
  elements.prompt.value = ''; elements.prompt.style.height = ''; updateSendButton();
}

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
const publishAgentSettings = () => {
  rememberComposer();
  if (state.connection === 'connected' && selectedModel && selectedEffort) post('agentSettings', { model: selectedModel, effort: selectedEffort });
};
elements.model.addEventListener('change', () => { selectedModel = elements.model.value; selectedEffort = ''; modelControlsSignature = ''; renderModelControls(); publishAgentSettings(); });
elements.effort.addEventListener('change', () => { selectedEffort = elements.effort.value; modelControlsSignature = ''; renderModelControls(); publishAgentSettings(); });
elements.agentMode.addEventListener('change', () => post('agentMode', { mode: elements.agentMode.value }));
elements.send.addEventListener('click', () => { if (sendButtonMode === 'stop') post('interrupt'); else submitPrompt(); });
elements.back.addEventListener('click', () => { joinVisible = false; post('back'); });
elements.copy.addEventListener('click', () => post('copyInvite'));
elements.stop.addEventListener('click', () => post('stop'));
elements.output.addEventListener('click', () => post('openOutput'));
elements.pending.addEventListener('click', () => {
  const target = elements.conversation.querySelector<HTMLElement>('[data-decision="pending"]');
  if (!target) return;
  target.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash');
  target.querySelector<HTMLElement>('button, input, textarea')?.focus({ preventScroll: true });
});
elements.conversation.addEventListener('scroll', () => updatePendingPill(), { passive: true });
elements.conversation.addEventListener('click', event => {
  const link = event.target instanceof Element ? event.target.closest('.markdown a[href]') : null;
  if (!link) return;
  const href = link.getAttribute('href');
  if (!href || href.startsWith('#')) return;
  event.preventDefault();
  post('openLink', { href });
});
setInterval(() => {
  for (const time of document.querySelectorAll<HTMLElement>('[data-since]')) time.textContent = clock(Date.now() - Number(time.dataset.since));
}, 1000);
window.addEventListener('message', (event: MessageEvent<HostToWebview>) => {
  if (event.data?.type === 'fileResults') {
    if (!mention.open || event.data.requestId !== mention.requestId) return;
    mention.files = Array.isArray(event.data.files) ? event.data.files.filter(file => typeof file === 'string') : [];
    mention.active = 0;
    renderMentions();
    return;
  }
  if (event.data?.type === 'insertMention' && typeof event.data.file === 'string') {
    if (state.connection !== 'connected') return;
    // From the explorer the prompt is not focused, so append rather than insert at a stale caret.
    const focused = document.activeElement === elements.prompt;
    const start = focused ? elements.prompt.selectionStart : elements.prompt.value.length;
    const end = focused ? elements.prompt.selectionEnd : start;
    const before = elements.prompt.value.slice(0, start);
    const after = elements.prompt.value.slice(end);
    elements.prompt.focus();
    insertPromptText(start, end, (before && !/\s$/.test(before) ? ' ' : '') + '@' + event.data.file + (/^\s/.test(after) ? '' : ' '));
    closeMentions();
    return;
  }
  if (event.data?.type === 'actionFailed') {
    // The approval mode the picker shows was not applied; put it back to the room's mode.
    if (event.data.action === 'agentMode') { modelControlsSignature = ''; renderModelControls(); }
    return;
  }
  if (event.data?.type !== 'state') return;
  const nextState = event.data.state;
  if (state.timeline.length && !nextState.timeline.length) {
    seenTimelineItems.clear();
    seenActivitySteps.clear();
    seenQueueItems.clear();
    seenParticipants.clear();
  }
  state = nextState;
  render();
});
post('ready'); render();
