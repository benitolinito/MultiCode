import type { AgentEvent, RoomServerMessage, TranscriptEntry } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { RoomTranscript } from "./transcript.js";

const agent = (event: AgentEvent): RoomServerMessage => ({ type: "agent.event", event });
const filler = (index: number): RoomServerMessage => ({ type: "prompt.started", prompt: { promptId: `p${index}`, participantId: "p", participantName: "Grace", text: "x".repeat(100), submittedAt: new Date(0).toISOString() } });

function requestIds(transcript: RoomTranscript): Array<string | number> {
  const entries: TranscriptEntry[] = transcript.replay("epoch-1234").flatMap((message) => message.type === "room.history" ? message.entries : []);
  return entries.flatMap((entry) => {
    if (entry.message.type !== "agent.event") return [];
    const event = entry.message.event;
    return event.type === "approval.requested" || event.type === "input.requested" ? [event.requestId] : [];
  });
}

describe("RoomTranscript with requests the agent withdrew", () => {
  it("stops pinning a withdrawn approval or question, so it is trimmed under byte pressure", () => {
    const transcript = new RoomTranscript(1_500);
    transcript.record(agent({ type: "turn.started", threadId: "t", turnId: "u1" }));
    transcript.record(agent({ type: "approval.requested", requestId: 7, approvalKind: "claude.tool.Write", details: { command: "write" } }));
    transcript.record(agent({ type: "approval.requested", requestId: 8, approvalKind: "claude.tool.Write", details: {} }));
    transcript.record(agent({ type: "input.requested", requestId: "q1", toolUseId: "tool-q1", questions: [] }));
    transcript.record(agent({ type: "approval.resolved", requestId: 7, decision: "cancel", withdrawn: true, reason: "Turn redirected by a collaborator" }));
    transcript.record(agent({ type: "input.cancelled", requestId: "q1", reason: "Turn redirected by a collaborator", withdrawn: true }));
    // The turn is still running: only the withdrawal, not a turn end, releases the requests.
    for (let index = 0; index < 20; index += 1) transcript.record(filler(index));
    expect(transcript.size).toBeLessThanOrEqual(1_500);
    expect(requestIds(transcript)).toEqual([8]);
  });
});
