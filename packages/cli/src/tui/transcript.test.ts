import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../session-model.js";
import { TranscriptEntry } from "./transcript.js";

const frame = (item: TranscriptItem, width = 64): string => {
  const instance = render(React.createElement(TranscriptEntry, { item, width, afterTool: false }));
  const text = instance.lastFrame() ?? "";
  instance.unmount();
  return text;
};

describe("TranscriptEntry", () => {
  it("shows a prompt from who really sent it: an id beside a copied name, and who edited it", () => {
    expect(frame({ id: 1, kind: "prompt", author: "Ada", self: true, text: "Fix it" })).toContain("› You  Fix it");
    expect(frame({ id: 2, kind: "prompt", author: "You", self: false, by: "You (3f2a9c1b)", text: "Fix it" })).toContain("› You (3f2a9c1b)  Fix it");
    const rows = frame({ id: 3, kind: "prompt", author: "Ada", self: false, edited: "edited by Grace, Bob", text: "Fix it" }).split("\n").map((row) => row.trim());
    expect(rows).toEqual(expect.arrayContaining(["› Ada  Fix it", "↳ edited by Grace, Bob"]));
  });

  it("leaves a prompt its room beside the longest names", () => {
    const text = "word ".repeat(60).trim(), name = "N".repeat(64);
    const rows = frame({ id: 1, kind: "prompt", author: name, self: false, by: `${name} (3f2a9c1b)`, edited: `edited by ${name}, ${"M".repeat(64)} (aaaaaaaa)`, text }, 78).split("\n").filter((row) => row.trim());
    // The name, the text's 300 characters, and who edited it.
    expect(rows.length).toBeLessThanOrEqual(8);
    expect(rows.filter((row) => row.includes("word")).every((row) => row.length <= 78)).toBe(true);
    expect(rows[0]).toContain(`${name} (3f2a9c1b)`);
  });

  it("marks a skipped question with a quiet dash, not a failure's ✗", () => {
    expect(frame({ id: 1, kind: "decision", outcome: "skipped", text: "Storage · Ada" })).toContain("– Skipped · Storage · Ada");
    expect(frame({ id: 2, kind: "decision", outcome: "denied", text: "npm test · Ada" })).toContain("✗ Denied");
  });

  it("leaves out a turn's time under a second, as the sidebar does", () => {
    expect(frame({ id: 1, kind: "turn", durationMs: 40 }).trim()).toBe("✻ Done");
    expect(frame({ id: 2, kind: "turn", durationMs: 4_200 })).toContain("✻ Done in 4s");
  });

  it("names changed files as the sidebar does", () => {
    expect(frame({ id: 1, kind: "diff", additions: 3, deletions: 1, files: [{ path: "a.ts", additions: 3, deletions: 1 }] })).toContain("1 file changed +3 −1");
  });

  it("prints the invite as a room note, with the command and the invite each on a line of its own", () => {
    const rows = frame({ id: 1, kind: "invite", token: "T", command: "npx @benitolinito/multicode join", invite: "ABCDE-23456.secret" }).split("\n").filter((row) => row.trim());
    expect(rows[0]).toMatch(/^· Invite teammates/);
    expect(rows[0]).not.toContain("⏺");
    expect(rows[1]?.trim()).toBe("npx @benitolinito/multicode join");
    expect(rows[2]?.trim()).toBe("ABCDE-23456.secret  (keep it private)");
  });
});
