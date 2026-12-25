/**
 * How clients compare and show people's names. A display name is a label anyone can choose, someone else's included, so
 * nothing is decided by one: these only keep two people from looking like one. Pure (room-reducer re-exports it).
 */
import type { QueuedPrompt, RoomParticipant } from "./index.js";

/** Enough of a participant's id to pick them with (`/handoff`), and to tell people of one name apart. */
export const shortParticipantIdLength = 8;
export const shortParticipantId = (id: string): string => String(id).slice(0, shortParticipantIdLength);

/** Longer than any name a host admits (64), but not so long that comparing it takes noticeable time. */
const maxComparedName = 200;

/** The common Cyrillic and Greek letters that look like a Latin one: each letter, then the Latin letter it looks like. */
const lookalikes = new Map([
  "аa еe оo рp сc уy хx іi јj ѕs ԁd ԛq ԝw һh ӏl кk мm тt вb нh АA ВB ЕE КK МM НH ОO РP СC ТT УY ХX ІI ЈJ ЅS ԌG ԚQ ԜW ҺH ӀI",
  "αa οo ρp νv ιi κk τt υu χx γy ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX",
].join(" ").split(" ").map((pair) => Array.from(pair) as [string, string]));

/** A name as it is compared, before case is dropped. `String`: a client still draws a room whose host left a name or an id out. */
const visibleName = (name: string): string => String(name).slice(0, maxComparedName).normalize("NFKC").replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/[\s\u2800]+/g, " ").trim();

/**
 * A name as it looks, only to compare it with another: case, compatibility forms, spacing, characters that draw as nothing
 * and the common Cyrillic and Greek letters that look Latin don't tell two apart.
 */
export const nameLook = (name: string): string => Array.from(visibleName(name), (letter) => lookalikes.get(letter) ?? letter).join("").toLowerCase();

/** Two people with these names can't be told apart by them: accents count, what `nameLook` drops doesn't. */
export const sameParticipantName = (left: string, right: string): boolean => nameLook(left) === nameLook(right);

/** What clients call people themselves, and what they put in brackets after a name: in a chosen name it would pass for theirs. */
const clientWording = /^(?:|you|host|the host)$|\( ?(?:edited by|you|host|the host)\b|\( ?(?:id )?[0-9a-f]{8} ?\)/;
/** Letters of the alphabets that share letter shapes, two of them in one word: no name is written that way, a copied one is. */
const mixedAlphabets = /^(?=.*\p{Script=Latin})(?=.*[\p{Script=Cyrillic}\p{Script=Greek}])|^(?=.*\p{Script=Cyrillic})(?=.*\p{Script=Greek})/u;

/** Whether a name needs the id beside it whoever else is here: it uses clients' words, mixes alphabets or is overlong. */
const needsId = (name: string): boolean => {
  if (String(name).length > maxComparedName) return true;
  // Any kind of bracket reads as one.
  return clientWording.test(nameLook(name).replace(/\p{Ps}/gu, "(").replace(/\p{Pe}/gu, ")")) || visibleName(name).split(/[^\p{L}\p{M}]+/u).some((word) => mixedAlphabets.test(word));
};

/** Who is in the room, as `participantLabel` reads it. */
export interface People { participants: ReadonlyArray<Pick<RoomParticipant, "id" | "name" | "host" | "hostWindow">>; selfId?: string | undefined }

/**
 * Someone's name as every client shows it: with the start of their id when it looks like that of someone else in the
 * room, or `needsId` by itself. The host, the window they host from and this client's own person keep their
 * plain name, so a name that copies theirs is the one that stands out.
 */
export function participantLabel({ participants, selfId }: People, person: { id: string; name: string }): string {
  const here = participants.find((participant) => participant.id === person.id);
  if (person.id === selfId || here?.host || here?.hostWindow) return person.name;
  const look = nameLook(person.name);
  const shared = needsId(person.name) || participants.some((other) => other.id !== person.id && nameLook(other.name) === look);
  return shared ? `${person.name} (${shortParticipantId(person.id)})` : person.name;
}

/** What an arrival's line adds when someone here already has a name that looks like it, so nobody takes one for the other. */
export const joinedUnderSameName = "; someone here already has that name";

/** Shows a person: `participantLabel`, or their name alone. */
type Label = (person: { id: string; name: string }) => string;

/** "edited by Grace, Bob": who changed a prompt someone else wrote. Undefined when nobody did. */
export function promptEditorsText(prompt: Pick<QueuedPrompt, "editedBy">, label: Label): string | undefined {
  return prompt.editedBy?.length ? `edited by ${[...new Set(prompt.editedBy.map((editor) => label({ id: editor.participantId, name: editor.participantName })))].join(", ")}` : undefined;
}

/**
 * The author as shown with a prompt: "Ada", or "Ada (edited by Grace)" once someone else changed it. `label` is how this
 * client shows a person (see `participantLabel`), by default their name alone.
 */
export function promptAuthorText(prompt: Pick<QueuedPrompt, "participantId" | "participantName" | "editedBy">, label: Label = (person) => person.name): string {
  const author = label({ id: prompt.participantId, name: prompt.participantName }), editors = promptEditorsText(prompt, label);
  return editors ? `${author} (${editors})` : author;
}

/** `promptAuthorText` as someone in the room reads it: "You" for their own prompts, everyone else by `participantLabel`. */
export const promptAuthor = (people: People, prompt: Parameters<typeof promptAuthorText>[0]): string => promptAuthorText(prompt, readerLabel(people));
/** The two parts of `promptAuthor`, for a client that gives each its own place. */
export function promptByline(people: People, prompt: Parameters<typeof promptAuthorText>[0]): { author: string; editors?: string } {
  const label = readerLabel(people), editors = promptEditorsText(prompt, label);
  return { author: label({ id: prompt.participantId, name: prompt.participantName }), ...(editors ? { editors } : {}) };
}
const readerLabel = (people: People): Label => (person) => person.id === people.selfId ? "You" : participantLabel(people, person);
