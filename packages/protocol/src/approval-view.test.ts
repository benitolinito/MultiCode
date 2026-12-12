import { describe, expect, it } from "vitest";
import { approvalOutcome, approvalText, sessionGrantOptionId, sessionGrantText, approvalView, decisionDigest, decisionKey, decisionTransition, fileLine, type AgentEvent, type ApprovalRequest, type ApprovalView } from "./index.js";
import * as reducer from "./room-reducer/index.js";

type Requested = Extract<AgentEvent, { type: "approval.requested" }>;
const request = (approvalKind: string, details: Record<string, unknown>, requestId: string | number = 1): Requested => ({ type: "approval.requested", requestId, approvalKind, details });

describe("approvalView", () => {
  const cases: Array<[string, Requested, Partial<ApprovalView>]> = [
    ["Claude Bash", request("claude.tool.Bash", { toolName: "Bash", title: "Claude wants to run a command", input: { command: "npm test" }, description: "Run tests" }),
      { kind: "command", heading: "Run this command?", command: "npm test", reason: "Run tests", title: "Claude wants to run a command", isPlan: false }],
    ["Claude Write", request("claude.tool.Write", { toolName: "Write", summary: "Write file: x", input: { file_path: "x" } }),
      { kind: "file-change", heading: "The agent wants to continue", summary: "Write file: x", toolName: "Write" }],
    ["Claude Edit", request("claude.tool.Edit", { toolName: "Edit", title: "Edit x", summary: "Edit x" }),
      { kind: "file-change", heading: "Edit x", title: "Edit x" }],
    ["ExitPlanMode", request("claude.tool.ExitPlanMode", { toolName: "ExitPlanMode", input: { plan: " 1. Fix \n" } }),
      { kind: "plan", heading: "Approve this plan?", isPlan: true, plan: "1. Fix" }],
    ["Codex v2 command", request("item/commandExecution/requestApproval", { command: "npm test", cwd: "/repo", reason: "Verify" }),
      { kind: "command", command: "npm test", cwd: "/repo", reason: "Verify" }],
    ["legacy array command", request("execCommandApproval", { command: ["npm", "test"] }), { kind: "command", command: "npm test" }],
    ["array command with shell metacharacters", request("execCommandApproval", { command: ["bash", "-lc", "rm -rf x; ls"] }), { command: "bash -lc 'rm -rf x; ls'" }],
    ["array command with a quote", request("execCommandApproval", { command: ["echo", "it's"] }), { command: `echo 'it'\\''s'` }],
    ["array command with a non-string part", request("execCommandApproval", { command: ["sleep", 5, { x: 1 }] }), { command: `sleep 5 '{"x":1}'` }],
    ["Codex fileChange", request("item/fileChange/requestApproval", { reason: "Needs write access" }), { kind: "file-change", reason: "Needs write access" }],
    ["Codex permissions", request("item/permissions/requestApproval", { reason: "Network" }), { kind: "permissions" }],
    ["Codex network command", request("item/commandExecution/requestApproval", { command: "curl x", networkApprovalContext: { host: "x" } }), { kind: "network", command: "curl x" }],
    ["unknown tool", request("claude.tool.WebFetch", { toolName: "WebFetch", input: { command: "not a shell" } }), { kind: "tool", toolName: "WebFetch" }],
    ["truncated", request("execCommandApproval", { command: "ls", truncated: true }), { truncated: true }],
    ["cut by the host", { ...request("execCommandApproval", { command: "ls" }), truncated: true, omittedBytes: 2048 }, { truncated: true, omittedBytes: 2048 }],
  ];
  it.each(cases)("%s", (_name, event, expected) => {
    expect(approvalView(event)).toMatchObject({ requestId: 1, truncated: false, isPlan: false, ...expected });
  });

  it("falls back to input.command only for Bash", () => {
    expect(approvalView(request("claude.tool.WebFetch", { toolName: "WebFetch", input: { command: "x" } })).command).toBeUndefined();
  });

  it("drops blank fields, a summary that repeats the heading, and any summary beside a command", () => {
    expect(approvalView(request("x", { title: "  ", summary: "Same", cwd: "", reason: " " }, 2), "Codex")).toEqual({ requestId: 2, approvalKind: "x", kind: "tool", heading: "Codex wants to continue", summary: "Same", isPlan: false, truncated: false });
    expect(approvalView(request("x", { title: "Same", summary: "Same" })).summary).toBeUndefined();
    expect(approvalView(request("x", { command: "ls", summary: "List" })).summary).toBeUndefined();
  });

  it("ignores malformed details without throwing", () => {
    const view = approvalView(request("x", { command: 42, cwd: { path: "/" }, title: ["t"], reason: null, toolName: 7, input: "Bash", truncated: "yes" }));
    expect(view).toEqual({ requestId: 1, approvalKind: "x", kind: "tool", heading: "The agent wants to continue", isPlan: false, truncated: false });
    expect(() => approvalView({ type: "approval.requested", requestId: 1, approvalKind: undefined, details: null } as never)).not.toThrow();
  });

  it("renders the multi-line text VS Code shows", () => {
    expect(approvalText(approvalView(request("x", { title: "Run it", command: "ls", cwd: "/r", reason: "Why" })))).toBe("Run it\nCommand: ls\nWorking directory: /r\nWhy");
    expect(approvalText(approvalView(request("item/permissions/requestApproval", {})))).toBe("item/permissions/requestApproval");
  });
});

describe("approvalView with a typed request", () => {
  const typed = (request: ApprovalRequest | Record<string, unknown>, details: Record<string, unknown> = {}): Requested => ({ ...request_("x", details), request: request as ApprovalRequest });
  const request_ = (approvalKind: string, details: Record<string, unknown>): Requested => ({ type: "approval.requested", requestId: 1, approvalKind, details });

  it("maps each request field one to one, ahead of details", () => {
    const files: ApprovalRequest["files"] = [
      { path: "a.ts", change: "create", content: "  x\n" },
      { path: "b.ts", change: "edit", edits: [{ oldText: "a", newText: "b", replaceAll: true }] },
      { path: "n.ipynb", change: "notebook-cell", cellId: "c1", editMode: "delete" },
      { path: "c.ts", change: "patch", operation: "update", diff: "@@ -1 +1 @@\n-a\n+b", movePath: "d.ts" },
    ];
    const options: ApprovalRequest["options"] = [{ id: "accept", decision: "accept", label: "Go" }];
    const view = approvalView(typed({ kind: "file-change", title: "Change files?", toolName: "Edit", reason: "Why", cwd: "/w", files, options }, { title: "Old title", reason: "Old reason", toolName: "Old" }));
    expect(view).toEqual({ requestId: 1, approvalKind: "x", kind: "file-change", heading: "Change files?", isPlan: false, truncated: false, title: "Change files?", toolName: "Edit", reason: "Why", cwd: "/w", files, options });
    expect(approvalText(view).split("\n")).toEqual(["Change files?", "Working directory: /w", "Why", "Create: a.ts", "Edit: b.ts", "Edit notebook: n.ipynb", "Edit: c.ts → d.ts"]);
  });

  it("reads commands, plans, networks and permissions from the request", () => {
    expect(approvalView(typed({ kind: "command", title: "Run?", command: "npm test", cwd: "/w" }))).toMatchObject({ kind: "command", heading: "Run this command?", command: "npm test", cwd: "/w" });
    expect(approvalView(typed({ kind: "plan", title: "Plan", plan: " 1. Fix " }))).toMatchObject({ kind: "plan", isPlan: true, heading: "Approve this plan?", plan: "1. Fix" });
    expect(approvalView(typed({ kind: "network", title: "Fetch", command: "curl x" }))).toMatchObject({ kind: "network", command: "curl x" });
    expect(approvalView(typed({ kind: "permissions", title: "More?", permissions: ["Network access", "Write: /tmp", 3] }))).toMatchObject({ kind: "permissions", permissions: ["Network access", "Write: /tmp"], summary: "Network access; Write: /tmp" });
    // A typed request without a command is not a command, whatever details say.
    expect(approvalView(typed({ kind: "file-change", title: "Files", files: [] }, { command: "ls" }))).toMatchObject({ kind: "file-change", files: [] });
  });

  it("falls back to details for an unknown or malformed request", () => {
    const details = { toolName: "Bash", input: { command: "ls" } };
    const fallback = approvalView(request_("x", details));
    expect(approvalView(typed({ kind: "future-kind", title: "New", command: "rm -rf /" }, details))).toEqual(fallback);
    expect(approvalView({ ...request_("x", details), request: "nope" as never })).toEqual(fallback);
  });

  it("shows an unknown or malformed file change as its path only, and drops pathless entries and bad options", () => {
    const view = approvalView(typed({ kind: "file-change", title: "T", files: [
      { path: "x.bin", change: "binary-blob", bytes: 9 }, { path: "y.ts", change: "edit", edits: "no" }, { change: "create", content: "c" }, null,
      { path: "z.ts", change: "patch", operation: "rename", diff: "" },
    ], options: [{ id: "accept", decision: "maybe", label: "?" }, { id: "x", decision: "decline", label: "No", description: "d" }] }));
    expect(view.files).toEqual([{ path: "x.bin", change: "unknown" }, { path: "y.ts", change: "unknown" }, { path: "z.ts", change: "unknown" }]);
    expect(view.options).toEqual([{ id: "x", decision: "decline", label: "No", description: "d" }]);
    expect(fileLine({ path: "x.bin", change: "unknown" })).toBe("Change: x.bin");
    expect(fileLine({ path: "o.ts", change: "patch", operation: "delete", diff: "" })).toBe("Delete: o.ts");
  });

  it("is covered by the decision digest", () => {
    const base = typed({ kind: "file-change", title: "T", files: [{ path: "a", change: "create", content: "one" }] });
    const other = typed({ kind: "file-change", title: "T", files: [{ path: "a", change: "create", content: "two" }] });
    expect(decisionDigest(base)).not.toBe(decisionDigest(other));
  });
});

describe("approvalOutcome", () => {
  const resolved = (decision: "accept" | "decline" | "cancel", extra: object = {}) => ({ type: "approval.resolved" as const, requestId: 1, decision, ...extra });
  it("covers every way an approval ends", () => {
    expect(approvalOutcome(resolved("accept"))).toEqual({ outcome: "approved" });
    expect(approvalOutcome(resolved("decline"))).toEqual({ outcome: "denied" });
    expect(approvalOutcome(resolved("cancel"))).toEqual({ outcome: "stopped" });
    expect(approvalOutcome(resolved("cancel", { withdrawn: true, reason: "Turn ended" }))).toEqual({ outcome: "expired", reason: "Turn ended" });
  });

  it("says who decided, and never for a withdrawn request", () => {
    expect(approvalOutcome(resolved("accept", { actorName: "Ana" }))).toEqual({ outcome: "approved", actorName: "Ana" });
    expect(approvalOutcome(resolved("cancel", { actorName: "Ben" }))).toEqual({ outcome: "stopped", actorName: "Ben" });
    expect(approvalOutcome(resolved("cancel", { withdrawn: true, actorName: "Ana" }))).toEqual({ outcome: "expired" });
    expect(approvalOutcome(resolved("decline", { actorName: " " }))).toEqual({ outcome: "denied" });
  });

  it("marks a session-scoped accept, with the command it covers, and ignores scope on anything else", () => {
    expect(approvalOutcome(resolved("accept", { actorName: "Ana", scope: "session", subject: "ls -la" }))).toEqual({ outcome: "approved", actorName: "Ana", session: true, subject: "ls -la" });
    expect(approvalOutcome(resolved("accept", { scope: "session" }))).toEqual({ outcome: "approved", session: true });
    expect(approvalOutcome(resolved("decline", { scope: "session", subject: "ls" }))).toEqual({ outcome: "denied" });
    expect(sessionGrantText({ actorName: "Ana", subject: "ls -la" })).toBe("Ana's session grant allowed `ls -la`");
    expect(sessionGrantText({ actorName: "Ana" })).toBe("Allowed for the session by Ana");
    expect(sessionGrantText({})).toBe("Allowed for the session");
  });
});

describe("session option", () => {
  it("keeps the host's accept-session option apart from the per-decision options", () => {
    const options = [{ id: "accept", decision: "accept", label: "Allow" }, { id: sessionGrantOptionId, decision: "accept", label: "Allow for this session", description: "This exact command in /w" }];
    const view = approvalView({ ...request("item/commandExecution/requestApproval", { command: "ls" }), request: { kind: "command", title: "Run?", command: "ls", options } as ApprovalRequest });
    expect(view.options).toEqual([options[0]]);
    expect(view.sessionOption).toEqual(options[1]);
    expect(approvalView(request("item/commandExecution/requestApproval", { command: "ls" })).sessionOption).toBeUndefined();
  });
});

describe("decisionTransition", () => {
  // Every AgentEvent type, so a new one has to be classified here.
  const expected: Record<AgentEvent["type"], "open" | "close" | "closeAll" | undefined> = {
    "agent.started": undefined, "turn.started": undefined, "turn.completed": "closeAll", "turn.usage": undefined,
    "agent.message.delta": undefined, "agent.message.completed": undefined, "agent.reasoning.delta": undefined, "agent.reasoning.completed": undefined,
    "command.started": undefined, "command.output": undefined, "command.exited": undefined,
    "tool.started": undefined, "tool.output": undefined, "tool.completed": undefined, "context.usage": undefined, "plan.updated": undefined,
    "approval.requested": "open", "approval.resolved": "close", "input.requested": "open", "input.answered": "close", "input.cancelled": "close",
    "agent.status": undefined, "agent.error": undefined, "agent.exited": "closeAll", "workspace.undoable": undefined, "workspace.action.applied": undefined,
  };
  it.each(Object.entries(expected))("%s", (type, change) => {
    const event = { type, requestId: 7, status: "interrupted" } as unknown as AgentEvent;
    const key = type.startsWith("approval.") ? "a:7" : "i:7";
    expect(decisionTransition(event)).toEqual(change === undefined ? undefined : change === "closeAll" ? { closeAll: true } : { [change]: key });
  });

  it("keys approvals and questions apart, including the client messages answering them", () => {
    expect(decisionKey({ type: "approval.requested", requestId: 3 })).toBe("a:3");
    expect(decisionKey({ type: "approval.resolve", requestId: "3" })).toBe("a:3");
    expect(decisionKey({ type: "input.resolve", requestId: "3" })).toBe("i:3");
  });

  it("is re-exported by the browser-safe room-reducer entry", () => {
    expect(reducer.approvalView).toBe(approvalView);
    expect(reducer.decisionTransition).toBe(decisionTransition);
  });
});
