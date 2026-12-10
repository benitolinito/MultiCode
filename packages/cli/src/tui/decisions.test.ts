import { describe, expect, it } from "vitest";
import type { AgentQuestion } from "@multicode/protocol";
import { freshProgress, questionNavigation, questionSubmit, type QuestionProgress } from "./decisions.js";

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
