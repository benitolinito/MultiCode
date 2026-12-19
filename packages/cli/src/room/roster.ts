import { clientFeature, type ReviewerVerifier, type RoomParticipant } from "@multicode/protocol";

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
const maxReturningParticipants = 256;

/**
 * The roles a newcomer is admitted with. `reviewerVerified`: their hello
 * proved the reviewer invite. Host authority is local IPC only, so no
 * connection holds 'host', whatever saved state says.
 */
export function admittedRoles(remembered: Remembered | undefined, reviewerVerified: boolean, requestedRole?: "viewer" | "participant"): { capabilities: Capabilities; reviewerByInvite: boolean } {
  const reviewerByInvite = reviewerVerified && !remembered?.reviewerRevoked;
  let capabilities: Capabilities = remembered ? remembered.capabilities.filter((capability) => capability !== "host") : requestedRole === "viewer" ? ["viewer"] : ["viewer", "prompter"];
  // An invite reviewer proves the invite on every connection; without the proof, the role isn't theirs on this one.
  if (remembered?.reviewerByInvite && !reviewerByInvite) capabilities = capabilities.filter((capability) => capability !== "reviewer");
  if (reviewerByInvite) capabilities = [...new Set<Capabilities[number]>([...capabilities, "viewer", "reviewer"])];
  return { capabilities, reviewerByInvite };
}

/**
 * Who the room remembers between connections: participant ID and roles by
 * verified rejoin key, the reviewer invites that admit reviewers, and the
 * older-client warning each reviewer last got. Connections are the room's.
 */
export class Roster {
  /** The room's reviewer invites (a v1 secret, v2 public keys). */
  reviewer: ReviewerVerifier | undefined;
  private readonly returning = new Map<string, Remembered>();
  /** The older-client warning each reviewer last got, by participant ID, so a reconnect on the same client doesn't repeat it. */
  private readonly warnedReviewers = new Map<string, string>();

  constructor(private readonly options: { reviewer?: ReviewerVerifier | undefined; restore?: ReadonlyArray<[string, Remembered]> | undefined; onWarning?: ((message: string) => void) | undefined } = {}) {
    this.reviewer = options.reviewer;
    for (const [key, remembered] of options.restore?.slice(-maxReturningParticipants) ?? []) this.returning.set(key, { ...remembered, capabilities: [...remembered.capabilities] });
  }

  snapshot(): Array<[string, Remembered]> {
    return [...this.returning].map(([key, remembered]) => [key, { ...remembered, capabilities: [...remembered.capabilities] }]);
  }

  recall(rejoinKey: string | undefined): Remembered | undefined {
    return rejoinKey ? this.returning.get(rejoinKey) : undefined;
  }

  /** Remember an admitted participant under their rejoin key, as the most recent; `remembered` is what the key recalled before. */
  remember(rejoinKey: string, participant: Pick<RoomParticipant, "id" | "capabilities">, reviewerByInvite: boolean, remembered: Remembered | undefined): void {
    this.returning.delete(rejoinKey);
    this.returning.set(rejoinKey, {
      id: participant.id,
      capabilities: [...participant.capabilities],
      ...(reviewerByInvite || remembered?.reviewerByInvite ? { reviewerByInvite: true } : {}),
      ...(remembered?.reviewerRevoked ? { reviewerRevoked: true } : {}),
    });
    if (this.returning.size > maxReturningParticipants) this.returning.delete(this.returning.keys().next().value as string);
  }

  /**
   * The host set a participant's roles: remember them for a reconnect. A
   * revoked reviewer role stays away on a reconnect with the same rejoin key
   * (the invite still proves itself under any other). Returns whether the
   * participant is remembered as holding the reviewer invite.
   */
  rolesChanged(participantId: string, capabilities: Capabilities, hadReviewer: boolean): boolean {
    const hasReviewer = capabilities.includes("reviewer");
    let invited = false;
    for (const remembered of this.returning.values()) {
      if (remembered.id !== participantId) continue;
      if (remembered.reviewerByInvite) invited = true;
      remembered.capabilities = [...capabilities];
      if (hadReviewer && !hasReviewer) remembered.reviewerRevoked = true;
      if (hasReviewer) delete remembered.reviewerRevoked;
    }
    return invited;
  }

  /** The reviewer invites were replaced: nobody remembered keeps a reviewer role that came from an old one. */
  revokeInviteRoles(): void {
    for (const remembered of this.returning.values()) {
      if (!remembered.reviewerByInvite) continue;
      remembered.reviewerByInvite = false;
      this.warnedReviewers.delete(remembered.id);
      remembered.capabilities = remembered.capabilities.filter((capability) => capability !== "reviewer");
    }
  }

  /**
   * Tells the host when a reviewer runs a MultiCode that can't decide, or that shows some requests incompletely. The
   * host still takes that client's decisions: refusing them would leave its prompt stuck. `repeat: false` skips a
   * warning this participant already got; losing the reviewer role forgets it (`forgetWarning`), so a later grant warns again.
   */
  warnOlderReviewer(participant: Pick<RoomParticipant, "id" | "name">, features: ReadonlySet<string>, repeat = true): void {
    const warning = !features.has(clientFeature.decisionDigest) ? `${participant.name} runs an older MultiCode and can't approve or answer until they update.`
      : !features.has(clientFeature.approvalViewV2) ? `${participant.name} runs an older MultiCode that doesn't show a tool's arguments, hidden characters, or a command that skips the sandbox; ask them to update before they review.`
      : undefined;
    const already = this.warnedReviewers.get(participant.id) === warning;
    this.warnedReviewers.delete(participant.id);
    if (!warning) return;
    if (repeat || !already) this.options.onWarning?.(warning);
    this.warnedReviewers.set(participant.id, warning);
    if (this.warnedReviewers.size > maxReturningParticipants) this.warnedReviewers.delete(this.warnedReviewers.keys().next().value as string);
  }

  forgetWarning(participantId: string): void {
    this.warnedReviewers.delete(participantId);
  }
}
