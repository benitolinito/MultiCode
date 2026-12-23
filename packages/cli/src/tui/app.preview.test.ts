// The terminal UI's frames at 100, 64 and 44 columns for `npm run preview:ui`, which turns their colour codes into pages.
// Skipped unless that script runs it (MULTICODE_UI_PREVIEW names the folder); kept here so it compiles with the app.
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink-testing-library";
import { describe, it, vi } from "vitest";
import type { AgentLogin } from "@multicode/protocol";
import type { UiEvent } from "../ui-events.js";
import { InteractiveCli } from "./app.js";

vi.mock("../agent-session.js", async (original) => ({ ...await original<typeof import("../agent-session.js")>(), listAgentConversations: async () => [] }));
const waitFor = <T>(cb: () => T | Promise<T>) => vi.waitFor(cb, { timeout: 10_000 });
const root = process.env.MULTICODE_UI_PREVIEW;
const out = root ? root + "/terminal" : "";
class Fake extends EventEmitter {
  readonly stdout = new PassThrough(); readonly stderr = new PassThrough(); readonly stdin = new PassThrough(); readonly events = new PassThrough();
  exitCode: number | null = null; signalCode: NodeJS.Signals | null = null; readonly kill = vi.fn(() => true);
  emitUi(event: UiEvent): void { this.events.write(`${JSON.stringify(event)}\n`); }
}
const person = (id: string, name: string, caps: string[], hostFlag = false) => ({ id, name, joinedAt: "", host: hostFlag, synced: true, capabilities: caps as never });
const host = person("host", "Ada", ["viewer", "prompter", "reviewer", "host"], true);
const grace = person("grace", "Grace", ["viewer", "prompter"]);
const rita = person("rev", "Rita", ["viewer", "reviewer"]);
const agentConfig = { provider: "claude" as const, displayName: "Claude", models: [], model: "opus", permissionMode: "ask" as const, capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true } };
const plan: AgentLogin = { provider: "claude", kind: "plan", label: "Claude Max plan", claudeAuth: "subscription" };
const ev = (event: unknown): UiEvent => ({ kind: "room", message: { type: "agent.event", event } as never });
const room = (message: unknown): UiEvent => ({ kind: "room", message: message as never });
const t = "thread";

function launch(columns: number, rows: number, agents: readonly ("codex" | "claude")[] = ["codex", "claude"]) {
  const child = new Fake();
  const instance = render(React.createElement(InteractiveCli, { findPausedRoom: async () => undefined, findAgents: async () => agents, options: { entryPath: "/tmp/m.js", name: "Ada", cwd: "/repo" }, spawnSession: () => child as never, checkLogin: async () => ({ login: plan, consented: true }), acceptPlan: async () => undefined, onAlert: () => undefined, now: () => 1_000_000 }));
  Object.defineProperties(instance.stdout, { columns: { value: columns, configurable: true }, rows: { value: rows, configurable: true } });
  instance.stdout.emit("resize");
  return { child, instance };
}
const save = (name: string, frame: string | undefined) => { mkdirSync(out, { recursive: true }); writeFileSync(`${out}/${name}.ansi`, frame ?? ""); };
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

async function hosted(columns: number, rows: number) {
  const claudeOnly = launch(columns, rows, ["claude"]).instance;
  const { child, instance } = launch(columns, rows);
  await pause(300);
  save(`launcher-claude-only-${columns}`, claudeOnly.lastFrame());
  claudeOnly.cleanup();
  save(`launcher-${columns}`, instance.lastFrame());
  instance.stdin.write("2");
  await pause(300);
  child.emitUi({ kind: "hosting", self: host, roomCode: "ABCDE-23456", agentConfig });
  child.emitUi({ kind: "invite", token: "ABCDE-23456.secret", command: "npx @benitolinito/multicode join", invite: "ABCDE-23456.secret", relayUrl: "wss://relay" });
  await waitFor(() => { if (!instance.lastFrame()?.includes("ABCDE")) throw new Error("not hosted"); });
  await pause();
  save(`hosted-${columns}`, instance.lastFrame());
  instance.stdin.write("/");
  await pause(300);
  save(`slash-${columns}`, instance.lastFrame());
  instance.stdin.write("\u007f");
  await pause(200);
  return { child, instance };
}

describe.skipIf(!out)("terminal preview", () => { for (const columns of [100, 64, 44]) it(`captures ${columns} columns`, async () => {
  const { child, instance } = await hosted(columns, 46);
  child.emitUi(room({ type: "participant.joined", participant: grace }));
  child.emitUi(room({ type: "participant.joined", participant: rita }));
  child.emitUi(room({ type: "prompt.started", prompt: { promptId: "p1", participantId: "grace", participantName: "Grace", text: "The session cookie expires too early on Safari. Can you find out why and fix it?", submittedAt: "" } }));
  child.emitUi(ev({ type: "turn.started", threadId: t, turnId: "u1" }));
  child.emitUi(ev({ type: "agent.reasoning.completed", threadId: t, turnId: "u1", itemId: "r1", text: "The cookie is set with Max-Age only; Safari ITP caps script-set cookies." }));
  child.emitUi(ev({ type: "tool.started", threadId: t, turnId: "u1", itemId: "g1", toolName: "Grep", displayName: "Search", summary: "maxAge|Max-Age in src/auth" }));
  child.emitUi(ev({ type: "tool.completed", threadId: t, turnId: "u1", itemId: "g1", toolName: "Grep", displayName: "Search", status: "completed", durationMs: 412, output: "src/auth/session.ts:41:    maxAge: SESSION_TTL,\nsrc/auth/session.ts:88:  res.setHeader(...)" }));
  child.emitUi(ev({ type: "command.started", threadId: t, turnId: "u1", itemId: "c1", command: "npm test -- src/auth" }));
  child.emitUi(ev({ type: "command.output", threadId: t, turnId: "u1", itemId: "c1", text: " ✓ src/auth/session.test.ts (6 tests) 41ms\n ✗ src/auth/cookie.test.ts > expires (1 failed)\n" }));
  child.emitUi(ev({ type: "command.exited", threadId: t, turnId: "u1", itemId: "c1", exitCode: 1 }));
  child.emitUi(ev({ type: "agent.message.completed", threadId: t, turnId: "u1", itemId: "m1", text: "Found it. The cookie is written from client-side JavaScript in `src/auth/session.ts`, so Safari's **Intelligent Tracking Prevention** caps it at 7 days.\n\nI moved the write to the server response:\n\n```ts\nres.setHeader(\"Set-Cookie\", serialize(name, value, { httpOnly: true, maxAge: SESSION_TTL }));\n```\n\n- Server-set cookies aren't capped by ITP\n- `httpOnly` also keeps the token away from scripts\n\n| Browser | Before | After |\n|---|---|---|\n| Safari 18 | signed out after 7 days | **30 days** |\n| Chrome, Firefox | 30 days | 30 days |\n\nTo check it:\n\n1. Run the auth suite:\n   ```sh\n   npm test -- src/auth\n   ```\n2. Sign in with Safari:\n   - in a private window\n   - then again after a week" }));
  child.emitUi(room({ type: "workspace.diff", diff: { revision: "u1", text: "", truncated: false, createdAt: "", files: [{ path: "src/auth/session.ts", additions: 18, deletions: 6 }, { path: "src/auth/session.test.ts", additions: 42, deletions: 0 }] } }));
  child.emitUi(ev({ type: "turn.usage", threadId: t, turnId: "u1", tokens: 18400, costUsd: 0.42 }));
  child.emitUi(ev({ type: "turn.completed", threadId: t, turnId: "u1", status: "completed" }));
  child.emitUi(room({ type: "prompt.started", prompt: { promptId: "p2", participantId: "host", participantName: "Ada", text: "Now add a regression test that covers the Safari case, and run the suite.", submittedAt: "" } }));
  child.emitUi(ev({ type: "turn.started", threadId: t, turnId: "u2" }));
  child.emitUi(ev({ type: "plan.updated", threadId: t, turnId: "u2", items: [
    { text: "Write the Safari regression test", status: "completed" },
    { text: "Run the auth test suite", status: "in_progress", activeText: "Running the auth test suite" },
    { text: "Report the results", status: "pending" },
  ] }));
  child.emitUi(room({ type: "prompt.queued", prompt: { promptId: "p3", participantId: "rev", participantName: "Rita", text: "After that, update the CHANGELOG under Unreleased.", submittedAt: "" }, position: 1 }));
  child.emitUi(ev({ type: "context.usage", threadId: t, usedTokens: 64000, windowTokens: 200000 }));
  await pause(300);
  save(`working-${columns}`, instance.lastFrame());
  child.emitUi(ev({ type: "approval.requested", requestId: 9, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "npm install --save-dev @types/cookie", description: "The test needs cookie's types" } } }));
  await pause(300);
  save(`approval-${columns}`, instance.lastFrame());
  child.emitUi(ev({ type: "approval.resolved", requestId: 9, decision: "accept", actorName: "Ada" }));
  child.emitUi(ev({ type: "input.requested", requestId: "in1", toolUseId: "tu", questions: [{ id: "q", header: "Storage", question: "Where should the session TTL be configured?", multiSelect: false, allowFreeform: false, options: [
    { label: "Environment variable", description: "SESSION_TTL, read at startup" }, { label: "config/auth.json", description: "Next to the other auth settings" }, { label: "Keep it hard-coded", description: "No new configuration" } ] }] }));
  await pause(300);
  save(`question-${columns}`, instance.lastFrame());
  child.emitUi(ev({ type: "input.cancelled", requestId: "in1" }));
  child.emitUi({ kind: "connection", state: "reconnecting" });
  await pause(300);
  save(`reconnecting-${columns}`, instance.lastFrame());
  child.emitUi({ kind: "connection", state: "connected" });
  child.emitUi(ev({ type: "agent.exited", exitCode: 1, signal: null }));
  await pause(300);
  save(`exited-${columns}`, instance.lastFrame());
  instance.cleanup();
}); });
