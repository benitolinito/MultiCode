import { baselineClientFeatures, clientFeature } from "@multicode/protocol";
import { describe, expect, it, vi } from "vitest";
import { Roster, admittedRoles, type Remembered } from "./roster.js";

describe("admittedRoles", () => {
  it("lets a newcomer prompt unless they asked only to watch", () => {
    expect(admittedRoles(undefined, false)).toEqual({ capabilities: ["viewer", "prompter"], reviewerByInvite: false });
    expect(admittedRoles(undefined, false, "viewer")).toEqual({ capabilities: ["viewer"], reviewerByInvite: false });
  });

  it("gives back a remembered person's roles, never 'host'", () => {
    expect(admittedRoles({ id: "a", capabilities: ["viewer", "prompter", "host"] }, false, "viewer").capabilities).toEqual(["viewer", "prompter"]);
  });

  it("makes whoever proves the invite a reviewer, unless the host revoked it for this rejoin key", () => {
    expect(admittedRoles(undefined, true, "viewer")).toEqual({ capabilities: ["viewer", "reviewer"], reviewerByInvite: true });
    expect(admittedRoles({ id: "a", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true }, true)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false });
  });

  it("takes an invite reviewer's role away on a connection without the proof", () => {
    expect(admittedRoles({ id: "a", capabilities: ["viewer", "reviewer"], reviewerByInvite: true }, false).capabilities).toEqual(["viewer"]);
    // A role the host granted needs no invite.
    expect(admittedRoles({ id: "a", capabilities: ["viewer", "reviewer"] }, false).capabilities).toEqual(["viewer", "reviewer"]);
  });
});

describe("Roster", () => {
  it("remembers the most recent 256 rejoin keys, keeping invite and revoke marks", () => {
    const roster = new Roster();
    const revoked: Remembered = { id: "a", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true };
    roster.remember("key-a", { id: "a", capabilities: ["viewer"] }, false, revoked);
    expect(roster.recall("key-a")).toEqual(revoked);
    expect(roster.recall(undefined)).toBeUndefined();
    for (let index = 0; index < 256; index += 1) roster.remember(`key-${index}`, { id: String(index), capabilities: ["viewer"] }, false, undefined);
    expect(roster.recall("key-a")).toBeUndefined();
    expect(roster.snapshot()).toHaveLength(256);
  });

  it("restores the newest saved entries as copies", () => {
    const saved: Array<[string, Remembered]> = Array.from({ length: 300 }, (_, index) => [`key-${index}`, { id: String(index), capabilities: ["viewer"] }]);
    const roster = new Roster({ restore: saved });
    expect(roster.recall("key-43")).toBeUndefined();
    expect(roster.recall("key-299")).toEqual({ id: "299", capabilities: ["viewer"] });
    saved[299]?.[1].capabilities.push("prompter");
    expect(roster.recall("key-299")?.capabilities).toEqual(["viewer"]);
  });

  it("keeps a revoked reviewer role away on reconnect, and says whether the invite could give it back", () => {
    const roster = new Roster();
    roster.remember("key-a", { id: "a", capabilities: ["viewer", "reviewer"] }, true, undefined);
    roster.remember("key-b", { id: "b", capabilities: ["viewer", "reviewer"] }, false, undefined);
    expect(roster.rolesChanged("a", ["viewer"], true)).toBe(true);
    expect(roster.recall("key-a")).toEqual({ id: "a", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true });
    expect(roster.rolesChanged("b", ["viewer"], true)).toBe(false);
    roster.rolesChanged("a", ["viewer", "reviewer"], false);
    expect(roster.recall("key-a")?.reviewerRevoked).toBeUndefined();
  });

  it("forgets reviewer roles that came from a replaced invite", () => {
    const roster = new Roster();
    roster.remember("key-a", { id: "a", capabilities: ["viewer", "reviewer"] }, true, undefined);
    roster.remember("key-b", { id: "b", capabilities: ["viewer", "reviewer"] }, false, undefined);
    roster.revokeInviteRoles();
    expect(roster.recall("key-a")).toEqual({ id: "a", capabilities: ["viewer"], reviewerByInvite: false });
    expect(roster.recall("key-b")?.capabilities).toEqual(["viewer", "reviewer"]);
  });

  it("warns about a reviewer's older client once per client, unless asked to repeat", () => {
    const onWarning = vi.fn();
    const roster = new Roster({ onWarning });
    const ana = { id: "a", name: "Ana" };
    roster.warnOlderReviewer(ana, new Set(), false);
    roster.warnOlderReviewer(ana, new Set(), false);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning).toHaveBeenLastCalledWith("Ana runs an older MultiCode and can't approve or answer until they update.");
    roster.warnOlderReviewer(ana, new Set([clientFeature.decisionDigest]), false);
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringMatching(/doesn't show a tool's arguments/));
    roster.warnOlderReviewer(ana, new Set([clientFeature.decisionDigest]));
    expect(onWarning).toHaveBeenCalledTimes(3);
    roster.forgetWarning("a");
    roster.warnOlderReviewer(ana, new Set([clientFeature.decisionDigest]), false);
    expect(onWarning).toHaveBeenCalledTimes(4);
    // A current client clears the warning, so a later older one warns again.
    roster.warnOlderReviewer(ana, new Set(baselineClientFeatures), false);
    roster.warnOlderReviewer(ana, new Set([clientFeature.decisionDigest]), false);
    expect(onWarning).toHaveBeenCalledTimes(5);
  });
});
