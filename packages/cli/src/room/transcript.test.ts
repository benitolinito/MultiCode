import { HostSession, maxAgentEventBytes, maxSealedPayloadBytes, type AgentEvent, type RoomServerMessage, type TranscriptEntry } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { RoomTranscript, belongsInTranscript, restoredSeqGap } from "./transcript.js";

const agent = (event: AgentEvent): RoomServerMessage => ({ type: "agent.event", event });
const prompt = (promptId: string, text = "Fix it"): RoomServerMessage => ({ type: "prompt.started", prompt: { promptId, participantId: "p", participantName: "Grace", text, submittedAt: new Date(0).toISOString() } });

function entries(transcript: RoomTranscript, after = 0): TranscriptEntry[] {
  return transcript.replay("epoch-1234", after).flatMap((message) => message.type === "room.history" ? message.entries : []);
}
const kinds = (list: TranscriptEntry[]) => list.map((entry) => entry.message.type === "agent.event" ? entry.message.event.type : entry.message.type);

describe("RoomTranscript", () => {
  it("numbers conversation messages and leaves room state out", () => {
    const transcript = new RoomTranscript();
    expect(transcript.record(prompt("p1")).seq).toBe(1);
    expect(transcript.record(agent({ type: "turn.started", threadId: "t", turnId: "u1" })).seq).toBe(2);
    expect(belongsInTranscript({ type: "participant.left", participantId: "x", name: "X" })).toBe(false);
    expect(belongsInTranscript(agent({ type: "context.usage", threadId: "t", usedTokens: 1, windowTokens: 2 }))).toBe(false);
    expect(kinds(entries(transcript))).toEqual(["prompt.started", "turn.started"]);
    // A reconnect that saw the first message gets only the second.
    expect(kinds(entries(transcript, 1))).toEqual(["turn.started"]);
  });

  it("keeps a persistent agent status and leaves a transient one out", () => {
    const transcript = new RoomTranscript();
    const status = { type: "agent.status", threadId: "t", kind: "retrying", text: "Retrying" } as const;
    expect(belongsInTranscript(agent({ ...status, transient: true }))).toBe(false);
    expect(belongsInTranscript(agent({ ...status, kind: "warning", tone: "warning" }))).toBe(true);
    transcript.record(agent({ ...status, kind: "warning" }));
    expect(kinds(entries(transcript))).toEqual(["agent.status"]);
  });

  it("collapses streamed text and output into their final events", () => {
    const transcript = new RoomTranscript();
    transcript.record(agent({ type: "agent.message.delta", threadId: "t", turnId: "u1", itemId: "m1", text: "Hel" }));
    transcript.record(agent({ type: "agent.message.delta", threadId: "t", turnId: "u1", itemId: "m1", text: "lo" }));
    transcript.record(agent({ type: "agent.message.completed", threadId: "t", turnId: "u1", itemId: "m1", text: "Hello" }));
    transcript.record(agent({ type: "command.output", threadId: "t", turnId: "u1", itemId: "c1", text: "ok\n" }));
    transcript.record(agent({ type: "command.exited", threadId: "t", turnId: "u1", itemId: "c1", exitCode: 0, output: "ok\n" }));
    transcript.record({ type: "workspace.diff", diff: { files: [], additions: 1, deletions: 0 } } as unknown as RoomServerMessage);
    transcript.record({ type: "workspace.diff", diff: { files: [], additions: 2, deletions: 0 } } as unknown as RoomServerMessage);
    transcript.record(agent({ type: "plan.updated", threadId: "t", turnId: "u1", items: [] }));
    transcript.record(agent({ type: "plan.updated", threadId: "t", turnId: "u1", items: [{ text: "Ship", status: "completed" }] }));
    const kept = entries(transcript);
    expect(kinds(kept)).toEqual(["agent.message.completed", "command.exited", "workspace.diff", "plan.updated"]);
    expect(kept.map((entry) => entry.seq)).toEqual([3, 5, 7, 9]);
  });

  it("folds text that never completed, as when a turn is stopped", () => {
    const transcript = new RoomTranscript();
    transcript.record(agent({ type: "agent.reasoning.delta", threadId: "t", turnId: "u1", itemId: "r1", text: "Think" }));
    transcript.record(agent({ type: "agent.reasoning.delta", threadId: "t", turnId: "u1", itemId: "r1", text: "ing" }));
    const completed = transcript.record(agent({ type: "turn.completed", threadId: "t", turnId: "u1", status: "interrupted" }));
    const kept = entries(transcript);
    expect(kinds(kept)).toEqual(["agent.reasoning.completed", "turn.completed"]);
    expect(kept[0]?.message).toMatchObject({ event: { text: "Thinking", itemId: "r1" } });
    // The folded text sorts before the turn's end.
    expect((kept[0]?.seq ?? 0) < (completed.seq ?? 0)).toBe(true);
  });

  it("drops the oldest messages past its budget, says so, and never drops an open decision", () => {
    const transcript = new RoomTranscript(2_000);
    transcript.record(agent({ type: "approval.requested", requestId: 7, approvalKind: "command", details: { command: "rm -rf build" } }));
    transcript.record(agent({ type: "approval.requested", requestId: 8, approvalKind: "command", details: {} }));
    transcript.record(agent({ type: "approval.resolved", requestId: 8, decision: "accept" }));
    for (let index = 0; index < 20; index += 1) transcript.record(prompt(`p${index}`, "x".repeat(100)));
    expect(transcript.size).toBeLessThanOrEqual(2_000);
    const [first] = transcript.replay("epoch-1234");
    expect(first).toMatchObject({ type: "room.history", truncated: true });
    const kept = entries(transcript);
    expect(kept[0]?.message).toMatchObject({ event: { type: "approval.requested", requestId: 7 } });
    expect(kept.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "approval.requested" && entry.message.event.requestId === 8)).toBe(false);
    // A participant that reconnects having seen everything is not told anything was dropped.
    expect(transcript.replay("epoch-1234", 23)[0]).not.toHaveProperty("truncated");
  });

  it("keeps the start of a running turn past its budget, so a restarted host can end it", () => {
    const transcript = new RoomTranscript(1_000);
    transcript.record(agent({ type: "turn.started", threadId: "t", turnId: "u1" }));
    transcript.record(agent({ type: "turn.completed", threadId: "t", turnId: "u1" }));
    transcript.record(agent({ type: "turn.started", threadId: "t", turnId: "u2" }));
    for (let index = 0; index < 20; index += 1) transcript.record(agent({ type: "command.output", threadId: "t", turnId: "u2", itemId: `c${index}`, text: "x".repeat(100) }));
    expect(transcript.size).toBeLessThanOrEqual(1_000);
    const started = (list: TranscriptEntry[]) => list.flatMap((entry) => entry.message.type === "agent.event" && entry.message.event.type === "turn.started" ? [entry.message.event.turnId] : []);
    expect(started(entries(transcript))).toEqual(["u2"]);
    const restored = RoomTranscript.restore(transcript.snapshot(), 1_000);
    expect(started(entries(restored))).toEqual(["u2"]);
    // Once the turn ends, its start may go like anything else.
    transcript.record(agent({ type: "turn.completed", threadId: "t", turnId: "u2" }));
    for (let index = 0; index < 20; index += 1) transcript.record(prompt(`p${index}`, "x".repeat(100)));
    expect(started(entries(transcript))).toEqual([]);
  });

  it("keeps streamed text when the final event has none, and folded text where it started", () => {
    const transcript = new RoomTranscript();
    transcript.record(agent({ type: "agent.reasoning.delta", threadId: "t", turnId: "u1", itemId: "r1", text: "Plan" }));
    transcript.record(agent({ type: "agent.reasoning.completed", threadId: "t", turnId: "u1", itemId: "r1", text: "" }));
    transcript.record(agent({ type: "agent.message.delta", threadId: "t", turnId: "u1", itemId: "m1", text: "Running the" }));
    transcript.record(agent({ type: "command.started", threadId: "t", turnId: "u1", itemId: "c1", command: "npm test" }));
    transcript.record(agent({ type: "turn.completed", threadId: "t", turnId: "u1", status: "interrupted" }));
    const kept = entries(transcript);
    expect(kinds(kept)).toEqual(["agent.reasoning.completed", "agent.message.completed", "command.started", "turn.completed"]);
    expect(kept[0]?.message).toMatchObject({ event: { text: "Plan" } });
    expect(kept[1]?.message).toMatchObject({ event: { text: "Running the" } });
  });

  it("lets a stopped turn's unanswered approval go, and forgets what couldn't be sent", () => {
    const transcript = new RoomTranscript(1_000);
    transcript.record(agent({ type: "approval.requested", requestId: 7, approvalKind: "command", details: {} }));
    transcript.record(agent({ type: "turn.completed", threadId: "t", turnId: "u1", status: "interrupted" }));
    for (let index = 0; index < 10; index += 1) transcript.record(prompt(`p${index}`, "x".repeat(100)));
    expect(kinds(entries(transcript))).not.toContain("approval.requested");
    const dropped = transcript.record(prompt("huge"));
    transcript.forget(dropped.seq as number);
    expect(entries(transcript).some((entry) => entry.seq === dropped.seq)).toBe(false);
  });

  it("sizes history in UTF-8 bytes, so text in any script fits a frame", () => {
    const transcript = new RoomTranscript();
    for (let index = 0; index < 6; index += 1) transcript.record(agent({ type: "agent.message.completed", threadId: "t", turnId: "u", itemId: `m${index}`, text: "漢".repeat(40_000) }));
    for (const message of transcript.replay("epoch-1234")) expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(250_000);
    expect(transcript.size).toBeLessThanOrEqual(1_500_000);
  });

  it("fits text folded from long streams, so every replay chunk seals in one frame", () => {
    const transcript = new RoomTranscript();
    // 300 KiB streamed in each of three scripts: one folded at turn end, one into a final event without text.
    for (const [itemId, unit] of [["m1", "y"], ["m2", "漢"], ["m3", "😀"]] as const) {
      const count = Math.ceil(300 * 1024 / Buffer.byteLength(unit) / 1000);
      for (let index = 0; index < count; index += 1) transcript.record(agent({ type: "agent.message.delta", threadId: "t", turnId: "u", itemId, text: unit.repeat(1000) }));
    }
    transcript.record(agent({ type: "agent.message.completed", threadId: "t", turnId: "u", itemId: "m3", text: "" }));
    transcript.record(agent({ type: "turn.completed", threadId: "t", turnId: "u" }));
    const folded = entries(transcript).flatMap((entry) => entry.message.type === "agent.event" && entry.message.event.type === "agent.message.completed" ? [entry.message.event] : []);
    expect(folded.map((event) => event.itemId).sort()).toEqual(["m1", "m2", "m3"]);
    for (const event of folded) {
      expect(event).toMatchObject({ truncated: true });
      expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(maxAgentEventBytes);
    }
    const session = new HostSession(Buffer.alloc(32, 1));
    for (const message of transcript.replay("epoch-1234")) expect(session.broadcast(message).byteLength).toBeLessThanOrEqual(maxSealedPayloadBytes);
  });

  it("splits a long history into messages that fit a frame", () => {
    const transcript = new RoomTranscript();
    for (let index = 0; index < 8; index += 1) transcript.record(agent({ type: "agent.message.completed", threadId: "t", turnId: "u", itemId: `m${index}`, text: "y".repeat(50_000) }));
    const messages = transcript.replay("epoch-1234");
    expect(messages.length).toBeGreaterThan(2);
    expect(messages.map((message) => message.type === "room.history" && message.done)).toEqual([...messages.slice(1).map(() => false), true]);
    for (const message of messages) expect(JSON.stringify(message).length).toBeLessThan(200_000);
  });

  it("carries on after a restart without reusing a seq a client may have seen", () => {
    const before = new RoomTranscript();
    before.record(prompt("p1"));
    before.record(agent({ type: "turn.started", threadId: "t", turnId: "u1" }));
    const saved = JSON.parse(JSON.stringify(before.snapshot())) as ReturnType<RoomTranscript["snapshot"]>;
    // Broadcast after the last save: a connected client saw seq 3, but it was never saved.
    before.record(agent({ type: "turn.completed", threadId: "t", turnId: "u1" }));

    const after = RoomTranscript.restore(saved);
    expect(kinds(entries(after))).toEqual(["prompt.started", "turn.started"]);
    const next = after.record(prompt("p2"));
    expect(next.seq).toBe(2 + restoredSeqGap + 1);
    // The client that saw seq 3 asks for what came after it and gets the new message.
    expect(kinds(entries(after, 3))).toEqual(["prompt.started"]);
  });

  it("lists the turns that started and never completed, also after a restore", () => {
    const transcript = new RoomTranscript();
    transcript.record(agent({ type: "turn.started", threadId: "t1", turnId: "u1" }));
    transcript.record(agent({ type: "turn.completed", threadId: "t1", turnId: "u1", status: "completed" }));
    transcript.record(agent({ type: "turn.started", threadId: "t2", turnId: "u2" }));
    expect(transcript.unfinishedTurns()).toEqual([{ turnId: "u2", threadId: "t2" }]);
    expect(RoomTranscript.restore(transcript.snapshot()).unfinishedTurns()).toEqual([{ turnId: "u2", threadId: "t2" }]);
    transcript.record(agent({ type: "agent.exited", exitCode: 1, signal: null }));
    expect(transcript.unfinishedTurns()).toEqual([]);
  });
});
