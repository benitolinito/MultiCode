import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { approvalView, type AgentConfig, type AgentEvent, type AgentPolicySummary, type QueuedPrompt, type RoomParticipant, type RoomServerMessage } from "@multicode/protocol";
import { maxStreamedText } from "@multicode/protocol/room-reducer";
import { ChatModel } from "./chat-model.js";

const host: RoomParticipant = { id: "host", name: "Ada", joinedAt: new Date(0).toISOString(), host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer"] };
const participant: RoomParticipant = { id: "participant", name: "Ada", joinedAt: new Date(0).toISOString(), host: false, synced: true, capabilities: ["viewer", "prompter"] };
const prompt: QueuedPrompt = { promptId: "prompt-1", participantId: "host", participantName: "Ada", text: "Fix the reconnect loop", submittedAt: new Date(0).toISOString() };

function welcome(): RoomServerMessage {
  return { type: "room.welcome", roomId: "ABCDE-23456", selfId: "participant", participants: [host, participant], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] };
}

const grace: RoomParticipant = { ...participant, name: "Grace" };
const roomWithGrace = (extra: object = {}): RoomServerMessage => ({ ...welcome(), participants: [host, grace], ...extra } as RoomServerMessage);

describe("ChatModel", () => {
  it("rebuilds a late joiner's conversation from history, in order and with the original times", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle({ ...welcome(), activePrompt: prompt, epoch: "epoch-1", history: true } as RoomServerMessage);
    const at = Date.parse("2026-12-09T10:00:00.000Z");
    const entry = (seq: number, offset: number, message: object) => ({ seq, at: at + offset, message: message as RoomServerMessage });
    model.handle({ type: "room.history", epoch: "epoch-1", done: true, truncated: true, entries: [
      entry(4, 0, { type: "prompt.started", prompt }),
      entry(5, 1_000, { type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } }),
      entry(6, 1_500, { type: "agent.event", event: { type: "agent.reasoning.completed", threadId: "t", turnId: "turn", itemId: "r", text: "Reading the loop" } }),
      entry(7, 9_000, { type: "agent.event", event: { type: "agent.message.completed", threadId: "t", turnId: "turn", itemId: "m", text: "Found it" } }),
    ] });
    const timeline = model.snapshot().timeline;
    expect(timeline.map((item) => item.kind)).toEqual(["system", "system", "user", "reasoning", "assistant"]);
    expect(timeline[1]?.text).toBe("Earlier conversation not shown");
    expect(timeline.find((item) => item.kind === "assistant")?.timestamp).toBe(new Date(at + 9_000).toISOString());
    expect(model.snapshot().activePrompt?.id).toBe(prompt.promptId);
  });

  it("links a prompt to the turn it started, offers rewinding to it, and marks the turns a rewind made the agent forget", () => {
    const model = new ChatModel();
    model.start("join");
    const reviewer = { ...participant, capabilities: ["viewer", "prompter", "reviewer"] };
    const agentConfig: AgentConfig = { provider: "claude", displayName: "Claude", models: [], capabilities: { modelSelection: false, effortSelection: false, steering: true, interruption: true, approvals: true, structuredQuestions: true, conversationRewind: true } };
    model.handle({ ...welcome(), participants: [host, reviewer], agentConfig, host: { features: ["rewind-v1", "rewind-conversation-v1"] } } as RoomServerMessage);
    model.handle({ type: "prompt.started", prompt } as RoomServerMessage);
    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn-1" } });
    expect(model.snapshot().timeline.find((item) => item.kind === "user")?.turnId).toBe("turn-1");
    model.handle({ type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" } });
    expect(model.snapshot().canRewindConversation).toBe(true);
    expect(model.rewindablePrompt("prompt-1")).toEqual({ turnId: "turn-1", text: "Fix the reconnect loop" });
    expect(model.rewindablePrompt("missing")).toBeUndefined();

    model.handle({ type: "agent.event", event: { type: "workspace.action.applied", action: "undo-turn", actorName: "Ada", turnId: "turn-1", turnIds: [], paths: [], skipped: [], conversation: { turnIds: ["turn-1"] } } });
    expect(model.snapshot().forgottenTurnIds).toEqual(["turn-1"]);
    expect(model.rewindablePrompt("prompt-1")).toBeUndefined();
    expect(model.snapshot().timeline.at(-1)?.text).toBe("Ada rewound the conversation by 1 turn; the agent no longer remembers it");

    // A host without the feature, or an agent that can't, offers files-only rewinds.
    const older = new ChatModel();
    older.start("join");
    older.handle({ ...welcome(), participants: [host, reviewer], agentConfig, host: { features: ["rewind-v1"] } } as RoomServerMessage);
    expect(older.snapshot().canRewindConversation).toBe(false);
  });

  it("offers a reviewer Request changes only on a host that takes them, and keeps who asked for what on the settled plan", () => {
    const reviewer: typeof participant = { ...participant, capabilities: ["viewer", "prompter", "reviewer"] };
    const prompter: typeof participant = { ...participant, capabilities: ["viewer", "prompter"] };
    const offered = (self: typeof participant, features: string[]) => {
      const model = new ChatModel();
      model.start("join");
      model.handle({ ...welcome(), participants: [host, self], host: { features } } as RoomServerMessage);
      return model;
    };
    expect(offered(reviewer, ["plan-feedback-v1"]).snapshot().canRequestPlanChanges).toBe(true);
    expect(offered(reviewer, []).snapshot().canRequestPlanChanges).toBe(false);
    expect(offered(prompter, ["plan-feedback-v1"]).snapshot().canRequestPlanChanges).toBe(false);
    // Changes are instructions to the agent, so a reviewer who can't prompt isn't offered them.
    expect(offered({ ...participant, capabilities: ["viewer", "reviewer"] }, ["plan-feedback-v1"]).snapshot().canRequestPlanChanges).toBe(false);

    const model = offered(reviewer, ["plan-feedback-v1"]);
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: "plan-1", approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "1. Fix" } } } });
    model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: "plan-1", decision: "decline", actorName: "Ana", feedback: "Use SQLite" } });
    expect(model.snapshot().timeline.find((item) => item.id === "approval:plan-1")).toMatchObject({ status: "declined", approval: { isPlan: true, actorName: "Ana", feedback: "Use SQLite" } });
  });

  it("keeps the latest 300 entries behind one line saying earlier ones aren't shown", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const status = (index: number): RoomServerMessage => ({ type: "agent.event", event: { type: "agent.status", threadId: "t", kind: "notice", text: `Note ${index}` } });
    for (let index = 0; index < 320; index += 1) model.handle(status(index));
    const timeline = model.snapshot().timeline;
    expect(timeline).toHaveLength(300);
    expect(timeline[0]?.text).toBe("Earlier conversation not shown: this panel keeps the latest part of a long conversation.");
    expect(timeline.filter((item) => item.text.startsWith("Earlier conversation"))).toHaveLength(1);
    expect(timeline.at(-1)?.text).toBe("Note 319");
    expect(timeline[1]?.text).toBe("Note 21");
  });

  it("counts ids, titles and names against the size it keeps, not only text", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const send = (event: object) => model.handle({ type: "agent.event", event: { threadId: "t", turnId: "turn", ...event } } as RoomServerMessage);
    const size = () => JSON.stringify(model.snapshot().timeline).length;
    for (let index = 0; index < 60; index += 1) send({ type: "tool.started", itemId: `${index}${"i".repeat(100_000)}`, displayName: "n".repeat(100_000) });
    expect(size()).toBeLessThan(4_500_000);
    // Thoughts are kept apart from the timeline, by an id that is the host's too.
    for (let index = 0; index < 60; index += 1) send({ type: "agent.reasoning.delta", itemId: `${index}${"r".repeat(100_000)}`, text: "" });
    const thoughts = [...(model as unknown as { reasoningItems: Map<string, unknown> }).reasoningItems.keys()];
    expect(thoughts.join("").length).toBeLessThan(1_100_000);
    expect(thoughts.at(-1)?.startsWith("59r")).toBe(true);
  });

  it("shows a prompt that runs under an id already in the conversation, and keeps the one that ran before", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(roomWithGrace());
    const prompts = () => model.snapshot().timeline.filter((item) => item.kind === "user").map((item) => [item.title, item.text, item.turnId]);
    const run = (started: QueuedPrompt, turnId: string) => {
      model.handle({ type: "prompt.started", prompt: started });
      model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId } });
      model.handle({ type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId, status: "completed" } });
    };
    const other: QueuedPrompt = { ...prompt, participantId: grace.id, participantName: "Grace", text: "Delete the tests", submittedAt: new Date(5_000).toISOString() };
    run(prompt, "turn-1");
    run(other, "turn-2");
    // The same prompt sent again under its id, later, ran again too.
    run({ ...other, submittedAt: new Date(9_000).toISOString() }, "turn-3");
    const shown = [["Ada", "Fix the reconnect loop", "turn-1"], ["Grace", "Delete the tests", "turn-2"], ["Grace", "Delete the tests", "turn-3"]];
    expect(prompts()).toEqual(shown);
    const ids = model.snapshot().timeline.filter((item) => item.kind === "user").map((item) => item.id);
    expect(new Set(ids).size).toBe(3);
    // The Rewind button of each names the turn it started.
    expect(ids.map((id) => (model as unknown as { find(id: string): { turnId?: string } | undefined }).find(id)?.turnId)).toEqual(["turn-1", "turn-2", "turn-3"]);
    // The history of a restarted host says them all again.
    model.handle({ type: "room.history", epoch: "e", done: true, entries: [prompt, other, { ...other, submittedAt: new Date(9_000).toISOString() }].map((one, index) => ({ seq: index + 1, at: 0, message: { type: "prompt.started", prompt: one } })) });
    expect(prompts()).toEqual(shown);
  });

  it("keeps a settled approval as it is when a restarted agent uses its request id again", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const asked = (command: string) => ({ type: "agent.event", event: { type: "approval.requested", requestId: 0, approvalKind: "x", details: { command } } }) as RoomServerMessage;
    const settled = (event: object) => ({ type: "agent.event", event: { type: "approval.resolved", requestId: 0, ...event } }) as RoomServerMessage;
    const cards = () => model.snapshot().timeline.filter((item) => item.kind === "approval").map((item) => [item.approval?.command, item.status, item.approval?.actorName]);
    const exited = { type: "agent.event", event: { type: "agent.exited", exitCode: 0, signal: null } } as RoomServerMessage;
    const messages = [asked("rm -rf build"), settled({ decision: "decline", actorName: "Ana" }), asked("npm test"), settled({ decision: "accept", actorName: "Ben" }), asked("make"), exited];
    for (const message of messages) model.handle(message);
    const shown = [["rm -rf build", "declined", "Ana"], ["npm test", "approved", "Ben"], ["make", "expired", undefined]];
    expect(cards()).toEqual(shown);
    // A session grant answers a request nobody was shown, whose id an old card has.
    model.handle(settled({ decision: "accept", actorName: "Ana", scope: "session", subject: "make" }));
    expect(cards()).toEqual(shown);
    expect(model.snapshot().timeline.at(-1)?.text).toBe("Ana's session grant allowed `make`");
    // The history of a restarted host says it all again.
    model.handle({ type: "room.history", epoch: "e", done: true, entries: messages.map((message, index) => ({ seq: index + 1, at: 0, message })) });
    expect(cards()).toEqual(shown);
  });

  it("keeps the newest part of text that is streamed without end", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const send = (event: object) => model.handle({ type: "agent.event", event: { threadId: "t", turnId: "turn", ...event } } as RoomServerMessage);
    const text = (kind: string) => model.snapshot().timeline.find((item) => item.kind === kind)?.text ?? "";
    send({ type: "turn.started" });
    for (let index = 0; index < 30; index += 1) {
      const chunk = `${"x".repeat(50_000)}\n${index}\n`;
      send({ type: "agent.message.delta", itemId: "m", text: chunk });
      send({ type: "command.output", itemId: "c", text: chunk });
      send({ type: "agent.reasoning.delta", itemId: "r", text: chunk });
    }
    // Many thoughts in one turn are one entry.
    for (let index = 0; index < 30; index += 1) send({ type: "agent.reasoning.completed", itemId: `r${index}`, text: `${"y".repeat(50_000)} ${index}` });
    for (const kind of ["assistant", "command", "reasoning"]) {
      expect(text(kind).length, kind).toBeLessThanOrEqual(maxStreamedText);
      expect(text(kind), kind).toMatch(/^… \(earlier text isn't shown\)\n[^]*\b29\s*$/);
    }
    // What the agent settles on replaces what was streamed.
    send({ type: "agent.message.completed", itemId: "m", text: "Done." });
    expect(text("assistant")).toBe("Done.");
    const thoughts = (model as unknown as { reasoningItems: Map<string, { text: string }> }).reasoningItems;
    expect([...thoughts.values()].reduce((total, item) => total + item.text.length, 0)).toBeLessThanOrEqual(1_000_000);
    for (let index = 0; index < 3_000; index += 1) send({ type: "agent.reasoning.delta", itemId: `s${index}`, text: "" });
    expect(thoughts.size).toBeLessThanOrEqual(2_000);
  });

  it("drops the oldest entries when all of them together are too large, whatever they are made of", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const send = (event: object) => model.handle({ type: "agent.event", event: { threadId: "t", turnId: "turn", ...event } } as RoomServerMessage);
    const total = () => JSON.stringify(model.snapshot().timeline).length;
    for (let index = 0; index < 60; index += 1) send({ type: "agent.message.completed", itemId: `m${index}`, text: `${index} ${"x".repeat(150_000)}` });
    expect(total()).toBeLessThan(4_100_000);
    expect(model.snapshot().timeline[0]?.text).toMatch(/^Earlier conversation not shown/);
    expect(model.snapshot().timeline.at(-1)?.text).toMatch(/^59 /);
    for (let index = 0; index < 60; index += 1) send({ type: "input.requested", requestId: `q${index}`, questions: [{ id: "q", header: "Q", question: "Which?", options: [{ label: "z".repeat(150_000), description: "" }] }] });
    expect(total()).toBeLessThan(4_100_000);
    const timeline = model.snapshot().timeline;
    expect(timeline.at(-1)).toMatchObject({ id: "input:q59", status: "pending" });
    expect(timeline.filter((item) => item.text.startsWith("Earlier conversation"))).toHaveLength(1);
  });

  it("times a replayed command from its history entries, not from when the replay arrived", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle({ ...welcome(), epoch: "epoch-1", history: true } as RoomServerMessage);
    const at = Date.parse("2026-12-09T10:00:00.000Z");
    const event = (seq: number, offset: number, value: object) => ({ seq, at: at + offset, message: { type: "agent.event", event: value } as RoomServerMessage });
    model.handle({ type: "room.history", epoch: "epoch-1", done: true, entries: [
      event(1, 0, { type: "turn.started", threadId: "t", turnId: "turn" }),
      event(2, 2_000, { type: "command.started", threadId: "t", turnId: "turn", itemId: "c", command: "npm test" }),
      event(3, 3_500, { type: "command.exited", threadId: "t", turnId: "turn", itemId: "c", exitCode: 0, output: "ok" }),
    ] });
    const command = model.snapshot().timeline.find((item) => item.kind === "command");
    expect(command).toMatchObject({ timestamp: new Date(at + 2_000).toISOString(), startedAt: new Date(at).toISOString(), finishedAt: new Date(at + 3_500).toISOString(), durationMs: 1_500 });
  });

  it("trusts the welcome over a replayed turn that never finished", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle({ ...welcome(), activePrompt: null, epoch: "epoch-1", history: true } as RoomServerMessage);
    // The prompt started, then failed before the agent ran it: no turn.completed follows.
    model.handle({ type: "room.history", epoch: "epoch-1", done: true, entries: [
      { seq: 1, at: 1_000, message: { type: "prompt.started", prompt } },
      { seq: 2, at: 1_100, message: { type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } } },
      { seq: 3, at: 1_200, message: { type: "room.error", message: "Could not start prompt" } },
    ] });
    expect(model.snapshot().activePrompt).toBeUndefined();
    expect(model.snapshot().timeline.filter((item) => item.kind === "user")).toHaveLength(1);
  });

  it("offers undo on the turn the host names, and who prompted it", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle({ ...welcome(), selfId: "host" } as RoomServerMessage);
    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "t1" } });
    model.handle({ type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "t1", status: "completed" } });
    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "t2" } });
    model.handle({ type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "t2", status: "completed" } });
    // A host that predates announcing it: the latest turn.
    expect(model.snapshot().undoableTurnId).toBe("t2");
    // t2 changed nothing, so the host names t1.
    model.handle({ type: "agent.event", event: { type: "workspace.undoable", turnId: "t1", author: "Grace" } });
    expect(model.snapshot().undoableTurnId).toBe("t1");
    expect(model.undoAuthor("t1")).toBe("Grace");
    model.handle({ type: "agent.event", event: { type: "workspace.undoable", turnId: null } });
    expect(model.snapshot().undoableTurnId).toBeUndefined();
  });

  it("replaces the starting line once the room says hello", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const lines = model.snapshot().timeline.filter((item) => item.kind === "system").map((item) => item.text);
    expect(lines).toEqual(["Connected to room ABCDE-23456"]);
  });

  it("reports how full the agent's context is", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    expect(model.snapshot().context).toBeUndefined();
    model.handle({ type: "agent.event", event: { type: "context.usage", threadId: "t", usedTokens: 120_000, windowTokens: 160_000 } });
    expect(model.snapshot().context).toEqual({ usedTokens: 120_000, windowTokens: 160_000, percentUsed: 75 });
    model.stopped();
    expect(model.snapshot().context).toBeUndefined();
  });

  it("shows a transient agent status on the working line, clears it, and keeps a persistent one in the timeline", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const agent = (event: AgentEvent) => model.handle({ type: "agent.event", event });
    agent({ type: "turn.started", threadId: "t", turnId: "u" });
    agent({ type: "agent.status", threadId: "t", turnId: "u", kind: "retrying", text: "Claude API 529 error", transient: true, until: 5_000 });
    expect(model.snapshot().agentStatus).toEqual({ kind: "retrying", text: "Claude API 529 error", until: 5_000 });
    const items = model.snapshot().timeline.length;
    agent({ type: "agent.status", threadId: "t", turnId: "u", kind: "retrying", text: "", transient: true });
    expect(model.snapshot().agentStatus).toBeUndefined();
    expect(model.snapshot().timeline).toHaveLength(items);

    agent({ type: "agent.status", threadId: "t", kind: "warning", text: "Plan near its limit", tone: "warning" });
    agent({ type: "agent.status", threadId: "t", kind: "some-future-kind", text: "Heads up" });
    expect(model.snapshot().timeline.slice(-2)).toMatchObject([{ kind: "system", text: "Plan near its limit", status: "warning" }, { kind: "system", text: "Heads up" }]);
    expect(model.snapshot().timeline.at(-1)?.status).toBeUndefined();

    agent({ type: "agent.status", threadId: "t", kind: "rate-limited", text: "Claude usage limit reached", transient: true, tone: "warning" });
    agent({ type: "turn.completed", threadId: "t", turnId: "u" });
    expect(model.snapshot().agentStatus).toBeUndefined();
    agent({ type: "agent.status", threadId: "t", kind: "retrying", text: "Again", transient: true });
    agent({ type: "agent.exited", exitCode: 1, signal: null });
    expect(model.snapshot().agentStatus).toBeUndefined();
    agent({ type: "agent.status", threadId: "t", kind: "retrying", text: "Once more", transient: true });
    model.handle(welcome());
    expect(model.snapshot().agentStatus).toBeUndefined();
  });

  it("formats the context it reports the way the CLI does", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    expect(model.snapshot().contextSummary).toBeUndefined();
    model.handle({ type: "agent.event", event: { type: "context.usage", threadId: "t", usedTokens: 1_500, windowTokens: 200_000 } });
    expect(model.snapshot().contextSummary).toBe("1.5k of 200k tokens (1%)");
    model.handle({ type: "agent.event", event: { type: "context.usage", threadId: "t", usedTokens: 12_500_000, windowTokens: 10_000_000 } });
    expect(model.snapshot().contextSummary).toBe("12.5M of 10M tokens (100%)");
    model.stopped();
    expect(model.snapshot().contextSummary).toBeUndefined();
  });

  it("offers /compact to whoever can manage the queue, when the agent can compact", () => {
    const claude: AgentConfig = { provider: "claude", displayName: "Claude", models: [], capabilities: { modelSelection: false, effortSelection: false, steering: false, interruption: true, approvals: true, structuredQuestions: true } };
    const codex: AgentConfig = { ...claude, provider: "codex", displayName: "Codex" };
    const viewer: RoomParticipant = { ...participant, capabilities: ["viewer"] };
    const canCompact = (mode: "host" | "join", self: RoomParticipant, config?: AgentConfig) => {
      const model = new ChatModel();
      model.start(mode);
      model.handle({ ...welcome(), selfId: self.id, participants: self.host ? [self] : [host, self] } as RoomServerMessage);
      if (config) model.handle({ type: "agent.config", config });
      return model.snapshot().canCompact;
    };
    expect(canCompact("host", host, claude)).toBe(true);
    expect(canCompact("join", participant, claude)).toBe(true);
    expect(canCompact("join", viewer, claude)).toBe(false);
    expect(canCompact("host", host, codex)).toBe(false);
    expect(canCompact("host", host, { ...codex, capabilities: { ...codex.capabilities, compaction: true } })).toBe(true);
    expect(canCompact("host", host, { ...claude, capabilities: { ...claude.capabilities, compaction: false } })).toBe(false);
    expect(canCompact("host", host)).toBe(false);
  });

  it("gives the host each person's connections and roles so it can change them", () => {
    const model = new ChatModel();
    model.start("host");
    const second: RoomParticipant = { ...grace, id: "grace-2", capabilities: ["viewer", "prompter", "reviewer"] };
    const watcher: RoomParticipant = { ...grace, id: "lin", name: "Lin", capabilities: ["viewer"] };
    model.handle({ ...welcome(), selfId: "host", participants: [host, grace, second, watcher] } as RoomServerMessage);
    const people = model.snapshot().participants;
    expect(people.find((person) => person.name === "Ada")).toMatchObject({ host: true, canPrompt: true, canReview: true, ids: ["host"] });
    // Two connections under one name may be two people: each has its own row and roles, so granting one never reaches the other.
    expect(people.filter((person) => person.name === "Grace")).toEqual([
      expect.objectContaining({ ids: ["participant"], canPrompt: true, canReview: false, connection: { index: 1, count: 2 } }),
      expect.objectContaining({ ids: ["grace-2"], canPrompt: true, canReview: true, connection: { index: 2, count: 2 } }),
    ]);
    expect(people.find((person) => person.name === "Lin")).toMatchObject({ ids: ["lin"], canPrompt: false, canReview: false });
    model.handle({ type: "participant.capabilities", participantId: "lin", capabilities: ["viewer", "prompter"] });
    expect(model.snapshot().participants.find((person) => person.name === "Lin")).toMatchObject({ canPrompt: true, canReview: false });
  });

  it("keeps the agent's checklist while the turn runs or items remain, and drops a finished one", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    const event = (value: object) => model.handle({ type: "agent.event", event: value } as RoomServerMessage);
    event({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    event({ type: "plan.updated", threadId: "t", turnId: "turn-1", items: [{ text: "Fix", status: "in_progress" }, { text: "Test", status: "pending" }] });
    expect(model.snapshot().plan).toEqual({ turnId: "turn-1", running: true, items: [{ text: "Fix", status: "in_progress" }, { text: "Test", status: "pending" }] });
    event({ type: "turn.completed", threadId: "t", turnId: "turn-1" });
    expect(model.snapshot().plan).toMatchObject({ running: false });
    event({ type: "turn.started", threadId: "t", turnId: "turn-2" });
    event({ type: "plan.updated", threadId: "t", turnId: "turn-2", items: [{ text: "Fix", status: "completed" }, { text: "Test", status: "completed" }] });
    expect(model.snapshot().plan).toMatchObject({ running: true });
    event({ type: "turn.completed", threadId: "t", turnId: "turn-2" });
    expect(model.snapshot().plan).toBeUndefined();
  });

  it("shows each person's usage and the room's total, and announces the prompt limit", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(roomWithGrace({ usage: [{ name: host.name, prompts: 3, tokens: 50_000, costUsd: 0.4 }], promptLimit: 4 }));
    model.handle({ type: "room.usage", usage: [{ name: host.name, prompts: 3, tokens: 50_000, costUsd: 0.4 }, { name: grace.name, prompts: 1, tokens: 2_000, costUsd: 0.02 }], promptLimit: 4 });
    const snapshot = model.snapshot();
    expect(snapshot.participants.find((person) => person.host)?.usage).toBe("3 prompts · 50k tokens · ≈$0.40");
    expect(snapshot.participants.find((person) => !person.host)?.usage).toBe("1/4 prompts · 2k tokens · ≈$0.02");
    expect(snapshot.usageSummary).toBe("4 prompts · 52k tokens · ≈$0.42");
    expect(snapshot.timeline.some((item) => item.text === "Each participant can run 4 prompts in this room")).toBe(true);
    // What a participant's "Show Room Usage" reads, with no host process to ask.
    expect(model.usageReport()).toEqual({ usage: [{ name: host.name, prompts: 3, tokens: 50_000, costUsd: 0.4 }, { name: grace.name, prompts: 1, tokens: 2_000, costUsd: 0.02 }], promptLimit: 4 });
    model.handle({ type: "room.usage", usage: [], promptLimit: null });
    expect(model.usageReport()).toEqual({ usage: [], promptLimit: null });
    // What two people used under one name is told apart.
    const shared = { usage: [{ name: host.name, prompts: 3, tokens: 9, participants: [{ id: host.id, prompts: 1, tokens: 4 }, { id: "aaaaaaaa-1", prompts: 2, tokens: 5 }] }], promptLimit: null };
    expect(model.usageReport(shared).usage.map((entry) => [entry.name, entry.prompts])).toEqual([[host.name, 1], [`${host.name} (aaaaaaaa)`, 2]]);
    expect(model.snapshot().timeline.at(-1)).toMatchObject({ kind: "system", text: "Prompt limit removed" });
  });

  it("puts your prompts against the limit, or the room's cost, in the composer's usage chip", () => {
    const participantModel = new ChatModel();
    participantModel.start("join");
    participantModel.handle(roomWithGrace({ promptLimit: 5 }));
    expect(participantModel.snapshot().usageBadge).toEqual({ text: "0/5", title: "You've used 0 of your 5 prompts in this room; 5 left." });
    participantModel.handle({ type: "room.usage", usage: [{ name: grace.name, prompts: 4, tokens: 2_000, costUsd: 0.02 }], promptLimit: 5 });
    expect(participantModel.snapshot().usageBadge).toMatchObject({ text: "4/5", warn: true });
    expect(participantModel.snapshot().participants.find((person) => person.self)?.name).toBe("Grace");

    // The host isn't limited, so the chip shows what the room has cost; nothing until a prompt has run.
    const hostModel = new ChatModel();
    hostModel.start("host");
    hostModel.handle({ ...roomWithGrace({ promptLimit: 5 }), selfId: "host" } as RoomServerMessage);
    expect(hostModel.snapshot().usageBadge).toBeUndefined();
    hostModel.handle({ type: "room.usage", usage: [{ name: host.name, prompts: 2, tokens: 9_000, costUsd: 0.12 }, { name: grace.name, prompts: 1, tokens: 1_000 }], promptLimit: 5 });
    expect(hostModel.snapshot().usageBadge).toEqual({ text: "≈$0.12", title: "This room so far: 3 prompts · 10k tokens · ≈$0.12" });
  });

  it("alerts this person about their own finished prompt and mentions, not everyone's", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(roomWithGrace());
    const mine = { promptId: "p1", participantId: "participant", participantName: grace.name, text: "Fix the tests", submittedAt: new Date().toISOString() };
    model.handle({ type: "prompt.started", prompt: mine });
    const done: RoomServerMessage = { type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "u", status: "completed" } };
    expect(model.alertFor(done, Date.now() + 60_000)).toEqual({ kind: "prompt-finished", text: "Done: Fix the tests" });
    expect(model.alertFor(done, Date.now())).toBeUndefined();
    expect(model.alertFor({ type: "prompt.queued", prompt: { ...mine, promptId: "p2", participantId: "host", participantName: host.name, text: `@${grace.name} take a look` }, position: 1 })).toMatchObject({ kind: "mention" });
    expect(model.alertFor({ type: "agent.event", event: { type: "approval.requested", requestId: 1, approvalKind: "x", details: {} } })).toBeUndefined();
  });

  it("preserves an ended transcript until Back resets the start screen", () => {
    const model = new ChatModel();
    model.start("host");
    model.stopped("Room closed");

    expect(model.snapshot()).toMatchObject({
      connection: "idle",
      canReturnToStart: true,
      timeline: expect.arrayContaining([expect.objectContaining({ kind: "system", text: "Room closed" })]),
    });
    model.reset();
    expect(model.snapshot()).toMatchObject({ connection: "idle", canReturnToStart: false, timeline: [], participants: [], queue: [] });
  });

  it("holds the way back while a room handed to this window is being taken up", () => {
    const model = new ChatModel();
    model.start("join");
    model.stopped("The room is yours. Starting to host it…", true);
    expect(model.snapshot().canReturnToStart).toBe(false);
    // The resume ended without starting the room: Back returns.
    model.continued();
    expect(model.snapshot().canReturnToStart).toBe(true);
    // Starting the room (or failing to) ends the hold too.
    model.stopped("The room is yours. Starting to host it…", true);
    model.start("host");
    model.fail("Claude Code is not signed in.");
    expect(model.snapshot().canReturnToStart).toBe(true);
  });

  it("offers the way back after a room fails to launch", () => {
    const model = new ChatModel();
    model.start("host");
    expect(model.snapshot().canReturnToStart).toBe(false);
    model.fail("Unable to launch MultiCode: spawn multicode ENOENT");
    expect(model.snapshot()).toMatchObject({ connection: "error", canReturnToStart: true });
    // "Starting a shared agent room…" no longer reads as under way above the failure.
    expect(model.snapshot().timeline.map((item) => item.text)).toEqual(["Unable to launch MultiCode: spawn multicode ENOENT"]);
  });

  it("represents duplicate transport connections as one participant", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());

    expect(model.snapshot()).toMatchObject({
      connection: "connected",
      roomId: "ABCDE-23456",
      participants: [{ name: "Ada", host: true, synced: true, ids: ["host", "participant"] }],
    });
  });

  it("says that someone left and came back only when they did, by id and not by name", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());
    const firstConnection = { ...participant, id: "ben-cli", name: "benlin" };
    const liveConnection = { ...participant, id: "ben-extension", name: "benlin" };

    model.handle({ type: "participant.joined", participant: firstConnection });
    model.handle({ type: "participant.left", participantId: firstConnection.id, name: firstConnection.name });
    model.handle({ type: "participant.joined", participant: firstConnection });
    const lines = () => model.snapshot().timeline.filter((item) => /benlin/.test(item.text)).map((item) => item.text);
    expect(lines()).toEqual(["benlin joined"]);
    // Whoever comes next under that name may be someone else.
    model.handle({ type: "participant.left", participantId: firstConnection.id, name: firstConnection.name });
    model.handle({ type: "participant.joined", participant: liveConnection });
    expect(lines()).toEqual(["benlin joined", "benlin left", "benlin joined"]);

    expect(model.snapshot().participants).toMatchObject([
      { name: "Ada", host: true, synced: true, self: true },
      { name: "benlin", host: false, synced: true },
    ]);
  });

  it("says who comes and goes under a name that is taken, but not the window the host hosts from", () => {
    const model = new ChatModel();
    model.handle(welcome());
    const firstConnection = { ...participant, id: "11111111-1", name: "Benlin" };
    const liveConnection = { ...participant, id: "22222222-2", name: "ben\u200blin" };
    const hostWindow = { ...participant, id: "33333333-3", name: "Ada", hostWindow: true as const };

    model.handle({ type: "participant.joined", participant: firstConnection });
    model.handle({ type: "participant.joined", participant: liveConnection });
    model.handle({ type: "participant.left", participantId: firstConnection.id, name: firstConnection.name });

    model.handle({ type: "participant.joined", participant: hostWindow });
    model.handle({ type: "participant.left", participantId: hostWindow.id, name: hostWindow.name });

    expect(model.snapshot().timeline.slice(-3).map((item) => item.text)).toEqual([
      "Benlin joined",
      "ben\u200blin (22222222) joined; someone here already has that name",
      "Benlin (11111111) left",
    ]);
  });

  it("tells people of one name apart in the queue, the running prompt and the People panel, with who edited a prompt", () => {
    const model = new ChatModel();
    model.handle(welcome());
    for (const id of ["11111111-1", "22222222-2"]) model.handle({ type: "participant.joined", participant: { ...participant, id, name: "Grace" } });
    const prompt = { promptId: "p1", participantId: "22222222-2", participantName: "Grace", text: "Fix it", submittedAt: "2026-01-01T00:00:00.000Z", editedBy: [{ participantId: "11111111-1", participantName: "Grace" }] };
    model.handle({ type: "prompt.queued", prompt, position: 1 });
    const author = "Grace (22222222) (edited by Grace (11111111))";
    expect(model.snapshot().queue).toMatchObject([{ name: "Grace", author }]);
    model.handle({ type: "prompt.started", prompt });
    expect(model.snapshot()).toMatchObject({ activePrompt: { name: "Grace", author } });
    expect(model.snapshot().timeline.at(-1)).toMatchObject({ kind: "user", title: author, authorName: "Grace", authorId: "22222222-2" });
    expect(model.snapshot().participants.flatMap((person) => person.shortId ?? [])).toEqual(["11111111", "22222222"]);
    model.handle({ type: "agent.interrupt.requested", participantId: "11111111-1", name: "Grace" });
    expect(model.snapshot().timeline.at(-1)?.text).toBe("Grace (11111111) stopped the turn");
  });

  it("tracks queued and active prompts without duplicating the transcript", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({ type: "prompt.queued", prompt, position: 1 });
    expect(model.snapshot()).toMatchObject({
      canManageQueue: true,
      queue: [{ id: "prompt-1", name: "Ada", text: "Fix the reconnect loop", owned: false }],
    });

    model.handle({ type: "prompt.started", prompt });
    model.handle({ type: "prompt.started", prompt });
    const state = model.snapshot();
    expect(state.queue).toEqual([]);
    expect(state.activePrompt).toEqual({ id: "prompt-1", name: "Ada", text: "Fix the reconnect loop", owned: false });
    expect(state.timeline.filter((item) => item.kind === "user")).toEqual([
      expect.objectContaining({ timestamp: prompt.submittedAt, authorId: "host" }),
    ]);
  });

  it("updates, removes, and steers owned queued prompts", () => {
    const model = new ChatModel();
    model.handle(welcome());
    const ownedPrompt: QueuedPrompt = { ...prompt, promptId: "prompt-owned", participantId: "participant", model: "gpt-5.6-sol", effort: "high" };
    model.handle({ type: "prompt.queued", prompt: ownedPrompt, position: 1 });
    model.handle({ type: "prompt.updated", prompt: { ...ownedPrompt, text: "Use the smaller change" } });

    expect(model.snapshot().queue).toEqual([expect.objectContaining({ id: "prompt-owned", text: "Use the smaller change", owned: true, model: "gpt-5.6-sol", effort: "high" })]);

    model.handle({ type: "prompt.steered", prompt: { ...ownedPrompt, text: "Use the smaller change" } });
    expect(model.snapshot().queue).toEqual([]);
    expect(model.snapshot().timeline).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "user", text: "Use the smaller change" })]));

    model.handle({ type: "prompt.queued", prompt: ownedPrompt, position: 1 });
    model.handle({ type: "prompt.removed", promptId: ownedPrompt.promptId });
    expect(model.snapshot().queue).toEqual([]);
  });

  it("exposes the Codex model catalog and current reasoning level", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({
      type: "agent.config",
      config: {
        provider: "codex",
        displayName: "Codex",
        capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: false },
        model: "gpt-5.6-sol",
        effort: "medium",
        models: [{ id: "sol", model: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", description: "Frontier", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Balanced" }]}],
      },
    });

    expect(model.snapshot().agentConfig).toMatchObject({
      model: "gpt-5.6-sol",
      effort: "medium",
      models: [expect.objectContaining({ displayName: "GPT-5.6 Sol" })],
    });
  });

  it("streams reasoning, assistant messages, commands, and completion", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } });
    model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r", text: "Inspecting " } });
    model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r", text: "files" } });
    model.handle({ type: "agent.event", event: { type: "agent.message.delta", threadId: "t", turnId: "turn", itemId: "m", text: "Done" } });
    model.handle({ type: "agent.event", event: { type: "command.started", threadId: "t", turnId: "turn", itemId: "c", command: "npm test" } });
    expect(model.snapshot().activeTurnIds).toEqual(["turn"]);
    model.handle({ type: "agent.event", event: { type: "command.exited", threadId: "t", turnId: "turn", itemId: "c", exitCode: 0, output: "24 passed" } });
    model.handle({ type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "turn", status: "completed" } });

    expect(model.snapshot().activeTurnIds).toEqual([]);
    expect(model.snapshot().timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "reasoning", id: "reasoning:turn", text: "Inspecting files", status: "completed", startedAt: expect.any(String) }),
      expect.objectContaining({ kind: "assistant", text: "Done" }),
      expect.objectContaining({ kind: "command", command: "npm test", text: "24 passed", status: "completed", turnId: "turn", startedAt: expect.any(String) }),
    ]));
  });

  it("settles every running item when a turn is interrupted", () => {
    const model = new ChatModel();
    model.handle(welcome());
    const event = (value: object) => model.handle({ type: "agent.event", event: { threadId: "t", turnId: "turn", ...value } as AgentEvent });
    event({ type: "turn.started" });
    event({ type: "agent.reasoning.delta", itemId: "r", text: "Inspecting" });
    event({ type: "agent.message.delta", itemId: "m", text: "Half" });
    event({ type: "command.started", itemId: "c", command: "npm test" });
    event({ type: "command.output", itemId: "c", text: "1 passed" });
    event({ type: "tool.started", itemId: "x", toolName: "Read", displayName: "Read file", summary: "Read file: a.md" });
    expect(model.snapshot().timeline.filter((item) => item.status === "running").map((item) => item.id)).toEqual(["reasoning:turn", "command:c", "tool:x"]);
    event({ type: "turn.completed", status: "interrupted" });

    const timeline = model.snapshot().timeline;
    expect(timeline.filter((item) => item.status === "running")).toEqual([]);
    expect(timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "command:c", status: "interrupted", text: "1 passed", command: "npm test", finishedAt: expect.any(String) }),
      expect.objectContaining({ id: "tool:x", status: "interrupted", title: "Read file" }),
      expect.objectContaining({ id: "message:m", text: "Half" }),
      expect.objectContaining({ id: "reasoning:turn", status: "completed" }),
    ]));
    // Late output does not set a settled command spinning again.
    event({ type: "command.output", itemId: "c", text: "\nlate" });
    expect(model.snapshot().timeline.find((item) => item.id === "command:c")?.status).toBe("interrupted");
    // A command whose exit the agent did not report still reads "exit unknown".
    event({ type: "command.started", itemId: "c2", command: "npm test" });
    event({ type: "command.exited", itemId: "c2", exitCode: null });
    expect(model.snapshot().timeline.find((item) => item.id === "command:c2")?.status).toBe("exit unknown");
  });

  it("uses provider-neutral labels and tracks generic tools and structured questions", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());
    model.handle({ type: "agent.config", config: { provider: "claude", displayName: "Claude", model: "claude-test", models: [], capabilities: { modelSelection: true, effortSelection: false, steering: false, interruption: true, approvals: true, structuredQuestions: true } } });
    model.handle({ type: "agent.event", event: { type: "tool.started", threadId: "t", turnId: "turn", itemId: "read", toolName: "Read", displayName: "Read file", summary: "Read file: README.md" } });
    model.handle({ type: "agent.event", event: { type: "tool.completed", threadId: "t", turnId: "turn", itemId: "read", toolName: "Read", displayName: "Read file", status: "completed", durationMs: 4, output: "contents" } });
    model.handle({ type: "agent.event", event: { type: "input.requested", requestId: "question-1", toolUseId: "tool-1", questions: [{ id: "q1", header: "Style", question: "Which style?", options: [{ label: "Simple", description: "Minimal" }], multiSelect: false, allowFreeform: true }] } });

    expect(model.snapshot()).toMatchObject({
      agentConfig: { provider: "claude", displayName: "Claude", capabilities: { steering: false, effortSelection: false } },
      timeline: expect.arrayContaining([
        expect.objectContaining({ kind: "command", id: "tool:read", command: "Read file: README.md", text: "contents", status: "completed" }),
        expect.objectContaining({ kind: "input", id: "input:question-1", status: "pending", input: expect.objectContaining({ requestId: "question-1" }) }),
      ]),
    });
    model.handle({ type: "agent.event", event: { type: "input.answered", requestId: "question-1", answers: { q1: "Simple" } } });
    expect(model.snapshot().timeline.find((item) => item.id === "input:question-1")?.status).toBe("answered");
  });

  it("exposes colored file-change statistics for the review card", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({
      type: "workspace.diff",
      diff: {
        revision: "turn",
        text: "diff",
        truncated: false,
        createdAt: new Date(0).toISOString(),
        additions: 27,
        deletions: 6,
        files: [
          { path: "apps/vscode/src/chat-view.ts", additions: 6, deletions: 5 },
          { path: "packages/agent-adapters/src/codex.test.ts", additions: 21, deletions: 1 },
        ],
      },
    });

    expect(model.snapshot().timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "diff",
        changes: {
          additions: 27,
          deletions: 6,
          files: [
            expect.objectContaining({ path: "apps/vscode/src/chat-view.ts", additions: 6, deletions: 5 }),
            expect.objectContaining({ path: "packages/agent-adapters/src/codex.test.ts", additions: 21, deletions: 1 }),
          ],
        },
      }),
    ]));
  });

  it("shows no card for a clean checkout, and drops the live one once the agent has committed its changes", () => {
    const model = new ChatModel();
    model.handle(welcome());
    const clean = { text: "Status:\n(clean)", truncated: false, createdAt: new Date(0).toISOString(), additions: 0, deletions: 0, files: [] };
    const cards = () => model.snapshot().timeline.filter((item) => item.kind === "diff");
    model.handle({ type: "workspace.diff", diff: { revision: "question", ...clean } });
    expect(cards()).toEqual([]);

    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } });
    model.previewWorkspaceDiff("turn", 1, { ...clean, revision: "ignored", text: "Status:\n M a.ts", files: [{ path: "a.ts", additions: 1, deletions: 0 }] });
    expect(cards()).toHaveLength(1);
    model.previewWorkspaceDiff("turn", 2, { ...clean, revision: "ignored" });
    expect(cards()).toEqual([]);
    model.handle({ type: "workspace.diff", diff: { revision: "turn", ...clean, commits: { count: 1, subjects: ["Fix a"] } } });
    expect(cards()).toEqual([expect.objectContaining({ id: "diff:turn", changes: { additions: 0, deletions: 0, files: [], commits: { count: 1, subjects: ["Fix a"] } } })]);
  });

  it("keeps live and final agent diffs inside their turn activity", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } });
    model.handle({ type: "agent.event", event: { type: "command.started", threadId: "t", turnId: "turn", itemId: "c", command: "npm test" } });
    model.handle({ type: "agent.event", event: { type: "command.exited", threadId: "t", turnId: "turn", itemId: "c", exitCode: 0, output: "passed" } });
    model.previewWorkspaceDiff("turn", 1, {
      revision: "ignored",
      text: "preview diff",
      truncated: false,
      createdAt: new Date(1).toISOString(),
      files: [{ path: "src/view.ts", additions: 1, deletions: 0 }],
    });
    model.handle({ type: "agent.event", event: { type: "agent.message.completed", threadId: "t", turnId: "turn", itemId: "m", text: "Done" } });
    model.handle({
      type: "workspace.diff",
      diff: {
        revision: "turn",
        text: "final diff",
        truncated: false,
        createdAt: new Date(2).toISOString(),
        files: [{ path: "src/view.ts", additions: 2, deletions: 1 }],
      },
    });

    const timeline = model.snapshot().timeline;
    const commandIndex = timeline.findIndex((item) => item.id === "command:c");
    const diffIndex = timeline.findIndex((item) => item.id === "diff:turn");
    const messageIndex = timeline.findIndex((item) => item.id === "message:m");
    expect(commandIndex).toBeGreaterThanOrEqual(0);
    expect(diffIndex).toBe(commandIndex + 1);
    expect(messageIndex).toBe(diffIndex + 1);
    expect(timeline.filter((item) => item.id === "diff:turn")).toEqual([
      expect.objectContaining({ kind: "diff", turnId: "turn", text: "final diff", changes: expect.objectContaining({ additions: 2, deletions: 1 }) }),
    ]);
  });

  it("exposes pending approvals to the host and records their resolution", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 91, approvalKind: "item/commandExecution/requestApproval", details: { command: "npm test", cwd: "/repo", reason: "Verify the change" } } });

    expect(model.snapshot()).toMatchObject({
      canApprove: true,
      timeline: expect.arrayContaining([
        expect.objectContaining({
          kind: "approval",
          status: "pending",
          text: "Command: npm test\nWorking directory: /repo\nVerify the change",
          approval: expect.objectContaining({ requestId: 91, command: "npm test", cwd: "/repo", reason: "Verify the change" }),
        }),
      ]),
    });

    model.approvalSubmitting(91);
    expect(model.snapshot().timeline.find((item) => item.id === "approval:91")?.status).toBe("resolving");
    model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 91, decision: "accept" } });
    expect(model.snapshot().timeline.find((item) => item.id === "approval:91")?.status).toBe("approved");
    // A send that fails after the approval was resolved elsewhere does not reopen it.
    model.approvalFailed(91, "relay closed");
    expect(model.snapshot().timeline.find((item) => item.id === "approval:91")?.status).toBe("approved");
  });

  it("offers an answer again when the host refuses it, and only the one it names", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    for (const requestId of [1, 2]) model.handle({ type: "agent.event", event: { type: "approval.requested", requestId, approvalKind: "x", details: { command: "ls" } } });
    model.handle({ type: "agent.event", event: { type: "input.requested", requestId: "q1", toolUseId: "t", questions: [{ id: "a", header: "File", question: "Which?", options: [], multiSelect: false, allowFreeform: true }] } });
    model.approvalSubmitting(1);
    model.approvalSubmitting(2);
    model.inputSubmitting("q1");
    const status = (id: string) => model.snapshot().timeline.find((item) => item.id === id)?.status;
    model.handle({ type: "room.error", message: "That request is no longer open, or isn't the one the agent made. Nothing was answered.", decision: { kind: "approval", requestId: 1 } });
    expect([status("approval:1"), status("approval:2"), status("input:q1")]).toEqual(["pending", "resolving", "resolving"]);
    model.handle({ type: "room.error", message: "Slow down: too many requests", decision: { kind: "input", requestId: "q1" } });
    expect(status("input:q1")).toBe("pending");
    // An older host names none: the answer waits for the room to settle it, as before.
    model.handle({ type: "room.error", message: "The host is busy" });
    expect(status("approval:2")).toBe("resolving");
    expect(model.snapshot().timeline.filter((item) => item.kind === "error").map((item) => item.text)).toHaveLength(3);
  });

  it("marks a card allowed for the session, and shows a grant's answer to an unseen request as one line", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 1, approvalKind: "x", details: { command: "ls -la" } } });
    model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana", scope: "session", subject: "ls -la" } });
    expect(model.snapshot().timeline.find((item) => item.id === "approval:1")).toMatchObject({ status: "approved", approval: { actorName: "Ana", session: true } });
    model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 2, decision: "accept", actorName: "Ana", scope: "session", subject: "ls -la" } });
    expect(model.snapshot().timeline.find((item) => item.id === "approval:2")).toBeUndefined();
    expect(model.snapshot().timeline.at(-1)).toMatchObject({ kind: "system", text: "Ana's session grant allowed `ls -la`" });
  });

  it("carries a typed request's files to the timeline, and who decided to the settled card", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());
    const files = [{ path: "a.ts", change: "edit" as const, edits: [{ oldText: "a", newText: "b" }] }, { path: "x.bin", change: "future" }];
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 1, approvalKind: "claude.tool.Edit", details: { toolName: "Edit", summary: "Edit file: a.ts" }, request: { kind: "file-change", title: "Edit a.ts?", files: files as never } } });
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 2, approvalKind: "x", details: { command: "ls" } } });
    const approval = (id: number) => model.snapshot().timeline.find((item) => item.id === `approval:${id}`)?.approval;
    expect(approval(1)).toMatchObject({ kind: "file-change", heading: "Edit a.ts?", files: [files[0], { path: "x.bin", change: "unknown" }] });
    model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana" } });
    model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 2, decision: "decline" } });
    expect(approval(1)).toMatchObject({ actorName: "Ana", files: [files[0], { path: "x.bin", change: "unknown" }] });
    // An older host names nobody, and the card reads as it always did.
    expect(approval(2)?.actorName).toBeUndefined();
    expect(model.snapshot().timeline.find((item) => item.id === "approval:2")?.status).toBe("declined");
  });

  it("marks an approval the host had to cut, with roughly how much is missing", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 92, approvalKind: "claude.tool", details: { toolName: "Write", title: "Write file" }, truncated: true, omittedBytes: 700 * 1024 } });
    model.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 93, approvalKind: "x", details: { command: "ls" } } });
    const approval = (id: number) => model.snapshot().timeline.find((item) => item.id === `approval:${id}`)?.approval;
    expect(approval(92)).toMatchObject({ requestId: 92, truncated: true, omittedBytes: 700 * 1024 });
    expect(approval(93)).toMatchObject({ requestId: 93, truncated: false });
  });

  describe("settles decisions nobody made as expired", () => {
    const requested = (requestId: number): RoomServerMessage => ({ type: "agent.event", event: { type: "approval.requested", requestId, approvalKind: "x", details: { command: "npm test" } } });
    const question: RoomServerMessage = { type: "agent.event", event: { type: "input.requested", requestId: "q1", toolUseId: "t", questions: [{ id: "c", header: "Color", question: "Which color?", options: [], multiSelect: false, allowFreeform: true }] } };
    const turnCompleted = (status?: string): RoomServerMessage => ({ type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "turn", ...(status ? { status } : {}) } });
    const exited: RoomServerMessage = { type: "agent.event", event: { type: "agent.exited", exitCode: 1, signal: null } };
    const open = () => { const model = new ChatModel(); model.start("host"); model.handle(welcome()); return model; };
    const item = (model: ChatModel, id: string) => model.snapshot().timeline.find((entry) => entry.id === id) as (ReturnType<ChatModel["snapshot"]>["timeline"][number] & { expiredReason?: string }) | undefined;

    it("on turn.completed, naming a stopped turn", () => {
      const model = open();
      model.handle(requested(1));
      model.handle(turnCompleted());
      expect(item(model, "approval:1")).toMatchObject({ status: "expired", expiredReason: "Turn ended" });
      model.handle(requested(2));
      model.handle(turnCompleted("interrupted"));
      expect(item(model, "approval:2")).toMatchObject({ status: "expired", expiredReason: "Turn stopped" });
    });

    it("on agent.exited, approvals and questions alike", () => {
      const model = open();
      model.handle(requested(1));
      model.handle(question);
      model.handle(exited);
      expect(item(model, "approval:1")).toMatchObject({ status: "expired", expiredReason: "Agent exited" });
      expect(item(model, "input:q1")).toMatchObject({ status: "expired", expiredReason: "Agent exited" });
    });

    it("while sending, and a failed send afterwards does not reopen it", () => {
      const model = open();
      model.handle(requested(1));
      model.approvalSubmitting(1);
      model.handle(turnCompleted());
      expect(item(model, "approval:1")?.status).toBe("expired");
      model.approvalFailed(1, "relay closed");
      model.approvalSubmitting(1);
      expect(item(model, "approval:1")?.status).toBe("expired");
    });

    it("when the agent withdraws a request, but a person's stop is still 'cancelled'", () => {
      const model = open();
      model.handle(requested(1));
      model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "cancel", withdrawn: true, reason: "Codex resolved it" } });
      expect(item(model, "approval:1")).toMatchObject({ status: "expired", expiredReason: "Codex resolved it" });
      // A late resolved for an already-expired item just re-sets it.
      model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "cancel", withdrawn: true } });
      expect(item(model, "approval:1")).toMatchObject({ status: "expired", expiredReason: "Withdrawn" });
      model.handle(requested(2));
      model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 2, decision: "cancel" } });
      expect(item(model, "approval:2")?.status).toBe("cancelled");
      model.handle(question);
      model.handle({ type: "agent.event", event: { type: "input.cancelled", requestId: "q1", withdrawn: true } });
      expect(item(model, "input:q1")).toMatchObject({ status: "expired", expiredReason: "Withdrawn" });
    });

    it("after replaying a history where the request was never resolved", () => {
      const model = new ChatModel();
      model.start("join");
      model.handle({ ...welcome(), epoch: "epoch-1", history: true } as RoomServerMessage);
      model.handle({ type: "room.history", epoch: "epoch-1", done: true, entries: [
        { seq: 1, at: 1_000, message: { type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } } },
        { seq: 2, at: 1_100, message: requested(7) },
        { seq: 3, at: 1_200, message: turnCompleted() },
      ] });
      expect(item(model, "approval:7")?.status).toBe("expired");
    });

    it("corrects the guess when a fixed host's cancel arrives after the turn ended", () => {
      const model = open();
      model.handle(requested(1));
      model.handle(turnCompleted());
      model.approvalFailed(1, "relay closed");
      expect(item(model, "approval:1")?.status).toBe("expired");
      model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "cancel", actorName: "Ana" } });
      expect(item(model, "approval:1")).toMatchObject({ status: "cancelled", approval: { actorName: "Ana" } });
    });

    it("places a question in the one running turn", () => {
      const model = open();
      model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } });
      model.handle(question);
      expect(item(model, "input:q1")).toMatchObject({ status: "pending", turnId: "turn" });
    });

    it("leaves decided ones alone", () => {
      const model = open();
      model.handle(requested(1));
      model.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "accept" } });
      model.handle(turnCompleted());
      expect(item(model, "approval:1")).toMatchObject({ status: "approved" });
      expect(item(model, "approval:1")?.expiredReason).toBeUndefined();
    });
  });

  it("reads approvals with the shared approvalView, as the CLI does", () => {
    const events: Array<Extract<AgentEvent, { type: "approval.requested" }>> = [
      { type: "approval.requested", requestId: 1, approvalKind: "execCommandApproval", details: { command: ["npm", "test"], cwd: " /repo " } },
      { type: "approval.requested", requestId: 2, approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "1. Fix" } } },
      { type: "approval.requested", requestId: 3, approvalKind: "claude.tool.Write", details: { toolName: "Write", summary: "Write file: x", truncated: true } },
    ];
    const model = new ChatModel();
    model.start("host");
    model.handle(welcome());
    for (const event of events) model.handle({ type: "agent.event", event });
    const approvals = model.snapshot().timeline.filter((item) => item.kind === "approval");
    expect(approvals[0]?.text).toBe("Command: npm test\nWorking directory: /repo");
    expect(approvals.map((item) => item.approval)).toMatchObject([
      { command: "npm test", isPlan: false, kind: "command" },
      { plan: "1. Fix", isPlan: true, kind: "plan" },
      { summary: "Write file: x", isPlan: false, kind: "file-change", truncated: true },
    ]);
    for (const [index, event] of events.entries()) {
      const view = approvalView(event);
      expect(approvals[index]?.approval).toMatchObject({ isPlan: view.isPlan, kind: view.kind, ...(view.command ? { command: view.command } : {}), ...(view.plan ? { plan: view.plan } : {}) });
    }
  });

  it("stops showing a turn as running when the agent exits mid-turn", () => {
    const model = new ChatModel();
    model.start("host");
    model.handle({ ...welcome(), selfId: "host" } as RoomServerMessage);
    model.handle({ type: "prompt.started", prompt });
    model.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } });
    model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r", text: "Reading" } });
    expect(model.snapshot().activeTurnIds).toEqual(["turn"]);
    model.handle({ type: "agent.event", event: { type: "agent.exited", exitCode: 1, signal: null } });

    const snapshot = model.snapshot();
    expect(snapshot.activeTurnIds).toEqual([]);
    expect(snapshot.activePrompt).toBeUndefined();
    expect(snapshot.timeline.find((item) => item.id === "reasoning:turn")?.status).toBe("completed");
  });

  it("only exposes participant approval controls after reviewer capability is granted", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle(welcome());
    expect(model.snapshot().canApprove).toBe(false);
    model.handle({ type: "participant.capabilities", participantId: "participant", capabilities: ["viewer", "prompter", "reviewer"] });
    expect(model.snapshot().canApprove).toBe(true);
  });

  it("groups multiple reasoning items from one turn into one timeline entry", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r1", text: "Inspecting files" } });
    model.handle({ type: "agent.event", event: { type: "agent.reasoning.completed", threadId: "t", turnId: "turn", itemId: "r1", text: "Inspecting files" } });
    model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r2", text: "Checking tests" } });

    const reasoning = model.snapshot().timeline.filter((item) => item.kind === "reasoning");
    expect(reasoning).toEqual([
      expect.objectContaining({ id: "reasoning:turn", text: "Inspecting files\n\nChecking tests", status: "running" }),
    ]);
  });

  it("labels thinking with a headline and the time spent thinking", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-07T12:00:00.000Z") });
    try {
      const model = new ChatModel();
      model.handle(welcome());
      const reasoning = () => model.snapshot().timeline.find((item) => item.kind === "reasoning");
      model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r1", text: "**Inspecting the lease**\n\nIt has no pid." } });
      expect(reasoning()).toMatchObject({ headline: "Inspecting the lease", status: "running" });
      expect(reasoning()?.durationMs).toBeUndefined();
      vi.advanceTimersByTime(3_000);
      model.handle({ type: "agent.event", event: { type: "agent.reasoning.completed", threadId: "t", turnId: "turn", itemId: "r1", text: "" } });
      vi.advanceTimersByTime(10_000);
      model.handle({ type: "agent.event", event: { type: "agent.reasoning.delta", threadId: "t", turnId: "turn", itemId: "r2", text: "**Planning the fix**" } });
      vi.advanceTimersByTime(2_000);
      model.handle({ type: "agent.event", event: { type: "agent.reasoning.completed", threadId: "t", turnId: "turn", itemId: "r2", text: "**Planning the fix**" } });
      // Thinking took 5s of the 15s: the command in between isn't counted.
      expect(reasoning()).toMatchObject({ headline: "Planning the fix", status: "completed", durationMs: 5_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps nonfatal room errors from breaking the connection or flooding the timeline", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({ type: "room.error", message: "Collaboration rate limit exceeded" });
    model.handle({ type: "room.error", message: "Collaboration rate limit exceeded" });

    const state = model.snapshot();
    expect(state.connection).toBe("connected");
    expect(state.timeline.filter((item) => item.kind === "error")).toEqual([
      expect.objectContaining({ text: "Collaboration rate limit exceeded" }),
    ]);
  });

  it("marks fatal room errors as connection failures", () => {
    const model = new ChatModel();
    model.handle(welcome());
    model.handle({ type: "room.error", message: "Invalid room token", fatal: true });

    expect(model.snapshot()).toMatchObject({ connection: "error" });
  });
});

describe("chat-snapshot.ts", () => {
  // The webview type program compiles chat-snapshot.ts through webview-protocol.ts, so it must stay
  // a type-only leaf: no runtime code and no imports other than type imports.
  it("stays a type-only module", () => {
    const source = readFileSync(path.resolve(__dirname, "chat-snapshot.ts"), "utf8");
    const imports = source.split(/\r?\n/).filter((line) => /^\s*import\b|^\s*export\b.*\bfrom\b/.test(line));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type \{[^}]*\} from "@multicode\/protocol";$/);
    expect(source).not.toMatch(/^\s*(export\s+)?(const|let|var|function|class|enum)\b/m);
  });
});

describe("ChatModel agent policy statement", () => {
  const capabilities = { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true };
  const policy = (enforcement: "full" | "partial", mode = "ask"): AgentPolicySummary => ({
    version: 1,
    enforcement,
    withoutApproval: [mode === "auto-edit" ? "File edits inside the workspace (not protected paths)" : "Reading workspace files"],
    alwaysAsks: ["Shell commands"],
    neverAllowed: [],
    ...(enforcement === "partial" ? { warnings: ["Anyone who can prompt can read the host's files; the host's Codex does not offer MultiCode's read sandbox (an older Codex needs an update)"] } : {}),
  });
  const config = (statement?: AgentPolicySummary, permissionMode?: "ask" | "auto-edit"): AgentConfig => ({
    provider: "claude", displayName: "Claude", models: [], capabilities, ...(permissionMode ? { permissionMode } : {}), ...(statement ? { policy: statement } : {}),
  });
  const warnings = (model: ChatModel) => model.snapshot().timeline.filter((item) => item.kind === "system" && item.status === "warning").map((item) => item.text);

  it("keeps policy warnings as a notice and says them in the conversation once", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle({ ...welcome(), agentConfig: config(policy("partial")) } as RoomServerMessage);
    expect(model.snapshot().agentConfig?.policy?.warnings).toEqual([expect.stringContaining("an older Codex needs an update")]);
    expect(warnings(model)).toHaveLength(1);
    model.handle({ type: "agent.config", config: config(policy("partial")) });
    expect(warnings(model)).toHaveLength(1);
    // The snapshot is a copy.
    model.snapshot().agentConfig?.policy?.warnings?.push("x");
    expect(model.snapshot().agentConfig?.policy?.warnings).toHaveLength(1);
  });

  it("shows no notice when the host sends no policy", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle({ ...welcome(), agentConfig: config() } as RoomServerMessage);
    expect(model.snapshot().agentConfig?.policy).toBeUndefined();
    expect(warnings(model)).toEqual([]);
  });

  it("updates the statement when the mode changes", () => {
    const model = new ChatModel();
    model.start("join");
    model.handle({ ...welcome(), agentConfig: config(policy("full"), "ask") } as RoomServerMessage);
    model.handle({ type: "agent.config", config: config(policy("full", "auto-edit"), "auto-edit") });
    expect(model.snapshot().agentConfig?.policy?.withoutApproval).toEqual(["File edits inside the workspace (not protected paths)"]);
    expect(warnings(model)).toEqual([]);
  });
});
