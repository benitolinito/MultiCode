import { describe, expect, it } from "vitest";
import type { AgentConfig, Capability, ParticipantUsage, QueuedPrompt, RoomParticipant } from "../index.js";
import { alertContext, can, canCompact, contextView, createRoomView, participantGroups, promptAllowance, self, selfUsage, type RoomView } from "./index.js";
import { describeUsage, usageByPerson } from "../usage.js";

const person = (id: string, name: string, capabilities: Capability[], host = false): RoomParticipant => ({ id, name, joinedAt: "", host, synced: true, capabilities });
const ada = person("host", "Ada", ["viewer", "prompter", "reviewer", "host"], true);
const viewOf = (selfId: string | undefined, participants: RoomParticipant[], extra: Partial<RoomView> = {}): RoomView => ({ ...createRoomView({ localRole: "participant" }), ...(selfId ? { selfId } : {}), participants, ...extra });
const claude: AgentConfig = { provider: "claude", displayName: "Claude", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true } };

describe("usageByPerson", () => {
  const usage: ParticipantUsage[] = [{ name: "Ada", prompts: 9, tokens: 90, costUsd: 0.9, participants: [{ id: "aaaaaaaa-1", prompts: 1, tokens: 10 }, { id: "host", prompts: 2, tokens: 20, costUsd: 0.2 }, { id: "p2", prompts: 3, tokens: 30, costUsd: 0.3 }] }, { name: "Аda", prompts: 1, tokens: 1, participants: [{ id: "bbbbbbbb-1", prompts: 1, tokens: 1 }] }, { name: "Grace", prompts: 4, tokens: 4 }];

  it("tells apart people who share a name, and counts the host and their window as one", () => {
    const rows = usageByPerson(usage, { participants: [ada, { ...person("p2", "Ada", ["viewer"]), hostWindow: true }] });
    expect(rows.map(({ name, prompts, tokens }) => [name, prompts, tokens])).toEqual([["Ada", 5, 50], ["Ada (aaaaaaaa)", 1, 10], ["Ada (earlier)", 3, 30], ["Аda (bbbbbbbb)", 1, 1], ["Grace", 4, 4]]);
    expect(rows[2]?.costUsd).toBeCloseTo(0.4);
    // Someone here whose name a person who left also had.
    expect(usageByPerson([{ name: "Bob", prompts: 1, tokens: 1, participants: [{ id: "cccccccc-1", prompts: 1, tokens: 1 }] }], { participants: [person("p3", "bob", ["viewer"])] })[0]?.name).toBe("Bob (cccccccc)");
  });
});

describe("can", () => {
  it("lets the process that runs the room do anything, even before it knows who it is", () => {
    const view = createRoomView({ localRole: "host" });
    expect(["prompter", "reviewer", "host"].map((capability) => can(view, capability as "host"))).toEqual([true, true, true]);
  });

  it("lets a participant with the host capability do anything", () => {
    const view = viewOf("host", [ada]);
    expect(["prompter", "reviewer", "host"].map((capability) => can(view, capability as "host"))).toEqual([true, true, true]);
  });

  it("gives a reviewer what they were granted, but not the host's commands", () => {
    const view = viewOf("p2", [ada, person("p2", "Grace", ["viewer", "prompter", "reviewer"])]);
    expect([can(view, "prompter"), can(view, "reviewer"), can(view, "host")]).toEqual([true, true, false]);
  });

  it("gives a viewer nothing, and a client that is not in the participant list nothing", () => {
    expect([can(viewOf("p2", [ada, person("p2", "Grace", ["viewer"])]), "prompter"), can(viewOf("p2", [ada, person("p2", "Grace", ["viewer"])]), "reviewer")]).toEqual([false, false]);
    expect(can(createRoomView(), "prompter")).toBe(false);
    expect(can(viewOf("gone", [ada]), "reviewer")).toBe(false);
  });
});

describe("usage and the prompt allowance", () => {
  const grace = person("p2", "Grace", ["viewer", "prompter"]);
  const usage: ParticipantUsage[] = [{ name: "Ada", prompts: 9, tokens: 1 }, { name: "grace", prompts: 3, tokens: 2 }];

  it("finds this person's usage by name, ignoring case", () => {
    expect(self(viewOf("p2", [ada, grace]))).toBe(grace);
    expect(selfUsage(viewOf("p2", [ada, grace], { usage }))).toEqual({ name: "grace", prompts: 3, tokens: 2 });
    expect(selfUsage(viewOf(undefined, [ada, grace], { usage }))).toBeUndefined();
  });

  it("finds what a host counted per person by participant ID, whoever else took the name", () => {
    const counted: ParticipantUsage[] = [
      { name: "Grace", prompts: 7, tokens: 9, participants: [{ id: "p2", prompts: 3, tokens: 2 }, { id: "p9", prompts: 4, tokens: 7 }] },
      { name: "Lin", prompts: 1, tokens: 1, participants: [] },
    ];
    expect(selfUsage(viewOf("p2", [ada, grace], { usage: counted }))).toMatchObject({ prompts: 3, tokens: 2 });
    expect(promptAllowance(viewOf("p2", [ada, grace], { usage: counted, promptLimit: 5 }))).toMatchObject({ used: 3, left: 2 });
    expect(promptAllowance(viewOf("p3", [ada, person("p3", "Grace", ["viewer", "prompter"])], { usage: counted, promptLimit: 5 }))).toMatchObject({ used: 0, left: 5 });
    expect(participantGroups(viewOf("p3", [grace, person("p9", "grace", ["viewer"])], { usage: counted })).map((group) => [group.ids, group.usage?.prompts])).toEqual([[["p9"], 4], [["p2"], 3]]);
    // The host's entry adds up what the host typed and what their window sent.
    expect(participantGroups(viewOf("p3", [ada, { ...person("p2", "Ada", ["viewer"]), hostWindow: true }], { usage: [{ name: "Ada", prompts: 7, tokens: 9, participants: [{ id: "host", prompts: 3, tokens: 2 }, { id: "p2", prompts: 4, tokens: 7 }] }] }))[0]).toMatchObject({ ids: ["host", "p2"], usage: { prompts: 7, tokens: 9 } });
    expect(describeUsage(counted[0]!, 5)).toBe("7 prompts · 9 tokens");
    expect(describeUsage({ ...counted[0]!, participants: counted[0]!.participants!.slice(1) }, 5)).toBe("7/5 prompts · 9 tokens");
  });

  it("limits a prompter and warns when a fifth (at least one) of the limit is left", () => {
    expect(promptAllowance(viewOf("p2", [ada, grace], { usage, promptLimit: 5 }))).toEqual({ limited: true, used: 3, limit: 5, left: 2, warn: false });
    expect(promptAllowance(viewOf("p2", [ada, grace], { usage, promptLimit: 4 }))).toMatchObject({ left: 1, warn: true });
    expect(promptAllowance(viewOf("p2", [ada, grace], { usage, promptLimit: 20 }))).toMatchObject({ left: 17, warn: false });
    expect(promptAllowance(viewOf("p2", [ada, grace], { promptLimit: 20, usage: [{ name: "Grace", prompts: 16, tokens: 0 }] }))).toMatchObject({ left: 4, warn: true });
    expect(promptAllowance(viewOf("p2", [ada, grace], { usage: [{ name: "Grace", prompts: 7, tokens: 0 }], promptLimit: 5 }))).toMatchObject({ left: 0, warn: true });
    expect(promptAllowance(viewOf("p2", [ada, grace], { promptLimit: 5 }))).toMatchObject({ used: 0, left: 5 });
  });

  it("exempts the host and reviewers, and nobody is limited without a limit", () => {
    expect(promptAllowance(viewOf("host", [ada], { usage, promptLimit: 5 }))).toMatchObject({ limited: false, used: 9, warn: false });
    expect(promptAllowance({ ...viewOf("p2", [ada, grace], { usage, promptLimit: 5 }), localRole: "host" }).limited).toBe(false);
    expect(promptAllowance(viewOf("p3", [ada, person("p3", "Ben", ["viewer", "prompter", "reviewer"])], { promptLimit: 5 })).limited).toBe(false);
    expect(promptAllowance(viewOf("p2", [ada, grace], { usage }))).toEqual({ limited: false, used: 3, limit: null, left: null, warn: false });
  });
});

describe("participantGroups", () => {
  it("lists every connection, tells one name's apart, marks self, and puts the host first", () => {
    const view = viewOf("p3", [person("p1", "Grace", ["viewer"]), ada, person("p2", "Ben", ["viewer", "prompter", "reviewer"]), { ...person("p3", "grace", ["viewer", "prompter"]), synced: false }], { usage: [{ name: "GRACE", prompts: 2, tokens: 5 }] });
    expect(participantGroups(view)).toEqual([
      { name: "Ada", host: true, synced: true, ids: ["host"], canPrompt: true, canReview: true },
      { name: "Ben", host: false, synced: true, ids: ["p2"], canPrompt: true, canReview: true },
      { name: "grace", host: false, synced: false, ids: ["p3"], canPrompt: true, canReview: false, self: true, usage: { name: "GRACE", prompts: 2, tokens: 5 }, connection: { index: 1, count: 2 } },
      { name: "Grace", host: false, synced: true, ids: ["p1"], canPrompt: false, canReview: false, usage: { name: "GRACE", prompts: 2, tokens: 5 }, connection: { index: 2, count: 2 } },
    ]);
  });

  it("shows a guest someone who took the host's name as another person, but the host's own window as the host", () => {
    const view = viewOf("p2", [ada, { ...person("w1", "Ada", ["viewer", "prompter", "reviewer"]), hostWindow: true }, person("p1", "Ad\u200ba", ["viewer"]), person("p2", "Ben", ["viewer"])]);
    expect(participantGroups(view).map(({ host, ids, self: own, connection }) => [host, ids, own, connection])).toEqual([
      [true, ["host", "w1"], undefined, { index: 1, count: 2 }],
      [false, ["p1"], undefined, { index: 2, count: 2 }],
      [false, ["p2"], true, undefined],
    ]);
  });
});

describe("participantGroups for the host, who changes roles from it", () => {
  const hosting = (selfId: string, participants: RoomParticipant[]): RoomView => ({ ...viewOf(selfId, participants), localRole: "host" });

  it("never merges people on a name they chose, so a role reaches one connection", () => {
    const groups = participantGroups(hosting("window", [ada, person("window", "Ada", ["viewer", "prompter"]), person("p1", "Grace", ["viewer"]), person("p2", "GRACE", ["viewer"]), person("p3", "Gr\u200bace", ["viewer"]), person("p4", "Ben", ["viewer"])]));
    expect(groups.map(({ name, host, ids, connection }) => [name, host, ids, connection])).toEqual([
      ["Ada", true, ["host", "window"], undefined],
      ["Ben", false, ["p4"], undefined],
      ...groups.slice(2).map((group, at) => [group.name, false, [expect.stringMatching(/^p[123]$/)], { index: at + 1, count: 3 }]),
    ]);
    expect(groups).toHaveLength(5);
    expect(groups.every((group) => group.host || group.ids.length === 1)).toBe(true);
  });

  it("shows someone using the host's name as another person, with roles the host can take away", () => {
    expect(participantGroups(hosting("window", [ada, person("window", "Ada", ["viewer", "prompter"]), person("p1", "ada", ["viewer", "prompter"])]))).toEqual([
      expect.objectContaining({ host: true, self: true, ids: ["host", "window"], connection: { index: 1, count: 2 } }),
      expect.objectContaining({ host: false, ids: ["p1"], canReview: false, connection: { index: 2, count: 2 } }),
    ]);
  });
});

describe("alertContext", () => {
  const running: QueuedPrompt = { promptId: "q", participantId: "p2", participantName: "Grace", text: "Fix it", submittedAt: "" };
  // What each client built before the selector, kept here to prove nothing changed.
  const cliBefore = (view: RoomView) => {
    const me = view.participants.find((participant) => participant.id === view.selfId), capabilities = me?.capabilities ?? [];
    return { selfId: view.selfId, selfName: me?.name, canReview: view.localRole === "host" || capabilities.includes("reviewer") || capabilities.includes("host"), activePrompt: view.activePrompt, activeStartedAt: view.activePromptStartedAt };
  };
  const vscodeBefore = (view: RoomView) => {
    const me = view.participants.find((participant) => participant.id === view.selfId);
    return { selfId: view.selfId, selfName: me?.name, canReview: view.localRole === "host" || Boolean(me?.capabilities.includes("reviewer")), activePrompt: view.activePrompt, activeStartedAt: view.activePromptStartedAt };
  };

  it.each([
    ["the host", { ...viewOf("host", [ada]), localRole: "host" as const }],
    ["a host UI that has not joined yet", createRoomView({ localRole: "host" })],
    ["a reviewer", viewOf("p2", [ada, person("p2", "Grace", ["viewer", "prompter", "reviewer"])], { activePrompt: running, activePromptStartedAt: 5 })],
    ["a prompter whose prompt runs", viewOf("p2", [ada, person("p2", "Grace", ["viewer", "prompter"])], { activePrompt: running, activePromptStartedAt: 5 })],
    ["a viewer", viewOf("p2", [ada, person("p2", "Grace", ["viewer"])])],
    ["a closed room", createRoomView()],
  ])("matches what both clients built for %s", (_label, view) => {
    // `people` only tells names apart in the alert's text.
    const { people, ...context } = alertContext(view);
    expect(people).toEqual({ participants: view.participants, selfId: view.selfId });
    expect(context).toEqual(cliBefore(view));
    expect(context).toEqual(vscodeBefore(view));
  });
});

describe("canCompact and contextView", () => {
  it("offers /compact only where the agent can compact and this person can prompt", () => {
    expect(canCompact({ ...createRoomView({ localRole: "host" }), agentConfig: claude })).toBe(true);
    expect(canCompact(createRoomView({ localRole: "host" }))).toBe(false);
    expect(canCompact({ ...createRoomView({ localRole: "host" }), agentConfig: { ...claude, provider: "codex" } })).toBe(false);
    expect(canCompact(viewOf("p2", [ada, person("p2", "Grace", ["viewer"])], { agentConfig: claude }))).toBe(false);
    expect(canCompact(viewOf("p2", [ada, person("p2", "Grace", ["viewer", "prompter"])], { agentConfig: claude }))).toBe(true);
  });

  it("says how full the context is, clamped to 0 to 100", () => {
    const at = (usedTokens: number, windowTokens: number) => contextView({ ...createRoomView(), context: { usedTokens, windowTokens } })?.percentUsed;
    expect(contextView(createRoomView())).toBeUndefined();
    expect(contextView({ ...createRoomView(), context: { usedTokens: 150_000, windowTokens: 200_000 } })).toEqual({ usedTokens: 150_000, windowTokens: 200_000, percentUsed: 75 });
    expect([at(250_000, 200_000), at(-5, 100), at(0, 0), at(10, 0)]).toEqual([100, 0, 0, 100]);
  });
});
