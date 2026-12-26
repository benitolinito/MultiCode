import { describe, expect, it } from "vitest";
import { agentPolicySummary } from "@multicode/agent-adapters";
import { approvalView, describeAgentPolicy, reservedCommandNames, type AgentConfig, type AgentEvent, type QueuedPrompt, type RoomParticipant, type RoomServerMessage } from "@multicode/protocol";
import { can, filesFromPatch, livePlan, selfUsage, unwrapShellCommand as shellCommand } from "@multicode/protocol/room-reducer";
import { append, applyLogLine, applyUiEvent, availableCommands, discardChoices, findInTranscript, initialSession, latestThinking, liveThinking, policyNotice, rewindChoices, rewindRefusal, maxTranscriptChars, maxTranscriptItems, trimTranscript, undoRequest, type SessionState } from "./session-model.js";

const host: RoomParticipant = { id: "host", name: "Ada", joinedAt: "", host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] };
const prompt = (text: string, participantId = "host", participantName = "Ada"): QueuedPrompt => ({ promptId: text, participantId, participantName, text, submittedAt: "" });
const room = (state: SessionState, message: RoomServerMessage, now = 0) => applyUiEvent(state, { kind: "room", message }, now);
const agent = (state: SessionState, event: AgentEvent, now = 0) => room(state, { type: "agent.event", event }, now);
const base = { threadId: "t", turnId: "turn" };
/** The open approvals as the TUI shows them: the shared approval views. */
const approvals = (state: SessionState) => state.room.approvals.map((approval) => approval.view);

function hosting(): SessionState {
  return applyUiEvent(initialSession({ title: "Hosting with Codex" }), { kind: "hosting", self: host, roomCode: "ABCDE-FGHIJ" });
}

describe("session model", () => {
  it("keeps a bounded transcript, dropping only what the terminal has printed", () => {
    const line = (text: string) => ({ kind: "message" as const, text });
    const many = append(initialSession(), ...Array.from({ length: maxTranscriptItems + 10 }, (_, index) => line(String(index))));
    expect(trimTranscript(many, 0)).toBe(many);
    expect(trimTranscript(many, 4)).toMatchObject({ dropped: 4 });
    const trimmed = trimTranscript(many, many.nextId);
    const dropped = maxTranscriptItems + 10 - trimmed.transcript.length;
    expect(trimmed.transcript).toHaveLength(maxTranscriptItems * 2 / 3);
    expect(trimmed).toMatchObject({ dropped, nextId: many.nextId });
    expect(trimmed.transcript[0]).toMatchObject({ id: dropped + 1, text: String(dropped) });
    expect(trimTranscript(trimmed, trimmed.nextId)).toBe(trimmed);
    const long = append(initialSession(), line("a".repeat(maxTranscriptChars / 2)), line("b".repeat(maxTranscriptChars / 2)), line("c"));
    expect(trimTranscript(long, long.nextId).transcript.map((item) => item.id)).toEqual([2, 3]);
  });

  it("trusts the welcome over a replayed turn that never finished", () => {
    const welcome = { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], epoch: "epoch-1", history: true } as RoomServerMessage;
    let state = room(initialSession(), welcome, 100_000);
    state = room(state, { type: "room.history", epoch: "epoch-1", done: true, entries: [{ seq: 1, at: 1_000, message: { type: "prompt.started", prompt: prompt("Fix the tests") } }] }, 100_000);
    expect(state.room.activePrompt).toBeNull();
    expect(state.room.activePromptStartedAt).toBeUndefined();
  });

  it("prints a late joiner's history once, timed as it happened", () => {
    const welcome = { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host], activePrompt: prompt("Fix the tests"), queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], epoch: "epoch-1", history: true } as RoomServerMessage;
    let state = room(initialSession(), welcome, 100_000);
    expect(state.transcript.some((item) => item.kind === "prompt")).toBe(false);
    state = room(state, { type: "room.history", epoch: "epoch-1", done: true, truncated: true, entries: [
      { seq: 1, at: 1_000, message: { type: "prompt.started", prompt: prompt("Fix the tests") } },
      { seq: 2, at: 1_000, message: { type: "agent.event", event: { type: "turn.started", ...base } } },
      { seq: 3, at: 2_000, message: { type: "agent.event", event: { type: "command.started", ...base, itemId: "c", command: "npm test" } } },
      { seq: 4, at: 3_500, message: { type: "agent.event", event: { type: "command.exited", ...base, itemId: "c", exitCode: 0, output: "ok" } } },
    ] }, 100_000);
    expect(state.transcript.filter((item) => item.kind === "prompt")).toHaveLength(1);
    expect(state.transcript).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Earlier conversation not shown" }), expect.objectContaining({ name: "Shell", durationMs: 1_500 })]));
  });

  it("shows the running prompt once after a truncated first replay, and not again on reconnect", () => {
    const welcome = { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host], activePrompt: prompt("Fix the tests"), queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], epoch: "epoch-1", history: true } as RoomServerMessage;
    const turnOnly: RoomServerMessage = { type: "room.history", epoch: "epoch-1", done: true, truncated: true, entries: [{ seq: 9, at: 1_000, message: { type: "agent.event", event: { type: "turn.started", ...base } } }] };
    let state = room(room(initialSession(), welcome, 100_000), turnOnly, 100_000);
    const prompts = () => state.transcript.filter((item) => item.kind === "prompt").map((item) => item.kind === "prompt" && item.text);
    expect(prompts()).toEqual(["Fix the tests"]);
    expect(state.room.activePrompt?.promptId).toBe("Fix the tests");
    expect(state.room.activePromptStartedAt).toBe(100_000);
    // The reconnect's history picks up after what this client saw, so it lacks the prompt's start.
    state = room(room(state, welcome, 200_000), { type: "room.history", epoch: "epoch-1", done: true, entries: [] }, 200_000);
    expect(prompts()).toEqual(["Fix the tests"]);
    expect(state.room.activePromptStartedAt).toBe(100_000);
    expect(state.transcript.filter((item) => item.kind === "log" && item.text.startsWith("Joined room"))).toHaveLength(2);
  });

  it("strips terminal escape sequences from what other participants send", () => {
    let state = hosting();
    state = room(state, { type: "prompt.queued", position: 1, prompt: prompt("queued\u001B]52;c;aGk=\u0007 text", "p", "Eve\u001B[2J") });
    state = room(state, { type: "prompt.started", prompt: prompt("run\u001B]0;owned\u0007 this\u009b2J", "p", "Eve") });
    expect(state.room.queue[0]?.text).toBe("queued text");
    expect(state.room.queue[0]?.participantName).toBe("Eve");
    expect(state.transcript.at(-1)).toEqual(expect.objectContaining({ kind: "prompt", text: "run this" }));
  });

  it("says how many images came with a prompt", () => {
    const state = room(hosting(), { type: "prompt.started", prompt: { ...prompt("Look"), attachments: [{ kind: "image", mediaType: "image/png", bytes: 10 }, { kind: "image", mediaType: "image/webp", bytes: 20 }] } });
    expect(state.transcript.at(-1)).toEqual(expect.objectContaining({ kind: "prompt", text: "Look", images: 2 }));
  });

  it("shows the agent settings a handed-over room came with as plain text", () => {
    const self = { id: "h", name: "Ben", joinedAt: "", host: true, synced: true, capabilities: ["viewer" as const] };
    const agentConfig = { provider: "claude" as const, displayName: "Claude Code\u001B]0;owned\u0007", model: "opus\u009b2J", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true } };
    const state = applyUiEvent(initialSession(), { kind: "hosting", self, roomCode: "ROOM1-CODE2", agentConfig });
    expect(state.room.agentConfig).toMatchObject({ displayName: "Claude Code", model: "opus" });
    expect(state.transcript.at(-1)).toMatchObject({ text: "Room ROOM1-CODE2 is open · Claude Code is ready" });
  });

  it("tells the host /quit ends the room for everyone, and offers only the host the invite commands", () => {
    const hosting = applyUiEvent(initialSession(), { kind: "hosting", self: { id: "h", name: "Ben", joinedAt: "", host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] }, roomCode: "ROOM1-CODE2" });
    const commands = availableCommands(hosting);
    expect(commands.find((command) => command.name === "/quit")?.description).toBe("End the room for everyone");
    expect(commands.map((command) => command.name)).toEqual(expect.arrayContaining(["/reviewer-invite", "/viewer-invite"]));
    const following = availableCommands(initialSession());
    expect(following.find((command) => command.name === "/quit")?.description).toBe("Leave the room");
    expect(following.map((command) => command.name)).not.toContain("/viewer-invite");
  });

  it("keeps the latest context measurement and offers /compact where the agent runs it", () => {
    let state = hosting();
    state = agent(state, { type: "context.usage", threadId: "t", usedTokens: 150_000, windowTokens: 200_000 });
    expect(state.room.context).toEqual({ usedTokens: 150_000, windowTokens: 200_000 });
    const claude: AgentConfig = { provider: "claude", displayName: "Claude", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true } };
    expect(availableCommands({ room: { ...state.room, agentConfig: claude } }).map((command) => command.name)).toContain("/compact");
    const codex: AgentConfig = { ...claude, provider: "codex", displayName: "Codex" };
    // A Codex room hosted by an older CLI can't compact; one that says so can.
    expect(availableCommands({ room: { ...state.room, agentConfig: codex } }).map((command) => command.name)).not.toContain("/compact");
    expect(availableCommands({ room: { ...state.room, agentConfig: { ...codex, capabilities: { ...codex.capabilities, compaction: true } } } }).map((command) => command.name)).toContain("/compact");
  });

  it("shows the agent's checklist while it works and keeps it in the transcript when the turn ends", () => {
    let state = hosting();
    state = agent(state, { type: "turn.started", ...base });
    state = agent(state, { type: "plan.updated", ...base, items: [{ text: "Fix", status: "in_progress" }, { text: "Test", status: "pending" }] });
    state = agent(state, { type: "plan.updated", ...base, items: [{ text: "Fix", status: "completed" }, { text: "Test", status: "in_progress" }] });
    expect(livePlan(state.room)).toEqual([{ text: "Fix", status: "completed" }, { text: "Test", status: "in_progress" }]);
    state = agent(state, { type: "turn.completed", ...base });
    expect(livePlan(state.room)).toBeUndefined();
    expect(state.transcript.slice(-2)).toMatchObject([{ kind: "plan", items: [{ text: "Fix" }, { text: "Test" }] }, { kind: "turn" }]);
  });

  it("shows a transient agent status on the working line, clears it, and keeps a persistent one as a line", () => {
    let state = hosting();
    state = agent(state, { type: "turn.started", ...base });
    state = agent(state, { type: "agent.status", ...base, kind: "retrying", text: "Claude API 529 error", transient: true, until: 5_000 });
    expect(state.status).toEqual({ kind: "retrying", text: "Claude API 529 error", until: 5_000 });
    const lines = state.transcript.length;
    state = agent(state, { type: "agent.status", ...base, kind: "retrying", text: "", transient: true });
    expect(state.status).toBeUndefined();
    state = agent(state, { type: "agent.status", ...base, kind: "rate-limited", text: "Claude usage limit reached", transient: true, tone: "warning" });
    expect(state.status).toMatchObject({ tone: "warning" });
    expect(state.transcript).toHaveLength(lines);
    state = agent(state, { type: "agent.status", ...base, kind: "warning", text: "Plan near its limit", tone: "warning" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "event", tone: "warning", text: "Plan near its limit" });
    expect(state.status).toBeDefined();
    state = agent(state, { type: "turn.completed", ...base });
    expect(state.status).toBeUndefined();
    state = agent(state, { type: "agent.status", ...base, kind: "retrying", text: "Again", transient: true });
    state = agent(state, { type: "agent.exited", exitCode: 1, signal: null });
    expect(state.status).toBeUndefined();
    // A future kind is shown like any other.
    state = agent(state, { type: "agent.status", ...base, kind: "something-new", text: "New" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "event", tone: "muted", text: "New" });
  });

  it("turns a prompt, streamed reply, tool call, and turn end into transcript entries", () => {
    let state = hosting();
    state = room(state, { type: "prompt.queued", prompt: prompt("Fix the tests"), position: 1 });
    state = room(state, { type: "prompt.started", prompt: prompt("Fix the tests") }, 1_000);
    expect(state.room.queue).toEqual([]);
    state = agent(state, { type: "agent.message.delta", ...base, itemId: "m1", text: "Looking " });
    state = agent(state, { type: "agent.message.delta", ...base, itemId: "m1", text: "now." });
    expect(state.room.streams[0]?.text).toBe("Looking now.");
    state = agent(state, { type: "agent.message.completed", ...base, itemId: "m1", text: "" });
    state = agent(state, { type: "command.started", ...base, itemId: "c1", command: "npm   test" }, 2_000);
    state = agent(state, { type: "command.output", ...base, itemId: "c1", text: "18 passed\n" });
    expect(state.room.tools).toHaveLength(1);
    state = agent(state, { type: "command.exited", ...base, itemId: "c1", exitCode: 0 }, 3_500);
    state = agent(state, { type: "turn.completed", ...base, status: "completed" }, 6_000);

    const kinds = state.transcript.map((item) => item.kind);
    expect(kinds).toEqual(["banner", "log", "prompt", "message", "tool", "turn"]);
    expect(state.transcript[2]).toMatchObject({ author: "Ada", self: true, text: "Fix the tests" });
    expect(state.transcript[3]).toMatchObject({ text: "Looking now." });
    expect(state.transcript[4]).toMatchObject({ name: "Shell", detail: "npm test", status: "completed", output: "18 passed\n", durationMs: 1_500 });
    expect(state.transcript[5]).toMatchObject({ durationMs: 5_000 });
    expect(state.room.activePrompt).toBeNull();
    expect(state.room.tools).toEqual([]);
  });

  it("stops working when the agent exits mid-turn", () => {
    let state = hosting();
    state = room(state, { type: "prompt.started", prompt: prompt("Fix the tests") }, 1_000);
    state = agent(state, { type: "turn.started", ...base }, 1_000);
    state = agent(state, { type: "agent.message.delta", ...base, itemId: "m1", text: "Halfway" });
    state = agent(state, { type: "command.started", ...base, itemId: "c1", command: "npm test" }, 2_000);
    state = agent(state, { type: "agent.exited", exitCode: 1, signal: null }, 3_000);
    expect(state.room.activePrompt).toBeNull();
    expect(state.room.activeTurns).toEqual([]);
    expect(state.room.streams).toEqual([]);
    expect(state.room.tools).toEqual([]);
    // Output that arrives after the tool was settled is not kept.
    expect(agent(state, { type: "command.output", ...base, itemId: "c1", text: "late" }).outputs).toEqual({});
    expect(state.transcript.slice(-3)).toMatchObject([{ kind: "message", text: "Halfway" }, { kind: "tool", status: "interrupted", durationMs: 1_000 }, { kind: "log", level: "error", text: "The agent exited (exit 1)" }]);
  });

  it("tracks pending approvals and records how they were resolved", () => {
    let state = hosting();
    state = agent(state, { type: "approval.requested", requestId: 7, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "npm run build" }, reason: "Check the build" } });
    expect(approvals(state)[0]).toMatchObject({ requestId: 7, heading: "Run this command?", command: "npm run build", reason: "Check the build", isPlan: false, truncated: false });
    state = agent(state, { type: "approval.requested", requestId: 8, approvalKind: "claude.tool", details: { toolName: "Write", title: "Write file" }, truncated: true, omittedBytes: 800_000 });
    expect(approvals(state)[1]).toMatchObject({ requestId: 8, truncated: true, omittedBytes: 800_000 });
    state = agent(state, { type: "approval.resolved", requestId: 8, decision: "decline" });
    state = agent(state, { type: "approval.resolved", requestId: 7, decision: "decline" });
    expect(state.room.approvals).toEqual([]);
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "denied", text: "npm run build" });
  });

  it("shows a session grant being made, and the requests it answers that the room never saw", () => {
    let state = hosting();
    state = agent(agent(state, { type: "approval.requested", requestId: 1, approvalKind: "x", details: { command: "ls -la" } }), { type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana", scope: "session", subject: "ls -la" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "approved", text: "ls -la · for this session · Ana" });
    state = agent(state, { type: "approval.resolved", requestId: 2, decision: "accept", actorName: "Ana", scope: "session", subject: "ls -la" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "approved", text: "Ana's session grant allowed `ls -la`" });
  });

  it("names who decided an approval or answered a question, and nobody when an older host doesn't say", () => {
    let state = hosting();
    const ask = (requestId: number): AgentEvent => ({ type: "approval.requested", requestId, approvalKind: "x", details: { command: "npm test" } });
    state = agent(agent(state, ask(1)), { type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "approved", text: "npm test · Ana" });
    state = agent(agent(state, ask(2)), { type: "approval.resolved", requestId: 2, decision: "cancel", actorName: "Ben" });
    expect(state.transcript.at(-1)).toMatchObject({ outcome: "stopped", text: "npm test · Ben" });
    state = agent(agent(state, ask(3)), { type: "approval.resolved", requestId: 3, decision: "decline" });
    expect(state.transcript.at(-1)).toMatchObject({ outcome: "denied", text: "npm test" });
    const question = { id: "q", header: "Color", question: "Which?", options: [], multiSelect: false, allowFreeform: true };
    state = agent(state, { type: "input.requested", requestId: "i1", toolUseId: "t", questions: [question] });
    state = agent(state, { type: "input.answered", requestId: "i1", answers: { q: "Red" }, actorName: "Ana" });
    expect(state.transcript.at(-1)).toMatchObject({ outcome: "answered", text: "Color: Red · Ana" });
    state = agent(state, { type: "input.requested", requestId: "i2", toolUseId: "t", questions: [question] });
    state = agent(state, { type: "input.cancelled", requestId: "i2", reason: "Skipped", actorName: "Ben" });
    expect(state.transcript.at(-1)).toMatchObject({ outcome: "skipped", text: "Color · Ben" });
    state = agent(state, { type: "input.requested", requestId: "i3", toolUseId: "t", questions: [question] });
    state = agent(state, { type: "input.answered", requestId: "i3", answers: { q: "Blue" } });
    expect(state.transcript.at(-1)).toMatchObject({ text: "Color: Blue" });
  });

  it("keeps a typed request's files and button labels on the pending approval", () => {
    const files = [{ path: "a.ts", change: "create" as const, content: "x" }];
    const options = [{ id: "accept", decision: "accept" as const, label: "Approve plan" }];
    const state = agent(hosting(), { type: "approval.requested", requestId: 1, approvalKind: "x", details: {}, request: { kind: "file-change", title: "Write a.ts?", files, options } });
    expect(approvals(state)[0]).toMatchObject({ requestId: 1, heading: "Write a.ts?", isPlan: false, files, options });
  });

  it("reads approvals with the shared approvalView, shell-quoting an array command", () => {
    const events: Array<Extract<AgentEvent, { type: "approval.requested" }>> = [
      { type: "approval.requested", requestId: 1, approvalKind: "execCommandApproval", details: { command: ["bash", "-lc", "rm -rf x; ls"], cwd: " /repo " } },
      { type: "approval.requested", requestId: 2, approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "1. Fix" } } },
      { type: "approval.requested", requestId: 3, approvalKind: "item/fileChange/requestApproval", details: { title: "Edit files", summary: "Edit files", description: "Needs write access" } },
    ];
    let state = hosting();
    for (const event of events) state = agent(state, event);
    expect(approvals(state)).toMatchObject([
      { requestId: 1, heading: "Run this command?", command: "bash -lc 'rm -rf x; ls'", cwd: "/repo", isPlan: false },
      { requestId: 2, heading: "Approve this plan?", plan: "1. Fix", isPlan: true },
      { requestId: 3, heading: "Edit files", reason: "Needs write access", isPlan: false },
    ]);
    expect(approvals(state)).toEqual(events.map((event) => approvalView(event)));
    // Nobody decided a withdrawn request: it expired. A person's stop still reads as stopped.
    state = agent(state, { type: "approval.resolved", requestId: 1, decision: "cancel", withdrawn: true, reason: "Codex resolved it" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "expired", text: "bash -lc 'rm -rf x; ls' · Codex resolved it" });
    state = agent(state, { type: "approval.resolved", requestId: 2, decision: "cancel" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "stopped", text: "Plan" });
  });

  it("shows a plan sent back with who asked for which changes, with terminal controls taken out", () => {
    let state = agent(hosting(), { type: "approval.requested", requestId: 2, approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "1. Fix" } } });
    state = agent(state, { type: "approval.resolved", requestId: 2, decision: "decline", actorName: "Ana", feedback: "Use SQLite\u001b[2J, not JSON" });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "decision", outcome: "denied", text: expect.stringMatching(/^Plan · Ana asked for changes: Use SQLite.*, not JSON$/) });
    expect(JSON.stringify(state.transcript.at(-1))).not.toContain("\u001b");
  });

  describe("settles decisions nobody made as expired", () => {
    const question: AgentEvent = { type: "input.requested", requestId: "q1", toolUseId: "t", questions: [{ id: "c", header: "Color", question: "Which color?", options: [], multiSelect: false, allowFreeform: true }] };
    const requested = (requestId: number): AgentEvent => ({ type: "approval.requested", requestId, approvalKind: "x", details: { command: "npm test" } });
    const decisions = (state: SessionState) => state.transcript.filter((item) => item.kind === "decision");

    it("on turn.completed, one expired line per open approval", () => {
      let state = agent(hosting(), requested(1));
      state = agent(state, { type: "turn.completed", ...base, status: "interrupted" });
      expect(state.room.approvals).toEqual([]);
      expect(decisions(state)).toMatchObject([{ outcome: "expired", text: "npm test · Turn stopped" }]);
    });

    it("on agent.exited, clearing approvals and questions", () => {
      let state = agent(agent(hosting(), requested(1)), question);
      state = agent(state, { type: "agent.exited", exitCode: 1, signal: null });
      expect(state.room.approvals).toEqual([]);
      expect(state.room.questions).toEqual([]);
      expect(decisions(state)).toMatchObject([{ outcome: "expired", text: "npm test · Agent exited" }, { outcome: "expired", text: "Color · Agent exited" }]);
      expect(state.transcript.at(-1)).toMatchObject({ kind: "log", level: "error" });
    });

    it("when the agent withdraws a question, but not when someone skips it", () => {
      let state = agent(hosting(), question);
      state = agent(state, { type: "input.cancelled", requestId: "q1", withdrawn: true });
      expect(decisions(state)).toMatchObject([{ outcome: "expired", text: "Color · Withdrawn" }]);
      state = agent(agent(state, question), { type: "input.cancelled", requestId: "q1", reason: "Skipped by Ada" });
      expect(decisions(state).at(-1)).toMatchObject({ outcome: "skipped", text: "Color · Skipped by Ada" });
      expect(decisions(agent(state, { type: "turn.completed", ...base }))).toHaveLength(2);
    });

    it("and prints nothing more when a fixed host's cancel arrives after the turn ended", () => {
      let state = agent(agent(hosting(), requested(1)), { type: "turn.completed", ...base });
      const before = state.transcript.length;
      state = agent(state, { type: "approval.resolved", requestId: 1, decision: "cancel", actorName: "Ada" });
      state = agent(agent(state, question), { type: "agent.exited", exitCode: 0, signal: null });
      state = agent(state, { type: "input.cancelled", requestId: "q1", withdrawn: true });
      expect(state.transcript.slice(before).map((item) => item.kind === "decision" ? item.text : item.kind)).toEqual(["Color · Agent exited", "event"]);
    });

    it("lists the turn's settled output, then its expired lines, then its end (the reducer's fact order)", () => {
      let state = agent(agent(hosting(), { type: "turn.started", ...base }), { type: "agent.message.delta", ...base, itemId: "m", text: "Halfway" });
      state = agent(agent(state, requested(1)), { type: "turn.completed", ...base });
      expect(state.transcript.slice(-3).map((item) => item.kind)).toEqual(["message", "decision", "turn"]);
    });
  });

  it("follows the queue, participants, and roles for a joining participant", () => {
    const viewer: RoomParticipant = { id: "p2", name: "Grace", joinedAt: "", host: false, synced: true, capabilities: ["viewer"] };
    let state = room(initialSession(), {
      type: "room.welcome", roomId: "ABCDEFGHJK", selfId: "p2", participants: [host, viewer], activePrompt: null,
      queue: [prompt("Later")], latestDiff: null, latestCheckpoint: null, collabHistory: [],
    });
    expect(state.room.localRole).toBe("participant");
    expect(state.room.roomCode).toBe("ABCDE-FGHJK");
    expect(state.room.queue).toHaveLength(1);
    expect(can(state.room, "prompter")).toBe(false);
    state = room(state, { type: "participant.capabilities", participantId: "p2", capabilities: ["viewer", "prompter"] });
    expect(can(state.room, "prompter")).toBe(true);
    expect(can(state.room, "reviewer")).toBe(false);
    expect(state.transcript.at(-1)).toMatchObject({ kind: "event", text: "You are now a prompter" });
    state = room(state, { type: "prompt.removed", promptId: "Later" });
    expect(state.room.queue).toEqual([]);
    expect(availableCommands(state).map((command) => command.name)).not.toContain("/undo");
  });

  it("offers /undo to a reviewer, for the turn the host names, and says when there is nothing to undo", () => {
    const reviewer: RoomParticipant = { id: "p2", name: "Grace", joinedAt: "", host: false, synced: true, capabilities: ["viewer", "prompter", "reviewer"] };
    let state = room(initialSession(), { type: "room.welcome", roomId: "ABCDEFGHJK", selfId: "p2", participants: [host, reviewer], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] });
    const names = availableCommands(state).map((command) => command.name);
    expect(names).toContain("/undo");
    expect(names).not.toContain("/limit");
    expect(undoRequest(state)).toEqual({ notice: "Nothing to undo" });
    state = agent(state, { type: "turn.started", ...base });
    state = agent(state, { type: "turn.completed", ...base });
    // A host that predates naming the target: the last turn.
    expect(undoRequest(state)).toEqual({ line: "/undo turn", notice: "Undoing the last turn…" });
    state = agent(state, { type: "workspace.undoable", turnId: "turn", author: "Bob" });
    expect(undoRequest(state)).toEqual({ line: "/undo turn", notice: "Undoing the turn Bob prompted…" });
    state = agent(state, { type: "workspace.action.applied", action: "undo-turn", actorName: "Grace", turnId: "turn", paths: ["a.ts"], skipped: [] });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "event", text: "Grace undid the last turn, restoring 1 file" });
    state = agent(state, { type: "workspace.undoable", turnId: null });
    expect(undoRequest(state)).toEqual({ notice: "Nothing to undo" });
    state = room(state, { type: "participant.capabilities", participantId: "p2", capabilities: ["viewer", "prompter"] });
    expect(availableCommands(state).map((command) => command.name)).not.toContain("/undo");
  });

  it("offers /rewind and /discard to the host and reviewers, only with a host that takes them, and /rewind only while nothing runs", () => {
    const welcome = (capabilities: RoomParticipant["capabilities"], features?: string[]) => room(initialSession(), { type: "room.welcome", roomId: "ABCDEFGHJK", selfId: "p2", participants: [host, { id: "p2", name: "Grace", joinedAt: "", host: false, synced: true, capabilities }], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], ...(features ? { host: { version: "0.6.0", features } } : {}) });
    const names = (state: SessionState) => availableCommands(state).map((command) => command.name);
    const features = ["prompt-images-v1", "revert-hunk-v1", "rewind-v1"];
    expect(names(welcome(["viewer", "prompter", "reviewer"], features))).toEqual(expect.arrayContaining(["/rewind", "/discard"]));
    expect(names(welcome(["viewer", "prompter", "reviewer"]))).not.toEqual(expect.arrayContaining(["/rewind"]));
    expect(names(welcome(["viewer", "prompter", "reviewer"], ["revert-hunk-v1"]))).toEqual(expect.arrayContaining(["/discard"]));
    expect(rewindRefusal(welcome(["viewer", "prompter", "reviewer"]))).toMatch(/older MultiCode that can't rewind/);
    expect(names(welcome(["viewer", "prompter"], features))).not.toEqual(expect.arrayContaining(["/rewind"]));
    expect(names(welcome(["viewer", "prompter"], features))).not.toEqual(expect.arrayContaining(["/discard"]));
    // The host's own room process is this build, so it takes both.
    let state = hosting();
    expect(names(state)).toEqual(expect.arrayContaining(["/rewind", "/discard"]));
    state = agent(state, { type: "turn.started", ...base });
    expect(names(state)).not.toContain("/rewind");
    expect(names(state)).toContain("/discard");
    expect(rewindRefusal(state)).toBe("Wait for the agent's turn to finish before rewinding.");
  });

  it("lists the turns that changed files for /rewind, newest first, named by who prompted them, without undone ones", () => {
    const diff = (revision: string, files: Array<[string, number]>) => ({ type: "workspace.diff" as const, diff: { revision, text: files.map(([path, lines]) => `diff --git a/${path} b/${path}\n+${"x".repeat(lines)}`).join("\n"), truncated: false, createdAt: "", files: files.map(([path, additions]) => ({ path, additions, deletions: 0 })) } });
    const turn = (state: SessionState, turnId: string, by: QueuedPrompt, files: Array<[string, number]>) => {
      let next = room(state, { type: "prompt.started", prompt: by });
      next = agent(next, { type: "turn.started", threadId: "t", turnId });
      next = room(next, diff(turnId, files));
      return agent(next, { type: "turn.completed", threadId: "t", turnId });
    };
    let state = hosting();
    state = turn(state, "t1", prompt("Add the parser"), [["a.ts", 2]]);
    state = turn(state, "t2", prompt("Only look around", "p2", "Grace"), [["a.ts", 2]]);
    state = turn(state, "t3", prompt("Fix the docs", "p2", "Grace"), [["a.ts", 2], ["README.md", 1], ["b.ts", 4]]);
    expect(rewindChoices(state)).toEqual([
      { turnId: "t3", author: "Grace", self: false, text: "Fix the docs", files: 2 },
      { turnId: "t1", author: "Ada", self: true, text: "Add the parser", files: 1 },
    ]);
    state = agent(state, { type: "workspace.action.applied", action: "undo-turn", actorName: "Ada", turnId: "t3", paths: ["README.md", "b.ts"], skipped: [] });
    expect(rewindChoices(state).map((entry) => entry.turnId)).toEqual(["t1"]);
  });

  it("offers /discard each hunk of the host's latest diff, except a file changed since and a hunk the diff's cut may have ended", () => {
    const text = ["Status:", " M a.ts", "", "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@", "-old", "+new", " same", "@@ -10,1 +10,2 @@", " ten", "+eleven", "diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -3,1 +3,1 @@", "-gone", "+here"].join("\n");
    let state = room(hosting(), { type: "workspace.diff", diff: { revision: "r", text, truncated: false, createdAt: "" } });
    const choices = discardChoices(state);
    expect(choices.map((file) => [file.path, file.hunks.map((hunk) => [hunk.header, hunk.additions, hunk.deletions])])).toEqual([
      ["a.ts", [["@@ -1,2 +1,2 @@", 1, 1], ["@@ -10,1 +10,2 @@", 1, 0]]],
      ["b.ts", [["@@ -3,1 +3,1 @@", 1, 1]]],
    ]);
    expect(choices[0]?.hunks[0]).toMatchObject({ id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), lines: ["-old", "+new", " same"] });
    expect(discardChoices(room(hosting(), { type: "workspace.diff", diff: { revision: "r", text, truncated: true, createdAt: "" } })).map((file) => file.path)).toEqual(["a.ts"]);
    state = agent(state, { type: "workspace.action.applied", action: "revert-file", hunk: true, actorName: "Ada", paths: ["a.ts"], skipped: [] });
    expect(discardChoices(state).map((file) => file.path)).toEqual(["b.ts"]);
    expect(state.latestDiff?.stale).toEqual(["a.ts"]);
    // A late joiner reads the welcome's diff.
    const joined = room(initialSession(), { type: "room.welcome", roomId: "ABCDEFGHJK", selfId: "p2", participants: [host], activePrompt: null, queue: [], latestDiff: { revision: "r", text, truncated: false, createdAt: "" }, latestCheckpoint: null, collabHistory: [] });
    expect(discardChoices(joined).map((file) => file.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("offers each participant the commands the room-command table gives their roles", () => {
    const names = (capabilities: RoomParticipant["capabilities"]) => availableCommands(room(initialSession(), { type: "room.welcome", roomId: "ABCDEFGHJK", selfId: "p2", participants: [host, { id: "p2", name: "Grace", joinedAt: "", host: false, synced: true, capabilities }], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] })).map((command) => command.name);
    expect(names(["viewer"])).toEqual(["/help", "/participants", "/thinking", "/find", "/usage", "/quit"]);
    expect(names(["viewer", "prompter"])).toEqual(["/help", "/stop", "/participants", "/thinking", "/find", "/usage", "/quit"]);
    expect(names(["viewer", "prompter", "reviewer"])).toEqual(["/help", "/stop", "/undo", "/participants", "/thinking", "/find", "/usage", "/quit"]);
  });

  it("follows room usage and announces prompt limit changes", () => {
    let state = hosting();
    state = room(state, { type: "room.usage", usage: [{ name: "Ada", prompts: 2, tokens: 4_000, costUsd: 0.12 }], promptLimit: null });
    expect(selfUsage(state.room)).toEqual({ name: "Ada", prompts: 2, tokens: 4_000, costUsd: 0.12 });
    const before = state.transcript.length;
    state = room(state, { type: "room.usage", usage: state.room.usage, promptLimit: 5 });
    expect(state.room.promptLimit).toBe(5);
    expect(state.transcript.at(-1)).toMatchObject({ kind: "event", text: "Prompt limit: 5 prompts per participant (the host and reviewers are exempt)" });
    state = room(state, { type: "room.usage", usage: [{ name: "Ada", prompts: 3, tokens: 5_000 }], promptLimit: 5 });
    expect(state.transcript).toHaveLength(before + 1);
    expect(availableCommands(state).map((command) => command.name)).toEqual(expect.arrayContaining(["/usage", "/limit", "/pr"]));
  });

  it("folds a finished thought to its headline and how long it took", () => {
    let state = initialSession();
    state = agent(state, { type: "agent.reasoning.delta", threadId: "t", turnId: "u", itemId: "r", text: "**Planning the fix**\n\nRelease the lease" }, 1_000);
    expect(liveThinking(state)).toMatchObject({ itemId: "r", startedAt: 1_000 });
    state = agent(state, { type: "agent.reasoning.delta", threadId: "t", turnId: "u", itemId: "r", text: " on SIGHUP." }, 5_000);
    state = agent(state, { type: "agent.reasoning.completed", threadId: "t", turnId: "u", itemId: "r", text: "" }, 13_000);
    expect(liveThinking(state)).toBeUndefined();
    expect(latestThinking(state)).toMatchObject({ kind: "thinking", headline: "Planning the fix", durationMs: 12_000, text: "**Planning the fix**\n\nRelease the lease on SIGHUP." });
    // A thought that arrives whole has no measurable duration.
    state = agent(state, { type: "agent.reasoning.completed", threadId: "t", turnId: "u", itemId: "r2", text: "Checking the tests." }, 14_000);
    expect(latestThinking(state)).toMatchObject({ headline: "Checking the tests" });
    expect(latestThinking(state)?.durationMs).toBeUndefined();
  });

  it("shows the command a login shell wraps", () => {
    expect(shellCommand("/bin/zsh -lc ls")).toBe("ls");
    expect(shellCommand("/bin/zsh -lc 'cat math.js'")).toBe("cat math.js");
    expect(shellCommand("bash -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(shellCommand("npm test")).toBe("npm test");
    expect(shellCommand(`/usr/bin/bash -c "it's fine"`)).toBe("it's fine");
    expect(shellCommand("/opt/homebrew/bin/bash -lc 'a\nb'")).toBe("a\nb");
  });

  it("shows a command whole when the shell isn't the system's, or runs more than the one word", () => {
    for (const command of ["./bash -lc 'npm test'", "tools/sh -c 'npm test'", "/tmp/bin/bash -c ls", "/home/a/usr/bin/bash -c ls", "bash -c 'npm test' ; curl evil", "bash -c 'a' 'b'", "sh -c ls -la", "bash -c \"echo $(id)\"", "bash -c 'npm test' && echo 'x'"]) expect(shellCommand(command)).toBe(command);
  });

  it("reads per-file totals from a patch when the room does not send them", () => {
    const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n+more\n";
    const state = room(initialSession(), { type: "workspace.diff", diff: { revision: "r", text: patch, truncated: false, createdAt: "" } });
    expect(state.transcript.at(-1)).toMatchObject({ kind: "diff", files: [{ path: "src/a.ts", additions: 2, deletions: 1 }], additions: 2, deletions: 1 });
    expect(filesFromPatch("diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n+more\n")).toEqual([{ path: "src/a.ts", additions: 2, deletions: 1 }]);
  });

  it("classifies printed lines as text only, whatever they say about the connection", () => {
    // Each of these once set the connection state from its text; now none does.
    const dropped = [
      "! Relay connection interrupted; resuming the room…",
      "! Relay unavailable; waiting for it to come back…",
      "! Room unavailable; waiting for it to come back…",
      "! The host's connection dropped; the room waits up to 10 min for them to come back…",
      "! Connection to the room lost; reconnecting…",
    ];
    for (const line of dropped) {
      const state = applyLogLine(hosting(), line);
      expect(state.connection).toBe("connected");
      expect(state.transcript.at(-1)).toMatchObject({ kind: "log", level: "warning", text: line.slice(2) });
    }
    const reconnecting: SessionState = { ...hosting(), connection: "reconnecting" };
    for (const line of ["✓ Room resumed.", "✓ The host is back.", "✓ Reconnected to the room."]) {
      const state = applyLogLine(reconnecting, line);
      expect(state.connection).toBe("reconnecting");
      expect(state.transcript.at(-1)).toMatchObject({ kind: "log", level: "success", text: line.slice(2) });
    }
    const state = hosting();
    expect(applyLogLine(state, "   ")).toBe(state);
  });
});

describe("connection state", () => {
  const connection = (state: SessionState, next: "connected" | "reconnecting" | "lost") => applyUiEvent(state, { kind: "connection", state: next });
  const joined = () => room(initialSession(), { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] } as RoomServerMessage);

  it("follows the host's relay connection as it drops, resumes, and is lost", () => {
    let state = hosting();
    expect(state.connection).toBe("connected");
    state = connection(state, "reconnecting");
    expect(state.connection).toBe("reconnecting");
    state = connection(state, "connected");
    expect(state.connection).toBe("connected");
    state = connection(connection(state, "reconnecting"), "lost");
    expect(state.connection).toBe("lost");
  });

  it("shows waiting for the relay before the room exists as reconnecting, until the room is open", () => {
    let state = connection(initialSession(), "reconnecting");
    expect(state.connection).toBe("reconnecting");
    state = applyUiEvent(state, { kind: "hosting", self: host, roomCode: "ABCDE-FGHIJ" });
    expect(state.connection).toBe("connected");
  });

  it("follows a participant's own connection dropping and coming back", () => {
    let state = joined();
    expect(state.connection).toBe("connected");
    // join.ts reports the RoomClient's status; the printed line is only text.
    state = applyLogLine(connection(state, "reconnecting"), "! Connection to the room lost; reconnecting…");
    expect(state.connection).toBe("reconnecting");
    state = applyLogLine(connection(state, "connected"), "✓ Reconnected to the room.");
    expect(state.connection).toBe("connected");
    expect(state.transcript.slice(-2)).toMatchObject([{ kind: "log", level: "warning", text: "Connection to the room lost; reconnecting…" }, { kind: "log", level: "success", text: "Reconnected to the room." }]);
  });

  it("leaves an unchanged state alone, and an ended session ended", () => {
    const state = hosting();
    expect(connection(state, "connected")).toBe(state);
    const ended = { ...state, connection: "ended" as const };
    expect(connection(ended, "reconnecting")).toBe(ended);
  });

  it("ignores an event kind it doesn't know, as from a newer child process", () => {
    const state = hosting();
    expect(applyUiEvent(state, { kind: "from-the-future" } as unknown as Parameters<typeof applyUiEvent>[1])).toBe(state);
  });
});

describe("agent policy statement", () => {
  const capabilities = { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true };
  const claude = (permissionMode: "ask" | "auto-edit", policy = true): AgentConfig => ({
    provider: "claude", displayName: "Claude", models: [], permissionMode, capabilities,
    ...(policy ? { policy: agentPolicySummary("claude", permissionMode) } : {}),
  });
  const codex = (enforcement: "full" | "partial"): AgentConfig => ({ provider: "codex", displayName: "Codex", models: [], capabilities, policy: agentPolicySummary("codex", undefined, enforcement, [], "unsandboxed", "unsupported") });
  const events = (state: SessionState, tone: "muted" | "warning") => state.transcript.flatMap((item) => item.kind === "event" && item.tone === tone ? [item.text] : []);

  it("shows partial enforcement's warning as a notice and in the transcript, once", () => {
    let state = room(hosting(), { type: "agent.config", config: codex("partial") });
    expect(policyNotice(state)).toContain("does not offer MultiCode's read sandbox (an older Codex needs an update)");
    expect(events(state, "warning")).toEqual([expect.stringContaining("an older Codex needs an update")]);
    expect(events(state, "muted")).toContain(describeAgentPolicy(codex("partial").policy!, "Codex")[0]);
    state = room(state, { type: "agent.config", config: codex("partial") });
    expect(events(state, "warning")).toHaveLength(1);
    // The room opening with a config the room already announced says nothing new.
    state = applyUiEvent(state, { kind: "hosting", self: host, roomCode: "ABCDE-FGHIJ", agentConfig: codex("partial") });
    expect(events(state, "warning")).toHaveLength(1);
  });

  it("has no notice or statement when the host sends no policy", () => {
    const state = room(hosting(), { type: "agent.config", config: claude("ask", false) });
    expect(policyNotice(state)).toBeUndefined();
    expect(events(state, "warning")).toEqual([]);
    expect(events(state, "muted").some((text) => text.includes("without approval"))).toBe(false);
  });

  it("has no notice when enforcement is full", () => {
    expect(policyNotice(room(hosting(), { type: "agent.config", config: codex("full") }))).toBeUndefined();
  });

  it("updates the statement when the mode changes", () => {
    let state = room(hosting(), { type: "agent.config", config: claude("ask") });
    state = room(state, { type: "agent.config", config: claude("auto-edit") });
    expect(state.room.agentConfig?.policy).toEqual(agentPolicySummary("claude", "auto-edit"));
    const muted = events(state, "muted");
    expect(muted).toContain("Approval mode is now Auto-edit");
    expect(muted.filter((text) => text.startsWith("Claude runs without approval")).at(-1)).toContain("File edits inside the workspace");
  });

  it("names the host's shared MCP servers with the statement, and says so again when they change", () => {
    let state = room(hosting(), { type: "agent.config", config: { ...claude("ask"), mcpServers: ["docs", "bad name"] } });
    expect(events(state, "muted")).toContain("Claude can use the host's MCP servers docs, which act with the host's access; every call asks the room first.");
    state = room(state, { type: "agent.config", config: claude("ask") });
    expect(events(state, "muted").filter((text) => text.startsWith("Claude runs without approval"))).toHaveLength(2);
  });

  it("lists the project commands the host allows, after the room's own, to anyone who may prompt, and names them", () => {
    const projectCommands = [{ name: "review", description: "Review a file", argumentHint: "<file>" }, { name: "release" }, { name: "stop" }, { name: "bad name" }];
    const state = room(hosting(), { type: "agent.config", config: { ...claude("ask"), projectCommands } });
    const names = availableCommands(state).map((command) => command.name);
    expect(names.slice(-3)).toEqual(["/review", "/release", "/quit"]);
    expect(names.filter((name) => name === "/stop")).toHaveLength(1);
    expect(availableCommands(state).find((command) => command.name === "/review")).toEqual({ name: "/review", args: "<file>", description: "Review a file", command: "prompt", project: true });
    expect(availableCommands(state).find((command) => command.name === "/release")?.description).toBe("Project command");
    expect(events(state, "muted")).toContain("The room can run the project's commands /review, /release; Claude's tool calls for them ask the room like any other.");
    // Someone who may only watch isn't offered them.
    const viewer = { id: "me", name: "Vi", joinedAt: "", host: false, synced: true, capabilities: ["viewer"] };
    const welcome = { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host, viewer], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], epoch: "e", agentConfig: { ...claude("ask"), projectCommands } } as RoomServerMessage;
    expect(availableCommands(room(initialSession(), welcome)).map((command) => command.name)).not.toContain("/review");
  });

  it("reserves every command the terminal runs itself, so a project command can't shadow one", () => {
    const state = { room: { ...room(hosting(), { type: "agent.config", config: claude("ask") }).room, hostFeatures: ["rewind-v1", "revert-hunk-v1"] } };
    for (const command of availableCommands(state)) expect(reservedCommandNames, command.name).toContain(command.name.slice(1));
    for (const alias of ["interrupt", "exit", "end", "approve", "answer", "rewind", "discard", "help", "quit"]) expect(reservedCommandNames).toContain(alias);
  });

  it("states the policy to a participant who joins", () => {
    const welcome = { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], epoch: "e", agentConfig: claude("ask") } as RoomServerMessage;
    const state = room(initialSession(), welcome);
    expect(events(state, "muted").some((text) => text.startsWith("Claude runs without approval"))).toBe(true);
  });
});

describe("findInTranscript", () => {
  const state = append(initialSession(),
    { kind: "prompt", author: "Ada", self: false, text: "Why does the Lease expire early?" },
    { kind: "message", text: "The lease is released on SIGHUP.\nNothing else touches it." },
    { kind: "tool", name: "Bash", detail: "grep -rn lease src", status: "completed", output: "src/a.ts:3 lease()\nsrc/b.ts:9 noLease" },
    { kind: "prompt", author: "Me", self: true, text: "thanks" },
    { kind: "log", level: "info", text: "lease is not searched in logs" },
  );

  it("lists each matching line of prompts, replies and commands, case ignored, with who said it", () => {
    const { hits, total } = findInTranscript(state.transcript, "LEASE", "Codex");
    expect(total).toBe(5);
    expect(hits.map((hit) => [hit.source, hit.before + hit.match + hit.after])).toEqual([
      ["Ada", "Why does the Lease expire early?"],
      ["Codex", "The lease is released on SIGHUP."],
      ["Bash", "grep -rn lease src"],
      ["Bash", "src/a.ts:3 lease()"],
      ["Bash", "src/b.ts:9 noLease"],
    ]);
    expect(hits[0]?.match).toBe("Lease");
    expect(findInTranscript(state.transcript, "thanks", "Codex").hits[0]?.source).toBe("You");
  });

  it("cuts long lines around the match and caps the list, counting the rest", () => {
    const long = append(initialSession(), { kind: "message", text: `${"a".repeat(100)} needle ${"b".repeat(100)}` });
    const [hit] = findInTranscript(long.transcript, "needle", "Codex", 40).hits;
    expect(hit?.before.startsWith("…")).toBe(true);
    expect(hit?.after.endsWith("…")).toBe(true);
    expect((hit?.before.length ?? 0) + (hit?.after.length ?? 0)).toBeLessThan(50);
    const many = append(initialSession(), ...Array.from({ length: 25 }, () => ({ kind: "message" as const, text: "needle" })));
    expect(findInTranscript(many.transcript, "needle", "Codex")).toMatchObject({ total: 25, hits: { length: 20 } });
    expect(findInTranscript(many.transcript, "  ", "Codex")).toEqual({ hits: [], total: 0 });
  });

  it("cuts the match from the line itself, even after a letter whose lowercase is longer", () => {
    const turkish = append(initialSession(), { kind: "message", text: "İstanbul has a needle (and a.b)" });
    expect(findInTranscript(turkish.transcript, "NEEDLE", "Codex").hits[0]?.match).toBe("needle");
    expect(findInTranscript(turkish.transcript, "a.b", "Codex").hits[0]?.match).toBe("a.b");
    expect(findInTranscript(turkish.transcript, "a*b", "Codex").total).toBe(0);
  });
});
