import type { RolePerson, RoomParticipant } from "@multicode/protocol";

type Capabilities = RoomParticipant["capabilities"];

/**
 * Someone the room remembers by their rejoin key. `reviewerByInvite`: their
 * reviewer role comes from the reviewer invite, so they must prove it again on
 * every connection. `reviewerRevoked`: the host took the role away, so the
 * invite no longer gives it back when they reconnect with this rejoin key.
 * Everyone holding the invite proves it the same way, so a rejoin under a new
 * key (a fresh `multicode join`, say) is a new person to the room and the
 * invite makes them a reviewer again; only replacing the invite stops that.
 * `byHost`: the host has set their roles, so they are the last to be forgotten.
 * `held`: they have the prompter role in `capabilities` only as far as a newcomer would: while newcomers start as viewers
 * they need the reviewer invite to use it. So is whoever was away when the host stopped someone from prompting, as they
 * may be that same person under another key, and whoever has come since. It ends when newcomers can prompt again, or when
 * the host sets their roles.
 * `name`: what they called themselves when last here.
 */
export interface Remembered { id: string; name?: string; capabilities: Capabilities; reviewerByInvite?: boolean; reviewerRevoked?: boolean; byHost?: boolean; held?: boolean }

/** The roles a connection gets; `held` as in `Remembered`, whether or not `capabilities` has the prompter role. */
export interface AdmittedRoles { capabilities: Capabilities; reviewerByInvite: boolean; held: boolean }

/** What the room knows about people when it must forget one: who is here, and who has run prompts. */
export interface Standing { connected(participantId: string): boolean; prompted(participantId: string): boolean }

/** People remembered for a reconnect, so a blip does not cost them their ID or roles. */
export const maxReturningParticipants = 256;

/**
 * The roles a connection is admitted with. Someone remembered gets their roles back, never `host` (host authority
 * is local IPC only, whatever saved state says); anyone else gets what they asked for. With `newcomersView` (see
 * RoomHost.newcomersView) newcomers and `held` people start as viewers unless they prove the reviewer invite. An invite reviewer proves the
 * invite on every connection: without the proof the role isn't theirs on this one, and a role the host took away
 * stays away under the same rejoin key.
 */
export function admissionRoles(remembered: Remembered | undefined, requestedRole: string | undefined, inviteVerified: boolean, newcomersView = false): AdmittedRoles {
  const reviewerByInvite = inviteVerified && !remembered?.reviewerRevoked;
  let capabilities: Capabilities = remembered ? remembered.capabilities.filter((capability) => capability !== "host") : requestedRole === "viewer" ? ["viewer"] : ["viewer", "prompter"];
  const asNewcomer = newcomersView && (!remembered || remembered.held === true);
  const held = asNewcomer && capabilities.includes("prompter");
  if (asNewcomer && !reviewerByInvite) capabilities = capabilities.filter((capability) => capability !== "prompter");
  if (remembered?.reviewerByInvite && !reviewerByInvite) capabilities = capabilities.filter((capability) => capability !== "reviewer");
  if (reviewerByInvite) capabilities = [...new Set<Capabilities[number]>([...capabilities, "viewer", "reviewer"])];
  return { capabilities, reviewerByInvite, held };
}

/** Participant ID and roles by verified rejoin key, in the order the room met them; part of RoomHost and its saved state. */
export class ReturningParticipants {
  private readonly byKey = new Map<string, Remembered>();

  constructor(restore: ReadonlyArray<[string, Remembered]> = [], private readonly standing: Standing = { connected: () => false, prompted: () => false }) {
    for (const [key, remembered] of restore.slice(-maxReturningParticipants)) this.byKey.set(key, copy(remembered));
  }

  get(rejoinKey: string | undefined): Remembered | undefined {
    return rejoinKey ? this.byKey.get(rejoinKey) : undefined;
  }

  /** Everyone the room remembers, with the roles they come back with (see `admissionRoles`), without proof of an invite. */
  people(newcomersView: boolean): RolePerson[] {
    const people = new Map<string, RolePerson>();
    for (const remembered of this.byKey.values()) people.set(remembered.id, { id: remembered.id, name: remembered.name ?? "Someone", capabilities: admissionRoles(remembered, undefined, false, newcomersView).capabilities });
    return [...people.values()];
  }

  /** The host stopped someone from prompting: from now on everyone who is away has the role only as far as a newcomer does. */
  holdAway(): void {
    for (const remembered of this.byKey.values()) {
      if (!remembered.byHost && !this.standing.connected(remembered.id) && remembered.capabilities.includes("prompter")) remembered.held = true;
    }
  }

  /** Newcomers can prompt again, so whoever is here has the role they were held from. */
  release(): void {
    for (const remembered of this.byKey.values()) if (this.standing.connected(remembered.id)) delete remembered.held;
  }

  /**
   * How well the room knows whoever holds a rejoin key, lower for better: people the host gave a role come first, then
   * everyone else, then those `held` from prompting, each in the order the room met them. Last come those it doesn't
   * remember and those the host lets only watch, who never take anyone's place.
   */
  standingOf(rejoinKey: string | undefined, newcomersView: boolean): number {
    const remembered = this.get(rejoinKey);
    if (!remembered) return Infinity;
    const { capabilities, byHost, held, reviewerRevoked } = remembered;
    const reviews = capabilities.includes("reviewer"), prompts = capabilities.includes("prompter");
    if (byHost && !reviews && !prompts) return Infinity;
    const group = reviews || (byHost && !reviewerRevoked) ? 0 : held && newcomersView ? 2 : 1;
    return [...this.byKey.keys()].indexOf(rejoinKey as string) + group * (maxReturningParticipants + 1);
  }

  /** Whether someone the room remembers had this role when they were last here. */
  hadRole(participantId: string, role: Capabilities[number]): boolean {
    return [...this.byKey.values()].some((remembered) => remembered.id === participantId && remembered.capabilities.includes(role));
  }

  snapshot(): Array<[string, Remembered]> {
    return [...this.byKey].map(([key, remembered]) => [key, copy(remembered)]);
  }

  /**
   * Remembers who was just admitted under `rejoinKey`. An invite role, a revoke and the host's hand in it carry over, and
   * so does the prompter role they are held from.
   */
  admitted(rejoinKey: string, participant: RolePerson, { reviewerByInvite, held }: Pick<AdmittedRoles, "reviewerByInvite" | "held">): void {
    const before = this.byKey.get(rejoinKey);
    this.byKey.set(rejoinKey, {
      id: participant.id,
      name: participant.name,
      capabilities: held ? [...new Set([...participant.capabilities, "prompter" as const])] : [...participant.capabilities],
      ...(reviewerByInvite || before?.reviewerByInvite ? { reviewerByInvite: true } : {}),
      ...(before?.reviewerRevoked ? { reviewerRevoked: true } : {}),
      ...(before?.byHost ? { byHost: true } : {}),
      ...(held ? { held: true } : {}),
    });
    if (this.byKey.size > maxReturningParticipants) this.forgetOne(rejoinKey);
  }

  /**
   * Makes room for the entry just added. Joining under a fresh key costs nothing, so whoever does it many times must not
   * push out the people the room knows: the newest who never prompted goes first, then the newest who did, and only then
   * someone whose roles the host decided. Someone connected is never forgotten while anyone else can be.
   */
  private forgetOne(added: string): void {
    const rank = ({ id, capabilities, reviewerRevoked, byHost }: Remembered): number =>
      this.standing.connected(id) ? 3 : byHost || reviewerRevoked || capabilities.includes("reviewer") ? 2 : this.standing.prompted(id) ? 1 : 0;
    let chosen: string | undefined, lowest = Infinity;
    for (const [key, remembered] of this.byKey) {
      const own = rank(remembered);
      if (key !== added && own <= lowest) { chosen = key; lowest = own; }
    }
    if (chosen !== undefined) this.byKey.delete(chosen);
  }

  /**
   * The host changed a participant's roles: remember them under each of their rejoin keys. Taking the reviewer role
   * away keeps it away on a reconnect with the same key; giving it back lifts that. Returns whether any of their keys
   * got the role from the reviewer invite, so they could get it back by rejoining under a new key.
   */
  rolesChanged(participantId: string, capabilities: Capabilities, reviewerTaken: boolean): boolean {
    let invited = false;
    for (const remembered of this.byKey.values()) {
      if (remembered.id !== participantId) continue;
      if (remembered.reviewerByInvite) invited = true;
      remembered.capabilities = [...capabilities];
      remembered.byHost = true;
      delete remembered.held;
      if (reviewerTaken) remembered.reviewerRevoked = true;
      if (capabilities.includes("reviewer")) delete remembered.reviewerRevoked;
    }
    return invited;
  }

  /**
   * The reviewer invite was replaced: nobody keeps a reviewer role the old invite gave, nor, while newcomers start as
   * viewers, the prompter role it gave. Returns their participant IDs.
   */
  inviteReplaced(newcomersView: boolean): string[] {
    const affected: string[] = [];
    for (const remembered of this.byKey.values()) {
      if (!remembered.reviewerByInvite) continue;
      remembered.reviewerByInvite = false;
      const lost = (capability: Capabilities[number]) => capability === "reviewer" || (capability === "prompter" && newcomersView && remembered.held === true);
      remembered.capabilities = remembered.capabilities.filter((capability) => !lost(capability));
      affected.push(remembered.id);
    }
    return affected;
  }
}

function copy(remembered: Remembered): Remembered {
  return { ...remembered, capabilities: [...remembered.capabilities] };
}
