import { describe, expect, it } from "vitest";
import { ReturningParticipants, admissionRoles, maxReturningParticipants, type Remembered } from "./returning-participants.js";

describe("admission roles", () => {
  it("gives newcomers what they asked for, and remembered people their roles, never host", () => {
    expect(admissionRoles(undefined, "viewer", false)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false });
    expect(admissionRoles(undefined, "prompter", false)).toEqual({ capabilities: ["viewer", "prompter"], reviewerByInvite: false });
    const saved: Remembered = { id: "p", capabilities: ["viewer", "prompter", "host"] };
    expect(admissionRoles(saved, "viewer", false).capabilities).toEqual(["viewer", "prompter"]);
  });

  it("starts someone it doesn't know as a viewer while newcomers only view, unless they prove the reviewer invite", () => {
    expect(admissionRoles(undefined, undefined, false, true).capabilities).toEqual(["viewer"]);
    expect(admissionRoles(undefined, undefined, true, true).capabilities).toEqual(["viewer", "prompter", "reviewer"]);
    expect(admissionRoles({ id: "p", capabilities: ["viewer", "prompter"] }, undefined, false, true).capabilities).toEqual(["viewer", "prompter"]);
  });

  it("makes an invite reviewer prove the invite on every connection", () => {
    expect(admissionRoles(undefined, "viewer", true)).toEqual({ capabilities: ["viewer", "reviewer"], reviewerByInvite: true });
    const invited: Remembered = { id: "p", capabilities: ["viewer", "reviewer"], reviewerByInvite: true };
    expect(admissionRoles(invited, undefined, false)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false });
    // A reviewer the host made one keeps the role without the invite.
    expect(admissionRoles({ id: "p", capabilities: ["viewer", "reviewer"] }, undefined, false).capabilities).toEqual(["viewer", "reviewer"]);
  });

  it("keeps a role the host took away away under the same rejoin key, even with the invite", () => {
    const revoked: Remembered = { id: "p", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true };
    expect(admissionRoles(revoked, undefined, true)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false });
  });
});

describe("returning participants", () => {
  it("carries an invite role and a revoke over to the next admission under the same key", () => {
    const returning = new ReturningParticipants();
    returning.admitted("key", { id: "p", capabilities: ["viewer", "reviewer"] }, true);
    expect(returning.rolesChanged("p", ["viewer"], true)).toBe(true);
    returning.admitted("key", { id: "p", capabilities: ["viewer"] }, false);
    expect(returning.get("key")).toEqual({ id: "p", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true, byHost: true });
    // Giving the role back lifts the revoke.
    returning.rolesChanged("p", ["viewer", "reviewer"], false);
    expect(returning.get("key")).toEqual({ id: "p", capabilities: ["viewer", "reviewer"], reviewerByInvite: true, byHost: true });
  });

  it("takes every invite-given role away when the invite is replaced", () => {
    const returning = new ReturningParticipants([
      ["a", { id: "invited", capabilities: ["viewer", "reviewer"], reviewerByInvite: true }],
      ["b", { id: "chosen", capabilities: ["viewer", "reviewer"] }],
    ]);
    expect(returning.inviteReplaced()).toEqual(["invited"]);
    expect(returning.snapshot()).toEqual([
      ["a", { id: "invited", capabilities: ["viewer"], reviewerByInvite: false }],
      ["b", { id: "chosen", capabilities: ["viewer", "reviewer"] }],
    ]);
  });

  it("forgets newcomers before the people it knows, however many keys someone joins with", () => {
    const connected = new Set(["decided", "prompted"]);
    const returning = new ReturningParticipants([], { connected: (id) => connected.has(id), prompted: (id) => id.startsWith("prompted") });
    returning.admitted("decided", { id: "decided", capabilities: ["viewer", "prompter"] }, false);
    returning.rolesChanged("decided", ["viewer"], false);
    returning.admitted("prompted", { id: "prompted", capabilities: ["viewer", "prompter"] }, false);
    returning.admitted("known", { id: "known", capabilities: ["viewer", "prompter"] }, false);
    connected.clear();
    const flood = (prefix: string) => {
      for (let index = 0; index < maxReturningParticipants * 2; index += 1) {
        connected.clear(); connected.add(`${prefix}${index}`);
        returning.admitted(`${prefix}${index}`, { id: `${prefix}${index}`, capabilities: ["viewer", "prompter"] }, false);
        expect(returning.get(`${prefix}${index}`)).toBeDefined();
      }
    };
    flood("fresh");
    expect(["decided", "prompted", "known"].map((key) => returning.get(key)?.id)).toEqual(["decided", "prompted", "known"]);
    // Prompting under every key gains nothing over someone who prompted before them, or whose roles the host decided.
    flood("prompted-");
    expect(["decided", "prompted"].map((key) => returning.get(key)?.id)).toEqual(["decided", "prompted"]);
    expect(returning.get("decided")).toEqual({ id: "decided", capabilities: ["viewer"], byHost: true });
    expect(returning.snapshot()).toHaveLength(maxReturningParticipants);
  });

  it("reads back at most its limit, and hands out copies", () => {
    const saved = Array.from({ length: maxReturningParticipants + 2 }, (_, index): [string, Remembered] => [`k${index}`, { id: `p${index}`, capabilities: ["viewer"] }]);
    const returning = new ReturningParticipants(saved);
    expect(returning.get("k1")).toBeUndefined();
    expect(returning.get("k2")).toBeDefined();
    expect(returning.get(undefined)).toBeUndefined();
    const [first] = returning.snapshot();
    first![1].capabilities.push("prompter");
    expect(returning.snapshot()[0]![1].capabilities).toEqual(["viewer"]);
  });
});
