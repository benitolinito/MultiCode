import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { RoomAlert } from "@multicode/protocol";
import type { AgentLogin } from "../agent-login.js";
import type { UiEvent } from "../ui-events.js";
import { InteractiveCli } from "./app.js";
import { lineReader } from "./session-process.js";
import { colorFor, formatDuration, maskRoomToken, nextCursor, outputPreview, previousCursor, sanitizeTerminalOutput } from "./text.js";

// These waits cover git and render work that can exceed vi.waitFor's 1 s default on a busy machine or CI runner.
const waitFor = <T>(callback: () => T | Promise<T>): Promise<T> => vi.waitFor(callback, { timeout: 10_000 });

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

const apiKey: AgentLogin = { provider: "claude", kind: "api-key", label: "Anthropic API key", claudeAuth: "api-key" };
const maxPlan: AgentLogin = { provider: "claude", kind: "plan", label: "Claude Max plan", claudeAuth: "subscription" };

function launch(login: AgentLogin, consented = false) {
  const child = new FakeSessionProcess();
  const spawnSession = vi.fn(() => child);
  const acceptPlan = vi.fn(async () => undefined);
  const alerts: RoomAlert[] = [];
  const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js", name: "Ben", cwd: "/repo" }, spawnSession, checkLogin: async () => ({ login, consented }), acceptPlan, onAlert: (alert: RoomAlert) => alerts.push(alert) }));
  return { child, spawnSession, acceptPlan, alerts, instance };
}

async function startHost() {
  const { child, spawnSession, alerts, instance } = launch(apiKey);
  const lines: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string)));
  instance.stdin.write("2");
  await waitFor(() => expect(spawnSession).toHaveBeenCalledWith(["host", "--agent", "claude", "--claude-auth", "api-key", "--name", "Ben"]));
  child.emitUi({ kind: "hosting", self: host, roomCode: "TEST1-ROOM2", agentConfig });
  child.emitUi({ kind: "invite", token: "TEST1-ROOM2.secret", command: "npx @benitolinito/multicode join TEST1-ROOM2.secret", relayUrl: "wss://relay" });
  await waitFor(() => expect(instance.lastFrame()).toContain("connected"));
  return { child, instance, lines, alerts };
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
    expect(frame).toContain("npx @benitolinito/multicode join TEST1-ROOM2.secret");
    expect(frame).toContain("https://multicode.party/join/");
    expect(frame).toContain("Claude · Anthropic API key · opus · ask mode");
    expect(frame).toContain("TEST1-ROOM2");

    instance.stdin.write("Fix the tests");
    await waitFor(() => expect(instance.lastFrame()).toContain("Fix the tests"));
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toEqual(["Fix the tests"]));

    child.emitUi({ kind: "room", message: { type: "prompt.started", prompt: { promptId: "p1", participantId: "host", participantName: "Ben", text: "Fix the tests", submittedAt: "" } } });
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "tool.started", threadId: "t", turnId: "u", itemId: "i", toolName: "Bash", displayName: "Bash", summary: "npm test" } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Claude is working on your prompt"));
    expect(instance.lastFrame()).toContain("Bash(npm test)");
    instance.cleanup();
  });

  it("shows a retry on the working line in place of 'working', then goes back", async () => {
    const { child, instance } = await startHost();
    child.emitUi({ kind: "room", message: { type: "prompt.started", prompt: { promptId: "p1", participantId: "host", participantName: "Ben", text: "Fix", submittedAt: "" } } });
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "agent.status", threadId: "t", kind: "retrying", text: "Claude API 529 error (attempt 1 of 10)", transient: true, until: Date.now() + 30_000 } } });
    await waitFor(() => expect(instance.lastFrame()).toMatch(/Claude API 529 error \(attempt 1 of 10\) · retrying in \d+s/));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "agent.status", threadId: "t", kind: "retrying", text: "", transient: true } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Claude is working on your prompt"));
    instance.cleanup();
  });

  it("shows the room connection from connection events, not from printed lines", async () => {
    const { child, instance } = await startHost();
    expect(instance.lastFrame()).toContain("● connected");
    child.stderr.write("! Relay connection interrupted; resuming the room…\n");
    await waitFor(() => expect(instance.lastFrame()).toContain("Relay connection interrupted; resuming the room…"));
    expect(instance.lastFrame()).toContain("● connected");
    child.emitUi({ kind: "connection", state: "reconnecting" });
    await waitFor(() => expect(instance.lastFrame()).toContain("● reconnecting"));
    child.emitUi({ kind: "connection", state: "connected" });
    await waitFor(() => expect(instance.lastFrame()).toContain("● connected"));
    child.emitUi({ kind: "connection", state: "lost" });
    await waitFor(() => expect(instance.lastFrame()).toContain("● disconnected"));
    instance.cleanup();
  });

  it("stops showing the working line once the agent exits mid-turn", async () => {
    const { child, instance } = await startHost();
    child.emitUi({ kind: "room", message: { type: "prompt.started", prompt: { promptId: "p1", participantId: "host", participantName: "Ben", text: "Fix", submittedAt: "" } } });
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "u" } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Claude is working on your prompt"));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "agent.exited", exitCode: 1, signal: null } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Claude exited (exit 1)"));
    expect(instance.lastFrame()).not.toContain("is working");
    expect(instance.lastFrame()).not.toContain("Queue another prompt");
    instance.cleanup();
  });

  it("answers an approval with a single key", async () => {
    const { child, instance, lines } = await startHost();
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 42, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "rm -rf dist" } } } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Run this command?"));
    expect(instance.lastFrame()).toContain("rm -rf dist");
    instance.stdin.write("y");
    await waitFor(() => expect(lines).toContain("/approve 42 accept"));
    instance.cleanup();
  });

  it("offers 'Allow for this session' when the host does, and sends it as accept-session", async () => {
    const { child, instance, lines } = await startHost();
    const options = [{ id: "accept", decision: "accept", label: "Allow" }, { id: "accept-session", decision: "accept", label: "Allow for this session", description: "This exact command in /w, until the session ends or the host revokes it" }];
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 43, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "ls -la" } }, request: { kind: "command", title: "Run?", toolName: "Bash", command: "ls -la", options } } } } as never);
    await waitFor(() => expect(instance.lastFrame()).toContain("4. Allow for this session"));
    expect(instance.lastFrame()).toContain("1. Allow");
    instance.stdin.write("4");
    await waitFor(() => expect(lines).toContain("/approve 43 accept-session"));
    instance.cleanup();
  });

  it("asks twice before allowing a request a participant hasn't seen all of, and tells the host so", async () => {
    const child = new FakeSessionProcess();
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession: () => child }));
    const lines: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string)));
    instance.stdin.write("3");
    await waitFor(() => expect(instance.lastFrame()).toContain("Paste the invite message or room token"));
    instance.stdin.write("ABCDE-FGHIJ.secret");
    await waitFor(() => expect(instance.lastFrame()).toContain("ABCDE-FGHIJ."));
    instance.stdin.write("\r");
    const me = { id: "me", name: "Grace", joinedAt: "", host: false, synced: true, capabilities: ["viewer", "prompter", "reviewer"] as Array<"viewer" | "prompter" | "reviewer"> };
    child.emitUi({ kind: "room", message: { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host, me], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], agentConfig } });
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 5, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "cat big.txt\n…[700 KB not shown]" } }, truncated: true, omittedBytes: 700 * 1024 } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Allow without seeing all"));
    expect(instance.lastFrame()).toContain("too large to show");
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Press enter again"));
    expect(lines).toEqual([]);
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toEqual(["/approve 5 accept --partial"]));
    instance.cleanup();
  });

  it("wraps a long command, and asks twice only when part of it is hidden", async () => {
    const { child, instance, lines } = await startHost();
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 1, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: `echo ${"x".repeat(500)} done` } } } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("done"));
    expect(instance.lastFrame()).not.toContain("without seeing all");
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toEqual(["/approve 1 accept"]));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "accept" } } });

    // 2,000 characters wrap past 20 lines at this width: the rest is counted and allowing it takes a second enter.
    const long = Array.from({ length: 2_000 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 2, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: long } } } } });
    await waitFor(() => expect(instance.lastFrame()).toMatch(/… \d+ more lines not shown/));
    expect(instance.lastFrame()).toContain(long.slice(0, 80));
    expect(instance.lastFrame()).toContain("Allow without seeing all");
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Press enter again"));
    expect(lines).toEqual(["/approve 1 accept"]);
    instance.stdin.write("\r");
    // The host's own decision is trusted, so it carries no flag.
    await waitFor(() => expect(lines).toEqual(["/approve 1 accept", "/approve 2 accept"]));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.resolved", requestId: 2, decision: "accept" } } });

    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 3, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "ls" } } } } });
    await waitFor(() => expect(instance.lastFrame()).toMatch(/Run this command\?\s*│\s*│\s+ls\s/));
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toContain("/approve 3 accept"));
    instance.cleanup();
  });

  it("shows a typed request's files, and asks twice when some of a file is hidden", async () => {
    const { child, instance, lines } = await startHost();
    const content = Array.from({ length: 20 }, (_, index) => `row ${index + 1}`).join("\n");
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 4, approvalKind: "claude.tool.Write", details: { toolName: "Write", summary: "Write file: notes.md" }, request: { kind: "file-change", title: "Write notes.md?", files: [{ path: "notes.md", change: "create", content }] } } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Create: notes.md"));
    expect(instance.lastFrame()).toContain("row 12");
    expect(instance.lastFrame()).not.toContain("row 13");
    expect(instance.lastFrame()).toContain("… 8 more lines");
    expect(instance.lastFrame()).toContain("Allow without seeing all");
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Press enter again"));
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toEqual(["/approve 4 accept"]));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.resolved", requestId: 4, decision: "accept", actorName: "Ben" } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("· Ben"));
    instance.cleanup();
  });

  it("applies two arrow keys that arrive in one write to a question", async () => {
    const { child, instance, lines } = await startHost();
    const options = ["Red", "Green", "Blue"].map((label) => ({ label, description: "" }));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "input.requested", requestId: "q1", toolUseId: "t1", questions: [{ id: "color", header: "Color", question: "Which color?", options, multiSelect: false, allowFreeform: false }] } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Which color?"));
    expect(instance.lastFrame()).toContain("❯ 1. Red");
    instance.stdin.write("\u001B[B\u001B[B");
    await waitFor(() => expect(instance.lastFrame()).toContain("❯ 3. Blue"));
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toContain(`/answer q1 ${JSON.stringify({ color: "Blue" })}`));
    instance.cleanup();
  });

  it("rings for an approval and shows what the room has used", async () => {
    const { child, instance, alerts, lines } = await startHost();
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 9, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "npm test" } } } } });
    await waitFor(() => expect(alerts).toEqual([{ kind: "approval", text: "Approval needed to run: npm test" }]));
    instance.stdin.write("y");
    await waitFor(() => expect(lines).toContain("/approve 9 accept"));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.resolved", requestId: 9, decision: "accept" } } });

    child.emitUi({ kind: "room", message: { type: "room.usage", usage: [{ name: "Ben", prompts: 2, tokens: 48_000, costUsd: 0.42 }, { name: "Grace", prompts: 1, tokens: 9_000, costUsd: 0.08 }], promptLimit: 5 } });
    await waitFor(() => expect(instance.lastFrame()).toContain("≈$0.50"));
    instance.stdin.write("/usage");
    await waitFor(() => expect(instance.lastFrame()).toContain("/usage"));
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Usage in this room"));
    expect(instance.lastFrame()).toContain("1/5 prompts · 9k tokens · ≈$0.08");
    instance.stdin.write("/pr");
    await waitFor(() => expect(instance.lastFrame()).toContain("Open a draft pull request"));
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toContain("/pr"));
    instance.cleanup();
  });

  it("shows an approval nobody decided as expired when the turn ends", async () => {
    const { child, instance } = await startHost();
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "approval.requested", requestId: 9, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "npm test" } } } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("npm test"));
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "turn" } } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Expired npm test · Turn ended"));
    instance.cleanup();
  });

  it("shows what the agent is thinking about, folds the thought, and prints it in full on /thinking", async () => {
    const { child, instance } = await startHost();
    const reasoning = (type: "agent.reasoning.delta" | "agent.reasoning.completed", text: string) =>
      child.emitUi({ kind: "room", message: { type: "agent.event", event: { type, threadId: "t", turnId: "u", itemId: "r", text } } });
    reasoning("agent.reasoning.delta", "**Planning the fix**\n\nRelease the lease when the terminal closes.");
    await waitFor(() => expect(instance.lastFrame()).toContain("Planning the fix… (0s)"));
    reasoning("agent.reasoning.completed", "");
    await waitFor(() => expect(instance.lastFrame()).toContain("Thought · Planning the fix"));
    expect(instance.lastFrame()).not.toContain("Release the lease");
    instance.stdin.write("/thinking");
    await waitFor(() => expect(instance.lastFrame()).toContain("Show the agent's latest thinking"));
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Release the lease when the terminal closes."));
    instance.cleanup();
  });

  it("offers a reviewer /undo, and sends it for the turn the host names", async () => {
    const child = new FakeSessionProcess();
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession: () => child }));
    const lines: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string)));
    instance.stdin.write("3");
    await waitFor(() => expect(instance.lastFrame()).toContain("Paste the invite message or room token"));
    instance.stdin.write("ABCDE-FGHIJ.secret");
    await waitFor(() => expect(instance.lastFrame()).toContain("ABCDE-FGHIJ."));
    instance.stdin.write("\r");
    const me = { id: "me", name: "Grace", joinedAt: "", host: false, synced: true, capabilities: ["viewer", "prompter", "reviewer"] as Array<"viewer" | "prompter" | "reviewer"> };
    child.emitUi({ kind: "room", message: { type: "room.welcome", roomId: "ABCDE-FGHIJ", selfId: "me", participants: [host, me], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], agentConfig } });
    await waitFor(() => expect(instance.lastFrame()).toContain("Joined room"));
    instance.stdin.write("/un");
    await waitFor(() => expect(instance.lastFrame()).toContain("Undo the files the agent changed"));
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Nothing to undo"));
    expect(lines).toEqual([]);
    child.emitUi({ kind: "room", message: { type: "agent.event", event: { type: "workspace.undoable", turnId: "turn-7", author: "Bob" } } });
    instance.stdin.write("/undo");
    await waitFor(() => expect(instance.lastFrame()).toContain("Undo the files the agent changed"));
    instance.stdin.write("\r");
    await waitFor(() => expect(lines).toEqual(["/undo turn-7"]));
    await waitFor(() => expect(instance.lastFrame()).toContain("Undoing the turn Bob prompted"));
    instance.stdin.write("/help");
    await waitFor(() => expect(instance.lastFrame()).toContain("Show the commands you can use"));
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("Undo the files the agent changed"));
    instance.cleanup();
  });

  it("suggests slash commands and runs local ones", async () => {
    const { instance } = await startHost();
    instance.stdin.write("/pa");
    await waitFor(() => expect(instance.lastFrame()).toContain("List who is in the room"));
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("1 in the room"));
    instance.cleanup();
  });

  it("asks once before hosting on a Claude.ai plan, then hosts with it", async () => {
    const { spawnSession, acceptPlan, instance } = launch(maxPlan);
    instance.stdin.write("2");
    await waitFor(() => expect(instance.lastFrame()).toContain("Host with your Claude Max plan?"));
    expect(instance.lastFrame()).toContain("count against its usage limits");
    expect(instance.lastFrame()).toContain("❯ 2. No, go back");
    expect(spawnSession).not.toHaveBeenCalled();
    instance.stdin.write("y");
    await waitFor(() => expect(spawnSession).toHaveBeenCalledWith(["host", "--agent", "claude", "--claude-auth", "subscription", "--name", "Ben"]));
    expect(acceptPlan).toHaveBeenCalledWith("claude");
    instance.cleanup();
  });

  it("goes back to the launcher when the host declines, and skips the question once agreed", async () => {
    const declined = launch(maxPlan);
    declined.instance.stdin.write("2");
    await waitFor(() => expect(declined.instance.lastFrame()).toContain("Host with your Claude Max plan?"));
    declined.instance.stdin.write("\r");
    await waitFor(() => expect(declined.instance.lastFrame()).toContain("What would you like to do?"));
    expect(declined.spawnSession).not.toHaveBeenCalled();
    expect(declined.acceptPlan).not.toHaveBeenCalled();
    declined.instance.cleanup();

    const agreed = launch(maxPlan, true);
    agreed.instance.stdin.write("2");
    await waitFor(() => expect(agreed.spawnSession).toHaveBeenCalledWith(["host", "--agent", "claude", "--claude-auth", "subscription", "--name", "Ben"]));
    agreed.instance.cleanup();
  });

  it("explains how to sign in when Claude is signed out", async () => {
    const { spawnSession, instance } = launch({ provider: "claude", kind: "signed-out", label: "not signed in" });
    instance.stdin.write("2");
    await waitFor(() => expect(instance.lastFrame()).toContain("Claude isn't signed in"));
    expect(spawnSession).not.toHaveBeenCalled();
    instance.cleanup();
  });

  it("masks a pasted join token and passes the complete token to the session", async () => {
    const child = new FakeSessionProcess();
    const spawnSession = vi.fn(() => child);
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession }));
    instance.stdin.write("3");
    await waitFor(() => expect(instance.lastFrame()).toContain("Paste the invite message or room token"));
    instance.stdin.write("ABCDE-FGHIJ.super-secret-room-key");
    await waitFor(() => expect(instance.lastFrame()).toContain("ABCDE-FGHIJ."));
    expect(instance.lastFrame()).not.toContain("super-secret-room-key");
    instance.stdin.write("\r");
    await waitFor(() => expect(spawnSession).toHaveBeenCalledWith(["join", "ABCDE-FGHIJ.super-secret-room-key"]));
    instance.cleanup();
  });

  it("takes a whole pasted invite message and joins with only its token", async () => {
    const child = new FakeSessionProcess();
    const spawnSession = vi.fn(() => child);
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession }));
    const token = `K7MNP-4XQ2R.${"s".repeat(43)}`;
    instance.stdin.write("3");
    await waitFor(() => expect(instance.lastFrame()).toContain("Paste the invite message or room token"));
    instance.stdin.write(`\u001B[200~Join my MultiCode room.\n\nnpx @benitolinito/multicode join\n\nRoom token (keep it private):\n${token}\u001B[201~`);
    await waitFor(() => expect(instance.lastFrame()).toContain("K7MNP-4XQ2R."));
    expect(instance.lastFrame()).not.toContain("s".repeat(43));
    instance.stdin.write("\r");
    await waitFor(() => expect(spawnSession).toHaveBeenCalledWith(["join", token]));
    instance.cleanup();
  });

  it("says when pasted text holds no room token, and stays on the join screen", async () => {
    const spawnSession = vi.fn(() => new FakeSessionProcess());
    const instance = render(React.createElement(InteractiveCli, { options: { entryPath: "/tmp/multicode.js" }, spawnSession }));
    instance.stdin.write("3");
    await waitFor(() => expect(instance.lastFrame()).toContain("Paste the invite message or room token"));
    instance.stdin.write("\u001B[200~Join my MultiCode room.\nRoom token (keep it private):\u001B[201~");
    await waitFor(() => expect(instance.lastFrame()).toContain("JoinmyMultiCoderoom."));
    instance.stdin.write("\r");
    await waitFor(() => expect(instance.lastFrame()).toContain("No room token found"));
    expect(spawnSession).not.toHaveBeenCalled();
    instance.cleanup();
  });
});

describe("terminal UI helpers", () => {
  it("strips child-process color codes", () => {
    expect(sanitizeTerminalOutput("\u001B[31mfailed\u001B[39m")).toBe("failed");
  });

  it("drops OSC sequences and stray control characters", () => {
    expect(sanitizeTerminalOutput("a\u001B]0;title\u0007b\u0007\u0085c")).toBe("abc");
  });

  it("moves and deletes over an emoji as one character", () => {
    const text = "a😀b";
    expect(nextCursor(text, 1)).toBe(3);
    expect(previousCursor(text, 3)).toBe(1);
    expect(previousCursor(text, 4)).toBe(3);
    expect(nextCursor(text, 4)).toBe(4);
    expect(previousCursor(text, 0)).toBe(0);
  });

  it("decodes a character split across two reads", () => {
    const lines: string[] = [];
    const read = lineReader((chunk) => lines.push(...chunk));
    const bytes = Buffer.from("héllo\n");
    read(bytes.subarray(0, 2));
    read(bytes.subarray(2));
    expect(lines).toEqual(["héllo"]);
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
