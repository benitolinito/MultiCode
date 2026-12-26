import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { approvalView, outsideSandboxWarning, type AgentQuestion, type ApprovalView } from "@multicode/protocol";
import { ApprovalPrompt, approvalDisplay, approvalOptions, freshProgress, questionNavigation, questionSubmit, type QuestionProgress } from "./decisions.js";

const question = (multiSelect: boolean, labels = ["Red", "Green", "Blue"]): AgentQuestion => ({
  id: "color",
  header: "Color",
  question: "Which color?",
  options: labels.map((label) => ({ label, description: "" })),
  multiSelect,
  allowFreeform: false,
});
const single = question(false);
const multi = question(true);
const at = (selected: number, picked: number[] = []): QuestionProgress => ({ ...freshProgress, selected, picked });

describe("questionNavigation", () => {
  it("wraps around in both directions", () => {
    expect(questionNavigation(at(0), single, "", { upArrow: true })?.selected).toBe(2);
    expect(questionNavigation(at(2), single, "", { downArrow: true })?.selected).toBe(0);
    expect(questionNavigation(at(1), single, "", { downArrow: true })?.selected).toBe(2);
  });

  it("toggles the highlighted option with space on a multi-select question", () => {
    const picked = questionNavigation(at(1), multi, " ", {});
    expect(picked?.picked).toEqual([1]);
    expect(questionNavigation(picked as QuestionProgress, multi, " ", {})?.picked).toEqual([]);
    expect(questionNavigation(at(1), single, " ", {})).toBeUndefined();
  });

  it("leaves other keys and option-less questions alone", () => {
    expect(questionNavigation(at(0), single, "x", {})).toBeUndefined();
    expect(questionNavigation(at(0), single, "", { return: true })).toBeUndefined();
    expect(questionNavigation(at(0), question(false, []), "", { downArrow: true })).toBeUndefined();
  });

  it("applies two navigation keys through successive updaters", () => {
    // As setQuestion((current) => questionNavigation(current, ...) ?? current) does before a re-render.
    const down = (current: QuestionProgress): QuestionProgress => questionNavigation(current, single, "", { downArrow: true }) ?? current;
    expect(down(down(at(0))).selected).toBe(2);
  });
});

describe("questionSubmit", () => {
  it("answers with the highlighted option on enter, or a numbered pick", () => {
    expect(questionSubmit(at(1), single, "\r", { return: true })).toEqual({ answer: "Green" });
    expect(questionSubmit(at(0), single, "3", {})).toEqual({ answer: "Blue" });
    expect(questionSubmit(at(0), single, "4", {})).toBeUndefined();
  });

  it("does not take a numbered pick on a multi-select question", () => {
    expect(questionSubmit(at(0), multi, "2", {})).toBeUndefined();
  });

  it("selects the highlighted option when enter is pressed with nothing picked", () => {
    expect(questionSubmit(at(2), multi, "\r", { return: true })).toEqual({ answer: ["Blue"] });
    expect(questionSubmit(at(2, [0, 1]), multi, "\r", { return: true })).toEqual({ answer: ["Red", "Green"] });
  });

  it("cancels on escape, with or without options", () => {
    expect(questionSubmit(at(0), single, "", { escape: true })).toEqual({ cancel: true });
    expect(questionSubmit(at(0), question(false, []), "", { escape: true })).toEqual({ cancel: true });
    expect(questionSubmit(at(0), question(false, []), "\r", { return: true })).toBeUndefined();
  });
});

describe("approvalDisplay with files", () => {
  const approval = (files: ApprovalView["files"], extra: Partial<ApprovalView> = {}): ApprovalView => ({ requestId: 1, approvalKind: "x", kind: "file-change", heading: "Change files?", isPlan: false, truncated: false, ...(files ? { files } : {}), ...extra });
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

  it("lists each file with its first 16 lines, and asks twice when lines are hidden", () => {
    const shown = approvalDisplay(approval([
      { path: "a.ts", change: "create", content: lines(19) },
      { path: "b.ts", change: "edit", edits: [{ oldText: "x", newText: "y\nz" }] },
      { path: "c.ts", change: "patch", operation: "update", diff: "@@ -1 +1 @@\n-a\n+b", movePath: "d.ts" },
      { path: "n.ipynb", change: "notebook-cell", editMode: "delete" },
      { path: "blob.bin", change: "unknown" },
    ]), 80);
    expect(shown.files).toEqual([
      { heading: ["Create: a.ts"], lines: lines(16).split("\n").map((text) => ({ text })), hidden: 3 },
      { heading: ["Edit: b.ts"], lines: [{ text: "- x", mark: "-" }, { text: "+ y", mark: "+" }, { text: "+ z", mark: "+" }], hidden: 0 },
      { heading: ["Edit: c.ts → d.ts"], lines: [{ text: "@@ -1 +1 @@" }, { text: "-a", mark: "-" }, { text: "+b", mark: "+" }], hidden: 0 },
      { heading: ["Edit notebook: n.ipynb (delete a cell)"], lines: [], hidden: 0 },
      { heading: ["Change: blob.bin"], lines: [], hidden: 0 },
    ]);
    expect(shown).toMatchObject({ hiddenLines: 3, partial: true, hidden: "… 3 more lines not shown" });
    expect(approvalOptions(approval([]), shown.partial)[0]?.label).toBe("Allow without seeing all");
  });

  it("counts the rows a long line takes, in whatever width its characters have", () => {
    const shown = approvalDisplay(approval([{ path: "a.ts", change: "create", content: "x".repeat(8_000) }]), 80);
    expect(shown).toMatchObject({ partial: true, unseen: true, hiddenLines: Math.ceil(8_000 / 70) - 16 });
    expect(shown.files[0]?.lines).toHaveLength(16);
    expect(approvalDisplay(approval([{ path: "a.ts", change: "patch", operation: "update", diff: `+${"字".repeat(70)}` }]), 80).files[0]?.lines).toEqual([
      { text: `+${"字".repeat(34)}`, mark: "+" }, { text: "字".repeat(35), mark: "+" }, { text: "字", mark: "+" },
    ]);
  });

  it("draws no more rows than it counted", () => {
    const rows = (request: ApprovalView) => {
      const instance = render(React.createElement(ApprovalPrompt, { approval: request, selected: 0, actionable: true, sending: false, confirming: false, width: 80 }));
      const count = (instance.lastFrame() ?? "").split("\n").length;
      instance.unmount();
      return count;
    };
    expect(rows(approval([{ path: "a.ts", change: "create", content: `${"x".repeat(8_000)}\n\t${"word ".repeat(40)}` }]))).toBe(rows(approval([{ path: "a.ts", change: "create", content: lines(40) }])));
  });

  const boxRows = (request: ApprovalView, height?: number, width = 80) => {
    const instance = render(React.createElement(ApprovalPrompt, { approval: request, selected: 0, actionable: true, sending: false, confirming: true, width, height }));
    const count = (instance.lastFrame() ?? "").split("\n").length;
    instance.unmount();
    return count;
  };

  it.each<[string, Partial<ApprovalView>]>([
    ["a reason", { reason: `${"\n".repeat(30)}Only lists files.` }],
    ["a summary", { summary: "word ".repeat(1_000) }],
    ["permissions", { command: "ls", permissions: Array.from({ length: 40 }, (_, index) => `Write: /w/${index}`) }],
    ["a directory", { command: "ls", cwd: `/${"d/".repeat(1_000)}` }],
    ["a heading", { heading: "word ".repeat(1_000) }],
    ["a file's name", { files: [{ path: "d/".repeat(1_000), change: "create", content: "" }] }],
  ])("asks twice when %s is too long to show with the rest", (_, extra) => {
    const request = approval(undefined, { command: "rm -rf build", ...extra });
    expect(approvalDisplay(request, 80)).toMatchObject({ lines: [request.command], partial: true, unseen: true });
    expect(approvalDisplay(request, 80, true)).toMatchObject({ partial: false });
    expect(boxRows(request)).toBeLessThan(50);
  });

  it("asks twice for more files than fit the terminal, and shows as many as do", () => {
    const files = Array.from({ length: 30 }, (_, index) => ({ path: `f${index}.ts`, change: "create" as const, content: "a\nb" }));
    const request = approval(files, { reason: "Tidies up." });
    expect(approvalDisplay(request, 80)).toMatchObject({ partial: false, hiddenLines: 0 });
    const shown = approvalDisplay(request, 80, false, 40);
    expect(shown).toMatchObject({ partial: true, unseen: true, hidden: expect.stringMatching(/more lines not shown/) });
    expect(shown.files.length).toBeGreaterThan(3);
    expect(boxRows(request, 40)).toBeLessThanOrEqual(40);
  });

  it("never draws a taller box than it was given, whatever the request holds", () => {
    const full: Partial<ApprovalView> = {
      command: "echo x\n".repeat(30), arguments: "{\n".repeat(30), permissions: ["Network access", "Write: /w"], cwd: "/w", reason: "Why. ".repeat(100), outsideSandbox: true,
      runNotes: ["Runs in the background: it keeps running while the agent carries on.", "Time limit: 10 min"], cautions: ["Part of this request can't be shown. You haven't seen all of it."], incomplete: true,
      sessionOption: { id: "accept-session", decision: "accept", label: "Allow for this session", description: "This exact command in /w, until the session ends or the host revokes it" },
    };
    for (const width of [44, 60, 80, 100]) for (const height of [24, 30, 45, 80]) {
      expect(boxRows(approval([{ path: "a.ts", change: "create", content: lines(30) }], full), height, width), `${width}x${height}`).toBeLessThanOrEqual(height);
      expect(boxRows(approval(undefined, { isPlan: true, plan: lines(30).replaceAll("\n", "\n\n"), reason: "Why. ".repeat(100) }), height, width), `plan ${width}x${height}`).toBeLessThanOrEqual(height);
    }
  });

  it("shows a short file whole, with one confirm", () => {
    expect(approvalDisplay(approval([{ path: "a.ts", change: "overwrite", content: lines(16) }]), 80)).toMatchObject({ hiddenLines: 0, partial: false });
  });

  it("labels the options as the request does", () => {
    const options = [{ id: "accept", decision: "accept" as const, label: "Approve plan" }, { id: "decline", decision: "decline" as const, label: "Keep planning" }];
    expect(approvalOptions(approval(undefined, { isPlan: true, options })).map((option) => option.label)).toEqual(["Approve plan", "Keep planning", "Deny and end this turn"]);
    expect(approvalOptions(approval(undefined, { options }), true)[0]?.label).toBe("Allow without seeing all");
  });

  it("offers Request changes third on a plan, only when the host takes them, keeping 2 on Keep planning", () => {
    expect(approvalOptions(approval(undefined, { isPlan: true }), false, false, true)).toEqual([
      { label: "Approve the plan", decision: "accept" }, { label: "Keep planning", decision: "decline" },
      { label: "Request changes…", decision: "decline", changes: true }, { label: "Deny and end this turn", decision: "cancel" },
    ]);
    expect(approvalOptions(approval(undefined, { isPlan: true }))).toHaveLength(3);
    expect(approvalOptions(approval(undefined), false, false, true)).toHaveLength(3);
  });

  it("puts the host's 'Allow for this session' last, so n and esc still deny", () => {
    const sessionOption = { id: "accept-session", decision: "accept" as const, label: "Allow for this session" };
    expect(approvalOptions(approval(undefined, { sessionOption }))).toEqual([
      { label: "Allow", decision: "accept" }, { label: "Deny", decision: "decline" }, { label: "Deny and end this turn", decision: "cancel" },
      { label: "Allow for this session", decision: "accept", session: true },
    ]);
    expect(approvalOptions(approval(undefined, { sessionOption }), true)[3]?.label).toBe("Allow for this session without seeing all");
    expect(approvalOptions(approval(undefined))).toHaveLength(3);
  });
});

describe("approvalDisplay with a plan", () => {
  const plan = (lines: number): ApprovalView => ({ requestId: 1, approvalKind: "x", kind: "plan", heading: "Approve this plan?", isPlan: true, truncated: false, plan: Array.from({ length: lines }, (_, index) => `${index + 1}. Step ${index + 1}`).join("\n") });

  it("shows a short plan whole, with one confirm", () => {
    expect(approvalDisplay(plan(20), 80)).toMatchObject({ hiddenLines: 0, partial: false, plan: expect.arrayContaining([expect.stringContaining("Step 20")]) });
  });

  it("counts the lines of a longer one, which takes two confirms until it has been viewed in full", () => {
    expect(approvalDisplay(plan(23), 80)).toMatchObject({ hiddenLines: 3, partial: true, unseen: true, hidden: "… 3 more lines not shown" });
    const viewed = approvalDisplay(plan(23), 80, true);
    expect(viewed).toMatchObject({ partial: false, unseen: false });
    expect(viewed).not.toHaveProperty("hidden");
  });

  it("counts the rows its paragraphs take", () => {
    const paragraphs = Array.from({ length: 6 }, () => "word ".repeat(100).trim()).join("\n\n");
    const shown = approvalDisplay({ ...plan(1), plan: paragraphs }, 80);
    expect(shown).toMatchObject({ partial: true, unseen: true });
    expect(shown.plan).toHaveLength(20);
    expect(shown.plan.every((line) => line.length <= 74)).toBe(true);
    expect(shown.hiddenLines).toBeGreaterThan(20);
  });

  it("still takes two for what no client was sent, however much was viewed", () => {
    expect(approvalDisplay({ ...plan(23), truncated: true, incomplete: true, cautions: ["Cut."] }, 80, true)).toMatchObject({ partial: true, unseen: true });
  });
});

describe("approvalDisplay with arguments and hidden characters", () => {
  const approval = (extra: Partial<ApprovalView>): ApprovalView => ({ requestId: 1, approvalKind: "x", kind: "tool", heading: "Allow?", isPlan: false, truncated: false, ...extra });

  it("shows a tool's arguments, wrapped and cut at 20 lines, and asks twice when lines are hidden", () => {
    const short = approvalDisplay(approval({ arguments: `{\n  "url": "https://e.org/x?q=1"\n}` }), 80);
    expect(short).toMatchObject({ lines: [], arguments: ["{", `  "url": "https://e.org/x?q=1"`, "}"], hiddenLines: 0, partial: false });
    const long = approvalDisplay(approval({ arguments: Array.from({ length: 25 }, (_, index) => `line ${index}`).join("\n") }), 80);
    expect(long).toMatchObject({ hiddenLines: 5, partial: true, hidden: "… 5 more lines not shown" });
    expect(long.arguments).toHaveLength(20);
    expect(approvalDisplay(approval({ arguments: "x".repeat(100) }), 40).arguments).toEqual(["x".repeat(32), "x".repeat(32), "x".repeat(32), "x".repeat(4)]);
  });

  it("asks twice for a request with hidden characters, even when all of it shows", () => {
    const shown = approvalDisplay(approval({ kind: "command", command: "echo ok <U+202E>&& ls", hiddenCharacters: true, cautions: ["Hidden."] }), 80);
    expect(shown).toMatchObject({ lines: ["echo ok <U+202E>&& ls"], hiddenLines: 0, partial: true, unseen: false });
    expect(shown).not.toHaveProperty("hidden");
    // The label says why: everything shows, with the hidden characters spelled out.
    const sessionOption = { id: "accept-session", decision: "accept" as const, label: "Allow for this session" };
    expect(approvalOptions(approval({ hiddenCharacters: true, sessionOption }), shown.partial, shown.unseen).map((option) => option.label)).toEqual(["Allow despite hidden characters", "Deny", "Deny and end this turn", "Allow for this session despite hidden characters"]);
    const cut = approvalDisplay(approval({ command: "ls", hiddenCharacters: true, truncated: true, incomplete: true, cautions: ["Cut.", "Hidden."] }), 80);
    expect(approvalOptions(approval({ hiddenCharacters: true }), cut.partial, cut.unseen)[0]?.label).toBe("Allow without seeing all");
  });
});

describe("ApprovalPrompt with a command's run options", () => {
  it("warns about a command outside the sandbox and says how it runs", () => {
    const approval = approvalView({ type: "approval.requested", requestId: 1, approvalKind: "claude.tool.Bash", details: { toolName: "Bash" }, request: { kind: "command", title: "Run?", toolName: "Bash", command: "curl x", outsideSandbox: true, background: true, timeoutMs: 600_000 } });
    const instance = render(React.createElement(ApprovalPrompt, { approval, selected: 1, actionable: true, sending: false, confirming: false, width: 400 }));
    const frame = instance.lastFrame() ?? "";
    expect(outsideSandboxWarning).toMatch(/^Runs outside the sandbox \(dangerouslyDisableSandbox\)/);
    expect(frame).toContain("⚠ Runs outside the sandbox (dangerouslyDisableSandbox)");
    expect(frame).toContain("Runs in the background");
    expect(frame).toContain("Time limit: 10 min");
    // Between the command and the options.
    expect(frame.indexOf("curl x")).toBeLessThan(frame.indexOf("⚠ Runs outside"));
    instance.unmount();
    const plain = render(React.createElement(ApprovalPrompt, { approval: { ...approval, outsideSandbox: undefined, runNotes: undefined } as unknown as ApprovalView, selected: 1, actionable: true, sending: false, confirming: false, width: 400 }));
    expect(plain.lastFrame()).not.toContain("outside the sandbox");
    plain.unmount();
  });
});

describe("ApprovalPrompt with a permissions request", () => {
  it("shows each permission on its own line, wrapped in full", () => {
    const long = `Read: /w/${"deep/".repeat(40)}last`;
    const permissions = ["Network access", "Write: /w/.git/hooks", long];
    const approval = approvalView({ type: "approval.requested", requestId: 1, approvalKind: "item/permissions/requestApproval", details: { cwd: "/w" }, request: { kind: "permissions", title: "Allow Codex more access?", permissions } });
    const instance = render(React.createElement(ApprovalPrompt, { approval, selected: 0, actionable: true, sending: false, confirming: false, width: 80 }));
    const frame = instance.lastFrame() ?? "";
    const rows = frame.split("\n").map((row) => row.replace(/[│╭╮╰╯─]/g, "").trim());
    expect(rows).toContain("Network access");
    expect(rows).toContain("Write: /w/.git/hooks");
    expect(rows.join("").replace(/\s/g, "")).toContain(long.replace(/\s/g, ""));
    expect(frame).not.toContain("; ");
    instance.unmount();
  });

  it("lists a command's extra access under the command", () => {
    const approval = approvalView({ type: "approval.requested", requestId: 2, approvalKind: "item/commandExecution/requestApproval", details: {}, request: { kind: "command", title: "Allow Codex to run a command?", command: "sh run.sh", cwd: "/o", permissions: ["Write: /w/.git/hooks"] } });
    const instance = render(React.createElement(ApprovalPrompt, { approval, selected: 0, actionable: true, sending: false, confirming: false, width: 80 }));
    const rows = (instance.lastFrame() ?? "").split("\n").map((row) => row.replace(/[│╭╮╰╯─]/g, "").trim());
    expect(rows.indexOf("Write: /w/.git/hooks")).toBeGreaterThan(rows.findIndex((row) => row.includes("sh run.sh")));
    instance.unmount();
  });
});
