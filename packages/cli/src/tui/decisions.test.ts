import { describe, expect, it } from "vitest";
import type { AgentQuestion, ApprovalView } from "@multicode/protocol";
import { approvalDisplay, approvalOptions, freshProgress, questionNavigation, questionSubmit, type QuestionProgress } from "./decisions.js";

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

  it("lists each file with its first 12 lines, and asks twice when lines are hidden", () => {
    const shown = approvalDisplay(approval([
      { path: "a.ts", change: "create", content: lines(15) },
      { path: "b.ts", change: "edit", edits: [{ oldText: "x", newText: "y\nz" }] },
      { path: "c.ts", change: "patch", operation: "update", diff: "@@ -1 +1 @@\n-a\n+b", movePath: "d.ts" },
      { path: "n.ipynb", change: "notebook-cell", editMode: "delete" },
      { path: "blob.bin", change: "unknown" },
    ]), 80);
    expect(shown.files).toEqual([
      { heading: "Create: a.ts", lines: lines(12).split("\n"), hidden: 3, diff: false },
      { heading: "Edit: b.ts", lines: ["- x", "+ y", "+ z"], hidden: 0, diff: true },
      { heading: "Edit: c.ts → d.ts", lines: ["@@ -1 +1 @@", "-a", "+b"], hidden: 0, diff: true },
      { heading: "Edit notebook: n.ipynb", lines: [], hidden: 0, diff: false },
      { heading: "Change: blob.bin", lines: [], hidden: 0, diff: false },
    ]);
    expect(shown).toMatchObject({ hiddenLines: 3, partial: true, hidden: "… 3 more lines not shown" });
    expect(approvalOptions(approval([]), shown.partial)[0]?.label).toBe("Allow without seeing all");
  });

  it("shows a short file whole, with one confirm", () => {
    expect(approvalDisplay(approval([{ path: "a.ts", change: "overwrite", content: lines(12) }]), 80)).toMatchObject({ hiddenLines: 0, partial: false });
  });

  it("labels the options as the request does", () => {
    const options = [{ id: "accept", decision: "accept" as const, label: "Approve plan" }, { id: "decline", decision: "decline" as const, label: "Keep planning" }];
    expect(approvalOptions(approval(undefined, { isPlan: true, options })).map((option) => option.label)).toEqual(["Approve plan", "Keep planning", "Deny and stop the turn"]);
    expect(approvalOptions(approval(undefined, { options }), true)[0]?.label).toBe("Allow without seeing all");
  });

  it("puts the host's 'Allow for this session' last, so n and esc still deny", () => {
    const sessionOption = { id: "accept-session", decision: "accept" as const, label: "Allow for this session" };
    expect(approvalOptions(approval(undefined, { sessionOption }))).toEqual([
      { label: "Allow", decision: "accept" }, { label: "Deny", decision: "decline" }, { label: "Deny and stop the turn", decision: "cancel" },
      { label: "Allow for this session", decision: "accept", session: true },
    ]);
    expect(approvalOptions(approval(undefined, { sessionOption }), true)[3]?.label).toBe("Allow for this session without seeing all");
    expect(approvalOptions(approval(undefined))).toHaveLength(3);
  });
});
