import { describe, expect, it } from "vitest";
import type { AgentConfig, AgentEvent, QueuedPrompt, RoomParticipant, RoomServerMessage } from "../index.js";
import { createRoomView, hostingView, reduceRoom, type RoomFact, type RoomView } from "./index.js";

const host: RoomParticipant = { id: "host", name: "Ada", joinedAt: "2026-01-01T00:00:00.000Z", host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] };

const welcome = (): RoomServerMessage => ({
  type: "room.welcome",
  roomId: "room_1",
  selfId: "p_1",
  participants: [host],
  activePrompt: null,
  queue: [],
  latestDiff: null,
  latestCheckpoint: null,
  collabHistory: [],
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe("reduceRoom scaffold", () => {
  it("passes an unknown message through as one received fact and keeps the same view", () => {
    const view = createRoomView();
    const message = { type: "room.future-thing", extra: 1 } as unknown as RoomServerMessage;
    const result = reduceRoom(view, message, 42);
    expect(result.view).toBe(view);
    expect(result.facts).toEqual([{ kind: "received", message, at: 42, replayed: false }]);
  });

  it("never mutates a deep-frozen view or message", () => {
    const view = deepFreeze(createRoomView());
    const history = deepFreeze<RoomServerMessage>({ type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 1, message: welcome() }] });
    expect(() => reduceRoom(view, welcome(), 1)).not.toThrow();
    expect(() => reduceRoom(view, deepFreeze(welcome()), 1)).not.toThrow();
    expect(() => reduceRoom(view, history, 2)).not.toThrow();
  });

  it("emits received for the history, then for each entry at its own time, replayed", () => {
    const first: RoomServerMessage = { type: "prompt.removed", promptId: "p1" };
    const second: RoomServerMessage = { type: "agent.interrupt.requested", participantId: "p_2", name: "Grace" };
    const history: RoomServerMessage = { type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 10, message: first }, { seq: 2, at: 20, message: second }] };
    const { facts } = reduceRoom(createRoomView(), history, 99);
    expect(facts).toEqual([
      { kind: "received", message: history, at: 99, replayed: false },
      { kind: "received", message: first, at: 10, replayed: true },
      { kind: "received", message: second, at: 20, replayed: true },
    ]);
  });

  it("tolerates a history message without entries, since messages are cast rather than validated", () => {
    const history = { type: "room.history", epoch: "e1", done: true } as unknown as RoomServerMessage;
    expect(reduceRoom(createRoomView(), history, 1).facts).toHaveLength(1);
  });

  it("builds a view that survives structuredClone", () => {
    const view = hostingView(createRoomView({ localRole: "host" }), { self: host, roomCode: "K7MNP-4XQ2R" });
    expect(structuredClone(view)).toEqual(view);
    expect(structuredClone(createRoomView())).toEqual(createRoomView());
  });

  it("does not let a welcome overwrite the host role, and makes an unknown role a participant", () => {
    const hostView = createRoomView({ localRole: "host" });
    expect(reduceRoom(hostView, welcome(), 1).view.localRole).toBe("host");
    expect(reduceRoom(createRoomView(), welcome(), 1).view.localRole).toBe("participant");
  });

  it("records the host's own identity from hosting, replacing a stale copy of itself", () => {
    const stale = { ...host, name: "Old" };
    const view = hostingView({ ...createRoomView(), participants: [stale] }, { self: host, roomCode: "K7MNP-4XQ2R" });
    expect(view).toMatchObject({ localRole: "host", selfId: "host", roomCode: "K7MNP-4XQ2R", participants: [host] });
    expect(view.agentConfig).toBeUndefined();
  });
});

const prompt = (promptId: string): QueuedPrompt => ({ promptId, participantId: "host", participantName: "Ada", text: promptId, submittedAt: "" });
const agentEvent = (event: AgentEvent): RoomServerMessage => ({ type: "agent.event", event });
const welcomeWith = (extra: object): RoomServerMessage => ({ ...welcome(), ...extra } as RoomServerMessage);
/** Fold messages, collecting every fact but `received`. */
function run(messages: Array<[RoomServerMessage, number?]>, view = createRoomView()): { view: RoomView; facts: RoomFact[] } {
  const facts: RoomFact[] = [];
  for (const [message, now = 0] of messages) {
    const result = reduceRoom(view, message, now);
    view = result.view;
    facts.push(...result.facts.filter((fact) => fact.kind !== "received"));
  }
  return { view, facts };
}
const settled = (facts: RoomFact[]) => facts.filter((fact) => fact.kind === "replaySettled");

describe("reduceRoom family 1: identity, replay, membership, usage, agent", () => {
  it("trusts the welcome over a replayed turn that never finished", () => {
    const { view, facts } = run([
      [welcomeWith({ epoch: "e1", history: true }), 100_000],
      [{ type: "room.history", epoch: "e1", done: true, entries: [
        { seq: 1, at: 1_000, message: { type: "prompt.started", prompt: prompt("Fix") } },
        { seq: 2, at: 1_100, message: agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }) },
      ] }, 100_000],
    ]);
    expect(view).toMatchObject({ activePrompt: null, activeTurns: [] });
    expect(view.activePromptStartedAt).toBeUndefined();
    expect(view.replay).toBeUndefined();
    expect(settled(facts)).toEqual([{ kind: "replaySettled", activePrompt: null, promptShown: false, abandonedTurnIds: ["turn"], at: 100_000, replayed: false }]);
  });

  it("keeps the replayed start of the running prompt, and says it was shown", () => {
    const { view, facts } = run([
      [welcomeWith({ activePrompt: prompt("Fix"), epoch: "e1", history: true }), 100_000],
      [{ type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 1_000, message: { type: "prompt.started", prompt: prompt("Fix") } }] }, 100_000],
    ]);
    expect(view).toMatchObject({ activePrompt: prompt("Fix"), activePromptStartedAt: 1_000 });
    expect(settled(facts)).toMatchObject([{ promptShown: true }]);
  });

  it("says the running prompt was not shown when a truncated first replay lost its start", () => {
    const { view, facts } = run([
      [welcomeWith({ activePrompt: prompt("Fix"), epoch: "e1", history: true }), 100_000],
      [{ type: "room.history", epoch: "e1", done: true, truncated: true, entries: [{ seq: 9, at: 2_000, message: agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }) }] }, 100_000],
    ]);
    expect(facts.map((fact) => fact.kind)).toEqual(["joined", "historyTruncated", "replaySettled"]);
    expect(settled(facts)).toMatchObject([{ activePrompt: prompt("Fix"), promptShown: false, abandonedTurnIds: [] }]);
    expect(view.activePromptStartedAt).toBe(100_000);
  });

  it("says a reconnect's running prompt was shown, though the incremental history lacks its start", () => {
    const first = run([[welcomeWith({ activePrompt: prompt("Fix"), epoch: "e1", history: true })], [{ type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 1, message: { type: "prompt.started", prompt: prompt("Fix") } }] }]]);
    const { view, facts } = run([[welcomeWith({ activePrompt: prompt("Fix"), epoch: "e1", history: true }), 500], [{ type: "room.history", epoch: "e1", done: true, entries: [] }, 500]], first.view);
    expect(facts[0]).toMatchObject({ kind: "joined", reconnect: true });
    expect(view.activePromptStartedAt).toBe(1);
    expect(settled(facts)).toMatchObject([{ activePrompt: prompt("Fix"), promptShown: true }]);
  });

  it("settles a welcome without history at once, as older hosts send it", () => {
    const { view, facts } = run([[welcomeWith({ activePrompt: prompt("Fix") }), 5]]);
    expect(facts).toEqual([
      { kind: "joined", roomCode: "room_1", selfId: "p_1", others: ["Ada"], reconnect: false, at: 5, replayed: false },
      { kind: "replaySettled", activePrompt: prompt("Fix"), promptShown: false, abandonedTurnIds: [], at: 5, replayed: false },
    ]);
    expect(view).toMatchObject({ localRole: "participant", selfId: "p_1", roomId: "room_1", roomCode: "room_1", activePrompt: prompt("Fix"), activePromptStartedAt: 5, usage: [], promptLimit: null });
    expect(view.replay).toBeUndefined();
  });

  it("does not settle until the last history chunk", () => {
    const { view, facts } = run([[welcomeWith({ epoch: "e1", history: true })], [{ type: "room.history", epoch: "e1", done: false, entries: [] }]]);
    expect(settled(facts)).toEqual([]);
    expect(view.replay).toBeDefined();
  });

  it("canonicalizes the room code", () => {
    expect(run([[welcomeWith({ roomId: "k7mnp4xq2r" })]]).view.roomCode).toBe("K7MNP-4XQ2R");
  });

  it("tells first and last connections apart, ignoring case but not accents", () => {
    const ben = (id: string, name: string): RoomParticipant => ({ id, name, joinedAt: "", host: false, synced: true, capabilities: ["viewer"] });
    const { view, facts } = run([
      [welcome()],
      [{ type: "participant.joined", participant: ben("cli", "Benlin") }],
      [{ type: "participant.joined", participant: ben("ext", "benlin") }],
      [{ type: "participant.joined", participant: ben("x", "Bénlin") }],
      [{ type: "participant.left", participantId: "cli", name: "Benlin" }],
      [{ type: "participant.left", participantId: "ext", name: "benlin" }],
    ]);
    expect(facts.filter((fact) => fact.kind === "participantJoined").map((fact) => fact.kind === "participantJoined" && fact.firstConnection)).toEqual([true, false, true]);
    expect(facts.filter((fact) => fact.kind === "participantLeft").map((fact) => fact.kind === "participantLeft" && fact.lastConnection)).toEqual([false, true]);
    expect(view.participants.map((participant) => participant.id)).toEqual(["host", "x"]);
  });

  it("reports role changes for this client and for others, and follows syncing", () => {
    const { view, facts } = run([
      [welcomeWith({ participants: [host, { ...host, id: "p_1", name: "Grace", host: false, capabilities: ["viewer"] }] })],
      [{ type: "participant.capabilities", participantId: "p_1", capabilities: ["viewer", "prompter"] }],
      [{ type: "participant.capabilities", participantId: "host", capabilities: ["viewer"] }],
      [{ type: "participant.capabilities", participantId: "gone", capabilities: ["viewer"] }],
      [{ type: "participant.syncing", participantId: "p_1", sequence: 1 }],
    ]);
    expect(facts.filter((fact) => fact.kind === "roleChanged").map((fact) => fact.kind === "roleChanged" && [fact.participant.id, fact.self])).toEqual([["p_1", true], ["host", false]]);
    expect(view.participants.find((participant) => participant.id === "p_1")).toMatchObject({ capabilities: ["viewer", "prompter"], synced: false });
  });

  it("announces the prompt limit on a welcome and then only when it changes", () => {
    const { view, facts } = run([
      [welcomeWith({ promptLimit: 3, usage: [{ name: "Ada", prompts: 1, tokens: 0 }] })],
      [{ type: "room.usage", usage: [{ name: "Ada", prompts: 2, tokens: 0 }], promptLimit: 3 }],
      [{ type: "room.usage", usage: [], promptLimit: null }],
    ]);
    expect(facts.filter((fact) => fact.kind === "promptLimit").map((fact) => fact.kind === "promptLimit" && [fact.limit, fact.initial])).toEqual([[3, true], [null, false]]);
    expect(view).toMatchObject({ usage: [], promptLimit: null });
  });

  it("keeps a usable context measurement, clamped", () => {
    const usage = (usedTokens: number, windowTokens: number) => agentEvent({ type: "context.usage", threadId: "t", usedTokens, windowTokens });
    expect(run([[usage(10, 100)], [usage(5, 0)]]).view.context).toEqual({ usedTokens: 10, windowTokens: 100 });
    expect(run([[usage(-4, 100)]]).view.context).toEqual({ usedTokens: 0, windowTokens: 100 });
  });

  it("reports new policy warnings and approval mode changes", () => {
    const config = (permissionMode: "ask" | "auto-edit", warnings: string[]): AgentConfig => ({ provider: "claude", displayName: "Claude", models: [], permissionMode, capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true }, policy: { version: 1, enforcement: "partial", withoutApproval: [], alwaysAsks: [], neverAllowed: [], warnings } });
    const { view, facts } = run([[welcomeWith({ agentConfig: config("ask", ["a"]) })], [{ type: "agent.config", config: config("auto-edit", ["a", "b"]) }]]);
    expect(facts.filter((fact) => fact.kind.startsWith("agent")).map((fact) => fact.kind === "agentConfigChanged" ? fact.newWarnings : fact)).toEqual([["a"], expect.objectContaining({ kind: "agentModeChanged", from: "ask", to: "auto-edit" }), ["b"]]);
    expect(view.agentConfig?.permissionMode).toBe("auto-edit");
  });

  it("gives replayed facts the entry's time", () => {
    const { facts } = reduceRoom(run([[welcomeWith({ epoch: "e1", history: true })]]).view, { type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 7, message: { type: "room.usage", usage: [], promptLimit: 2 } }] }, 50);
    expect(facts.filter((fact) => fact.kind !== "received")).toEqual([
      { kind: "promptLimit", limit: 2, initial: false, at: 7, replayed: true },
      { kind: "replaySettled", activePrompt: null, promptShown: false, abandonedTurnIds: [], at: 50, replayed: false },
    ]);
  });

  it("clears the running prompt on turn end and agent exit, but not for a turn waiting on a conflict", () => {
    const started = run([[{ type: "prompt.started", prompt: prompt("Fix") }, 10], [agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }), 11]]).view;
    expect(started).toMatchObject({ activePromptStartedAt: 10, activeTurns: [{ turnId: "turn", startedAt: 11 }] });
    expect(reduceRoom(started, agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn", status: "pending-conflict" }), 12).view).toMatchObject({ activePrompt: prompt("Fix"), activeTurns: [] });
    expect(reduceRoom(started, agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn" }), 12).view).toMatchObject({ activePrompt: null, activeTurns: [], lastCompletedTurnId: "turn" });
    expect(reduceRoom(started, agentEvent({ type: "agent.exited", exitCode: 1, signal: null }), 12).view).toMatchObject({ activePrompt: null, activeTurns: [] });
  });
});
