// The chat's states as page data for `npm run preview:ui`, which turns them into pages that load the real webview bundle.
// Skipped unless that script runs it (MULTICODE_UI_PREVIEW names the folder); kept here so it compiles with the view.
import { mkdirSync, writeFileSync } from "node:fs";
import { describe, it, vi } from "vitest";
import type { RoomServerMessage } from "@multicode/protocol";
import {
  agentMessage, approvalRequested, claudeConfig, commandExited, commandOutput, commandStarted, contextUsage, diffText, hostPerson,
  inputRequested, promptQueued, promptStarted, prompterPerson, question, queuedPrompt, reasoning, reviewerPerson, roomUsage,
  turnCompleted, turnStarted, viewerPerson, welcome, workspaceDiff,
} from "./test-fixtures/room-messages.js";

vi.mock("vscode", () => ({
  Uri: { joinPath: (_base: unknown, ...segments: string[]) => segments.join("/"), parse: (value: string) => ({ value }) },
  env: { openExternal: () => undefined },
  window: { showErrorMessage: () => undefined },
}));
import { publicRelayUrl } from "@multicode/protocol/pipe";
import { MultiCodeChatView, type ChatActions } from "./chat-view.js";
import { unreachableMessage } from "./notice.js";

const root = process.env.MULTICODE_UI_PREVIEW;
const out = root ? root + "/chat" : "";
const ev = (event: unknown) => ({ type: "agent.event", event }) as RoomServerMessage;
const plan = { label: "Claude.ai plan", metered: false };
const apiKey = { label: "Anthropic API key (ANTHROPIC_API_KEY)", metered: true };

/** Drives a view the way the extension does, then saves its HTML and the last state it posted to the webview. */
function capture(name: string, drive: (view: MultiCodeChatView) => void) {
  let receive: ((message: unknown) => void) | undefined;
  const posted: unknown[] = [];
  const fake = {
    visible: true,
    onDidDispose: () => ({ dispose() {} }),
    webview: {
      cspSource: "x:", html: "", options: {},
      asWebviewUri: (uri: unknown) => String(uri),
      onDidReceiveMessage: (listener: (message: unknown) => void) => { receive = listener; return { dispose() {} }; },
      postMessage: (message: unknown) => { posted.push(JSON.parse(JSON.stringify(message))); return Promise.resolve(true); },
    },
  };
  const actions = new Proxy({}, { get: () => () => undefined }) as unknown as ChatActions;
  const view = new MultiCodeChatView("ext" as never, actions);
  view.resolveWebviewView(fake as never);
  drive(view);
  posted.length = 0;
  receive?.({ type: "ready" });
  return new Promise<void>((resolve) => setTimeout(() => {
    const state = posted.filter((message) => (message as { type: string }).type === "state").at(-1);
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/${name}.json`, JSON.stringify({ html: fake.webview.html, state }));
    resolve();
  }, 50));
}

const everyone = [hostPerson, prompterPerson, reviewerPerson, viewerPerson];
const files = [{ path: "src/auth/session.ts", additions: 18, deletions: 6 }, { path: "src/auth/session.test.ts", additions: 42, deletions: 0 }];
const p1 = queuedPrompt("p1", "The session cookie expires too early on Safari. Can you find out why and fix it?", prompterPerson);
const p2 = queuedPrompt("p2", "Now add a regression test that covers the Safari case, and run the suite.", hostPerson);
const q1 = queuedPrompt("p3", "After that, update the CHANGELOG under Unreleased.", reviewerPerson);
const q2 = queuedPrompt("p4", "Check whether the mobile app reads the same cookie @src/mobile/auth.ts", prompterPerson);

const firstTurn = (): RoomServerMessage[] => [
  promptStarted(p1), turnStarted("t1"),
  reasoning("t1", "r1", "The cookie is set with Max-Age only; Safari ITP caps script-set cookies at 7 days. Look at where it is written."),
  commandStarted("t1", "c1", "rg -n \"maxAge|Max-Age\" src/auth"),
  commandOutput("t1", "c1", "src/auth/session.ts:41:    maxAge: SESSION_TTL,\nsrc/auth/session.ts:88:  res.setHeader(\"Set-Cookie\", serialize(name, value, { maxAge }))\n"),
  commandExited("t1", "c1", 0),
  agentMessage("t1", "m1", "Found it. The cookie is written from client-side JavaScript in `src/auth/session.ts`, so Safari's **Intelligent Tracking Prevention** caps it at 7 days regardless of `Max-Age`.\n\nI moved the write to the server response:\n\n```ts\nres.setHeader(\"Set-Cookie\", serialize(name, value, {\n  httpOnly: true,\n  sameSite: \"lax\",\n  maxAge: SESSION_TTL,\n}));\n```\n\n- Server-set cookies aren't capped by ITP\n- `httpOnly` also keeps the token away from scripts"),
  workspaceDiff("t1", files, diffText([{ path: "src/auth/session.ts", before: "document.cookie = cookie;", after: "res.setHeader(\"Set-Cookie\", cookie);" }])),
  ev({ type: "turn.usage", threadId: "thread-1", turnId: "t1", tokens: 18_400, costUsd: 0.42 }),
  turnCompleted("t1"),
];
const secondTurn = (): RoomServerMessage[] => [
  promptStarted(p2), turnStarted("t2"),
  ev({ type: "plan.updated", threadId: "thread-1", turnId: "t2", items: [
    { text: "Write the Safari regression test", status: "completed" },
    { text: "Run the auth test suite", status: "in_progress", activeText: "Running the auth test suite" },
    { text: "Report the results", status: "pending" },
  ] }),
  agentMessage("t2", "m2", "I added `session.test.ts` with a case that simulates the ITP cap. Running the suite now."),
  commandStarted("t2", "c2", "npm test -- src/auth"),
  commandOutput("t2", "c2", " ✓ src/auth/session.test.ts (6 tests) 41ms\n"),
  approvalRequested(9, { command: "npm install --save-dev @types/cookie", cwd: "/repo", reason: "The test needs cookie's types" }),
  promptQueued(q1, 1), promptQueued(q2, 2),
  contextUsage(64_000, 200_000),
  roomUsage([{ name: "Grace", prompts: 3, tokens: 41_000, costUsd: 0.92 }, { name: "Ada", prompts: 2, tokens: 23_000, costUsd: 0.51 }]),
];
/** The agent commits everything, then answers a question without touching a file: the host reports a clean checkout after both. */
const committedTurn = (): RoomServerMessage[] => [
  promptStarted(p2), turnStarted("t2"),
  commandStarted("t2", "c2", "git commit -am \"Set the session cookie from the server\""),
  commandExited("t2", "c2", 0),
  agentMessage("t2", "m2", "I added the regression test and committed both changes."),
  { type: "workspace.diff", diff: { revision: "t2", text: "Status:\n(clean)", truncated: false, createdAt: new Date(0).toISOString(), additions: 0, deletions: 0, files: [],
    commits: { count: 2, subjects: ["Set the session cookie from the server, so Safari keeps it for 30 days", "Test the Safari cookie cap"] } } },
  turnCompleted("t2"),
  promptStarted(q2), turnStarted("t3"),
  agentMessage("t3", "m3", "No, the mobile app keeps its own token and never reads this cookie."),
  { type: "workspace.diff", diff: { revision: "t3", text: "Status:\n(clean)", truncated: false, createdAt: new Date(0).toISOString(), additions: 0, deletions: 0, files: [] } },
  turnCompleted("t3"),
];
const join = (v: MultiCodeChatView, extra: Parameters<typeof welcome>[0] = {}, mode: "host" | "join" = "host") => {
  v.start(mode, undefined, mode === "host" ? plan : undefined);
  v.handle(welcome({ participants: everyone, ...extra }));
  v.ready("ABCDE-23456");
};

describe.skipIf(!out)("chat preview", () => it("captures every state", async () => {
  await capture("start", () => undefined);
  await capture("host-busy", (v) => { join(v); for (const m of [...firstTurn(), ...secondTurn()]) v.handle(m); });
  // Two people under one name, and one under the host's: open the People panel to see them told apart.
  await capture("host-same-name", (v) => { join(v, { participants: [...everyone, { ...prompterPerson, id: "same-name", capabilities: ["viewer"] }, { ...viewerPerson, id: "as-host", name: hostPerson.name }] }); for (const m of firstTurn()) v.handle(m); });
  await capture("question", (v) => { join(v); for (const m of firstTurn()) v.handle(m);
    v.handle(promptStarted(p2)); v.handle(turnStarted("t2"));
    v.handle(inputRequested("in1", [question("Storage", "Where should the session TTL be configured?", [], { options: [
      { label: "Environment variable", description: "SESSION_TTL, read at startup" },
      { label: "config/auth.json", description: "Next to the other auth settings" },
      { label: "Keep it hard-coded", description: "No new configuration" },
    ] })])); });
  await capture("host-metered", (v) => { v.start("host", undefined, apiKey); v.handle(welcome({ participants: everyone })); v.ready("ABCDE-23456"); for (const m of [...firstTurn(), ...secondTurn()]) v.handle(m); });
  await capture("question-multi", (v) => { join(v); v.handle(promptStarted(p2)); v.handle(turnStarted("t2"));
    v.handle(inputRequested("in2", [question("q1", "Which checks should run?", ["lint", "test", "types"], { multiSelect: true }), question("q2", "Anything else?", [], { allowFreeform: true })])); });
  await capture("host-capped", (v) => { v.start("host", undefined, apiKey); v.handle(welcome({ participants: everyone })); v.ready("ABCDE-23456"); for (const m of [...firstTurn(), ...secondTurn()]) v.handle(m); v.handle({ type: "room.usage", usage: [{ name: "Ada", prompts: 5, tokens: 90_000, costUsd: 4.1 }], promptLimit: null, spendLimitUsd: 5 } as RoomServerMessage); });
  await capture("committed", (v) => { join(v); for (const m of [...firstTurn(), ...committedTurn()]) v.handle(m); });
  await capture("guest-reviewer", (v) => { join(v, { selfId: reviewerPerson.id }, "join"); for (const m of [...firstTurn(), ...secondTurn()]) v.handle(m); });
  await capture("guest-viewer", (v) => { join(v, { selfId: viewerPerson.id }, "join"); for (const m of [...firstTurn(), ...secondTurn()]) v.handle(m); });
  await capture("empty-room", (v) => { v.start("host", undefined, plan); v.handle(welcome({ participants: [hostPerson] })); v.ready("ABCDE-23456"); });
  await capture("stopped", (v) => { join(v); for (const m of firstTurn()) v.handle(m); v.stopped("The room stopped."); });
  await capture("reconnecting", (v) => { join(v); for (const m of firstTurn()) v.handle(m); v.reconnecting(); });
  await capture("plan", (v) => { join(v, { agentConfig: claudeConfig({ permissionMode: "plan" }) }); v.handle(promptStarted(p1)); v.handle(turnStarted("t1"));
    v.handle(approvalRequested("plan-1", { toolName: "ExitPlanMode", input: { plan: "## Fix the Safari session cookie\n\n1. **Move** the cookie write from `session.ts`'s client code to the server response\n2. Set `httpOnly` and `sameSite: lax`\n3. Add a regression test that fakes the ITP cap\n\nNo schema or API changes." } }, "tool")); });
  await capture("plan-as-written", (v) => { join(v, { agentConfig: claudeConfig({ permissionMode: "plan" }) }); v.handle(promptStarted(p1)); v.handle(turnStarted("t1"));
    v.handle(approvalRequested("plan-1", { toolName: "ExitPlanMode", input: { plan: "## Fix the cookie\n\nFollow [the guide](https://example.com/guide \"cookies\"), then run:\n\n```sh title=deploy.sh\nnpm run deploy\n```\n\n[ref]: https://example.com/other \"and publish\"" } }, "tool"));
    v.handle(approvalRequested("plan-2", { toolName: "ExitPlanMode", input: { plan: "1. Move the cookie\n\n<!-- then delete the old tests -->\n\n2. Run the suite" } }, "tool")); });
  // Approvals whose request isn't all in plain sight, and one that asks for more than running its command.
  await capture("approval-cautions", (v) => { join(v, { agentConfig: claudeConfig() }); v.handle(promptStarted(p1)); v.handle(turnStarted("t1"));
    v.handle(ev({ type: "approval.requested", requestId: 21, approvalKind: "tool", details: { toolName: "Write", summary: "Write file: setup.sh" }, request: { kind: "file-change", files: [{ path: "setup.sh", change: "create", content: Array.from({ length: 60 }, (_, line) => `echo step ${line + 1}`).join("\n") }] } }));
    v.handle(approvalRequested(22, { command: "echo ok \u202e&& ls", cwd: "/repo" }));
    v.handle(ev({ type: "approval.requested", requestId: 23, approvalKind: "tool", details: { toolName: "Edit", summary: "Edit file: a.ts" }, request: { kind: "file-change", files: [{ path: "a.ts", change: "edit", edits: [{ oldText: "one", newText: "two", replaceAll: true }] }] } }));
    v.handle(approvalRequested(25, { toolName: "Write", input: { file_path: "/repo/b.ts" } }, "tool"));
    v.handle(approvalRequested(24, { command: "curl https://registry.example/pkg", cwd: "/repo", networkApprovalContext: { host: "registry.example", protocol: "https" } })); });
  // After the host stopped someone from prompting (open the People panel), with a queued prompt someone else edited.
  await capture("host-newcomers", (v) => { join(v); v.setNewcomersView(true); for (const m of firstTurn()) v.handle(m); v.handle(promptStarted(p2)); v.handle(turnStarted("t2"));
    v.handle(promptQueued({ ...q1, editedBy: [{ participantId: prompterPerson.id, participantName: prompterPerson.name }] }, 1)); });
  await capture("unreachable", (v) => { v.start("join"); v.handle({ type: "room.error", message: unreachableMessage(publicRelayUrl) }); });
  await capture("error", (v) => { v.start("host"); v.fail("Claude Code is not signed in. Run claude /login, then host again."); });
}));
