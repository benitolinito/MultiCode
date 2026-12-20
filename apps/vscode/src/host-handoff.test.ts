import { describe, expect, it } from "vitest";
import { handoffExit, hostedResume, hostHandoffEvent, type HandoffStatusEvent, type HostHandoff } from "./host-handoff.js";

const event = (state: HandoffStatusEvent["state"], extra: Partial<HandoffStatusEvent> = {}): HandoffStatusEvent => ({ kind: "handoff", state, participant: { id: "p-grace", name: "Grace" }, transferId: "t-1", ...extra });

/** The window's handoff after each event in turn, and what it showed for each. */
function replay(events: HandoffStatusEvent[], start?: HostHandoff): { handoff: HostHandoff | undefined; shown: Array<string | undefined> } {
  let handoff = start;
  const shown: Array<string | undefined> = [];
  for (const next of events) {
    const step = hostHandoffEvent(handoff, next);
    handoff = step.handoff;
    shown.push(step.show);
  }
  return { handoff, shown };
}

describe("hostHandoffEvent", () => {
  it("shows the offer as pending, whether this window or a terminal made it", () => {
    expect(hostHandoffEvent(undefined, event("offered"))).toEqual({ handoff: { name: "Grace", transferId: "t-1", state: "offered" }, show: "pending" });
    // Offered here first: the host's event fills in which transfer it is.
    expect(hostHandoffEvent({ name: "Grace", state: "offered" }, event("offered")).handoff).toEqual({ name: "Grace", transferId: "t-1", state: "offered" });
  });

  it("says why the room carries on when the handoff ends before the credentials went out", () => {
    const step = hostHandoffEvent({ name: "Grace", transferId: "t-1", state: "offered" }, event("carried-on", { reason: "Grace declined: not now" }));
    expect(step).toEqual({ handoff: undefined, show: "carried-on", text: "The room wasn't handed to Grace (Grace declined: not now). It carries on here." });
    // Before this window heard the offer, too.
    expect(hostHandoffEvent({ name: "Grace", state: "offered" }, event("carried-on")).text).toBe("The room wasn't handed to Grace. It carries on here.");
  });

  it("leaves what a stopping host says to its exit", () => {
    expect(replay([event("offered"), event("paused", { reason: "it timed out" })])).toEqual({ handoff: { name: "Grace", transferId: "t-1", state: "paused", reason: "it timed out" }, shown: ["pending", "stopping"] });
    expect(replay([event("offered"), event("handed-off")]).handoff).toEqual({ name: "Grace", transferId: "t-1", state: "handed-off" });
  });

  it("keeps a room handed off handed off, whatever the host says as it stops", () => {
    expect(replay([event("offered"), event("handed-off"), event("paused")])).toEqual({ handoff: { name: "Grace", transferId: "t-1", state: "handed-off" }, shown: ["pending", "stopping", undefined] });
  });

  it("ignores the end of a handoff other than the one it knows of", () => {
    expect(replay([event("offered", { transferId: "t-2" }), event("carried-on")])).toEqual({ handoff: { name: "Grace", transferId: "t-2", state: "offered" }, shown: ["pending", undefined] });
  });
});

describe("handoffExit", () => {
  it("says who hosts the room now after a handoff", () => {
    expect(handoffExit({ name: "Grace", transferId: "t-1", state: "handed-off" })).toEqual({ outcome: "handed-off", text: "Grace is hosting the room now. This checkout keeps the room's changes; the room carries on from their machine." });
  });

  it("says the room is paused, and why, when the host stopped while waiting for the takeover", () => {
    // The host pressed Stop while Grace was taking the room over: its stop pauses the room, and says so before it exits.
    const { handoff } = replay([event("offered"), event("paused")]);
    expect(handoffExit(handoff)).toEqual({
      outcome: "paused",
      text: "The handoff to Grace didn't finish, so the room is paused here. If Grace doesn't have it, resume it here; if they do, leave it paused.",
    });
    expect(handoffExit({ name: "Grace", state: "paused", reason: "it timed out" })?.text).toContain("didn't finish (it timed out), so");
  });

  it("leaves an exit with no handoff, or only an open offer, to the usual messages", () => {
    expect(handoffExit(undefined)).toBeUndefined();
    expect(handoffExit({ name: "Grace", transferId: "t-1", state: "offered" })).toBeUndefined();
  });
});

describe("hostedResume", () => {
  const now = Date.UTC(2026, 11, 20, 12);
  const record = (ageMs: number, handedOver?: { from: string; arrived: boolean }) => ({ roomLabel: "ABCDE-FGHJK", updatedAt: now - ageMs, ...(handedOver ? { handedOver } : {}) });

  it("resumes a room this window hosted moments ago, offers an older one, and forgets one the relay has closed without a word", () => {
    expect(hostedResume(record(10_000), now)).toEqual({ action: "resume" });
    expect(hostedResume(record(5 * 60_000), now)).toEqual({ action: "ask", text: "Your MultiCode room ABCDE-FGHJK is paused. It stays open for participants for up to 10 minutes.", resume: "Resume Room", other: "End Room" });
    expect(hostedResume(record(12 * 60_000), now)).toEqual({ action: "forget" });
  });

  it("resumes a room handed to this person without the paused-room question, however long the window took to open", () => {
    expect(hostedResume(record(5 * 60_000, { from: "Ada", arrived: true }), now)).toEqual({ action: "resume" });
  });

  it("asks before resuming a room whose handoff stopped partway, and never offers to end it", () => {
    expect(hostedResume(record(1_000, { from: "Ada", arrived: false }), now)).toEqual({
      action: "ask",
      text: "The handoff of the room ABCDE-FGHJK from Ada didn't finish, but the room may be saved here, paused. Resume it here only if Ada doesn't have it.",
      resume: "Resume Room",
      other: "Leave It",
    });
  });

  it("says why it forgets a handed-over room that is too old", () => {
    expect(hostedResume(record(12 * 60_000, { from: "Ada", arrived: true }), now)).toEqual({ action: "forget", text: expect.stringContaining("The room ABCDE-FGHJK that Ada handed you was saved in this folder more than 10 minutes ago") });
    expect(hostedResume(record(12 * 60_000, { from: "Ada", arrived: false }), now)).toEqual({ action: "forget", text: expect.stringContaining("If Ada still has it, they carry on hosting it.") });
    expect(hostedResume({ ...record(12 * 60_000, { from: "Ada", arrived: true }), roomLabel: "" }, now)).toEqual({ action: "forget", text: expect.stringMatching(/^The room that Ada handed you/) });
  });
});
