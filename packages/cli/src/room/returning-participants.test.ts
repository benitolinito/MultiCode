import { describe, expect, it } from "vitest";
import { ReturningParticipants, admissionRoles, maxReturningParticipants, type Remembered } from "./returning-participants.js";

const person = (id: string, capabilities: Remembered["capabilities"]) => ({ id, name: id, capabilities });
const plain = { reviewerByInvite: false, held: false }, byInvite = { reviewerByInvite: true, held: false };

describe("admission roles", () => {
  it("gives newcomers what they asked for, and remembered people their roles, never host", () => {
    expect(admissionRoles(undefined, "viewer", false)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false, held: false });
    expect(admissionRoles(undefined, "prompter", false)).toEqual({ capabilities: ["viewer", "prompter"], reviewerByInvite: false, held: false });
    const saved: Remembered = { id: "p", capabilities: ["viewer", "prompter", "host"] };
    expect(admissionRoles(saved, "viewer", false).capabilities).toEqual(["viewer", "prompter"]);
  });

  it("starts someone it doesn't know as a viewer while newcomers only view, unless they prove the reviewer invite", () => {
    expect(admissionRoles(undefined, undefined, false, true).capabilities).toEqual(["viewer"]);
    expect(admissionRoles(undefined, undefined, true, true).capabilities).toEqual(["viewer", "prompter", "reviewer"]);
    expect(admissionRoles({ id: "p", capabilities: ["viewer", "prompter"] }, undefined, false, true).capabilities).toEqual(["viewer", "prompter"]);
  });

  it("treats someone held as a newcomer for as long as newcomers only view", () => {
    const held: Remembered = { id: "p", capabilities: ["viewer", "prompter"], held: true };
    expect(admissionRoles(held, undefined, false, true)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false, held: true });
    expect(admissionRoles(held, undefined, true, true)).toEqual({ capabilities: ["viewer", "prompter", "reviewer"], reviewerByInvite: true, held: true });
    expect(admissionRoles(held, undefined, false, false)).toEqual({ capabilities: ["viewer", "prompter"], reviewerByInvite: false, held: false });
  });

  it("makes an invite reviewer prove the invite on every connection", () => {
    expect(admissionRoles(undefined, "viewer", true)).toEqual({ capabilities: ["viewer", "reviewer"], reviewerByInvite: true, held: false });
    const invited: Remembered = { id: "p", capabilities: ["viewer", "reviewer"], reviewerByInvite: true };
    expect(admissionRoles(invited, undefined, false)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false, held: false });
    // A reviewer the host made one keeps the role without the invite.
    expect(admissionRoles({ id: "p", capabilities: ["viewer", "reviewer"] }, undefined, false).capabilities).toEqual(["viewer", "reviewer"]);
  });

  it("keeps a role the host took away away under the same rejoin key, even with the invite", () => {
    const revoked: Remembered = { id: "p", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true };
    expect(admissionRoles(revoked, undefined, true)).toEqual({ capabilities: ["viewer"], reviewerByInvite: false, held: false });
  });
});

describe("returning participants", () => {
  it("carries an invite role and a revoke over to the next admission under the same key", () => {
    const returning = new ReturningParticipants();
    returning.admitted("key", person("p", ["viewer", "reviewer"]), byInvite);
    expect(returning.rolesChanged("p", ["viewer"], true)).toBe(true);
    returning.admitted("key", person("p", ["viewer"]), plain);
    expect(returning.get("key")).toEqual({ id: "p", name: "p", capabilities: ["viewer"], reviewerByInvite: true, reviewerRevoked: true, byHost: true });
    // Giving the role back lifts the revoke.
    returning.rolesChanged("p", ["viewer", "reviewer"], false);
    expect(returning.get("key")).toEqual({ id: "p", name: "p", capabilities: ["viewer", "reviewer"], reviewerByInvite: true, byHost: true });
  });

  it("takes every invite-given role away when the invite is replaced", () => {
    const returning = new ReturningParticipants([
      ["a", { id: "invited", capabilities: ["viewer", "reviewer"], reviewerByInvite: true }],
      ["b", { id: "chosen", capabilities: ["viewer", "reviewer"] }],
    ]);
    expect(returning.inviteReplaced(false)).toEqual(["invited"]);
    expect(returning.snapshot()).toEqual([
      ["a", { id: "invited", capabilities: ["viewer"], reviewerByInvite: false }],
      ["b", { id: "chosen", capabilities: ["viewer", "reviewer"] }],
    ]);
  });

  it("holds the prompter role of whoever is away, except where the host decided it", () => {
    const returning = new ReturningParticipants([], { connected: (id) => id === "here", prompted: () => false });
    for (const id of ["here", "away", "decided", "watcher"]) returning.admitted(id, person(id, id === "watcher" ? ["viewer"] : ["viewer", "prompter"]), plain);
    returning.rolesChanged("decided", ["viewer", "prompter"], false);
    returning.holdAway();
    expect(returning.snapshot().flatMap(([key, { held }]) => held ? [key] : [])).toEqual(["away"]);
    expect(returning.people(true).filter(({ capabilities }) => capabilities.includes("prompter")).map(({ id }) => id)).toEqual(["here", "decided"]);
    expect(returning.people(false).find(({ id }) => id === "away")).toEqual(person("away", ["viewer", "prompter"]));
    returning.rolesChanged("away", ["viewer", "prompter"], false);
    expect(returning.get("away")).not.toHaveProperty("held");
  });

  it("knows people the host gave a role best, then whoever it met first, and nobody the host stopped", () => {
    const returning = new ReturningParticipants();
    for (const id of ["stopped", "early", "late", "chosen", "demoted", "watcher"]) returning.admitted(id, person(id, ["viewer", "prompter"]), plain);
    returning.rolesChanged("stopped", ["viewer"], false);
    returning.rolesChanged("chosen", ["viewer", "prompter"], false);
    returning.rolesChanged("demoted", ["viewer", "prompter"], true);
    returning.admitted("held", person("held", ["viewer"]), { reviewerByInvite: false, held: true });
    returning.admitted("last", person("last", ["viewer", "prompter"]), plain);
    const order = (newcomersView: boolean) => ["last", "held", "watcher", "demoted", "chosen", "late", "early"].sort((a, b) => returning.standingOf(a, newcomersView) - returning.standingOf(b, newcomersView));
    expect(order(false)).toEqual(["chosen", "early", "late", "demoted", "watcher", "held", "last"]);
    expect(order(true)).toEqual(["chosen", "early", "late", "demoted", "watcher", "last", "held"]);
    for (const key of ["stopped", "unknown", undefined]) expect(returning.standingOf(key, true)).toBe(Infinity);
  });

  it("remembers the role someone is held from, and gives it back to those here once newcomers can prompt", () => {
    const connected = new Set<string>();
    const returning = new ReturningParticipants([["a", { id: "a", capabilities: ["viewer", "prompter"], held: true }], ["b", { id: "b", capabilities: ["viewer", "prompter"], held: true }]], { connected: (id) => connected.has(id), prompted: () => false });
    const roles = admissionRoles(returning.get("a"), undefined, false, true);
    returning.admitted("a", person("a", roles.capabilities), roles);
    connected.add("a");
    expect(returning.get("a")).toEqual({ id: "a", name: "a", capabilities: ["viewer", "prompter"], held: true });
    returning.release();
    expect(returning.get("a")).not.toHaveProperty("held");
    // Whoever is still away is held only while newcomers view, which `admissionRoles` checks when they come back.
    expect(admissionRoles(returning.get("b"), undefined, false, false)).toEqual({ capabilities: ["viewer", "prompter"], reviewerByInvite: false, held: false });
  });

  it("forgets newcomers before the people it knows, however many keys someone joins with", () => {
    const connected = new Set(["decided", "prompted"]);
    const returning = new ReturningParticipants([], { connected: (id) => connected.has(id), prompted: (id) => id.startsWith("prompted") });
    returning.admitted("decided", person("decided", ["viewer", "prompter"]), plain);
    returning.rolesChanged("decided", ["viewer"], false);
    returning.admitted("prompted", person("prompted", ["viewer", "prompter"]), plain);
    returning.admitted("known", person("known", ["viewer", "prompter"]), plain);
    connected.clear();
    const flood = (prefix: string) => {
      for (let index = 0; index < maxReturningParticipants * 2; index += 1) {
        connected.clear(); connected.add(`${prefix}${index}`);
        returning.admitted(`${prefix}${index}`, person(`${prefix}${index}`, ["viewer", "prompter"]), plain);
        expect(returning.get(`${prefix}${index}`)).toBeDefined();
      }
    };
    flood("fresh");
    expect(["decided", "prompted", "known"].map((key) => returning.get(key)?.id)).toEqual(["decided", "prompted", "known"]);
    // Prompting under every key gains nothing over someone who prompted before them, or whose roles the host decided.
    flood("prompted-");
    expect(["decided", "prompted"].map((key) => returning.get(key)?.id)).toEqual(["decided", "prompted"]);
    expect(returning.get("decided")).toEqual({ id: "decided", name: "decided", capabilities: ["viewer"], byHost: true });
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
