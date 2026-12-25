// Who is here: the discs in the header and the People panel, where the host changes roles.
import type { WebviewState } from "../webview-protocol.js";
import { elements, enterOnce, node, renderSignature, warningColor, whoDisc } from "./dom.js";
import { plural, policyLines } from "./format.js";
import { closePopover, hidePanel, installPanelListeners, registerPopover, showPanel } from "./popovers.js";
import { agentName, state } from "./state.js";
import { post } from "./vscode-api.js";
let peopleSignature = '';
const seenParticipants = new Set<string>();
export const resetPeopleSeen = () => seenParticipants.clear();
/** Forces the next renderPeople to rebuild (a resize or a new room's colours). */
export const resetPeopleSignature = () => { peopleSignature = ''; };

export function renderPeople() {
  // A sidebar dragged nearly shut has room for one disc: how many people are here.
  const cap = window.innerWidth <= 260 ? 0 : window.innerWidth <= 370 ? 2 : 4;
  const signature = renderSignature([state.connection, state.mode, state.participants, cap, state.usageSummary, state.agentConfig?.policy, state.agentConfig?.displayName, state.agentConfig?.mcpServers, state.projectCommands, state.handoffTo, state.newcomersView]);
  if (signature === peopleSignature) return;
  peopleSignature = signature;
  elements.people.replaceChildren();
  const visible = state.participants.length > cap + 1 ? state.participants.slice(0, cap) : state.participants;
  // The discs are a summary; the button opens the People panel with each person's role.
  for (const person of visible) {
    const disc = whoDisc(person.name, person.host ? 'is-host' : '');
    disc.title = [person.name, connectionText(person), roleSummary(person), person.self ? 'You' : '', !person.host && !person.synced ? 'Syncing' : ''].filter(Boolean).join(' · ');
    enterOnce(disc, seenParticipants, person.host ? 'host' : person.ids[0] ?? person.name);
    elements.people.append(disc);
  }
  const hidden = state.participants.slice(visible.length);
  if (hidden.length) elements.people.append(node('span', 'who more', (visible.length ? '+' : '') + hidden.length));
  const count = state.participants.length;
  const label = plural(count, 'person', 'people') + ' in this room: ' + state.participants.map(person => person.name + (person.host ? ' (host)' : person.shortId ? ' (' + person.shortId + ')' : '')).join(', ');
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
/**
 * "connection 2 of 2 · id 3f9c21aa", when several people, or one person's windows, are here under one name: a role goes
 * to one of them. The id is the one their prompts and the room's lines show after the name.
 */
const connectionText = (person: WebviewState['participants'][number]) => [person.connection ? 'connection ' + person.connection.index + ' of ' + person.connection.count : '', person.shortId ? 'id ' + person.shortId : ''].filter(Boolean).join(' · ');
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
    const detail = [connectionText(person), roleSummary(person), !person.host && !person.synced ? 'syncing' : '', person.usage || ''].filter(Boolean).join(' · ');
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
      // Not while a handoff is under way: the / menu cancels that one.
      if (!state.handoffTo) {
        const handOff = node('button', 'ghost person-handoff', 'Hand off…');
        handOff.title = 'Hand the room to ' + person.name + ', who hosts it from their machine';
        handOff.setAttribute('aria-label', 'Hand off the room to ' + person.name);
        handOff.addEventListener('click', () => { closePeople(); post('handOff', { participantIds: person.ids }); });
        roles.append(handOff);
      }
      row.append(roles);
    }
    rows.push(row);
  }
  const foot = node('div', 'people-foot', isHost ? 'Changes apply right away. Everyone can watch.' + (state.participants.some(person => person.connection) ? ' Anyone can join under any name: check who is who before you change a role.' : '') : 'The host decides who can prompt and review.');
  elements.peoplePanel.replaceChildren(head, ...rows, foot, ...(isHost && state.newcomersView ? [newcomersNote()] : []), ...policySection());
}
/** That people the room doesn't recognise only watch at first, and the way back to letting them prompt. */
function newcomersNote() {
  const note = node('div', 'people-foot people-newcomers');
  const allow = node('button', 'ghost', 'Let newcomers prompt');
  allow.title = 'Whoever you stopped from prompting still can’t, but could rejoin as someone new';
  allow.addEventListener('click', () => post('allowNewcomers'));
  note.append(node('span', '', 'Newcomers start as viewers, since you stopped someone from prompting.'), allow);
  return note;
}
// What the agent may do without approval, as the host states it. Hosts that predate the statement send
// none, and then nothing is claimed.
function policySection(): HTMLElement[] {
  const policy = state.agentConfig?.policy;
  if (!policy) return [];
  const head = node('div', 'people-head');
  head.append(node('strong', '', 'What ' + agentName() + ' may do'), node('span', '', policy.enforcement === 'partial' ? 'Sandbox partial' : 'Set by the host'));
  head.style.marginTop = '10px';
  const warnings = (policy.warnings || []).map(text => {
    const warning = node('div', 'people-foot', text);
    warning.style.color = warningColor;
    return warning;
  });
  // The host's MCP servers the agent may use: names only, checked as the host checks them.
  const servers = (Array.isArray(state.agentConfig?.mcpServers) ? state.agentConfig.mcpServers : []).filter(name => typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name)).slice(0, 16);
  const mcp = servers.length ? [node('div', 'people-foot', 'Can use the host\u2019s MCP servers ' + servers.join(', ') + ', with the host\u2019s access. Every call asks the room first.')] : [];
  // The project's commands the host lets the room run, as the extension checked them (projectCommandsOf).
  const names = (state.projectCommands || []).map(command => '/' + command.name);
  const commands = names.length ? [node('div', 'people-foot', 'The room can run the project\u2019s commands ' + names.join(', ') + '. Their tool calls ask the room like any prompt\u2019s.')] : [];
  return [head, ...warnings, ...policyLines(policy, agentName()).map(text => node('div', 'people-foot', text)), ...mcp, ...commands];
}
export function openPeople() {
  if (!state.participants.length) return;
  closePopover('room', 'usage', 'commands', 'mentions');
  renderPeoplePanel();
  showPanel(elements.peoplePanel, elements.people);
  elements.peoplePanel.querySelector<HTMLElement>('input')?.focus();
}
const closePeople = () => hidePanel(elements.peoplePanel, elements.people);
registerPopover('people', closePeople);
export const installPeopleListeners = () => installPanelListeners(elements.peoplePanel, elements.people, openPeople, closePeople, elements.people);
