import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { initialSession } from "../session-model.js";
import { QueueTray, editDraft, emptyDraft, insertText, selection, verticalCursor, wordEnd, wordStart, type Draft } from "./composer.js";

const at = (text: string, cursor = text.length): Draft => ({ text, cursor });

describe("QueueTray", () => {
  it("keeps a prompt's text and its author's id in view beside long names, and says below who edited it", () => {
    const state = initialSession(), name = "N".repeat(64);
    const queue = [{ promptId: "q", participantId: "aaaaaaaa-1", participantName: name, text: "Fix the tests", submittedAt: "", editedBy: [{ participantId: "bbbbbbbb-2", participantName: name }] }];
    const participants = ["aaaaaaaa-1", "bbbbbbbb-2"].map((id) => ({ id, name, joinedAt: "", host: false, synced: true, capabilities: ["viewer" as const] }));
    const instance = render(React.createElement(QueueTray, { state: { ...state, room: { ...state.room, participants, queue } }, width: 80 }));
    const rows = (instance.lastFrame() ?? "").split("\n").filter((row) => row.trim());
    instance.unmount();
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatch(/^ {2}1\. N+… \(aaaaaaaa\) {2}Fix the tests$/);
    expect(rows[2]).toMatch(/^ +↳ edited by N+/);
  });
});

describe("editDraft", () => {
  it("types at the cursor", () => {
    expect(editDraft(at("ac", 1), "b", {})).toEqual(at("abc", 2));
    expect(editDraft(emptyDraft, "hi", {})).toEqual(at("hi"));
  });

  it("moves and deletes over an emoji surrogate pair as one character", () => {
    const draft = at("a😀b", 3);
    expect(editDraft(draft, "", { leftArrow: true })).toEqual(at("a😀b", 1));
    expect(editDraft(at("a😀b", 1), "", { rightArrow: true })).toEqual(at("a😀b", 3));
    expect(editDraft(draft, "", { backspace: true })).toEqual(at("ab", 1));
    expect(editDraft(at("a😀b", 1), "", { delete: true })).toEqual(at("ab", 1));
  });

  it("handles Ctrl+W, Ctrl+U, Ctrl+A, Ctrl+E, Home and End", () => {
    const draft = at("git commit -m fix", 13);
    expect(editDraft(draft, "w", { ctrl: true })).toEqual(at("git commit  fix", 11));
    expect(editDraft(draft, "u", { ctrl: true })).toEqual(at(" fix", 0));
    expect(editDraft(draft, "a", { ctrl: true })).toEqual(at("git commit -m fix", 0));
    expect(editDraft(draft, "e", { ctrl: true })).toEqual(at("git commit -m fix", 17));
    expect(editDraft(draft, "", { home: true })).toEqual(at("git commit -m fix", 0));
    expect(editDraft(draft, "", { end: true })).toEqual(at("git commit -m fix", 17));
  });

  it("works on the current line of a draft of several lines, and joins lines when repeated", () => {
    const draft = at("first line\nsecond line", 17);
    expect(editDraft(draft, "a", { ctrl: true })).toEqual(at("first line\nsecond line", 11));
    expect(editDraft(draft, "e", { ctrl: true })).toEqual(at("first line\nsecond line", 22));
    expect(editDraft(draft, "u", { ctrl: true })).toEqual(at("first line\n line", 11));
    expect(editDraft(at("first line\n line", 11), "u", { ctrl: true })).toEqual(at("first line line", 10));
    expect(editDraft(draft, "k", { ctrl: true })).toEqual(at("first line\nsecond", 17));
    expect(editDraft(at("ab\ncd", 2), "k", { ctrl: true })).toEqual(at("abcd", 2));
  });

  it("deletes forward with Delete", () => {
    expect(editDraft(at("abc", 1), "", { delete: true })).toEqual(at("ac", 1));
    const end = at("abc");
    expect(editDraft(end, "", { delete: true })).toBe(end);
  });

  it("moves and deletes by word with Option, whichever way the terminal sends it", () => {
    const draft = at("fix the foo.bar test", 15);
    expect(wordStart(draft.text, 15)).toBe(12);
    expect(wordEnd(draft.text, 8)).toBe(11);
    expect(editDraft(draft, "", { leftArrow: true, meta: true })).toEqual(at(draft.text, 12));
    expect(editDraft(draft, "", { leftArrow: true, ctrl: true })).toEqual(at(draft.text, 12));
    expect(editDraft(draft, "b", { meta: true })).toEqual(at(draft.text, 12));
    expect(editDraft(at(draft.text, 4), "f", { meta: true })).toEqual(at(draft.text, 7));
    expect(editDraft(at(draft.text, 4), "", { rightArrow: true, meta: true })).toEqual(at(draft.text, 7));
    expect(editDraft(draft, "", { backspace: true, meta: true })).toEqual(at("fix the foo. test", 12));
    expect(editDraft(at(draft.text, 3), "d", { meta: true })).toEqual(at("fix foo.bar test", 3));
  });

  it("selects with Shift and the movement keys, and deleting or typing replaces the selection", () => {
    const draft = at("hello brave world", 11);
    const word = editDraft(draft, "", { leftArrow: true, shift: true, meta: true }) as Draft;
    expect(word).toEqual({ text: draft.text, cursor: 6, anchor: 11 });
    expect(selection(word)).toEqual([6, 11]);
    const wider = editDraft(word, "", { leftArrow: true, shift: true }) as Draft;
    expect(selection(wider)).toEqual([5, 11]);
    expect(editDraft(word, "", { backspace: true })).toEqual(at("hello  world", 6));
    expect(editDraft(word, "", { delete: true })).toEqual(at("hello  world", 6));
    expect(editDraft(word, "w", { ctrl: true })).toEqual(at("hello  world", 6));
    expect(editDraft(word, "new", {})).toEqual(at("hello new world", 9));
    expect(insertText(word, "pasted\r\ntext")).toEqual(at("hello pasted\ntext world", 17));
    // A paste's escape sequences would act on the terminal once drawn.
    expect(insertText(word, "\u001b]0;title\u0007new\u001b[2J\u009b\ttext")).toEqual(at("hello new\ttext world", 14));
    expect(editDraft(at("abc", 1), "", { end: true, shift: true })).toEqual({ text: "abc", cursor: 3, anchor: 1 });
  });

  it("collapses a selection with a plain arrow to the end it points at", () => {
    const selected: Draft = { text: "hello world", cursor: 2, anchor: 8 };
    expect(editDraft(selected, "", { leftArrow: true })).toEqual(at("hello world", 2));
    expect(editDraft(selected, "", { rightArrow: true })).toEqual(at("hello world", 8));
    expect(editDraft(selected, "", { home: true })).toEqual(at("hello world", 0));
  });

  it("returns the same reference for a handled key that changes nothing", () => {
    const start = at("abc", 0);
    expect(editDraft(start, "", { backspace: true })).toBe(start);
    expect(editDraft(start, "", { leftArrow: true })).toBe(start);
    expect(editDraft(start, "a", { ctrl: true })).toBe(start);
    const end = at("abc");
    expect(editDraft(end, "", { rightArrow: true })).toBe(end);
  });

  it("returns undefined for a key it does not handle", () => {
    expect(editDraft(at("abc"), "", {})).toBeUndefined();
    expect(editDraft(at("abc"), "x", { ctrl: true })).toBeUndefined();
    expect(editDraft(at("abc"), "x", { meta: true })).toBeUndefined();
  });

  it("normalizes CRLF and CR to LF", () => {
    expect(editDraft(at("a"), "b\r\nc\rd", {})).toEqual(at("ab\nc\nd"));
  });
});

describe("verticalCursor", () => {
  it("moves to the same column on the line above or below, or that line's end", () => {
    expect(verticalCursor(at("abc\nde\nfghi", 9), -1)).toBe(6);
    expect(verticalCursor(at("abc\nde", 6), -1)).toBe(2);
    expect(verticalCursor(at("abcd\nef", 3), 1)).toBe(7);
    expect(verticalCursor(at("ab\ncdef", 1), 1)).toBe(4);
  });

  it("gives nothing past the first or last line, where ↑↓ recall prompts", () => {
    expect(verticalCursor(at("abc\nde", 1), -1)).toBeUndefined();
    expect(verticalCursor(at("abc\nde", 5), 1)).toBeUndefined();
  });

  it("moves between the rows a long line wraps to, as shown", () => {
    // "aaa bbb " / "ccc ddd " / "ee", 8 columns wide.
    const text = "aaa bbb ccc ddd ee";
    expect(verticalCursor(at(text, 17), -1, 8)).toBe(9);
    expect(verticalCursor(at(text, 9), -1, 8)).toBe(1);
    expect(verticalCursor(at(text, 1), -1, 8)).toBeUndefined();
    // The end of a wrapped row is its last character: one further is the next row.
    expect(verticalCursor(at("aaaaaaaabbbbbbbb", 16), -1, 8)).toBe(7);
    expect(verticalCursor(at(text, 14), 1, 8)).toBe(18);
    expect(verticalCursor(at(text, 17), 1, 8)).toBeUndefined();
    // A wide character is never split.
    expect(verticalCursor(at("🙂🙂🙂\nabc", 10), -1)).toBe(2);
  });
});
