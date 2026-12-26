import type { AgentEvent, QueuedPrompt, RoomServerMessage, TranscriptEntry } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { buildShareDocument, clipText, maxShareRowText, redactShareText, type ShareOptions, type ShareRow } from "./share-document.js";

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
    expect(document.rows[2]).toEqual({ at: expect.any(Number), kind: "tool", text: "Read", ok: true });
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

  it("gives each row only the fields its kind allows", () => {
    const allowed: Record<ShareRow["kind"], string[]> = {
      prompt: ["at", "kind", "by", "host", "text", "images"], steer: ["at", "kind", "by", "host", "text", "images"], reply: ["at", "kind", "text"],
      command: ["at", "kind", "text", "ok"], tool: ["at", "kind", "text", "ok"], plan: ["at", "kind", "items"], decision: ["at", "kind", "text", "by"],
      question: ["at", "kind", "text", "answer", "by"], interrupt: ["at", "kind", "by"], event: ["at", "kind", "text"],
    };
    const document = buildShareDocument({ entries: richTranscript(), droppedThrough: 0 }, { ...options, patches: true });
    expect(Object.keys(document).sort()).toEqual(["agent", "createdAt", "diff", "host", "people", "rows", "shortened", "startedAt", "truncated", "version"]);
    for (const row of document.rows) {
      for (const key of Object.keys(row)) expect(allowed[row.kind], `${row.kind}.${key}`).toContain(key);
      if (row.kind === "plan") for (const item of row.items) expect(Object.keys(item).sort()).toEqual(["status", "text"]);
    }
    expect(Object.keys(document.diff ?? {}).sort()).toEqual(["additions", "deletions", "files", "patch"]);
    for (const file of document.diff?.files ?? []) expect(Object.keys(file).sort()).toEqual(["additions", "deletions", "path"]);
  });

  it("leaves out reasoning, outputs, previews, approval details, working directories, usage, statuses and room errors", () => {
    const json = JSON.stringify(buildShareDocument({ entries: richTranscript(), droppedThrough: 0 }, options));
    for (const excluded of ["PRIVATE-REASONING", "SECRET-CWD", "COMMAND-OUTPUT", "EXIT-OUTPUT", "FILE-CONTENTS", "TOOL-OUTPUT", "TOOL-RESULT", "PREVIEW-CONTENTS",
      "APPROVAL-DETAILS", "APPROVAL-CONTENT", "APPROVAL-REASON", "PLAN-EXPLANATION", "STATUS-TEXT", "OPTION-DESCRIPTION", "ROOM-ERROR", "PATCH-LINE",
      "gpt-x", "costUsd", "tokens", "image/png", "\"seq\"", "participantId", "promptId", "threadId", "src/parser.ts"]) {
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
    expect(JSON.stringify(document)).not.toMatch(/grace|bob|ada/i);
  });

  it("replaces names inside the text too when anonymized: prompts, replies, commands, mentions and email addresses", () => {
    const entries = [
      entry({ type: "prompt.started", prompt: prompt("Ask GRACE hopper and @bob to review; ada wrote the parser", "Ada Lovelace") }),
      event({ type: "agent.message.delta", ...turn, itemId: "m", text: "Thanks, Ada. I'll ask Grace Hopper (grace@example.com). Adaptive code stays." }),
      event({ type: "command.started", ...turn, itemId: "c", command: "git commit --author=\"Grace Hopper <grace.hopper@example.com>\" -m 'Fix for Bob'" }),
      event({ type: "plan.updated", ...turn, items: [{ text: "Show Carol the fix", status: "pending" }] }),
      entry({ type: "prompt.steered", prompt: prompt("Also thank Carol", "Bob", "p2") }),
      event({ type: "approval.requested", requestId: 1, approvalKind: "x", details: {} }),
      event({ type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Grace Hopper" }),
    ];
    const document = buildShareDocument({ entries, droppedThrough: 0 }, { ...options, host: "Ada Lovelace", anonymize: true, names: ["Ada Lovelace", "Bob", "Grace Hopper", "Carol"] });
    const json = JSON.stringify(document);
    expect(json).not.toMatch(/ada\b|lovelace|grace|hopper|bob|carol|example\.com/i);
    expect(document.rows[0]).toMatchObject({ kind: "prompt", by: "Host", text: "Ask Participant 2 and @Participant 1 to review; Host wrote the parser" });
    expect(document.rows[1]).toMatchObject({ kind: "reply", text: "Thanks, Host. I'll ask Participant 2 ([email]). Adaptive code stays." });
    expect(document.rows[2]).toMatchObject({ kind: "command", text: "git commit --author=\"Participant 2 <[email]>\" -m 'Fix for Participant 1'" });
    expect(document.rows[3]).toMatchObject({ kind: "plan", items: [{ text: "Show Participant 3 the fix" }] });
    expect(document.people).toEqual(["Host", "Participant 1", "Participant 2"]);
  });

  it("shows a plan sent back with the changes asked for, redacted and anonymized as a prompt is", () => {
    const entries = [
      event({ type: "approval.requested", requestId: 1, approvalKind: "claude.tool.ExitPlanMode", details: {}, request: { kind: "plan", title: "Approve this plan?" } }),
      event({ type: "approval.resolved", requestId: 1, decision: "decline", actorName: "Grace Hopper", feedback: "Ask Bob; key ghp_0123456789abcdefghijABCDEFGHIJ" }),
    ];
    const document = buildShareDocument({ entries, droppedThrough: 0 }, { ...options, host: "Ada Lovelace", anonymize: true, names: ["Ada Lovelace", "Bob", "Grace Hopper"] });
    expect(document.rows[0]).toMatchObject({ kind: "decision", by: "Participant 1", text: expect.stringMatching(/sent back with changes: Ask Participant 2; key \[REDACTED\]$/) });
    expect(JSON.stringify(document)).not.toMatch(/grace|bob|ghp_/i);
  });

  it("runs names, the agent's included, through redaction", () => {
    const entries = [entry({ type: "prompt.started", prompt: prompt("hi", "ghp_0123456789abcdefghijABCDEFGHIJ", "p2") })];
    const document = buildShareDocument({ entries, droppedThrough: 0 }, { ...options, agent: "Agent sk-ant-api03-abcdefghijklmnop" });
    expect(document.rows[0]).toMatchObject({ by: "[REDACTED]" });
    expect(document.agent).toBe("Agent [REDACTED]");
  });

  it("names a tool without its arguments: MCP JSON, queries and URLs never appear", () => {
    const entries = [
      event({ type: "tool.started", ...turn, itemId: "q", toolName: "query", displayName: "postgres: query", summary: `postgres: query: {"sql":"SELECT ssn FROM users WHERE name = 'Grace'","content":"export const SECRET_FILE_BODY = 1"}`, preview: { sql: "SELECT" } }),
      event({ type: "tool.started", ...turn, itemId: "w", toolName: "WebFetch", displayName: "Web Fetch", summary: "Web Fetch: https://intranet.example/private?q=salaries" }),
      event({ type: "tool.started", ...turn, itemId: "g", toolName: "Grep", displayName: "Search files", summary: "Search files: customer_ssn" }),
      event({ type: "tool.started", ...turn, itemId: "r", toolName: "Read", displayName: "Read file", summary: "Read file: /home/ada/work/app/src/parser.ts" }),
      event({ type: "tool.started", ...turn, itemId: "o", toolName: "Read", displayName: "Read file", summary: "Read file: /etc/passwd" }),
      event({ type: "tool.started", ...turn, itemId: "u", toolName: "Edit", displayName: "Edit file", summary: "Edit file: /home/ada/work/app/../other/secret.ts" }),
      event({ type: "tool.completed", ...turn, itemId: "late", toolName: "query", displayName: "postgres: query", status: "failed" }),
    ];
    const rows = buildShareDocument({ entries, droppedThrough: 0 }, options).rows;
    expect(rows.map((row) => "text" in row ? row.text : "")).toEqual(["postgres: query", "Web Fetch", "Search files", "Read file: src/parser.ts", "Read file", "Edit file", "postgres: query"]);
    expect(JSON.stringify(rows)).not.toMatch(/SELECT|ssn|SECRET_FILE_BODY|intranet|salaries|passwd|other\/secret/);
  });

  it("says when the room dropped earlier activity, and when rows were cut", () => {
    expect(buildShareDocument({ entries: richTranscript(), droppedThrough: 12 }, options).truncated).toBe(true);
    const long = buildShareDocument({ entries: [entry({ type: "prompt.started", prompt: prompt("x".repeat(maxShareRowText + 10)) })], droppedThrough: 0 }, options);
    expect(long.shortened).toBe(true);
    expect(long.rows[0]).toMatchObject({ text: "x".repeat(maxShareRowText) + "…" });
  });

  it("tells people of one name apart, the host's included, whether or not it is anonymized", () => {
    const entries = [entry({ type: "prompt.started", prompt: prompt("one") }), entry({ type: "prompt.started", prompt: prompt("two", "ada", "11111111-1") }),
      entry({ type: "prompt.started", prompt: prompt("three", "Bob", "22222222-2") }), entry({ type: "agent.interrupt.requested", participantId: "33333333-3", name: "Bob" })];
    const by = (anonymize: boolean) => buildShareDocument({ entries, droppedThrough: 0 }, { ...options, anonymize }).rows.map((row) => "by" in row ? row.by : undefined);
    expect(by(false)).toEqual(["Ada", "ada (11111111)", "Bob (22222222)", "Bob (33333333)"]);
    expect(by(true)).toEqual(["Host", "Participant 1", "Participant 2", "Participant 3"]);
  });

  it("knows who decided by the id beside their name, and calls only the host Host", () => {
    const decided = (requestId: number, actorName: string) => [event({ type: "approval.requested", requestId, approvalKind: "x", details: {} }), event({ type: "approval.resolved", requestId, decision: "accept", actorName })];
    const entries = [entry({ type: "prompt.started", prompt: prompt("one", "Bob", "aaaaaaaa-1") }), entry({ type: "prompt.started", prompt: prompt("ask Ada (cccccccc), Ada and Bob", "Bob", "bbbbbbbb-2") }),
      ...decided(1, "Bob (aaaaaaaa)"), ...decided(2, "Ada (cccccccc)"), ...decided(3, "Ada"), ...decided(4, "Bob (bbbbbbbb)"), ...decided(5, "Cleo"), ...decided(6, "Bob")];
    const document = (anonymize: boolean) => buildShareDocument({ entries, droppedThrough: 0 }, { ...options, anonymize });
    const by = (anonymize: boolean) => document(anonymize).rows.map((row) => "by" in row ? row.by : undefined);
    // A bare "Bob", when two had the name in turn, is neither for certain.
    expect(by(false)).toEqual(["Bob (aaaaaaaa)", "Bob (bbbbbbbb)", "Bob (aaaaaaaa)", "Ada (cccccccc)", "Ada", "Bob (bbbbbbbb)", "Cleo", "Bob"]);
    expect(by(true)).toEqual(["Participant 1", "Participant 2", "Participant 1", "Participant 3", "Host", "Participant 2", "Participant 4", "Participant 5"]);
    expect(document(true).rows[1]).toMatchObject({ text: "ask Participant 3, Host and Participant 1" });
  });

  it("counts the window the host hosts from as the host", () => {
    const entries = [entry({ type: "prompt.started", prompt: prompt("one", "Ada L", "aaaaaaaa-1") }), event({ type: "input.requested", requestId: "1", toolUseId: "u", questions: [] }), event({ type: "input.answered", requestId: "1", answers: {}, actorName: "Ada L" })];
    const by = (anonymize: boolean) => buildShareDocument({ entries, droppedThrough: 0 }, { ...options, anonymize, hostIds: ["aaaaaaaa-1"] }).rows;
    expect(by(true)).toMatchObject([{ by: "Host", host: true }, { by: "Host" }]);
    expect(by(false)).toMatchObject([{ by: "Ada", host: true }, { by: "Ada" }]);
  });

  it("hides every name someone had, the host's included, under one pseudonym", () => {
    const entries = [entry({ type: "prompt.started", prompt: prompt("one", "Grace", "aaaaaaaa-1") }), entry({ type: "prompt.started", prompt: prompt("I was Grace (aaaaaaaa), and Ada was Countess", "Hopper", "aaaaaaaa-1") }),
      entry({ type: "prompt.started", prompt: prompt("two", "Countess", "bbbbbbbb-2") }), event({ type: "approval.requested", requestId: 1, approvalKind: "x", details: {} }), event({ type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Grace" })];
    const document = buildShareDocument({ entries, droppedThrough: 0 }, { ...options, anonymize: true, hostIds: ["bbbbbbbb-2"], names: ["Ada", "Hopper"] });
    expect(document.rows[1]).toMatchObject({ by: "Participant 1", text: "I was Participant 1, and Host was Host" });
    expect(document.rows[3]).toMatchObject({ by: "Participant 1" });
    expect(document.people).toEqual(["Participant 1", "Host"]);
  });

  it("never adds an answer to an earlier request that had the same id", () => {
    const asked = event({ type: "approval.requested", requestId: 1, approvalKind: "x", details: {} });
    const granted = event({ type: "approval.resolved", requestId: 1, decision: "accept", scope: "session", actorName: "Grace" });
    const rows = (...entries: TranscriptEntry[]) => buildShareDocument({ entries, droppedThrough: 0 }, options).rows.flatMap((row) => row.kind === "decision" ? [row] : []);
    expect(rows(asked, event({ type: "approval.resolved", requestId: 1, decision: "decline", actorName: "Bob" }), granted)).toMatchObject([{ by: "Bob", text: "Asked to approve an action: declined." }, { by: "Grace", text: "Allowed by a session approval." }]);
    // One the agent stopped before anyone answered.
    for (const end of [event({ type: "turn.completed", ...turn, status: "failed" }), event({ type: "agent.exited", exitCode: 1, signal: null })]) {
      expect(rows(asked, end, granted)).toMatchObject([{ text: "Asked to approve an action." }, { by: "Grace", text: "Allowed by a session approval." }]);
    }
  });

  it("lists only the people in the rows it kept", () => {
    const entries = [entry({ type: "prompt.started", prompt: prompt("x".repeat(19_000), "Early", "p9") }), ...Array.from({ length: 200 }, () => entry({ type: "prompt.started", prompt: prompt("y".repeat(19_000)) }))];
    const document = buildShareDocument({ entries, droppedThrough: 0 }, options);
    expect(document.truncated).toBe(true);
    expect(document.people).toEqual(["Ada"]);
  });

  it("never cuts a character in half", () => {
    expect(clipText("ab😀", 3)).toBe("ab");
    expect(clipText("ab😀", 4)).toBe("ab😀");
    const long = buildShareDocument({ entries: [entry({ type: "prompt.started", prompt: prompt("a".repeat(maxShareRowText - 1) + "😀😀") })], droppedThrough: 0 }, options);
    expect(long.rows[0]).toMatchObject({ text: "a".repeat(maxShareRowText - 1) + "…" });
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
    ["URL password holding an @", "postgres://u:p@ss@h/db", "postgres://[REDACTED]@h/db"],
    ["lower-case assignment", "export db_password=hunter22x", "export db_password=[REDACTED]"],
    ["--password= flag", "mysql --password=hunter22x", "mysql --password=[REDACTED]"],
    ["--password flag with a separate value", "psql --password hunter22x -h db", "psql --password [REDACTED] -h db"],
    ["--token flag with a quoted value", "tool --token \"two words\"", "tool --token [REDACTED]"],
    ["mysql -p", "mysql -u root -phunter22x mydb", "mysql -u root -p[REDACTED] mydb"],
    ["curl -u", "curl -u admin:hunter22x https://x", "curl -u admin:[REDACTED] https://x"],
    ["curl --user", "curl --user=admin:hunter22x https://x", "curl --user=admin:[REDACTED] https://x"],
    ["YAML unquoted value", "password: hunter22x", "password: [REDACTED]"],
    ["quoted value with spaces", "PASSWORD='correct horse battery'", "PASSWORD='[REDACTED]'"],
    ["mixed-case key", "clientSecret = abcDEF123", "clientSecret = [REDACTED]"],
    ["environment assignment", "export DATABASE_PASSWORD=\"correct-horse\"", "export DATABASE_PASSWORD=\"[REDACTED]\""],
    ["YAML secret", "API_KEY: abcdef123456", "API_KEY: [REDACTED]"],
    ["JSON secret", "{\"apiKey\": \"abcdef123456\"}", "{\"apiKey\": \"[REDACTED]\"}"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\nafter", "[REDACTED]\nafter"],
    ["Basic credentials", "curl -H \"Authorization: Basic dXNlcjpwYXNz\" https://x", "curl -H \"Authorization: Basic [REDACTED]\" https://x"],
    ["lower-case bearer token", "-H 'authorization: bearer opaque1'", "-H 'authorization: bearer [REDACTED]'"],
    ["GitLab token", "glpat-abcdefghij0123456789", "[REDACTED]"],
    ["Slack webhook", "https://hooks.slack.com/services/T0/B0/abc", "https://hooks.slack.com/services/[REDACTED]"],
    ["URL password without a user", "redis://:hunter22@h:6379/0", "redis://[REDACTED]@h:6379/0"],
    ["URL token", "https://0123456789abcdefghij@h/x", "https://[REDACTED]@h/x"],
    ["signed link", "https://h/x?sig=0123456789abcdef%3D&v=1", "https://h/x?sig=[REDACTED]&v=1"],
    ["curl -u with quotes and spaces", "curl -u \"admin:two words\" https://x", "curl -u \"admin:[REDACTED]\" https://x"],
    ["curl flags run together", "curl -sSu admin:hunter22x https://x", "curl -sSu admin:[REDACTED] https://x"],
    ["curl --proxy-user", "curl --proxy-user admin:hunter22x https://x", "curl --proxy-user admin:[REDACTED] https://x"],
    ["Cookie header", "-H 'Cookie: sid=abc; theme=dark' https://x", "-H 'Cookie: [REDACTED]' https://x"],
    ["curl -b", "curl -b \"sid=abc; b=c\" -b d=e https://x", "curl -b \"[REDACTED]\" -b [REDACTED] https://x"],
    ["Python auth pair", "requests.get(u, auth=('ada', 'hunter22x'))", "requests.get(u, auth=('ada', '[REDACTED]'))"],
    ["second mysql on the line", "mysqldump -pone db | mysql -ptwo db", "mysqldump -p[REDACTED] db | mysql -p[REDACTED] db"],
    ["sshpass -p", "sshpass -p hunter22x ssh h", "sshpass -p [REDACTED] ssh h"],
    ["redis-cli -a", "redis-cli -h h -a hunter22x ping", "redis-cli -h h -a [REDACTED] ping"],
    ["longer password flag", "tool --registry-password hunter22x", "tool --registry-password [REDACTED]"],
    ["password of digits", "password: 12345678", "password: [REDACTED]"],
    ["Azure account key", "AccountName=x;AccountKey=abc123==;", "AccountName=x;AccountKey=[REDACTED];"],
    ["JSON secret inside a string", String.raw`curl -d "{\"password\":\"two words\",\"user\":\"ada\"}" https://x`, String.raw`curl -d "{\"password\":\"[REDACTED]\",\"user\":\"ada\"}" https://x`],
    ["JSON secret inside two strings", String.raw`{\\\"apiKey\\\": \\\"abc def\\\"}`, String.raw`{\\\"apiKey\\\": \\\"[REDACTED]\\\"}`],
    ["quoted value with a quote in it", String.raw`PASSWORD="two \"or three\" words" next`, `PASSWORD="[REDACTED]" next`],
    ["quoted value ending in a backslash", String.raw`PASSWORD="two words\" next`, `PASSWORD="[REDACTED]" next`],
    ["assignment inside bash -lc", String.raw`bash -lc "PASSWORD=\"two words\" run"`, String.raw`bash -lc "PASSWORD=\"[REDACTED]\" run"`],
    ["assignment inside single quotes", String.raw`bash -lc 'PASSWORD='\''two words'\'' run'`, String.raw`bash -lc 'PASSWORD='\''[REDACTED]'\'' run'`],
    ["--password flag inside bash -lc", String.raw`bash -lc "psql --password \"two words\" -h db"`, `bash -lc "psql --password [REDACTED] -h db"`],
    ["mysql -p inside bash -lc", String.raw`bash -lc "mysql -p\"two words\" db"`, `bash -lc "mysql -p[REDACTED] db"`],
    ["sshpass -p inside bash -lc", String.raw`bash -lc "sshpass -p \"two words\" ssh h"`, `bash -lc "sshpass -p [REDACTED] ssh h"`],
    ["curl -u inside bash -lc", String.raw`bash -lc "curl -u \"admin:two words\" https://x"`, String.raw`bash -lc "curl -u \"admin:[REDACTED]\" https://x"`],
    ["curl -b inside bash -lc", String.raw`bash -lc "curl -b \"sid=abc; b=c\" https://x"`, `bash -lc "curl -b \\"[REDACTED]" https://x"`],
    ["Python auth pair inside a string", String.raw`python -c "get(u, auth=(\"ada\", \"two words\"))"`, String.raw`python -c "get(u, auth=(\"ada\", \"[REDACTED]\"))"`],
    ["cut-off private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz", "[REDACTED]"],
  ])("redacts a %s", (_name, text, expected) => {
    expect(redactShareText(text, { environment: {} })).toBe(expected);
  });

  it("leaves ordinary text and numeric settings alone", () => {
    for (const text of ["MAX_TOKENS = 100000", "max_tokens: 4096", "The token is valid.", "password reset flow", "sk-short", "git push -u origin main", "mysql -h db -P 3306", "author: Grace", "ssh://git@github.com/x/y",
      "git checkout -b topic", "sort -u a.txt", "curl -b cookies.txt https://x", "Authorization: required", "cookie: a banner", "https://h/x?key=short",
      "headers.authorization = getAuthorizationV2(req, res);", "Authorization: see docs/api-reference/v2/authentication.md", "the bearer internationalization package"]) {
      expect(redactShareText(text, { environment: {} })).toBe(text);
    }
  });

  it("redacts the values of secret-looking variables, wherever they appear", () => {
    const environment = { GITHUB_TOKEN: "plain-looking-value", STRIPE_KEY: "another-value-1", HOME: "/home/ada", SHORT_TOKEN: "abc" };
    expect(redactShareText("a plain-looking-value and another-value-1 and abc", { environment })).toBe("a [REDACTED] and [REDACTED] and abc");
  });

  it("takes time in proportion to the text, whatever is in it", () => {
    const size = 60_000;
    // The shapes that make a pattern try the same characters again from every start.
    const pieces = ["a.", "a.a:", "eyJ", "-eyJaaaaaaaaaa", "eyJaaaaaaaaaa.", "eyJaaaaaaaaaa.aaaaaaaaaa.", "mysql ", "mysql -", "://", "://a:", "a://a", "a@", "a.b@", "-u a", " -u \"a:", " -u 'a:b \"", " -b a=", "cookie:a=", "cookie ", "auth=(\"", "token ", "token=1;", "secret", "password=\"", "password=\\\"", "password=\\\\\\\"a", "password='\\''", "\\\"", "\\", "--token \\\"", " -u \\\"a:", "--token ", "--a-a-a-", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----", "bearer ", "Bearer ", "authorization:", "authorization: basic ", "authorization:a ", "SG.aaaaaaaaaaaaaaaa.", "?sig=", " ", "\n", "\"", "a"];
    const slow: string[] = [];
    const time = (label: string, run: () => void): void => {
      const started = performance.now();
      run();
      // A few milliseconds each; quadratic ones take seconds.
      if (performance.now() - started > 500) slow.push(label);
    };
    for (const piece of pieces) {
      const text = piece.repeat(Math.ceil(size / piece.length));
      time(piece, () => redactShareText(text, { environment: {} }));
      time(`${piece} then a`, () => redactShareText(piece + "a".repeat(size), { environment: {} }));
      time(`${piece} anonymized`, () => buildShareDocument({ entries: [entry({ type: "workspace.diff", diff: { revision: "r", text, truncated: false, createdAt: "" } })], droppedThrough: 0 }, { ...options, patches: true, anonymize: true }));
    }
    expect(slow).toEqual([]);
  });

  it("knows a Windows folder however it is written", () => {
    const folders = { environment: {}, workspacePath: "D:\\work\\My App", home: "C:\\Users\\Ada" };
    for (const home of ["C:\\Users\\Ada", "c:/users/ada", "/c/Users/Ada", "/mnt/c/Users/Ada", "C:\\\\Users\\\\Ada", "/c:/Users/Ada".slice(1)]) {
      expect(redactShareText(`see ${home}/notes.md`, folders)).toBe("see ~/notes.md");
    }
    expect(redactShareText("cat d:/work/my app/a.ts D:\\work\\My App\\b.ts C:\\Users\\Public", folders)).toBe("cat ./a.ts .\\b.ts C:\\Users\\Public");
    // Elsewhere case and slashes tell folders apart.
    expect(redactShareText("/HOME/ada", { environment: {}, home: "/home/ada" })).toBe("/HOME/ada");
  });

  it("shows the workspace as . and the home directory as ~", () => {
    expect(redactShareText("/home/ada/work/app/src/a.ts and /home/ada/.npmrc", { environment: {}, workspacePath: "/home/ada/work/app", home: "/home/ada" })).toBe("./src/a.ts and ~/.npmrc");
  });
});
