import { describe, expect, it } from "vitest";
import type { WebviewTimelineItem } from "../webview-protocol.js";
import { activitySummary, agentStatusLabel, clock, messageTime, modeOptions, modeTitle, policyLines, shortCommand, shortDuration, stepPresentation } from "./format.js";

const step = (id: string, fields: Partial<WebviewTimelineItem> = {}): WebviewTimelineItem => ({ id, kind: "command", text: "", timestamp: "2026-01-01T00:00:00Z", ...fields });
const tool = (id: string, title: string, value: string) => step(`tool:${id}`, { title, command: `${title}: ${value}` });

describe("activitySummary", () => {
  it("lists reads, edits, searches, commands and other steps in that order, pluralized", () => {
    const items = [
      step("c1", { command: "npm test" }),
      tool("e1", "Edit file", "src/a.ts"),
      step("s1", { command: "rg needle src" }),
      step("r1", { command: "cat src/a.ts" }),
      tool("o1", "Question", ""),
      step("c2", { command: "npm run build" }),
      tool("r2", "Read file", "src/b.ts"),
    ];
    expect(activitySummary(items, undefined)).toBe("Read 2 files, edited 1 file, 1 search, ran 2 commands, 1 other step");
  });

  it("counts each edited file once and prefers the diff's file count", () => {
    const edits = [tool("e1", "Edit file", "src/a.ts"), tool("e2", "Edit file", "src/a.ts"), tool("e3", "Write file", "src/b.ts")];
    expect(activitySummary(edits, undefined)).toBe("Edited 2 files");
    const diff = step("d", { kind: "diff", changes: { additions: 1, deletions: 0, files: [{ path: "a", additions: 1, deletions: 0 }, { path: "b", additions: 0, deletions: 0 }, { path: "c", additions: 0, deletions: 0 }] } });
    expect(activitySummary([...edits, diff], diff)).toBe("Edited 3 files");
  });

  it("falls back to thought or worked", () => {
    expect(activitySummary([step("t", { kind: "reasoning" })], undefined)).toBe("Thought");
    expect(activitySummary([], undefined)).toBe("Worked");
  });
});

describe("stepPresentation", () => {
  it.each([
    ["read", step("r", { command: "sed -n 1,20p src/main.ts" }), "Read main.ts"],
    ["search", step("s", { command: "grep -rn TODO src" }), "Searched for TODO"],
    ["command", step("c", { command: "npm   test" }), "Ran npm test"],
    ["edit", tool("e", "Edit file", "src/deep/file.ts"), "Edited file.ts"],
    ["other", tool("o", "Plan approval", ""), "Proposed a plan"],
  ] as const)("puts a %s step in its category", (category, item, label) => {
    expect(stepPresentation(item, false)).toMatchObject({ category, label });
  });

  it.each([
    ["search", tool("w", "Web search", "vitest mocks"), true, "Searching the web for vitest mocks"],
    ["search", step("tool:w", { title: "Web search", command: "Web search" }), false, "Searched the web"],
    ["edit", tool("d", "Delete file", "src/old.ts"), true, "Deleting old.ts"],
    ["edit", tool("d", "Delete file", "src/old.ts"), false, "Deleted old.ts"],
    ["edit", step("tool:e", { title: "Edit files", command: "Edit 12 files: a.ts, b.ts, c.ts…" }), false, "Edited 12 files"],
    ["edit", tool("m", "Edit file", "src/a.ts → src/b.ts"), false, "Edited a.ts → b.ts"],
    ["read", tool("i", "View image", "shots/a.png"), false, "Viewed a.png"],
    ["other", tool("p", "github · search_issues", '{"query":"bug"}'), false, 'github · search_issues · {"query":"bug"}'],
  ] as const)("presents a Codex %s step", (category, item, running, label) => {
    expect(stepPresentation(item, running)).toMatchObject({ category, label });
  });

  it("links a deleted or moved file by the path it started as", () => {
    expect(stepPresentation(tool("d", "Delete file", "src/old.ts"), false)).toMatchObject({ glyph: "edit", file: "src/old.ts" });
    expect(stepPresentation(tool("m", "Edit file", "src/a.ts → src/b.ts"), false)).toMatchObject({ file: "src/a.ts" });
    expect(stepPresentation(tool("w", "Web search", "x"), false).glyph).toBe("search");
    expect(stepPresentation(tool("i", "View image", "a.png"), false).glyph).toBe("read");
  });

  it("uses the running verb and names subagent and reasoning steps", () => {
    expect(stepPresentation(tool("f", "Find files", "*.ts"), true)).toMatchObject({ category: "search", label: "Finding *.ts" });
    expect(stepPresentation(step("tool:a", { title: "Read file", command: "Subagent · Read file: a.md" }), false)).toMatchObject({ glyph: "agent", label: "Subagent · Read a.md" });
    expect(stepPresentation(step("t", { kind: "reasoning", headline: "Planning" }), true)).toMatchObject({ category: "thinking", label: "Planning…" });
    expect(stepPresentation(step("t", { kind: "reasoning" }), false).label).toBe("Thought");
  });
});

describe("shortCommand", () => {
  it("collapses whitespace and keeps commands up to 80 characters", () => {
    expect(shortCommand("  git\n  status  ")).toBe("git status");
    expect(shortCommand(undefined)).toBe("command");
    expect(shortCommand("x".repeat(80))).toBe("x".repeat(80));
  });

  it("truncates longer commands to 77 characters and an ellipsis", () => {
    const short = shortCommand("y".repeat(81));
    expect(short).toBe(`${"y".repeat(77)}…`);
    expect(short).toHaveLength(78);
  });
});

describe("clock and shortDuration", () => {
  it("switches units at a minute and an hour", () => {
    expect(clock(-5)).toBe("0s");
    expect(clock(59_999)).toBe("59s");
    expect(clock(60_000)).toBe("1m 0s");
    expect(clock(3_599_999)).toBe("59m 59s");
    expect(clock(3_600_000)).toBe("1h 0m");
    expect(clock(Number.NaN)).toBe("0s");
  });

  it("groups subsecond results and shows tenths up to ten seconds", () => {
    expect(shortDuration(0)).toBe("<1s");
    expect(shortDuration(999)).toBe("<1s");
    expect(shortDuration(1_200)).toBe("1.2s");
    expect(shortDuration(9_949)).toBe("9.9s");
    expect(shortDuration(10_000)).toBe("10s");
    expect(shortDuration(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("messageTime", () => {
  it("formats a short and a full local time", () => {
    const timestamp = "2026-03-04T05:06:07Z";
    const date = new Date(timestamp);
    expect(messageTime(timestamp)).toEqual({
      short: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date),
      full: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date),
    });
  });

  it("returns empty text for an invalid timestamp", () => {
    expect(messageTime("not a date")).toEqual({ short: "", full: "" });
  });
});

describe("agentStatusLabel", () => {
  it("reads as describeAgentStatus does: a retry countdown, a reset time, nothing once past", async () => {
    const { describeAgentStatus } = await import("@multicode/protocol");
    const now = 1_000_000;
    for (const status of [
      { kind: "retrying", text: "Claude API 529 error", until: now + 11_200 },
      { kind: "retrying", text: "Retry", until: now + 125_000 },
      { kind: "rate-limited", text: "Limit", until: now + 3_600_000 },
      { kind: "rate-limited", text: "Limit", until: now + 30 * 3_600_000 },
      { kind: "retrying", text: "Past", until: now - 1 },
      { kind: "warning", text: "Plain" },
    ]) expect(agentStatusLabel(status, now)).toBe(describeAgentStatus(status, now));
    expect(agentStatusLabel({ kind: "retrying", text: "Claude API 529 error", until: now + 11_200 }, now)).toBe("Claude API 529 error · retrying in 12s");
  });
});

describe("policyLines", () => {
  it("reads as describeAgentPolicy does", async () => {
    const { describeAgentPolicy } = await import("@multicode/protocol");
    for (const policy of [
      { version: 1 as const, enforcement: "full" as const, withoutApproval: ["Reading files"], alwaysAsks: ["File edits", "Shell commands"], neverAllowed: ["File tools outside the workspace"] },
      { version: 1 as const, enforcement: "partial" as const, withoutApproval: [], alwaysAsks: ["Commands"], neverAllowed: [], warnings: ["Update Codex"] },
    ]) expect(policyLines(policy, "Codex")).toEqual(describeAgentPolicy(policy, "Codex"));
  });
});

describe("modeOptions", () => {
  it("offers ask, auto-edit and plan when the host lists no modes", () => {
    expect(modeOptions(undefined).map(([value]) => value)).toEqual(["ask", "auto-edit", "plan"]);
    expect(modeOptions({ permissionMode: "plan" }).map(([value, label]) => `${value}:${label}`)).toEqual(["ask:Ask first", "auto-edit:Auto-edit", "plan:Plan"]);
  });

  it("offers the modes the host's agent lists, labelling sandboxed honestly", () => {
    const options = modeOptions({ permissionMode: "sandboxed", permissionModes: ["sandboxed", "ask", "auto-edit", "plan"] });
    expect(options.map(([value]) => value)).toEqual(["sandboxed", "ask", "auto-edit", "plan"]);
    expect(options[0]).toEqual(["sandboxed", "Sandboxed", modeTitle("sandboxed")]);
    expect(modeTitle("sandboxed")).toContain("asks before going outside it");
  });

  it("shows a mode this build does not know by name rather than a blank picker", () => {
    expect(modeOptions({ permissionMode: "careful" }).at(-1)).toEqual(["careful", "careful", ""]);
    expect(modeOptions({ permissionMode: "careful", permissionModes: ["careful", "ask"] })).toEqual([["careful", "careful", ""], ["ask", "Ask first", "Ask before every edit and command"]]);
  });
});
