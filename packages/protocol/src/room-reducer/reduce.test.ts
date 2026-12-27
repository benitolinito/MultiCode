import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { wireCaptures, wireFrames } from "../testing/wire-fixtures.js";
import type { AgentConfig, AgentEvent, QueuedPrompt, RoomParticipant, RoomServerMessage } from "../index.js";
import { activeTurnIds, alertContext, createRoomView, participantGroups, promptAllowance, self, filesFromPatch, hostingView, isTurnRunning, isWorking, livePlan, maxStreamedText, newestText, planView, reduceRoom, undoAuthor, undoableTurnId, workspaceActionText, type RoomFact, type RoomView } from "./index.js";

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
    expect(result.facts).toEqual([{ kind: "received", message, view, at: 42, replayed: false }]);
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
    const view = createRoomView();
    const { facts } = reduceRoom(view, history, 99);
    expect(facts).toEqual([
      { kind: "received", message: history, view, at: 99, replayed: false },
      { kind: "received", message: first, view, at: 10, replayed: true },
      { kind: "received", message: second, view, at: 20, replayed: true },
      { kind: "interruptRequested", participantId: "p_2", name: "Grace", label: "Grace", self: false, at: 20, replayed: true },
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
    expect(facts.map((fact) => fact.kind)).toEqual(["joined", "historyTruncated", "turnStarted", "replaySettled"]);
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

  it("tells a prompt from an earlier one that ran under the same id", () => {
    const earlier = prompt("Fix"), edited = { ...earlier, text: "Something else", submittedAt: "later" };
    const history = (entries: object[]) => ({ type: "room.history", epoch: "e1", done: true, truncated: true, entries } as unknown as RoomServerMessage);
    const before = run([[welcomeWith({ activePrompt: earlier, epoch: "e1", history: true }), 1], [history([]), 1]]).view;
    // Shown before the reconnect, or started earlier in the replay: neither is the one that runs now.
    const reconnect = run([[welcomeWith({ activePrompt: edited, epoch: "e1", history: true }), 500], [history([]), 500]], before);
    expect(settled(reconnect.facts)).toMatchObject([{ activePrompt: edited, promptShown: false }]);
    expect(reconnect.view.activePromptStartedAt).toBe(500);
    const replayed = run([[welcomeWith({ activePrompt: edited, epoch: "e1", history: true }), 500], [history([{ seq: 1, at: 1, message: { type: "prompt.started", prompt: earlier } }]), 500]]);
    expect(settled(replayed.facts)).toMatchObject([{ promptShown: false }]);
    expect(replayed.view.activePromptStartedAt).toBe(500);
  });

  it("keeps the welcome's queue through a replay, also when a waiting prompt had started before", () => {
    const waiting = { ...prompt("Fix"), text: "Edited" };
    const { view } = run([
      [welcomeWith({ queue: [waiting, prompt("Next")], epoch: "e1", history: true })],
      [{ type: "room.history", epoch: "e1", done: true, entries: [
        { seq: 1, at: 1, message: { type: "prompt.started", prompt: prompt("Fix") } }, { seq: 2, at: 2, message: { type: "prompt.steered", prompt: prompt("Next") } },
      ] }],
    ]);
    expect(view.queue).toEqual([waiting, prompt("Next")]);
    // Live, a start still takes the prompt out.
    expect(run([[{ type: "prompt.started", prompt: waiting }]], view).view.queue).toEqual([prompt("Next")]);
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

  it("takes the host's own window for nobody's namesake, whichever arrives first", () => {
    const ada = (id: string, extra: Partial<RoomParticipant> = {}): RoomParticipant => ({ id, name: "Window", joinedAt: "", host: false, synced: true, capabilities: ["viewer"], ...extra });
    const { facts } = run([[welcome()], [{ type: "participant.joined", participant: ada("guest") }], [{ type: "participant.joined", participant: ada("window", { hostWindow: true }) }], [{ type: "participant.left", participantId: "guest", name: "Window" }], [{ type: "participant.joined", participant: ada("guest") }]]);
    expect(facts.flatMap((fact) => fact.kind === "participantJoined" ? [fact.firstConnection] : [])).toEqual([true, true, true]);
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

  it("gives each replayed message the room as that message found it", () => {
    const history: RoomServerMessage = { type: "room.history", epoch: "e1", done: true, entries: [
      { seq: 1, at: 1, message: agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }) },
      { seq: 2, at: 2, message: agentEvent({ type: "command.started", threadId: "t", turnId: "turn", itemId: "c", command: "ls" }) },
      { seq: 3, at: 3, message: agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn" }) },
    ] };
    const { view, facts } = reduceRoom(createRoomView(), history, 9);
    const seen = facts.flatMap((fact) => fact.kind === "received" ? [activeTurnIds(fact.view)] : []);
    expect(seen).toEqual([[], [], ["turn"], ["turn"]]);
    expect(activeTurnIds(view)).toEqual([]);
  });
});

describe("reduceRoom family 2: queue, prompts, interrupts and turns", () => {
  const mine = (promptId: string): QueuedPrompt => ({ ...prompt(promptId), participantId: "p_1", participantName: "Grace" });

  it("follows the queue from the welcome, and takes a started prompt out of it", () => {
    const { view, facts } = run([
      [welcomeWith({ queue: [prompt("A")] })],
      [{ type: "prompt.queued", prompt: mine("B"), position: 2 }],
      [{ type: "prompt.queued", prompt: mine("B"), position: 2 }],
      [{ type: "prompt.updated", prompt: { ...mine("B"), text: "edited" } }],
      [{ type: "prompt.started", prompt: prompt("A") }, 30],
    ]);
    expect(view.queue).toEqual([{ ...mine("B"), text: "edited" }]);
    expect(view).toMatchObject({ activePrompt: prompt("A"), activePromptStartedAt: 30 });
    expect(facts.filter((fact) => fact.kind === "promptStarted")).toEqual([{ kind: "promptStarted", prompt: prompt("A"), author: expect.any(String), self: false, at: 30, replayed: false }]);
    expect(run([[{ type: "prompt.removed", promptId: "B" }]], view).view.queue).toEqual([]);
  });

  it("puts a started prompt the agent never got back in front of the others", () => {
    const { view } = run([
      [welcomeWith({ queue: [mine("A"), mine("B")] })],
      [{ type: "prompt.started", prompt: mine("A") }],
      [{ type: "prompt.removed", promptId: "A" }],
      [{ type: "prompt.queued", prompt: mine("A"), position: 1 }],
      [{ type: "prompt.queued", prompt: mine("C"), position: 3 }],
    ]);
    expect(view.activePrompt).toBeNull();
    expect(view.queue).toEqual([mine("A"), mine("B"), mine("C")]);
  });

  it("ignores a queued message for the prompt that is already running", () => {
    const started = run([[{ type: "prompt.started", prompt: prompt("A") }]]).view;
    const result = reduceRoom(started, { type: "prompt.queued", prompt: prompt("A"), position: 1 }, 1);
    expect(result.view).toBe(started);
  });

  it("takes a steered prompt out of the queue and says whose it was", () => {
    const { view, facts } = run([[welcomeWith({ queue: [mine("B")] })], [{ type: "prompt.steered", prompt: mine("B") }, 4]]);
    expect(view.queue).toEqual([]);
    expect(facts.at(-1)).toEqual({ kind: "promptSteered", prompt: mine("B"), author: "You", self: true, at: 4, replayed: false });
  });

  it("says who asked for an interrupt", () => {
    const { facts } = run([[welcome()], [{ type: "agent.interrupt.requested", participantId: "p_1", name: "Grace" }, 3]]);
    expect(facts.at(-1)).toEqual({ kind: "interruptRequested", participantId: "p_1", name: "Grace", label: "Grace", self: true, at: 3, replayed: false });
  });

  it("starts the clock on a turn that has no prompt, once", () => {
    const { view, facts } = run([[agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }), 7], [agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }), 8]]);
    expect(view).toMatchObject({ activePrompt: null, activePromptStartedAt: 7, activeTurns: [{ turnId: "turn", startedAt: 7 }] });
    expect(facts).toEqual([{ kind: "turnStarted", turnId: "turn", at: 7, replayed: false }]);
    expect(isWorking(view)).toBe(true);
    expect(isTurnRunning(view, "turn")).toBe(true);
    expect(isTurnRunning(view, "other")).toBe(false);
  });

  it("times a turn from its prompt's start", () => {
    const { view, facts } = run([
      [{ type: "prompt.started", prompt: prompt("A") }, 10],
      [agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }), 15],
      [agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn", status: "interrupted" }), 40],
    ]);
    expect(facts.at(-1)).toEqual({ kind: "turnEnded", turnId: "turn", status: "interrupted", durationMs: 30, at: 40, replayed: false });
    expect(isWorking(view)).toBe(false);
    expect(view.activePromptStartedAt).toBeUndefined();
  });

  it("clears the running prompt and every turn when the agent exits mid-turn", () => {
    const { view, facts } = run([
      [welcomeWith({ queue: [prompt("B")] })],
      [{ type: "prompt.started", prompt: prompt("A") }, 10],
      [agentEvent({ type: "turn.started", threadId: "t", turnId: "one" }), 11],
      [agentEvent({ type: "turn.started", threadId: "t", turnId: "two" }), 12],
      [agentEvent({ type: "agent.exited", exitCode: 1, signal: null }), 13],
    ]);
    expect(facts.at(-1)).toEqual({ kind: "agentExited", exitCode: 1, signal: null, abandonedTurnIds: ["one", "two"], at: 13, replayed: false });
    expect(view).toMatchObject({ activePrompt: null, activeTurns: [], queue: [prompt("B")] });
    expect(view.activePromptStartedAt).toBeUndefined();
    expect(isWorking(view)).toBe(false);
  });

  it("clears the running prompt when the host removes one the agent refused to start", () => {
    const { view } = run([
      [welcomeWith({ queue: [prompt("B")] })],
      [{ type: "prompt.started", prompt: prompt("A") }, 10],
      [{ type: "prompt.removed", promptId: "A" }, 11],
    ]);
    expect(view).toMatchObject({ activePrompt: null, queue: [prompt("B")] });
    expect(view.activePromptStartedAt).toBeUndefined();
    expect(isWorking(view)).toBe(false);
    // Removing a queued prompt leaves the running one alone.
    const running = run([[{ type: "prompt.started", prompt: prompt("A") }, 10], [{ type: "prompt.queued", prompt: prompt("B"), position: 2 }, 11], [{ type: "prompt.removed", promptId: "B" }, 12]]).view;
    expect(running).toMatchObject({ activePrompt: prompt("A"), queue: [], activePromptStartedAt: 10 });
  });

  it("clears the running prompt on turn end and agent exit, but not for a turn waiting on a conflict", () => {
    const started = run([[{ type: "prompt.started", prompt: prompt("Fix") }, 10], [agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" }), 11]]).view;
    expect(started).toMatchObject({ activePromptStartedAt: 10, activeTurns: [{ turnId: "turn", startedAt: 11 }] });
    expect(reduceRoom(started, agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn", status: "pending-conflict" }), 12).view).toMatchObject({ activePrompt: prompt("Fix"), activeTurns: [] });
    expect(reduceRoom(started, agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn" }), 12).view).toMatchObject({ activePrompt: null, activeTurns: [], lastCompletedTurnId: "turn" });
    expect(reduceRoom(started, agentEvent({ type: "agent.exited", exitCode: 1, signal: null }), 12).view).toMatchObject({ activePrompt: null, activeTurns: [] });
  });
});

describe("reduceRoom family 3: pending approvals and questions", () => {
  const requested = (requestId: string | number): AgentEvent => ({ type: "approval.requested", requestId, approvalKind: "commandExecution", details: { command: "npm test" } });
  const resolved = (requestId: string | number, decision: "accept" | "cancel" = "accept"): AgentEvent => ({ type: "approval.resolved", requestId, decision });
  const asked = (requestId: string): AgentEvent => ({ type: "input.requested", requestId, toolUseId: "t", questions: [{ id: "c", header: "Color", question: "Which?", options: [], multiSelect: false, allowFreeform: true }] });
  const turnStarted = agentEvent({ type: "turn.started", threadId: "t", turnId: "turn" });
  const turnCompleted = agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn" });
  const kinds = (facts: RoomFact[]) => facts.map((fact) => fact.kind);

  it("opens an approval with its shared view, in the one running turn, and closes it on resolve", () => {
    const { view, facts } = run([[turnStarted, 1], [agentEvent(requested(7)), 2], [agentEvent(resolved(7)), 3]]);
    const [request, resolution] = facts.slice(1);
    expect(request).toMatchObject({ kind: "approvalRequested", approval: { requestId: 7, approvalKind: "commandExecution", turnId: "turn", requestedAt: 2, view: { heading: "Run this command?", command: "npm test" } } });
    expect(resolution).toMatchObject({ kind: "approvalResolved", requestId: 7, decision: "accept", afterExpiry: false, approval: { requestId: 7 } });
    expect(view.approvals).toEqual([]);
  });

  it("leaves turnId unset unless exactly one turn runs", () => {
    expect(run([[agentEvent(requested(1))]]).view.approvals[0]?.turnId).toBeUndefined();
    const two = run([[turnStarted], [agentEvent({ type: "turn.started", threadId: "t", turnId: "two" })], [agentEvent(asked("q"))]]).view;
    expect(two.questions[0]?.turnId).toBeUndefined();
  });

  it("expires what is open before the turn ends, and flags a late resolution", () => {
    const { view, facts } = run([[turnStarted], [agentEvent(requested(7))], [agentEvent(asked("q1"))], [turnCompleted, 5], [agentEvent(resolved(7, "cancel")), 6]]);
    expect(kinds(facts)).toEqual(["turnStarted", "approvalRequested", "questionAsked", "decisionsExpired", "turnEnded", "approvalResolved"]);
    expect(facts[3]).toMatchObject({ kind: "decisionsExpired", reason: "turn-ended", approvals: [{ requestId: 7 }], questions: [{ requestId: "q1" }], at: 5 });
    expect(facts[5]).toMatchObject({ kind: "approvalResolved", requestId: 7, decision: "cancel", afterExpiry: true });
    expect(facts[5]).not.toHaveProperty("approval");
    expect(view).toMatchObject({ approvals: [], questions: [], expiredDecisionKeys: ["a:7", "i:q1"] });
  });

  it("says an interrupted turn stopped", () => {
    const { facts } = run([[agentEvent(requested(1))], [agentEvent({ type: "turn.completed", threadId: "t", turnId: "turn", status: "interrupted" })]]);
    expect(facts[1]).toMatchObject({ kind: "decisionsExpired", reason: "turn-stopped" });
  });

  it("expires nothing when the decision was resolved before the turn ended", () => {
    const { facts } = run([[turnStarted], [agentEvent(requested(7))], [agentEvent(resolved(7))], [turnCompleted]]);
    expect(kinds(facts)).toEqual(["turnStarted", "approvalRequested", "approvalResolved", "turnEnded"]);
  });

  it("reports a resolution it never saw open, not as late", () => {
    const { view, facts } = run([[agentEvent(resolved(9))], [agentEvent({ type: "input.answered", requestId: "q", answers: { c: "red" } })], [agentEvent({ type: "input.cancelled", requestId: "r", reason: "Skipped" })]]);
    expect(facts).toEqual([
      expect.objectContaining({ kind: "approvalResolved", requestId: 9, afterExpiry: false }),
      expect.objectContaining({ kind: "questionAnswered", requestId: "q", answers: { c: "red" }, afterExpiry: false }),
      expect.objectContaining({ kind: "questionCancelled", requestId: "r", reason: "Skipped", afterExpiry: false }),
    ]);
    expect(facts[0]).not.toHaveProperty("approval");
    expect(view.expiredDecisionKeys).toEqual([]);
  });

  it("expires both kinds when the agent exits, before agentExited", () => {
    const { view, facts } = run([[agentEvent(requested(1))], [agentEvent(asked("q"))], [agentEvent({ type: "agent.exited", exitCode: 1, signal: null })]]);
    expect(kinds(facts).slice(-2)).toEqual(["decisionsExpired", "agentExited"]);
    expect(facts.at(-2)).toMatchObject({ reason: "agent-exited", approvals: [{ requestId: 1 }], questions: [{ requestId: "q" }] });
    expect(view).toMatchObject({ approvals: [], questions: [] });
  });

  it("remembers at most 200 expired keys, oldest dropped first", () => {
    let view = createRoomView();
    for (let index = 0; index < 205; index += 1) view = run([[agentEvent(requested(index))], [turnCompleted]], view).view;
    expect(view.expiredDecisionKeys).toHaveLength(200);
    expect(view.expiredDecisionKeys[0]).toBe("a:5");
    expect(run([[agentEvent(resolved(4))]], view).facts[0]).toMatchObject({ afterExpiry: false });
    expect(run([[agentEvent(resolved(204))]], view).facts[0]).toMatchObject({ afterExpiry: true });
  });

  it("makes a request asked again after it expired live again, replacing the earlier one", () => {
    const expired = run([[agentEvent(requested(7))], [turnCompleted]]).view;
    const { view, facts } = run([[agentEvent(requested(7)), 3], [agentEvent(requested(7)), 4]], expired);
    expect(kinds(facts)).toEqual(["approvalRequested", "approvalRequested"]);
    expect(view.approvals).toMatchObject([{ requestId: 7, requestedAt: 4 }]);
    expect(view.expiredDecisionKeys).toEqual([]);
    expect(run([[agentEvent(resolved(7))]], view).facts[0]).toMatchObject({ afterExpiry: false, approval: { requestId: 7 } });
  });

  it("doesn't take a new agent's request, or what a session grant answered, for one that expired", () => {
    const expired = run([[agentEvent(requested(7))], [turnCompleted]]).view;
    const granted = agentEvent({ type: "approval.resolved", requestId: 7, decision: "accept", scope: "session", subject: "npm ls" });
    expect(run([[granted]], expired).facts[0]).toMatchObject({ kind: "approvalResolved", afterExpiry: false });
    const restarted = run([[agentEvent({ type: "agent.started", threadId: "t" })]], expired).view;
    expect(restarted.expiredDecisionKeys).toEqual([]);
    expect(run([[agentEvent(resolved(7))]], restarted).facts[0]).toMatchObject({ afterExpiry: false });
  });

  it("holds a bounded number of open requests and accepted files, the newest", () => {
    let view = createRoomView();
    for (let index = 0; index < 205; index += 1) view = run([[agentEvent(requested(index))], [agentEvent(asked(`q${index}`))]], view).view;
    expect([view.approvals.length, view.approvals[0]?.requestId]).toEqual([200, 5]);
    expect([view.questions.length, view.questions[0]?.requestId]).toEqual([200, "q5"]);
    const paths = Array.from({ length: 2_005 }, (_, index) => `f${index}`);
    view = run([[agentEvent({ type: "workspace.action.applied", action: "accept-file", actorName: "Grace", paths, skipped: [] })]], view).view;
    expect([view.acceptedFiles.length, view.acceptedFiles.at(-1)]).toEqual([2_000, "f2004"]);
  });

  it("leaves nothing pending after a replay that opened and resolved a decision", () => {
    const history: RoomServerMessage = { type: "room.history", epoch: "e1", done: true, entries: [
      { seq: 1, at: 1, message: agentEvent(requested(1)) }, { seq: 2, at: 2, message: agentEvent(resolved(1)) },
      { seq: 3, at: 3, message: agentEvent(asked("q")) }, { seq: 4, at: 4, message: agentEvent({ type: "input.answered", requestId: "q", answers: {} }) },
    ] };
    const { view, facts } = run([[welcomeWith({ history: true })], [history]]);
    expect(view).toMatchObject({ approvals: [], questions: [], expiredDecisionKeys: [] });
    expect(facts.filter((fact) => fact.kind.startsWith("approval") || fact.kind.startsWith("question")).every((fact) => fact.replayed)).toBe(true);
  });

  it("names the agent in a request's heading from the room's config", () => {
    const config = { provider: "claude", displayName: "Claude", models: [], capabilities: {} } as unknown as AgentConfig;
    const { view } = run([[welcomeWith({ agentConfig: config })], [agentEvent({ type: "approval.requested", requestId: 1, approvalKind: "x", details: {} })]]);
    expect(view.approvals[0]?.view.heading).toBe("Claude wants to continue");
  });
});

describe("reduceRoom family 4: plan, undo target, workspace actions and diffs", () => {
  const turn = (turnId: string) => ({ threadId: "t", turnId });
  const started = (turnId: string) => agentEvent({ type: "turn.started", ...turn(turnId) });
  const completed = (turnId: string) => agentEvent({ type: "turn.completed", ...turn(turnId), status: "completed" });
  const plan = (turnId: string, ...statuses: Array<"pending" | "in_progress" | "completed">) => agentEvent({ type: "plan.updated", ...turn(turnId), items: statuses.map((status, index) => ({ text: `Step ${index + 1}`, status })) });
  const applied = (action: "undo-turn" | "revert-file" | "accept-file", paths: string[], turnId?: string) => agentEvent({ type: "workspace.action.applied", action, actorName: "Grace", ...(turnId ? { turnId } : {}), paths, skipped: [] });

  it("replaces the plan whole, copies it, and hands it to the turn's end", () => {
    const first = run([[started("t1")], [plan("t1", "in_progress", "pending")]]).view;
    const { view, facts } = run([[agentEvent({ type: "plan.updated", ...turn("t1"), items: [{ text: "Only", status: "in_progress" }], explanation: "Why" })], [completed("t1")]], first);
    expect(view.plan).toEqual({ turnId: "t1", items: [{ text: "Only", status: "in_progress" }], explanation: "Why" });
    expect(facts.find((fact) => fact.kind === "turnEnded")).toMatchObject({ plan: view.plan });
    // Another turn's plan is not this turn's.
    expect(run([[started("t2")], [completed("t2")]], view).facts.find((fact) => fact.kind === "turnEnded")).not.toHaveProperty("plan");
  });

  it("shows the plan while its turn runs, and after it only while steps remain", () => {
    const running = run([[started("t1")], [plan("t1", "completed", "in_progress")]]).view;
    expect(planView(running)).toMatchObject({ turnId: "t1", running: true });
    expect(livePlan(running)).toHaveLength(2);
    const ended = run([[completed("t1")]], running).view;
    expect(planView(ended)).toMatchObject({ running: false });
    expect(livePlan(ended)).toBeUndefined();
    const done = run([[started("t2")], [plan("t2", "completed", "completed")]]).view;
    expect(planView(done)).toMatchObject({ running: true });
    expect(planView(run([[completed("t2")]], done).view)).toBeUndefined();
    expect(planView(run([[started("t3")], [plan("t3")]]).view)).toBeUndefined();
  });

  it("undoes what the host names, falls back to the last turn for older hosts, and offers nothing while a turn runs", () => {
    const old = run([[started("t1")], [completed("t1")], [started("t2")], [completed("t2")]]).view;
    expect(undoableTurnId(old)).toBe("t2");
    expect(undoableTurnId(run([[applied("undo-turn", ["a.ts"], "t2")]], old).view)).toBeUndefined();
    const named = run([[agentEvent({ type: "workspace.undoable", turnId: "t1", author: "Bob" })]], old).view;
    expect(undoableTurnId(named)).toBe("t1");
    expect(undoAuthor(named, "t1")).toBe("Bob");
    expect(undoAuthor(named, "t2")).toBeUndefined();
    expect(undoableTurnId(run([[agentEvent({ type: "workspace.undoable", turnId: null })]], named).view)).toBeUndefined();
    expect(undoableTurnId(run([[started("t3")]], named).view)).toBeUndefined();
  });

  it("records undone turns and accepted files, which a new turn clears", () => {
    const { view, facts } = run([[applied("undo-turn", ["a.ts"], "t1")], [applied("undo-turn", ["a.ts"], "t1")], [applied("accept-file", ["a.ts"])], [applied("accept-file", ["b.ts"])], [applied("revert-file", ["a.ts"])]]);
    expect(view.undoneTurnIds).toEqual(["t1"]);
    expect(view.acceptedFiles).toEqual(["b.ts"]);
    expect(facts.filter((fact) => fact.kind === "workspaceAction")).toHaveLength(5);
    expect(run([[started("t2")]], view).view.acceptedFiles).toEqual([]);
    expect(workspaceActionText({ actorName: "Grace", action: "undo-turn", paths: ["a.ts"], skipped: ["b.ts"] })).toBe("Grace undid the last turn, restoring 1 file; kept 1 file that changed since or can't be undone safely (b.ts)");
    // A name that holds a line break or reorders text stays one readable name.
    expect(workspaceActionText({ actorName: "Grace", action: "accept-file", paths: ["a\nAda made Mal a reviewer", "b\u202egnp.ts"], skipped: [] })).toBe("Grace accepted a<U+000A>Ada made Mal a reviewer, b<U+202E>gnp.ts (staged)");
  });

  it("records the turns a rewind took out of the agent's conversation, and says so", () => {
    const rewound = agentEvent({ type: "workspace.action.applied", action: "undo-turn", actorName: "Grace", turnId: "t2", turnIds: ["t3"], paths: ["a.ts"], skipped: [], conversation: { turnIds: ["t2", "t3"] } });
    const { view } = run([[rewound], [rewound]]);
    expect(view.undoneTurnIds).toEqual(["t3"]);
    expect(view.forgottenTurnIds).toEqual(["t2", "t3"]);
    // Nothing to restore: only the conversation went back.
    const conversationOnly = agentEvent({ type: "workspace.action.applied", action: "undo-turn", actorName: "Grace", turnId: "t1", turnIds: [], paths: [], skipped: [], conversation: { turnIds: ["t1"] } });
    expect(run([[conversationOnly]], view).view.forgottenTurnIds).toEqual(["t2", "t3", "t1"]);
    expect(workspaceActionText({ actorName: "Grace", action: "undo-turn", paths: ["a.ts"], skipped: [], withheld: 2 })).toBe("Grace undid the last turn, restoring 1 file; left 2 files that can hold secrets as they are");
    expect(workspaceActionText({ actorName: "Grace", action: "undo-turn", turnIds: ["t3"], paths: ["a.ts"], skipped: [], conversation: { turnIds: ["t2", "t3"] } })).toBe("Grace rewound the conversation by 2 turns, restoring 1 file; the agent no longer remembers them");
    expect(workspaceActionText({ actorName: "Grace", action: "undo-turn", turnIds: [], paths: [], skipped: [], conversation: { turnIds: ["t1"] } })).toBe("Grace rewound the conversation by 1 turn; the agent no longer remembers it");
    expect(workspaceActionText({ actorName: "Grace", action: "undo-turn", turnIds: ["t2", "t1"], paths: ["a.ts"], skipped: [], conversationKept: "this Codex can't rewind its conversation" })).toBe("Grace rewound 2 turns, restoring 1 file; the agent's conversation was kept: this Codex can't rewind its conversation");
    expect(workspaceActionText({ actorName: "Grace", action: "undo-turn", turnIds: [], paths: [], skipped: [], conversationKept: "no record" })).toBe("Grace tried to rewind the conversation, but the agent's conversation was kept: no record");
  });

  it("attributes a diff to the running turn its revision names, and counts files from the patch for older hosts", () => {
    const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n+more\n";
    const diff = (revision: string, files?: Array<{ path: string; additions: number; deletions: number }>) => ({ type: "workspace.diff", diff: { revision, text: patch, truncated: false, createdAt: "2026-01-01T00:00:00.000Z", ...(files ? { files } : {}) } }) as RoomServerMessage;
    const running = run([[started("t1")]]).view;
    expect(run([[diff("t1:3")]], running).facts).toMatchObject([{ kind: "diff", turnId: "t1", files: [{ path: "src/a.ts", additions: 2, deletions: 1 }] }]);
    expect(run([[diff("t1")]], running).facts[0]).toMatchObject({ turnId: "t1" });
    expect(run([[diff("t10:1")]], running).facts[0]).not.toHaveProperty("turnId");
    expect(run([[diff("t1", [{ path: "x", additions: 9, deletions: 0 }])]], running).facts[0]).toMatchObject({ files: [{ path: "x", additions: 9 }] });
    expect(filesFromPatch("diff --git a/i.png b/i.png\nBinary files differ\n")).toEqual([{ path: "i.png", additions: 0, deletions: 0, binary: true }]);
    expect(filesFromPatch('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n+x\n')).toEqual([{ path: "caf\u00e9.txt", additions: 1, deletions: 0 }]);
    // A long line that is almost a header costs time in step with its length.
    const time = (count: number) => { const line = `diff --git a/x${" b/".repeat(count)}\u2028`, from = performance.now(); filesFromPatch(line); return performance.now() - from; };
    time(1_000);
    expect(time(80_000)).toBeLessThan(500);
  });
});

describe("reduceRoom family 5: streamed text and running tools", () => {
  const on = (turnId: string) => ({ threadId: "t", turnId });
  const delta = (turnId: string, itemId: string, text: string, type: "agent.message.delta" | "agent.reasoning.delta" = "agent.message.delta") => agentEvent({ type, ...on(turnId), itemId, text });
  const command = (turnId: string, itemId: string, value = "npm test") => agentEvent({ type: "command.started", ...on(turnId), itemId, command: value });
  const exited = (itemId: string, exitCode: number | null) => agentEvent({ type: "command.exited", ...on("t1"), itemId, exitCode });
  const kinds = (facts: RoomFact[]) => facts.map((fact) => fact.kind);

  it("accumulates deltas and completes with the streamed text when the event's is empty", () => {
    const { view, facts } = run([[delta("t1", "m", "Look"), 1], [delta("t1", "m", "ing."), 2]]);
    expect(view.streams).toEqual([{ itemId: "m", turnId: "t1", stream: "message", text: "Looking.", startedAt: 1 }]);
    expect(facts.map((fact) => fact.kind === "streamDelta" && fact.chunk)).toEqual(["Look", "ing."]);
    const done = reduceRoom(view, agentEvent({ type: "agent.message.completed", ...on("t1"), itemId: "m", text: "" }), 5);
    expect(done.facts[1]).toMatchObject({ kind: "streamCompleted", stream: "message", text: "Looking.", startedAt: 1, at: 5, interrupted: false });
    expect(done.view.streams).toEqual([]);
    // A thought that arrives whole starts when it completes.
    expect(reduceRoom(createRoomView(), agentEvent({ type: "agent.reasoning.completed", ...on("t1"), itemId: "r", text: "Whole" }), 7).facts[1]).toMatchObject({ stream: "reasoning", text: "Whole", startedAt: 7 });
  });

  it("keeps interleaved items of two turns apart, and a turn end settles only its own streams", () => {
    const { view, facts } = run([[delta("t1", "m1", "a")], [delta("t2", "r2", "b", "agent.reasoning.delta")], [delta("t1", "m1", "c")], [agentEvent({ type: "turn.completed", ...on("t1") })]]);
    expect(view.streams).toEqual([expect.objectContaining({ itemId: "r2", turnId: "t2", stream: "reasoning", text: "b" })]);
    expect(facts.filter((fact) => fact.kind === "streamCompleted")).toEqual([expect.objectContaining({ itemId: "m1", text: "ac", interrupted: true })]);
  });

  it("settles an interrupted turn in order: streams, tools, decisions, then the turn's end", () => {
    const { view, facts } = run([
      [agentEvent({ type: "turn.started", ...on("t1") }), 1], [delta("t1", "m", "Half"), 2], [command("t1", "c"), 3],
      [agentEvent({ type: "approval.requested", requestId: 1, approvalKind: "commandExecution", details: { command: "rm" } }), 4],
      [agentEvent({ type: "turn.completed", ...on("t1"), status: "interrupted" }), 10],
    ]);
    expect(kinds(facts).slice(-4)).toEqual(["streamCompleted", "toolFinished", "decisionsExpired", "turnEnded"]);
    expect(facts.at(-3)).toMatchObject({ kind: "toolFinished", itemId: "c", toolKind: "command", name: "Shell", status: "interrupted", durationMs: 7 });
    expect(view).toMatchObject({ streams: [], tools: [] });
    expect(run([[command("t1", "c")], [agentEvent({ type: "turn.completed", ...on("t1") })]]).facts[1]).toMatchObject({ kind: "toolFinished", status: "completed" });
    // An agent exit settles every turn's streams and tools.
    const exit = run([[delta("t1", "m", "x")], [delta("t2", "n", "y")], [command("t2", "c")], [agentEvent({ type: "agent.exited", exitCode: 1, signal: null })]]);
    expect(kinds(exit.facts).slice(-4)).toEqual(["streamCompleted", "streamCompleted", "toolFinished", "agentExited"]);
    expect(exit.facts.at(-2)).toMatchObject({ status: "interrupted" });
  });

  it("reports a command's exit: 0 completed, non-zero failed, null unknown", () => {
    const finish = (exitCode: number | null) => run([[command("t1", "c", "/bin/zsh -lc 'cat a.js'"), 1], [agentEvent({ type: "command.output", ...on("t1"), itemId: "c", text: "out" }), 2], [exited("c", exitCode), 4]]).facts;
    const [started, output, finished] = finish(null);
    expect(started).toMatchObject({ kind: "toolStarted", tool: { itemId: "c", kind: "command", name: "Shell", detail: "cat a.js", startedAt: 1 } });
    expect(output).toMatchObject({ kind: "toolOutput", itemId: "c", chunk: "out" });
    expect(finished).toMatchObject({ kind: "toolFinished", status: "unknown", exitCode: null, durationMs: 3, tool: { detail: "cat a.js" } });
    expect(finish(0)[2]).toMatchObject({ status: "completed", exitCode: 0 });
    expect(finish(2)[2]).toMatchObject({ status: "failed", exitCode: 2 });
  });

  it("prefers the tool's own duration, and ignores a duplicate start", () => {
    const tool = agentEvent({ type: "tool.started", ...on("t1"), itemId: "x", toolName: "Read", displayName: "Read file", summary: "Read file: a.md" });
    const { view, facts } = run([[tool, 1], [tool, 2]]);
    expect(kinds(facts)).toEqual(["toolStarted"]);
    expect(view.tools).toEqual([{ itemId: "x", turnId: "t1", kind: "tool", name: "Read file", detail: "Read file: a.md", startedAt: 1 }]);
    const completed = (durationMs?: number) => reduceRoom(view, agentEvent({ type: "tool.completed", ...on("t1"), itemId: "x", toolName: "Read", displayName: "Read file", status: "completed", output: "body", ...(durationMs !== undefined ? { durationMs } : {}) }), 50);
    expect(completed(4).facts[1]).toMatchObject({ kind: "toolFinished", toolKind: "tool", name: "Read file", status: "completed", output: "body", durationMs: 4 });
    expect(completed().facts[1]).toMatchObject({ durationMs: 49 });
    expect(completed().view.tools).toEqual([]);
  });

  it("times replayed streams and tools from their history entries", () => {
    const { view } = run([[welcomeWith({ history: true }), 100]]);
    const entry = (seq: number, at: number, message: RoomServerMessage) => ({ seq, at, message });
    const { facts } = run([[{ type: "room.history", done: true, entries: [entry(1, 1_000, command("t1", "c")), entry(2, 1_200, delta("t1", "r", "Hm", "agent.reasoning.delta")), entry(3, 1_500, exited("c", 0)), entry(4, 2_000, agentEvent({ type: "agent.reasoning.completed", ...on("t1"), itemId: "r", text: "" }))] } as RoomServerMessage, 9_000]], view);
    expect(facts.find((fact) => fact.kind === "toolFinished")).toMatchObject({ durationMs: 500, at: 1_500, replayed: true });
    expect(facts.find((fact) => fact.kind === "streamCompleted")).toMatchObject({ startedAt: 1_200, at: 2_000, text: "Hm" });
  });

  it("says when the agent started or reported an error", () => {
    expect(kinds(run([[agentEvent({ type: "agent.started", threadId: "t" })], [agentEvent({ type: "agent.error", message: "boom" })]]).facts)).toEqual(["agentStarted", "agentError"]);
  });
});

/**
 * The golden conversation (fixtures/conversation.json): a welcome with replayed
 * history, a queued prompt, an approval, an interrupt, an undo and an agent
 * exit. Its facts are snapshotted (minus each `received` fact's view), so any
 * change in what the reducer says about a real conversation shows up in review.
 */
describe("what a host never finishes sending", () => {
  const send = (view: RoomView, event: object): RoomView => reduceRoom(view, { type: "agent.event", event: { threadId: "t", turnId: "turn", ...event } } as RoomServerMessage, 0).view;

  it("keeps the newest part of one long stream, and says earlier text isn't shown", () => {
    let view = createRoomView();
    for (let index = 0; index < 100; index += 1) view = send(view, { type: "agent.message.delta", itemId: "m", text: `${"x".repeat(9_000)} ${index}\n` });
    const text = view.streams[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(maxStreamedText);
    expect(text.length).toBeGreaterThan(maxStreamedText / 2);
    expect(text).toMatch(/^… \(earlier text isn't shown\)\n/);
    expect(text.endsWith(" 99\n")).toBe(true);
    expect(text.match(/earlier text isn't shown/g)).toHaveLength(1);
  });

  it("leaves shorter text alone and never starts within a surrogate pair", () => {
    expect(newestText("a".repeat(maxStreamedText))).toBe("a".repeat(maxStreamedText));
    for (const lead of ["", "a"]) expect(newestText(`${lead}${"😀".repeat(maxStreamedText)}`)).not.toMatch(/\p{Cs}/u);
    for (const end of ["", "a"]) expect(newestText(`${"😀".repeat(maxStreamedText)}${end}`)).not.toMatch(/\p{Cs}/u);
  });

  it("holds a bounded number of open streams, tools and turns, the newest ones", () => {
    let view = createRoomView();
    for (let index = 0; index < 500; index += 1) {
      view = send(view, { type: "turn.started", turnId: `t${index}` });
      view = send(view, { type: "agent.message.delta", itemId: `m${index}`, text: "a" });
      view = send(view, { type: "command.started", itemId: `c${index}`, command: "ls" });
    }
    expect([view.streams.length, view.tools.length, view.activeTurns.length]).toEqual([200, 200, 200]);
    expect([view.streams.at(-1)?.itemId, view.tools.at(-1)?.itemId, view.activeTurns.at(-1)?.turnId]).toEqual(["m499", "c499", "t499"]);
  });
});

describe("golden conversation", () => {
  const conversation = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/conversation.json"), "utf8")) as Array<{ now: number; message: RoomServerMessage }>;
  const compact = (fact: RoomFact) => fact.kind === "received" ? { kind: fact.kind, at: fact.at, replayed: fact.replayed, type: fact.message.type } : fact;

  it("yields the same facts and view as before", () => {
    let view = createRoomView();
    const facts: unknown[] = [];
    for (const { now, message } of conversation) {
      const result = reduceRoom(view, message, now);
      facts.push(...result.facts.map(compact));
      view = result.view;
    }
    expect(facts).toMatchSnapshot();
    expect(view).toMatchSnapshot();
    expect({ self: self(view)?.id, groups: participantGroups(view), allowance: promptAllowance(view), alert: alertContext(view) }).toMatchSnapshot();
  });

  // The 0.4.18 captures (compat-fixtures/wire): what each participant of real older hosts received, folded the same way.
  const captures = wireCaptures();
  it.each(captures.flatMap(({ label }) => ["Bob", "Grace", "Carol"].map((who) => [label, who] as const)))("folds capture %s as %s", (label, who) => {
    const frames = wireFrames<RoomServerMessage>(label);
    let view = createRoomView();
    const kinds = new Set<string>();
    for (const frame of frames) {
      if (frame.dir !== "h2c" || !frame.deliver || frame.who !== who || frame.plaintext.type.startsWith("session.")) continue;
      const result = reduceRoom(view, frame.plaintext, 0);
      expect(result.facts[0]).toMatchObject({ kind: "received", message: frame.plaintext });
      for (const fact of result.facts) kinds.add(fact.kind);
      view = result.view;
    }
    expect([...kinds]).toEqual(expect.arrayContaining(["joined", "promptStarted", "approvalRequested", "approvalResolved", "turnEnded"]));
    expect(view).toMatchObject({ localRole: "participant", approvals: [], questions: [], activePrompt: null, queue: [] });
    expect(self(view)?.name).toBe(who);
    expect(participantGroups(view).filter((group) => group.self)).toHaveLength(1);
  });
});
