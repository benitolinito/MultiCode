// Pure formatting for the chat webview (layer 0: no runtime imports, no DOM).
import type { WebviewTimelineItem } from "../webview-protocol.js";
export const isActivity = (item: WebviewTimelineItem) => item.kind === 'reasoning' || item.kind === 'command' || (item.kind === 'diff' && item.turnId);
export const isFailure = (item: WebviewTimelineItem) => item.kind === 'command' && (item.status?.startsWith('exit') || item.status === 'failed' || item.status === 'interrupted');
export const clock = (milliseconds: number) => {
  const seconds = Math.max(0, Math.floor((milliseconds || 0) / 1000));
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ' + (seconds % 60) + 's';
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
};
export const shortDuration = (milliseconds: number) => {
  if (!Number.isFinite(milliseconds)) return '';
  if (milliseconds < 10000) return (Math.max(0, milliseconds) / 1000).toFixed(1) + 's';
  return clock(milliseconds);
};
export const baseName = (path: string | undefined) => String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
export const shortCommand = (command: string | undefined) => {
  const compact = (command || 'command').replace(/\s+/g, ' ').trim();
  return compact.length > 80 ? compact.slice(0, 77) + '…' : compact;
};
export const plural = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);
export const initials = (name: string) => String(name || '').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join('') || '?';
export const messageTime = (timestamp: string) => {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return { short: '', full: '' };
  return {
    short: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date),
    full: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date),
  };
};
// A transient agent status with " · retrying in 12s" or " · resets 3:40 PM" while `until` is ahead; a time
// already past (the host's clock is not ours) shows none. Mirrors describeAgentStatus in @multicode/protocol,
// which this layer-0 module cannot import.
export const agentStatusLabel = (status: { kind: string; text: string; until?: number }, now = Date.now()) => {
  const until = status.until;
  if (typeof until !== 'number' || !Number.isFinite(until) || until <= now) return status.text;
  const seconds = Math.ceil((until - now) / 1000);
  if (status.kind === 'retrying') return status.text + ' · retrying in ' + (seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's');
  const day = until - now > 20 * 3_600_000 ? new Date(until).toLocaleDateString(undefined, { weekday: 'short' }) + ' ' : '';
  return status.text + ' · resets ' + day + new Date(until).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};
// The host's statement of what its agent may do without approval, as lines. Mirrors describeAgentPolicy in
// @multicode/protocol, which this layer-0 module cannot import.
export const policyLines = (policy: { withoutApproval: string[]; alwaysAsks: string[]; neverAllowed: string[] }, agentName: string) => {
  const line = (label: string, items: string[]) => items.length ? [label + ': ' + items.join('; ') + '.'] : [];
  return [...line(agentName + ' runs without approval', policy.withoutApproval), ...line(agentName + ' asks the room first for', policy.alwaysAsks), ...line('Never allowed', policy.neverAllowed)];
};
const modeLabels: Record<string, string> = { ask: 'Ask first', 'auto-edit': 'Auto-edit', plan: 'Plan', sandboxed: 'Sandboxed' };
const modeTitles: Record<string, string> = {
  ask: 'Ask before every edit and command',
  'auto-edit': 'Edit workspace files without asking; commands still ask',
  plan: 'Read-only until someone approves the plan',
  sandboxed: 'Codex edits and runs commands inside its sandbox without asking (no network), and asks before going outside it',
};
/** An approval mode's tooltip; empty for a mode this build does not know. */
export const modeTitle = (mode: string | undefined) => (mode && modeTitles[mode]) || '';
/**
 * The approval-mode picker's options as [value, label, title]: the modes the
 * host lists (hosts before Codex's `sandboxed` list none, so ask, auto-edit
 * and plan), plus the current mode if missing. A mode this build has no label
 * for shows by name.
 */
export const modeOptions = (config: { permissionMode?: string; permissionModes?: readonly string[] } | undefined): Array<[string, string, string]> => {
  const modes = config?.permissionModes?.length ? [...config.permissionModes] : ['ask', 'auto-edit', 'plan'];
  if (config?.permissionMode && !modes.includes(config.permissionMode)) modes.push(config.permissionMode);
  return modes.map(mode => [mode, modeLabels[mode] ?? mode, modeTitle(mode)]);
};
export const effortLabel = (effort: string) => ({ none: 'No reasoning', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' } as Record<string, string>)[effort] || effort;

// How a step reads in an activity: its glyph, its summary category, and its label.
export interface StepPresentation { glyph: string; category: 'read' | 'search' | 'command' | 'edit' | 'other' | 'thinking'; label: string; detail?: string; file?: string }
// Turns a shell command into a readable step: reads and searches get their own verbs.
export const commandPresentation = (command: string | undefined, running: boolean): StepPresentation => {
  const compact = shortCommand(command);
  const lower = compact.toLowerCase();
  const isRead = ['cat ', 'sed ', 'head ', 'tail ', 'bat ', 'nl '].some(prefix => lower.startsWith(prefix) || lower.includes(' ' + prefix));
  const pathToken = compact.split(' ').find(token => token.includes('/') || /\.[a-z0-9]+$/i.test(token));
  const cleanPath = pathToken?.replace(/^['\"]+|['\",;:)]+$/g, '');
  if (isRead && cleanPath && !cleanPath.startsWith('-')) return { glyph: 'read', category: 'read', label: (running ? 'Reading ' : 'Read ') + baseName(cleanPath), detail: compact };
  const searchMatch = /(?:^|\s|&&\s*|\|\s*)(rg|grep|git grep|fd|find)\s+(.*)$/.exec(compact);
  if (searchMatch) {
    const query = searchMatch[2]!.split(' ').find(token => token && !token.startsWith('-'))?.replace(/^['\"]+|['\",;]+$/g, '');
    return { glyph: 'search', category: 'search', label: (running ? 'Searching for ' : 'Searched for ') + (query || 'matches'), detail: compact };
  }
  return { glyph: 'terminal', category: 'command', label: (running ? 'Running ' : 'Ran ') + compact, detail: compact };
};
// A Codex move reads "from → to"; the step links the file it started as.
const movedFrom = (value: string) => value.split(' → ')[0] || value;
const fileLabel = (value: string) => value.split(' → ').map(part => baseName(part)).join(' → ') || 'a file';
// Agent tools arrive as a display name plus a "Display name: value" summary.
export const toolPresentation = (item: WebviewTimelineItem, running: boolean): StepPresentation => {
  const title = item.title || 'Tool';
  let summary = item.command || '';
  const subagent = summary.startsWith('Subagent · ');
  if (subagent) summary = summary.slice('Subagent · '.length);
  const value = summary.startsWith(title + ': ') ? summary.slice(title.length + 2) : (summary === title ? '' : summary);
  let presentation: StepPresentation;
  switch (title) {
    case 'Shell command': presentation = commandPresentation(value, running); break;
    case 'Read file': presentation = { glyph: 'read', category: 'read', label: (running ? 'Reading ' : 'Read ') + (baseName(value) || 'a file') }; break;
    case 'Edit file': presentation = { glyph: 'edit', category: 'edit', label: (running ? 'Editing ' : 'Edited ') + fileLabel(value), file: movedFrom(value) }; break;
    case 'Write file': presentation = { glyph: 'edit', category: 'edit', label: (running ? 'Writing ' : 'Wrote ') + fileLabel(value), file: movedFrom(value) }; break;
    case 'Delete file': presentation = { glyph: 'edit', category: 'edit', label: (running ? 'Deleting ' : 'Deleted ') + fileLabel(value), file: movedFrom(value) }; break;
    // Codex shows a patch of many files as one step: "Edit 12 files: a, b, c…".
    case 'Edit files': { const count = /^Edit (\d+) files/.exec(value)?.[1]; presentation = { glyph: 'edit', category: 'edit', label: (running ? 'Editing ' : 'Edited ') + (count ? count + ' files' : 'files') }; break; }
    case 'View image': presentation = { glyph: 'read', category: 'read', label: (running ? 'Viewing ' : 'Viewed ') + (baseName(value) || 'an image') }; break;
    case 'Web search': presentation = { glyph: 'search', category: 'search', label: (running ? 'Searching the web' : 'Searched the web') + (value ? ' for ' + value : '') }; break;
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
export const stepPresentation = (item: WebviewTimelineItem, running: boolean): StepPresentation => {
  // Like Codex, say what the agent is thinking about; like Claude Code, keep the thought itself folded away.
  if (item.kind === 'reasoning') {
    const label = item.headline ? (running ? item.headline + '…' : 'Thought · ' + item.headline) : (running ? 'Thinking' : 'Thought');
    return { glyph: 'thinking', category: 'thinking', label };
  }
  if (item.id.startsWith('tool:')) return toolPresentation(item, running);
  return commandPresentation(item.command, running);
};
export const activitySummary = (items: WebviewTimelineItem[], diff: WebviewTimelineItem | undefined) => {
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
  return label.charAt(0).toUpperCase() + label.slice(1);
};
