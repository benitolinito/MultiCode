import type { RoomParticipant } from "@multicode/protocol";

type Capabilities = RoomParticipant["capabilities"];

/**
 * Someone the room remembers by their rejoin key. `reviewerByInvite`: their
 * reviewer role comes from the reviewer invite, so they must prove it again on
 * every connection. `reviewerRevoked`: the host took the role away, so the
 * invite no longer gives it back when they reconnect with this rejoin key.
 * Everyone holding the invite proves it the same way, so a rejoin under a new
 * key (a fresh `multicode join`, say) is a new person to the room and the
 * invite makes them a reviewer again; only replacing the invite stops that.
 */
export interface Remembered { id: string; capabilities: Capabilities; reviewerByInvite?: boolean; reviewerRevoked?: boolean }

/** People remembered for a reconnect, so a blip does not cost them their ID or roles. */
export const maxReturningParticipants = 256;

/**
 * The roles a connection is admitted with. Someone remembered gets their roles back, never `host` (host authority
 * is local IPC only, whatever saved state says); anyone else gets what they asked for. An invite reviewer proves the
 * invite on every connection: without the proof the role isn't theirs on this one, and a role the host took away
 * stays away under the same rejoin key.
 */
export function admissionRoles(remembered: Remembered | undefined, requestedRole: string | undefined, inviteVerified: boolean): { capabilities: Capabilities; reviewerByInvite: boolean } {
  const reviewerByInvite = inviteVerified && !remembered?.reviewerRevoked;
  let capabilities: Capabilities = remembered ? remembered.capabilities.filter((capability) => capability !== "host") : requestedRole === "viewer" ? ["viewer"] : ["viewer", "prompter"];
  if (remembered?.reviewerByInvite && !reviewerByInvite) capabilities = capabilities.filter((capability) => capability !== "reviewer");
  if (reviewerByInvite) capabilities = [...new Set<Capabilities[number]>([...capabilities, "viewer", "reviewer"])];
  return { capabilities, reviewerByInvite };
}

/** Participant ID and roles by verified rejoin key, oldest first; part of RoomHost and its saved state. */
export class ReturningParticipants {
  private readonly byKey = new Map<string, Remembered>();

  constructor(restore: ReadonlyArray<[string, Remembered]> = []) {
    for (const [key, remembered] of restore.slice(-maxReturningParticipants)) this.byKey.set(key, copy(remembered));
  }

  get(rejoinKey: string | undefined): Remembered | undefined {
    return rejoinKey ? this.byKey.get(rejoinKey) : undefined;
  }

  /** Whether someone the room remembers had this role when they were last here. */
  hadRole(participantId: string, role: Capabilities[number]): boolean {
    return [...this.byKey.values()].some((remembered) => remembered.id === participantId && remembered.capabilities.includes(role));
  }

  snapshot(): Array<[string, Remembered]> {
    return [...this.byKey].map(([key, remembered]) => [key, copy(remembered)]);
  }

  /** Remembers who was just admitted under `rejoinKey`, as the newest entry. An invite role or a revoke carries over. */
  admitted(rejoinKey: string, participant: Pick<RoomParticipant, "id" | "capabilities">, reviewerByInvite: boolean): void {
    const before = this.byKey.get(rejoinKey);
    this.byKey.delete(rejoinKey);
    this.byKey.set(rejoinKey, {
      id: participant.id,
      capabilities: [...participant.capabilities],
      ...(reviewerByInvite || before?.reviewerByInvite ? { reviewerByInvite: true } : {}),
      ...(before?.reviewerRevoked ? { reviewerRevoked: true } : {}),
    });
    if (this.byKey.size > maxReturningParticipants) this.byKey.delete(this.byKey.keys().next().value as string);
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
      if (reviewerTaken) remembered.reviewerRevoked = true;
      if (capabilities.includes("reviewer")) delete remembered.reviewerRevoked;
    }
    return invited;
  }

  /** The reviewer invite was replaced: nobody keeps a reviewer role the old invite gave. Returns their participant IDs. */
  inviteReplaced(): string[] {
    const affected: string[] = [];
    for (const remembered of this.byKey.values()) {
      if (!remembered.reviewerByInvite) continue;
      remembered.reviewerByInvite = false;
      remembered.capabilities = remembered.capabilities.filter((capability) => capability !== "reviewer");
      affected.push(remembered.id);
    }
    return affected;
  }
}

function copy(remembered: Remembered): Remembered {
  return { ...remembered, capabilities: [...remembered.capabilities] };
}
