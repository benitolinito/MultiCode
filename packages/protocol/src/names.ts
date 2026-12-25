/**
 * How clients compare and show people's names. A display name is a label anyone can choose, someone else's included, so
 * nothing is decided by one: these only keep two people from looking like one. Pure (room-reducer re-exports it).
 */
import type { QueuedPrompt, RoomParticipant } from "./index.js";

/** Enough of a participant's id to pick them with (`/handoff`), and to tell people of one name apart. */
export const shortParticipantIdLength = 8;
export const shortParticipantId = (id: string): string => String(id).slice(0, shortParticipantIdLength);

// `String`: a client still draws a room whose host left a name or an id out.
/** A name as it looks: case, compatibility forms, spacing and characters that draw as nothing don't tell two apart. */
export const nameLook = (name: string): string =>
  String(name).normalize("NFKC").replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/[\s\u2800]+/g, " ").trim().toLowerCase();

/** Two people with these names can't be told apart by them: accents count, what `nameLook` drops doesn't. */
export const sameParticipantName = (left: string, right: string): boolean => nameLook(left) === nameLook(right);

/** What clients call people themselves, and what they put after a name: as part of a chosen name it would pass for theirs. */
const clientWording = /^(?:|you|host|the host)$|\((?:you|host|[0-9a-f]{8}|edited by [^)]*)\)$/;

/** Who is in the room, as `participantLabel` reads it. */
export interface People { participants: readonly RoomParticipant[]; selfId?: string | undefined }

/**
 * Someone's name as every client shows it: with the start of their id when it looks like that of someone else in the
 * room, or like words clients use ("You"). The host, the window they host from and this client's own person keep their
 * plain name, so a name that copies theirs is the one that stands out.
 */
export function participantLabel({ participants, selfId }: People, person: { id: string; name: string }): string {
  const here = participants.find((participant) => participant.id === person.id);
  if (person.id === selfId || here?.host || here?.hostWindow) return person.name;
  const look = nameLook(person.name);
  const shared = clientWording.test(look) || participants.some((other) => other.id !== person.id && nameLook(other.name) === look);
  return shared ? `${person.name} (${shortParticipantId(person.id)})` : person.name;
}

/** What an arrival's line adds when someone here already has a name that looks like it, so nobody takes one for the other. */
export const joinedUnderSameName = "; someone here already has that name";

/**
 * The author as shown with a prompt: "Ada", or "Ada (edited by Grace)" once someone else changed it. `label` is how this
 * client shows a person (see `participantLabel`), by default their name alone.
 */
export function promptAuthorText(prompt: Pick<QueuedPrompt, "participantId" | "participantName" | "editedBy">, label: (person: { id: string; name: string }) => string = (person) => person.name): string {
  const author = label({ id: prompt.participantId, name: prompt.participantName });
  return prompt.editedBy?.length ? `${author} (edited by ${[...new Set(prompt.editedBy.map((editor) => label({ id: editor.participantId, name: editor.participantName })))].join(", ")})` : author;
}

/** `promptAuthorText` as someone in the room reads it: "You" for their own prompts, everyone else by `participantLabel`. */
export const promptAuthor = (people: People, prompt: Parameters<typeof promptAuthorText>[0]): string =>
  promptAuthorText(prompt, (person) => person.id === people.selfId ? "You" : participantLabel(people, person));
