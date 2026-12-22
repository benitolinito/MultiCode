// The / menu: the room's features (usage, limits, pull requests…) without leaving the composer, as in Claude Code.
import type { RoomCommandId, RoomCommandRole } from "@multicode/protocol";
import { composerFocus, elements, icon, node } from "./dom.js";
import { openPeople } from "./people.js";
import { closePopover, registerPopover } from "./popovers.js";
import { clearPrompt, highlightOption, insertPromptText, menuKeydown, menuOption, showMenu } from "./prompt.js";
import { canInterrupt, state } from "./state.js";
import { openUsage } from "./usage.js";
import { post } from "./vscode-api.js";
interface RoomCommand { id: string; label: string; detail: string; icon: string; run: () => void; project?: true }
const commandMenu = { open: false, typed: false, query: '', items: [] as RoomCommand[], active: 0 };
/**
 * Whether you hold the role protocol's room-command table gives `command`. The webview cannot import the table, so each
 * call states the role and is typechecked against it: when the table changes, this menu fails to build until it follows.
 * The roles come from the snapshot, which ChatModel derives with the reducer's can().
 */
function allowed<Id extends RoomCommandId>(_command: Id, role: RoomCommandRole<Id>): boolean {
  if (role === 'viewer' || state.mode === 'host') return true;
  return role === 'prompter' ? state.canManageQueue : role === 'reviewer' && state.canApprove;
}
function roomCommands(): RoomCommand[] {
  const host = state.mode === 'host';
  return [
    { id: 'usage', label: 'Usage', detail: 'Prompts, tokens, and cost per person', icon: 'gauge', run: () => openUsage() },
    { id: 'people', label: host ? 'People and roles' : 'People', detail: host ? 'Choose who can prompt and review' : 'Who is here and what they can do', icon: 'people', run: () => openPeople() },
    allowed('limit', 'host') && { id: 'limit', label: 'Limit prompts', detail: state.promptLimit ? 'Now ' + state.promptLimit + ' per participant' : 'Cap prompts per participant', icon: 'limit', run: () => post('setPromptLimit') },
    allowed('spend', 'host') && { id: 'spend', label: 'Spending cap', detail: state.spendLimit ? 'Now ' + state.spendLimit : 'Pause the queue at a cost', icon: 'limit', run: () => post('setSpendLimit') },
    allowed('pr', 'host') && { id: 'pr', label: 'Open pull request', detail: 'A draft with the room’s changes', icon: 'pullRequest', run: () => post('openPullRequest') },
    { id: 'review', label: 'Review changes', detail: 'Open Source Control', icon: 'files', run: () => post('reviewChanges') },
    allowed('undo', 'reviewer') && state.undoableTurnId && { id: 'undo', label: 'Undo turn', detail: 'Put back the files the latest turn changed; undo again to go further back', icon: 'undo', run: () => post('undoTurn', { turnId: state.undoableTurnId }) },
    canInterrupt() && { id: 'stop', label: 'Stop the agent', detail: 'End the current turn', icon: 'stop', run: () => post('interrupt') },
    state.canCompact && { id: 'compact', label: 'Compact conversation', detail: state.context ? 'Context ' + state.context.percentUsed + '% full' : 'Summarize to free context', icon: 'thinking', run: () => post('submit', { text: '/compact' }) },
    allowed('prompt', 'prompter') && { id: 'mention', label: 'Mention a file', detail: 'Attach a file (@)', icon: 'file', run: () => elements.mention.click() },
    allowed('share', 'host') && { id: 'share', label: 'Save transcript', detail: 'A read-only HTML file of the conversation', icon: 'read', run: () => post('saveTranscript') },
    allowed('handoff', 'host') && (state.handoffTo
      ? { id: 'handoff', label: 'Cancel handoff', detail: 'Keep the room instead of handing it to ' + state.handoffTo, icon: 'x', run: () => post('cancelHandoff') }
      : { id: 'handoff', label: 'Hand off room', detail: 'Someone in the room hosts it from their machine', icon: 'steer', run: () => post('handOff') }),
    state.handoffOffer && { id: 'accept-handoff', label: 'Accept handoff', detail: state.handoffOffer.from + ' offers you the room', icon: 'check', run: () => post('acceptHandoff') },
    state.handoffOffer && { id: 'decline-handoff', label: 'Decline handoff', detail: 'Say no to hosting the room', icon: 'x', run: () => post('declineHandoff') },
    allowed('invite', 'host') && { id: 'invite', label: 'Invite', detail: 'Collaborate or watch in a browser', icon: 'link', run: () => post('copyInvite') },
    allowed('resume-queue', 'host') && state.queuePaused && { id: 'resume-queue', label: 'Resume queue', detail: 'Start queued prompts again', icon: 'play', run: () => post('resumeQueue') },
    allowed('revoke-grants', 'host') && { id: 'revoke-grants', label: 'Revoke session approvals', detail: 'Commands allowed for the session ask again', icon: 'shield', run: () => post('revokeGrants') },
    { id: 'logs', label: 'Open logs', detail: 'MultiCode output', icon: 'logs', run: () => post('openOutput') },
    ...projectCommands(),
  ].filter((item): item is RoomCommand => Boolean(item));
}
/**
 * The project's commands the host lets the room run, for anyone who may prompt, as the extension checked them. Choosing
 * one puts `/name ` before the draft, so what follows is its arguments; sending it runs the command. A name can't be
 * one of the room's typed commands (the host refuses reservedCommandNames), but may match an entry above, such as
 * `review`: renderCommands ranks the project's first when its name is typed in full.
 */
function projectCommands(): RoomCommand[] {
  if (!allowed('prompt', 'prompter')) return [];
  return (state.projectCommands || []).map(command => ({
    id: command.name,
    label: '/' + command.name + (command.argumentHint ? ' ' + command.argumentHint : ''),
    detail: command.description || 'Project command',
    icon: 'terminal',
    project: true as const,
    run: () => insertPromptText(0, 0, '/' + command.name + ' '),
  }));
}
function closeCommands() {
  if (!commandMenu.open && elements.commands.hidden) return;
  commandMenu.open = false;
  showMenu(elements.commands, false);
  elements.commandsButton.setAttribute('aria-expanded', 'false');
}
function renderCommands() {
  const query = commandMenu.query.toLowerCase();
  // Commands whose name starts with what was typed come first, so /pr is the pull request, not "Limit prompts"; a
  // project command typed in full comes before them, so /review is the project's, not "Review changes".
  const rank = (item: RoomCommand) => !query ? 0 : item.project && item.id.toLowerCase() === query ? 2 : Number(item.id.toLowerCase().startsWith(query));
  commandMenu.items = roomCommands()
    .filter(item => !query || item.id.toLowerCase().startsWith(query) || item.label.toLowerCase().split(' ').some(word => word.startsWith(query)))
    .sort((a, b) => rank(b) - rank(a));
  // A prompt that merely starts with "/" (a path, say) isn't swallowed by the menu.
  if (commandMenu.typed && !commandMenu.items.length) { closeCommands(); return; }
  commandMenu.active = Math.min(commandMenu.active, Math.max(0, commandMenu.items.length - 1));
  elements.commands.replaceChildren();
  commandMenu.items.forEach((item, index) => {
    const option = menuOption(commandMenu, elements.commands, 'command-', index, 'mention-option command-option', () => runCommand(item));
    option.append(icon(item.icon), node('span', 'mention-name', item.label), node('span', 'mention-dir', item.detail));
    option.title = item.detail;
    elements.commands.append(option);
  });
  commandMenu.open = true;
  showMenu(elements.commands, true);
  elements.commandsButton.setAttribute('aria-expanded', 'true');
  highlightOption(elements.commands, 'command-', commandMenu.active);
}
function openCommands(typed: boolean) {
  if (state.connection !== 'connected') return;
  closePopover('mentions', 'usage');
  commandMenu.typed = typed; commandMenu.active = 0;
  commandMenu.query = typed ? elements.prompt.value.slice(1) : '';
  renderCommands();
}
function runCommand(item: RoomCommand) {
  if (commandMenu.typed) clearPrompt();
  closeCommands();
  composerFocus().focus();
  item.run();
}
export function updateTypedCommand() {
  const value = elements.prompt.value;
  if (/^\/[a-z0-9_-]*$/i.test(value) && elements.prompt.selectionStart === value.length) openCommands(true);
  else if (commandMenu.typed) closeCommands();
}
export const commandKeydown = (event: KeyboardEvent) => menuKeydown(event, commandMenu, commandMenu.items.length, elements.commands, 'command-', () => { const item = commandMenu.items[commandMenu.active]; if (item) runCommand(item); }, closeCommands);
registerPopover('commands', closeCommands);
export function installCommandMenuListeners() {
  elements.commandsButton.addEventListener('mousedown', event => event.preventDefault());
  elements.commandsButton.addEventListener('click', () => { if (commandMenu.open) closeCommands(); else { composerFocus().focus(); openCommands(false); } });
  // Someone watching has no prompt box to type in, so focus goes to the button (the mousedown above keeps it from there
  // only for a prompt box): the arrow keys and Enter work from there, however the menu was opened.
  elements.commandsButton.addEventListener('keydown', event => { if (elements.prompt.disabled) commandKeydown(event); });
}
