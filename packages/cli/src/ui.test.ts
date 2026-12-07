import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { UiEvent } from "./ui-events.js";
import { InteractiveCli, colorFor, formatDuration, maskRoomToken, outputPreview, sanitizeTerminalOutput } from "./ui.js";

class FakeSessionProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly events = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);
  emitUi(event: UiEvent): void { this.events.write(`${JSON.stringify(event)}\n`); }
}

const host = { id: "host", name: "Ben", joinedAt: "", host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] as Array<"viewer" | "prompter" | "reviewer" | "host"> };
const agentConfig = { provider: "claude" as const, displayName: "Claude", models: [], model: "opus", permissionMode: "ask" as const, capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true } };

async function startHost() {
  const child = new FakeSessionProcess();
  const lines: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string)));
  const spawnSession = vi.fn(() => child);
  const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js", name: "Ben", cwd: "/repo" }, spawnSession }));
  instance.stdin.write("2");
  await vi.waitFor(() => expect(spawnSession).toHaveBeenCalledWith(["host", "--agent", "claude", "--name", "Ben"]));
  child.emitUi({ kind: "hosting", self: host, roomCode: "TEST1-ROOM2", agentConfig });
  child.emitUi({ kind: "invite", token: "TEST1-ROOM2.secret", command: "multicode join TEST1-ROOM2.secret", relayUrl: "wss://relay" });
  await vi.waitFor(() => expect(instance.lastFrame()).toContain("connected"));
  return { child, instance, lines };
}

describe("InteractiveCli", () => {
  it("renders the launcher", () => {
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession: () => new FakeSessionProcess() }));
    const frame = instance.lastFrame();
    expect(frame).toContain("MultiCode");
    expect(frame).toContain("1. Host with Codex");
    expect(frame).toContain("2. Host with Claude");
    expect(frame).toContain("3. Join a room");
    instance.cleanup();
  });

  it("hosts a room, shows the invite and agent status, and sends prompts as JSON lines", async () => {
    const { child, instance, lines } = await startHost();
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("multicode join TEST1-ROOM2.secret");
    expect(frame).toContain("Claude · opus · ask mode");
    expect(frame).toContain("TEST1-ROOM2");

    instance.stdin.write("Fix the tests");
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("Fix the tests"));
    instance.stdin.write("\r");
    await vi.waitFor(() => expect(lines).toEqual(["Fix the tests"]));

    child.emitUi({ kind: "room", message: { type: "prompt.started", prompt: { promptId: "p1", participantId: "host", participantName: "Ben", text: "Fix the tests", submittedAt: "" } } });
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "tool.started", threadId: "t", turnId: "u", itemId: "i", toolName: "Bash", displayName: "Bash", summary: "npm test" } } });
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("Claude is working on your prompt"));
    expect(instance.lastFrame()).toContain("Bash(npm test)");
    instance.cleanup();
  });

  it("answers an approval with a single key", async () => {
    const { child, instance, lines } = await startHost();
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 42, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "rm -rf dist" } } } } });
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("Run this command?"));
    expect(instance.lastFrame()).toContain("rm -rf dist");
    instance.stdin.write("y");
    await vi.waitFor(() => expect(lines).toContain("/approve 42 accept"));
    instance.cleanup();
  });

  it("suggests slash commands and runs local ones", async () => {
    const { instance } = await startHost();
    instance.stdin.write("/pa");
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("List who is in the room"));
    instance.stdin.write("\r");
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("1 in the room"));
    instance.cleanup();
  });

  it("masks a pasted join token and passes the complete token to the session", async () => {
    const child = new FakeSessionProcess();
    const spawnSession = vi.fn(() => child);
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession }));
    instance.stdin.write("3");
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("Paste room token"));
    instance.stdin.write("ABCDE-FGHIJ.super-secret-room-key");
    await vi.waitFor(() => expect(instance.lastFrame()).toContain("ABCDE-FGHIJ."));
    expect(instance.lastFrame()).not.toContain("super-secret-room-key");
    instance.stdin.write("\r");
    await vi.waitFor(() => expect(spawnSession).toHaveBeenCalledWith(["join", "ABCDE-FGHIJ.super-secret-room-key"]));
    instance.cleanup();
  });
});

describe("terminal UI helpers", () => {
  it("strips child-process color codes", () => {
    expect(sanitizeTerminalOutput("\u001B[31mfailed\u001B[39m")).toBe("failed");
  });

  it("masks the room secret while retaining the locator", () => {
    const masked = maskRoomToken("ABCDE-FGHIJ.super-secret-room-key");
    expect(masked).toMatch(/^ABCDE-FGHIJ\./);
    expect(masked).not.toContain("super-secret-room-key");
  });

  it("formats durations, previews output, and keeps a stable color per person", () => {
    expect(formatDuration(400)).toBe("0.4s");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(64_000)).toBe("1m 4s");
    expect(outputPreview("a\nb\nc\nd\ne\n", false)).toEqual({ lines: ["a", "b", "c"], hidden: 2 });
    expect(outputPreview("a\nb\nc\nd\ne\n", true)).toEqual({ lines: ["c", "d", "e"], hidden: 2 });
    expect(colorFor("Grace")).toBe(colorFor("Grace"));
  });
});
