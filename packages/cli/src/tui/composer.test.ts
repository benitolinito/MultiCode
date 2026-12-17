import { describe, expect, it } from "vitest";
import { editDraft, emptyDraft, verticalCursor, type Draft } from "./composer.js";

const at = (text: string, cursor = text.length): Draft => ({ text, cursor });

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
    expect(editDraft(draft, "", { delete: true })).toEqual(at("ab", 1));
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
});
