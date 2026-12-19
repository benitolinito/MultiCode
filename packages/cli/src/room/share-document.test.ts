import type { AgentEvent, QueuedPrompt, RoomServerMessage, TranscriptEntry } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { buildShareDocument, maxShareRowText, redactShareText, type ShareOptions } from "./share-document.js";

const options: ShareOptions = { host: "Ada", agent: "Codex", workspacePath: "/home/ada/work/app", home: "/home/ada", environment: {}, now: 1_000_000 };
let seq = 0;
const entry = (message: RoomServerMessage, at = 1_000 + seq): TranscriptEntry => ({ seq: ++seq, at, message: { ...message, seq } as RoomServerMessage });
const event = (value: AgentEvent): TranscriptEntry => entry({ type: "agent.event", event: value });
const prompt = (text: string, participantName = "Ada", participantId = "host", extra: Partial<QueuedPrompt> = {}): QueuedPrompt => ({ promptId: `p${seq}`, participantId, participantName, text, submittedAt: "2026-12-19T10:00:00.000Z", ...extra });
const turn = { threadId: "th", turnId: "t1" };

/** A transcript with every kind of entry, each carrying something the share must leave out. */
function richTranscript(): TranscriptEntry[] {
  return [
    entry({ type: "prompt.started", prompt: prompt("Fix the parser", "Ada", "host", { attachments: [{ kind: "image", mediaType: "image/png", bytes: 120 }], model: "gpt-x" }) }),
    event({ type: "turn.started", ...turn }),
    event({ type: "agent.reasoning.completed", ...turn, itemId: "r1", text: "PRIVATE-REASONING" }),
    event({ type: "command.started", ...turn, itemId: "c1", command: "npm test", cwd: "/home/ada/work/app/SECRET-CWD" }),
    event({ type: "command.output", ...turn, itemId: "c1", text: "COMMAND-OUTPUT" }),
    event({ type: "command.exited", ...turn, itemId: "c1", exitCode: 1, output: "EXIT-OUTPUT" }),
    event({ type: "tool.started", ...turn, itemId: "x1", toolName: "Read", displayName: "Read", summary: "src/parser.ts", preview: { content: "FILE-CONTENTS" } }),
    event({ type: "tool.output", ...turn, itemId: "x1", text: "TOOL-OUTPUT" }),
    event({ type: "tool.completed", ...turn, itemId: "x1", toolName: "Read", displayName: "Read", status: "completed", output: "TOOL-RESULT", preview: { content: "PREVIEW-CONTENTS" } }),
    event({ type: "approval.requested", requestId: 7, approvalKind: "item/fileChange/requestApproval", details: { patch: "APPROVAL-DETAILS" }, request: { kind: "file-change", title: "Change files?", files: [{ path: "a.ts", change: "create", content: "APPROVAL-CONTENT" }] } }),
    event({ type: "approval.resolved", requestId: 7, decision: "accept", actorName: "Grace", reason: "APPROVAL-REASON" }),
    event({ type: "plan.updated", ...turn, items: [{ text: "Read the parser", status: "completed" }], explanation: "PLAN-EXPLANATION" }),
    event({ type: "plan.updated", ...turn, items: [{ text: "Read the parser", status: "completed" }, { text: "Fix it", status: "in_progress" }] }),
    event({ type: "agent.message.delta", ...turn, itemId: "m1", text: "Fixed " }),
    event({ type: "agent.message.delta", ...turn, itemId: "m1", text: "the **parser**." }),
    event({ type: "turn.usage", ...turn, tokens: 1234, costUsd: 0.5 }),
    event({ type: "agent.status", threadId: "th", kind: "retry", text: "STATUS-TEXT" } as AgentEvent),
    event({ type: "input.requested", requestId: "q1", toolUseId: "u1", questions: [{ id: "color", header: "Color", question: "Which color?", options: [{ label: "Blue", description: "OPTION-DESCRIPTION" }], multiSelect: false, allowFreeform: false }] }),
    event({ type: "input.answered", requestId: "q1", answers: { color: "Blue" }, actorName: "Grace" }),
    entry({ type: "agent.interrupt.requested", participantId: "p2", name: "Bob" }),
    event({ type: "turn.completed", ...turn, status: "interrupted" }),
    entry({ type: "prompt.steered", prompt: prompt("Also the tests", "Bob", "p2") }),
    entry({ type: "workspace.diff", diff: { revision: "r", text: "diff --git a/a.ts b/a.ts\n+PATCH-LINE", truncated: false, createdAt: "2026-12-19T10:00:00.000Z", additions: 1, deletions: 0, files: [{ path: "a.ts", additions: 1, deletions: 0 }] } }),
    entry({ type: "room.error", message: "ROOM-ERROR" }),
  ];
}

describe("buildShareDocument", () => {
  it("keeps the conversation, in order, with only the fields it names", () => {
    const document = buildShareDocument({ entries: richTranscript(), droppedThrough: 0 }, options);
    expect(document.rows.map((row) => row.kind)).toEqual(["prompt", "command", "tool", "decision", "plan", "reply", "question", "interrupt", "event", "steer"]);
    expect(document.rows[0]).toMatchObject({ kind: "prompt", by: "Ada", host: true, text: "Fix the parser", images: 1 });
    expect(document.rows[1]).toMatchObject({ kind: "command", text: "npm test", ok: false });
    expect(document.rows[2]).toMatchObject({ kind: "tool", text: "Read: src/parser.ts", ok: true });
    expect(document.rows[3]).toMatchObject({ kind: "decision", text: "Asked to approve a file change: approved.", by: "Grace" });
    expect(document.rows[4]).toMatchObject({ kind: "plan", items: [{ text: "Read the parser", status: "completed" }, { text: "Fix it", status: "in_progress" }] });
    expect(document.rows[5]).toMatchObject({ kind: "reply", text: "Fixed the **parser**." });
    expect(document.rows[6]).toMatchObject({ kind: "question", text: "Which color?", answer: "Blue", by: "Grace" });
    expect(document.rows[7]).toMatchObject({ kind: "interrupt", by: "Bob" });
    expect(document.rows[9]).toMatchObject({ kind: "steer", by: "Bob", text: "Also the tests" });
    expect(document.people).toEqual(["Ada", "Grace", "Bob"]);
    expect(document.diff).toEqual({ files: [{ path: "a.ts", additions: 1, deletions: 0 }], additions: 1, deletions: 0 });
    expect(document).toMatchObject({ version: 1, host: "Ada", agent: "Codex", createdAt: 1_000_000, truncated: false, shortened: false });
  });

  it("leaves out reasoning, outputs, previews, approval details, working directories, usage, statuses and room errors", () => {
    const json = JSON.stringify(buildShareDocument({ entries: richTranscript(), droppedThrough: 0 }, options));
    for (const excluded of ["PRIVATE-REASONING", "SECRET-CWD", "COMMAND-OUTPUT", "EXIT-OUTPUT", "FILE-CONTENTS", "TOOL-OUTPUT", "TOOL-RESULT", "PREVIEW-CONTENTS",
      "APPROVAL-DETAILS", "APPROVAL-CONTENT", "APPROVAL-REASON", "PLAN-EXPLANATION", "STATUS-TEXT", "OPTION-DESCRIPTION", "ROOM-ERROR", "PATCH-LINE",
      "gpt-x", "costUsd", "1234", "image/png", "\"seq\"", "participantId", "promptId", "threadId"]) {
      expect(json, excluded).not.toContain(excluded);
    }
  });

  it("includes the patch only when asked", () => {
    const document = buildShareDocument({ entries: richTranscript(), droppedThrough: 0 }, { ...options, patches: true });
    expect(document.diff?.patch).toBe("diff --git a/a.ts b/a.ts\n+PATCH-LINE");
  });

  it("replaces people's names when anonymized, the host's with Host", () => {
    const document = buildShareDocument({ entries: richTranscript(), droppedThrough: 0 }, { ...options, anonymize: true });
    expect(document.host).toBe("Host");
    expect(document.people).toEqual(["Host", "Participant 1", "Participant 2"]);
    expect(JSON.stringify(document)).not.toMatch(/Grace|Bob|"Ada"/);
  });

  it("says when the room dropped earlier activity, and when rows were cut", () => {
    expect(buildShareDocument({ entries: richTranscript(), droppedThrough: 12 }, options).truncated).toBe(true);
    const long = buildShareDocument({ entries: [entry({ type: "prompt.started", prompt: prompt("x".repeat(maxShareRowText + 10)) })], droppedThrough: 0 }, options);
    expect(long.shortened).toBe(true);
    expect(long.rows[0]).toMatchObject({ text: "x".repeat(maxShareRowText) + "…" });
  });

  it("drops the oldest rows past its size budget, and says so", () => {
    const entries = Array.from({ length: 200 }, (_, index) => entry({ type: "prompt.started", prompt: prompt(`${index} ${"y".repeat(19_000)}`) }));
    const document = buildShareDocument({ entries, droppedThrough: 0 }, options);
    expect(document.truncated).toBe(true);
    expect(document.rows.length).toBeLessThan(200);
    expect(document.rows.at(-1)).toMatchObject({ text: expect.stringMatching(/^199 /) });
    expect(document.startedAt).toBe(document.rows[0]?.at);
  });

  it("redacts a secret split across a reply's streamed pieces", () => {
    const entries = [
      event({ type: "agent.message.delta", ...turn, itemId: "m", text: "key: ghp_abcdefghij" }),
      event({ type: "agent.message.delta", ...turn, itemId: "m", text: "klmnopqrstuvwxyz0123" }),
    ];
    expect(buildShareDocument({ entries, droppedThrough: 0 }, options).rows[0]).toMatchObject({ kind: "reply", text: "key: [REDACTED]" });
  });
});

describe("redactShareText", () => {
  it.each([
    ["Anthropic key", "use sk-ant-api03-abcdefghijklmnop now", "use [REDACTED] now"],
    ["OpenAI key", "sk-proj-abcdefghijklmnopqrstuvwxyz", "[REDACTED]"],
    ["bearer token", "Authorization: Bearer abc.def.ghi", "Authorization: Bearer [REDACTED]"],
    ["GitHub token", "token ghp_0123456789abcdefghijABCDEFGHIJ", "token [REDACTED]"],
    ["GitHub fine-grained token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "[REDACTED]"],
    ["AWS access key", "AKIAIOSFODNN7EXAMPLE is mine", "[REDACTED] is mine"],
    ["Slack token", "xoxb-1234567890-abcdefghij", "[REDACTED]"],
    ["Google API key", "AIzaSyA-1234567890abcdefghijklmnopqrstu", "[REDACTED]"],
    ["Stripe key", "sk_live_1234567890abcdefABCD", "[REDACTED]"],
    ["npm token", "npm_abcdefghijklmnopqrstuvwxyz0123456789", "[REDACTED]"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "[REDACTED]"],
    ["URL credentials", "git clone https://ada:hunter22@github.com/x/y", "git clone https://[REDACTED]@github.com/x/y"],
    ["environment assignment", "export DATABASE_PASSWORD=\"correct-horse\"", "export DATABASE_PASSWORD=\"[REDACTED]\""],
    ["YAML secret", "API_KEY: abcdef123456", "API_KEY: [REDACTED]"],
    ["JSON secret", "{\"apiKey\": \"abcdef123456\"}", "{\"apiKey\": \"[REDACTED]\"}"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\nafter", "[REDACTED]\nafter"],
    ["cut-off private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz", "[REDACTED]"],
  ])("redacts a %s", (_name, text, expected) => {
    expect(redactShareText(text, { environment: {} })).toBe(expected);
  });

  it("leaves ordinary text and numeric settings alone", () => {
    for (const text of ["MAX_TOKENS = 100000", "The token is valid.", "password reset flow", "sk-short", "const apiKey = getKey();"]) {
      expect(redactShareText(text, { environment: {} })).toBe(text);
    }
  });

  it("redacts the values of secret-looking variables, wherever they appear", () => {
    const environment = { GITHUB_TOKEN: "plain-looking-value", STRIPE_KEY: "another-value-1", HOME: "/home/ada", SHORT_TOKEN: "abc" };
    expect(redactShareText("a plain-looking-value and another-value-1 and abc", { environment })).toBe("a [REDACTED] and [REDACTED] and abc");
  });

  it("shows the workspace as . and the home directory as ~", () => {
    expect(redactShareText("/home/ada/work/app/src/a.ts and /home/ada/.npmrc", { environment: {}, workspacePath: "/home/ada/work/app", home: "/home/ada" })).toBe("./src/a.ts and ~/.npmrc");
  });
});
