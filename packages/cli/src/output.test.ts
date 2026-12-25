import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, RoomParticipant, RoomServerMessage } from "@multicode/protocol";
import { activeAgentDisplayName, partialRefusal, printAgentEvent, printRoomMessage, printingAsHost, setActiveAgentDisplayName } from "./output.js";

let printed: string[] = [];
beforeEach(() => { printed = []; for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((line: unknown) => { printed.push(stripAnsi(String(line)).trim()); }); });
afterEach(() => { vi.restoreAllMocks(); });

const person = (id: string, name: string, extra: Partial<RoomParticipant> = {}): RoomParticipant => ({ id, name, joinedAt: "", host: false, synced: true, capabilities: ["viewer"], ...extra });
const requested = (request: Record<string, unknown>, extra: Record<string, unknown> = {}): AgentEvent => ({ type: "approval.requested", requestId: 7, approvalKind: "x", details: {}, request, ...extra }) as unknown as AgentEvent;

describe("the agent's name", () => {
  it("is one plain line, whatever the host calls it", () => {
    setActiveAgentDisplayName("Clau\u001b[2Jde\nAppro\u0007val resolved");
    expect(activeAgentDisplayName).toBe("Claude Approval resolved");
    setActiveAgentDisplayName("\u001b[0m");
    expect(activeAgentDisplayName).toBe("Agent");
  });
});

describe("an approval in a plain terminal", () => {
  it("prints the plan and what each file would hold, and takes a plain accept", () => {
    printAgentEvent(requested({ kind: "plan", title: "Plan", plan: "1. Fix\n2. Delete the backups" }));
    printAgentEvent(requested({ kind: "file-change", title: "Edit?", files: [{ path: "a.ts", change: "edit", edits: [{ oldText: "a", newText: "b", replaceAll: true }] }] }, { requestId: 8 }));
    expect(printed).toEqual(expect.arrayContaining(["2. Delete the backups", "Edit: a.ts (every occurrence)", "- a", "+ b"]));
    expect(printed.join("\n")).not.toContain("--partial");
    expect(partialRefusal(7)).toBeUndefined();
  });

  it.each([
    ["hidden characters", requested({ kind: "command", title: "Run", command: "echo ok \u202e&& ls" })],
    ["part of it cut", requested({ kind: "command", title: "Run", command: "ls" }, { truncated: true, omittedBytes: 5_000 })],
    ["a file change without its content", requested({ kind: "file-change", title: "Change", files: [{ path: "a", change: "teleport" }] })],
  ])("asks for --partial with %s, until it is resolved", (_, event) => {
    printAgentEvent(event);
    expect(printed.join("\n")).toContain("/approve 7 accept --partial|decline|cancel");
    expect(partialRefusal(7)).toContain("/approve 7 accept --partial");
    printAgentEvent({ type: "approval.resolved", requestId: 7, decision: "decline" });
    expect(partialRefusal(7)).toBeUndefined();
  });

  it("names the host a command would reach", () => {
    printAgentEvent(requested({ kind: "network", title: "Allow Codex to reach x.dev?", command: "curl x" }));
    expect(printed).toContain("Allow Codex to reach x.dev?");
  });
});

describe("names in a plain terminal", () => {
  const prompt = { promptId: "q", participantId: "aaaaaaaa-1", participantName: "Grace", text: "Fix it", submittedAt: "" };
  const say = (...messages: RoomServerMessage[]) => { for (const message of messages) printRoomMessage(message); return printed.splice(0); };

  it("tells a newcomer from the person whose name they took", () => {
    printingAsHost("Ben");
    expect(say({ type: "participant.joined", participant: person("aaaaaaaa-1", "Grace") })).toEqual(["+ Grace joined the room"]);
    expect(say({ type: "participant.joined", participant: person("bbbbbbbb-2", "gr\u200bace") })[0]).toMatch(/^\+ gr.*ace \(bbbbbbbb\) joined the room; someone here already has that name$/);
    expect(say({ type: "participant.joined", participant: person("cccccccc-3", "Ben") })).toEqual(["+ Ben (cccccccc) joined the room; someone here already has that name"]);
    expect(say({ type: "prompt.started", prompt: { ...prompt, editedBy: [{ participantId: "bbbbbbbb-2", participantName: "Grace" }] } })).toEqual(["▶ Grace (aaaaaaaa) (edited by Grace (bbbbbbbb)): Fix it"]);
    expect(say({ type: "participant.left", participantId: "bbbbbbbb-2", name: "Grace" }, { type: "participant.left", participantId: "aaaaaaaa-1", name: "Grace" })).toEqual(["− Grace (bbbbbbbb) left the room", "− Grace left the room"]);
    expect(say({ type: "participant.joined", participant: { ...person("dddddddd-4", "Ben"), hostWindow: true } })).toEqual(["+ Ben joined the room"]);
  });
});
