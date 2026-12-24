import { hostOutdatedMessage } from "./pipe.js";
import type { RoomServerMessage } from "./index.js";
import type { SessionHello } from "./session.js";

/**
 * Feature negotiation, and the version policy for the room wire protocol.
 *
 * What never bumps (bumping any of these forks the network):
 * - `pipeProtocolVersion` stays 3: it is in the /v3/ paths of both relays,
 *   DirectTransport and every invite URL.
 * - `SessionChallenge.version` stays 3. No client reads it, so raising it
 *   signals nothing.
 * - The 'multicode/v3/*' and 'multicode/v2/*' HKDF and AAD labels are key
 *   material; changing one partitions every room.
 * - Relays and the challenge advertise no features: `hello.client` and
 *   `welcome.host` carry them, inside the session.
 *
 * The product version (`productVersion`) is informational only. It travels in
 * `hello.client.version`, `welcome.host.version` and `RoomParticipant.version`,
 * and code never branches on it (the CLI once reported 0.2.0 inside VSIX
 * 0.4.18). Behaviour is gated only on feature strings or on required hello
 * fields (see `helloFloorRefusal`).
 *
 * Rules for every change to the wire:
 * - A new server message type or agent event type must be safe for old
 *   clients to ignore, or be sent only to participants whose features include
 *   the matching string.
 * - A new client message type is sent only when `welcome.host.features`
 *   includes the matching string.
 * - Never add a value to `hello.protocolCapabilities` (see below).
 * - Relay and host kick reason strings are frozen: deployed clients regex them
 *   (`fatalCloseReason`, `routineCloseReason`).
 * - A relay error control carries `code` if and only if a close with that code
 *   follows.
 * - Every feature string is a permanent commitment: list one only when some
 *   peer checks it, and add it with its consumer.
 *
 * Rollout. A merge to main is a release: git-clone CLIs get the code at once,
 * and a merge that changes apps/vscode/package.json's version publishes the
 * VSIX. So every intermediate merge must be safe for every mixed pair of
 * relay, host and client. The order is: merge the wire change with the
 * version unchanged; deploy the Worker from that commit (the owner runs
 * every deploy and publish, and `wrangler rollback` undoes one); then merge a
 * separate version-bump PR with its CHANGELOG section, which publishes the
 * VSIX. Self-hosted relays and git-clone CLIs follow when their owners pull.
 */

/** FROZEN: hosts before 0.5 reject a hello carrying anything else. New client features go in `client.features`. */
export const legacyProtocolCapabilities = ["agent-config-v1", "generic-tools-v1", "structured-input-v1", "workspace-mirror-v1"] as const;
export type ProtocolCapability = (typeof legacyProtocolCapabilities)[number];

export function isProtocolCapability(value: string): value is ProtocolCapability {
  return (legacyProtocolCapabilities as readonly string[]).includes(value);
}

/**
 * Features a client advertises in `hello.client.features`. `approvalViewV2`: the client's approvalView shows a request's
 * `arguments`, how a command runs (`outsideSandbox`, `background`, `timeoutMs`), and spells hidden characters out
 * (`hiddenCharacters`); the host warns when a client without it becomes a reviewer. `hostTransfer`: the client can take
 * the room over as its host (see transfer.ts); a host offers a handoff only to a client that lists it, and only that
 * client is ever sent the `room.transfer.*` messages. Not in the baseline: only an app that can host sends it.
 * `hostIdentity`: with `hostTransfer`, the client can also carry on a room whose host signs its frames (see
 * host-identity.ts); such a room is offered only to a client that lists it.
 */
export const clientFeature = { decisionDigest: "decision-digest-v1", approvalViewV2: "approval-view-v2", hostTransfer: "host-transfer-v1", hostIdentity: "host-identity-v1" } as const;
/** Features every RoomClient supports. Per-app features stay with each app. */
export const baselineClientFeatures: readonly string[] = [clientFeature.decisionDigest, clientFeature.approvalViewV2];
/** What an app that can host a room adds to them. */
export const hostingClientFeatures: readonly string[] = [clientFeature.hostTransfer, clientFeature.hostIdentity];

/**
 * Features a host advertises in `welcome.host.features`. `promptImages`: the host takes `images` on `prompt.submit` and
 * hands them to its agent; clients offer attaching an image only to a host that lists it. `revertHunk`: the host takes
 * the `revert-hunk` workspace action; clients offer discarding one change in a file only to a host that lists it.
 * `rewind`: the host takes the `rewind` workspace action, which undoes a turn and every later one at once.
 * `rewindConversation`: the host takes `conversation` on a `rewind`, and takes the agent's conversation back to before
 * the turn too when its agent config lists `capabilities.conversationRewind` (see canRewindConversation).
 * `planFeedback`: the host takes `feedback` on an `approval.resolve` that declines a plan, and the agent keeps planning
 * from it; clients offer "Request changes" on a plan only to a host that lists it.
 */
export const hostFeature = { promptImages: "prompt-images-v1", revertHunk: "revert-hunk-v1", rewind: "rewind-v1", rewindConversation: "rewind-conversation-v1", planFeedback: "plan-feedback-v1" } as const;
/** Features this host advertises. Later changes add each string with its consumer. */
export const currentHostFeatures: readonly string[] = [hostFeature.promptImages, hostFeature.revertHunk, hostFeature.rewind, hostFeature.rewindConversation, hostFeature.planFeedback];

/** What a feature string may look like; anything else is dropped from a hello. */
export const featurePattern = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** The features a welcome's host advertises. Empty for a host without `welcome.host`: the pipe-v3 baseline. */
export function hostFeatures(welcome: Extract<RoomServerMessage, { type: "room.welcome" }>): ReadonlySet<string> {
  const features: unknown = (welcome.host as { features?: unknown } | undefined)?.features;
  return new Set(Array.isArray(features) ? features.filter((feature): feature is string => typeof feature === "string") : []);
}

/**
 * The security floor: what a hello must carry to be admitted. Each check is
 * one line, so the next raise is too. `rejoin` must be present but need not
 * verify: a failed proof already means 'no rejoin key' downstream.
 */
const helloFloor: Array<(hello: SessionHello) => boolean> = [
  (hello) => hello.rejoin !== undefined,
  (hello) => hello.history !== undefined,
];

/** `hostOutdatedMessage` when a hello is below the floor, so the host must turn it away; otherwise undefined. */
export function helloFloorRefusal(hello: SessionHello): string | undefined {
  return helloFloor.every((check) => check(hello)) ? undefined : hostOutdatedMessage;
}
