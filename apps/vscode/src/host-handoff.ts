import type { SessionStatusEvent } from "@multicode/protocol";
import type { WorkspaceHandoff } from "./workspace-handoff.js";

export type HandoffStatusEvent = Extract<SessionStatusEvent, { kind: "handoff" }>;

/** Host mode: a handoff of the room this window hosts, as the host's `handoff` status events tell it. */
export interface HostHandoff {
  /** Whom the room is offered or was handed to. */
  name: string;
  /** Unknown while this window has offered the room but not yet heard the host say so. */
  transferId?: string;
  /** `paused` and `handed-off`: the host stops next, and how the room ended is said then (see `handoffExit`). */
  state: "offered" | "paused" | "handed-off";
  reason?: string;
}

/**
 * What a `handoff` status event changes, and what to show for it: `pending` while the offer is open, `carried-on` (with
 * the text for a notification) when the room stays here, `stopping` when the host stops next. Undefined when there is
 * nothing to show, such as for what a host that already handed the room off says as it stops.
 */
export function hostHandoffEvent(current: HostHandoff | undefined, event: HandoffStatusEvent): { handoff: HostHandoff | undefined; show?: "pending" | "carried-on" | "stopping"; text?: string } {
  const name = event.participant.name;
  if (current?.state === "handed-off") return { handoff: current };
  if (event.state === "offered") return { handoff: { name, transferId: event.transferId, state: "offered" }, show: "pending" };
  // The end of a handoff other than the one this window knows of changes nothing.
  if (current?.transferId && current.transferId !== event.transferId) return { handoff: current };
  if (event.state === "carried-on") return { handoff: undefined, show: "carried-on", text: `The room wasn't handed to ${name}${event.reason ? ` (${event.reason})` : ""}. It carries on here.` };
  return { handoff: { name, transferId: event.transferId, state: event.state, ...(event.reason ? { reason: event.reason } : {}) }, show: "stopping" };
}

/**
 * How the room ended when its host stopped after a handoff: someone else hosts it now, or it paused here because the
 * handoff didn't finish after the room's credentials went out. Undefined when no handoff decided how it ended.
 */
export function handoffExit(handoff: HostHandoff | undefined): { outcome: "handed-off" | "paused"; text: string } | undefined {
  if (handoff?.state === "handed-off") return { outcome: "handed-off", text: `${handoff.name} is hosting the room now. This checkout keeps the room's changes; the room carries on from their machine.` };
  if (handoff?.state === "paused") {
    return {
      outcome: "paused",
      text: `The handoff to ${handoff.name} didn't finish${handoff.reason ? ` (${handoff.reason})` : ""}, so the room is paused here. If ${handoff.name} doesn't have it, resume it here; if they do, leave it paused.`,
    };
  }
  return undefined;
}

/** The longest a paused room stays open on the relay is 10 minutes; a minute more allows for clocks and slow starts. */
const pausedRoomMs = 11 * 60_000;
/** A record touched this recently is a room this window was hosting moments ago, before a reload. */
const reloadMs = 90_000;

/**
 * How a window that opens a checkout carries on the room its record names: resume it, ask first, or forget the record,
 * saying why when the person expects the room (see MultiCodeController.resumeHostedRoom). A room handed to this person
 * that arrived resumes without asking; one whose handoff stopped partway asks, because the old host may still have it.
 */
export function hostedResume(handoff: Pick<WorkspaceHandoff, "roomLabel" | "updatedAt" | "handedOver">, now: number):
  | { action: "resume" }
  | { action: "forget"; text?: string }
  | { action: "ask"; text: string; resume: "Resume Room"; other: "End Room" | "Leave It" } {
  const age = now - handoff.updatedAt;
  const { handedOver, roomLabel } = handoff;
  const label = roomLabel ? ` ${roomLabel}` : "";
  if (age > pausedRoomMs) {
    if (!handedOver) return { action: "forget" };
    return {
      action: "forget",
      text: handedOver.arrived
        ? `The room${label} that ${handedOver.from} handed you was saved in this folder more than 10 minutes ago, so the relay has most likely closed it. Its changes are still here, uncommitted on the handoff branch; host a new room to carry on with them.`
        : `The handoff of the room${label} from ${handedOver.from} stopped more than 10 minutes ago, so the relay has most likely closed the room if it was saved here. If ${handedOver.from} still has it, they carry on hosting it.`,
    };
  }
  if (handedOver?.arrived) return { action: "resume" };
  if (handedOver) {
    return { action: "ask", text: `The handoff of the room${label} from ${handedOver.from} didn't finish, but the room may be saved here, paused. Resume it here only if ${handedOver.from} doesn't have it.`, resume: "Resume Room", other: "Leave It" };
  }
  if (age > reloadMs) return { action: "ask", text: `Your MultiCode room${label} is paused. It stays open for participants for up to 10 minutes.`, resume: "Resume Room", other: "End Room" };
  return { action: "resume" };
}
