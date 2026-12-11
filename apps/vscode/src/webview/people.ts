// Who is here: the discs in the header and the People panel, where the host changes roles.
import type { WebviewState } from "../webview-protocol.js";
import { elements, enterOnce, node, renderSignature, whoDisc } from "./dom.js";
import { plural } from "./format.js";
import { closePopover, hidePanel, installPanelListeners, registerPopover, showPanel } from "./popovers.js";
import { state } from "./state.js";
import { post } from "./vscode-api.js";
let peopleSignature = '';
const seenParticipants = new Set<string>();
export const resetPeopleSeen = () => seenParticipants.clear();
/** Forces the next renderPeople to rebuild (a resize or a new room's colours). */
export const resetPeopleSignature = () => { peopleSignature = ''; };

export function renderPeople() {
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
export function openPeople() {
  if (!state.participants.length) return;
  closePopover('usage', 'commands', 'mentions');
  renderPeoplePanel();
  showPanel(elements.peoplePanel, elements.people);
  elements.peoplePanel.querySelector<HTMLElement>('input')?.focus();
}
const closePeople = () => hidePanel(elements.peoplePanel, elements.people);
registerPopover('people', closePeople);
export const installPeopleListeners = () => installPanelListeners(elements.peoplePanel, elements.people, openPeople, closePeople, elements.people);
