import type { AgentEvent, RoomServerMessage } from "@multicode/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { printAgentEvent, printRoomMessage } from "./output.js";
import { applyUiEvent, initialSession } from "./session-model.js";
import { sanitizeTerminalValue } from "./terminal-text.js";

// A terminal treats everything between ESC ] and BEL as one sequence and draws nothing; a shell runs what is inside.
const command = "echo ok \u001b];./x.sh;#\u0007";
const shown = "echo ok <U+001B>];./x.sh;#<U+0007>";
const request = (details: Record<string, unknown>, typed?: Record<string, unknown>): AgentEvent => ({ type: "approval.requested", requestId: 1, approvalKind: "claude.tool.Bash", details, ...(typed ? { request: typed } : {}) } as unknown as AgentEvent);
const events: Array<[string, AgentEvent]> = [
  ["a typed request", request({}, { kind: "command", title: "Run a command", command })],
  ["an older host's request", request({ toolName: "Bash", input: { command } })],
];
// eslint-disable-next-line no-control-regex
const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

describe("a command hidden in a terminal escape sequence", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(events)("is shown in the terminal UI, for %s", (_label, event) => {
    const message: RoomServerMessage = { type: "agent.event", event } as RoomServerMessage;
    const state = applyUiEvent(initialSession({ title: "Hosting" }), { kind: "room", message });
    expect(state.room.approvals[0]?.view).toMatchObject({ command: shown, hiddenCharacters: true });
    expect(JSON.stringify(state.room.approvals)).not.toMatch(/\\u00[01][0-9a-f]|\\u007f/i);
  });

  it.each(events)("is printed without the UI, for %s", (_label, event) => {
    const printed: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { printed.push(String(line)); });
    printAgentEvent(event);
    printRoomMessage({ type: "agent.event", event } as RoomServerMessage);
    expect(printed.join("\n").split(shown)).toHaveLength(3);
    expect(printed.join("\n")).toContain("invisible, control or direction-changing");
  });

  it("spells controls out in every field of a request, and drops them everywhere else", () => {
    const file = { path: "a\u001b[2Kb", change: "create", content: "x\r\ny\u0000" };
    const clean = sanitizeTerminalValue(request({ note: "\u009b1m" }, { kind: "file-change", title: "T\rU", files: [file] }));
    expect(clean).toMatchObject({ hiddenCharacters: true, details: { note: "<U+009B>1m" }, request: { title: "T<U+000D>U", files: [{ path: "a<U+001B>[2Kb", content: "x\ny<U+0000>" }] } });
    const nested = sanitizeTerminalValue({ type: "tool.started", details: { type: "approval.requested", text: "a\u001b]0;t\u0007b" } });
    expect(nested.details.text).not.toMatch(controls);
    expect(sanitizeTerminalValue({ type: "agent.message.completed", text: "\u001b[31mred" })).toEqual({ type: "agent.message.completed", text: "red" });
    expect(sanitizeTerminalValue(request({ command: "ls\n\tx" }))).not.toHaveProperty("hiddenCharacters");
  });
});
