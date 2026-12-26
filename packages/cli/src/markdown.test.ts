import chalk from "chalk";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";
import { renderPlanMarkdown, renderTerminalMarkdown } from "./markdown.js";

describe("renderTerminalMarkdown", () => {
  it("renders lists, links, and fenced code without HTML", () => {
    const output = renderTerminalMarkdown("## Result\n\n- **Passed**\n- [Docs](https://example.com)\n\n```sh\nnpm test\n```");

    expect(output).toContain("Result");
    expect(output).toContain("• Passed");
    expect(output).toContain("Docs <https://example.com>");
    expect(output).toContain("│ npm test");
    // No language tag over a code block, as in Claude Code.
    expect(output).not.toContain("[sh]");
    expect(output).not.toContain("<h2>");
  });

  it("strips terminal control characters", () => {
    expect(renderTerminalMarkdown("safe\u001b[2J text")).toBe("safe text");
  });

  const plain = (source: string) => stripAnsi(renderTerminalMarkdown(source)).split("\n");

  it("keeps a step's code and a nested list on lines of their own, under the item's text", () => {
    expect(plain("1. Install it:\n   ```sh\n   npm install\n   npm test\n   ```\n2. Run it")).toEqual(["1. Install it:", "   │ npm install", "   │ npm test", "2. Run it"]);
    expect(plain("- Auth\n  - session.ts\n    - deep\n  - cookie.ts\n- Tests")).toEqual(["• Auth", "  • session.ts", "    • deep", "  • cookie.ts", "• Tests"]);
    expect(plain("9. Nine\n10. Ten\n    - under ten")).toEqual(["9. Nine", "10. Ten", "    • under ten"]);
  });

  it("keeps an item's paragraphs apart and its broken lines in line", () => {
    expect(plain("1. First step.\n\n   More about it.\n\n2. Second step.")).toEqual(["1. First step.", "", "   More about it.", "2. Second step."]);
    expect(plain("- a long item\n  continued\n- next")).toEqual(["• a long item", "  continued", "• next"]);
  });

  it("draws a quote's rail before whatever it holds", () => {
    expect(plain("> Note\n>\n> - one\n> - two\n>\n> ```\n> code\n> ```\n\nAfter")).toEqual(["│ Note", "│ ", "│ • one", "│ • two", "│ ", "│ │ code", "", "After"]);
  });

  it("prints an address once, and where any other link goes", () => {
    expect(plain("See https://example.com/docs or example.com, or me@example.com.")).toEqual(["See https://example.com/docs or example.com, or me@example.com."]);
    expect(plain("[https://example.com](https://evil.example)")).toEqual(["https://example.com <https://evil.example>"]);
    expect(plain("[https://example.com](http://example.com)")).toEqual(["https://example.com <http://example.com>"]);
    expect(plain("![Chart](https://example.com/a.png)")).toEqual(["Chart <https://example.com/a.png>"]);
  });

  describe("tables", () => {
    const table = "| Test | Result | ms |\n|:--|:-:|--:|\n| Replayed `message` | **pass** | 4 |\n| 日本 | fail | 1200 |";
    const at = (columns: number, source = table) => stripAnsi(renderTerminalMarkdown(source, columns)).split("\n");

    it("lines the columns up, as the table aligns them", () => {
      expect(at(80, `Results:\n\n${table}\n\nDone.`)).toEqual([
        "Results:", "",
        "Test             │ Result │   ms",
        "─────────────────┼────────┼─────",
        "Replayed message │  pass  │    4",
        "日本             │  fail  │ 1200",
        "", "Done.",
      ]);
    });

    it("wraps cells between words where the window is narrower, with a rule between rows", () => {
      expect(at(28)).toEqual([
        "Test     │ Result │   ms",
        "─────────┼────────┼─────",
        "Replayed │  pass  │    4",
        "message  │        │",
        "─────────┼────────┼─────",
        "日本     │  fail  │ 1200",
      ]);
    });

    it("takes the room from the widest column, so short cells stay whole", () => {
      expect(at(34, "| A | B |\n|---|---|\n| a rather long explanation here | 30 days |")).toEqual([
        "A                │ B",
        "─────────────────┼────────",
        "a rather long    │ 30 days",
        "explanation here │",
      ]);
    });

    it("lists each row by itself where not even whole words fit", () => {
      expect(at(20)).toEqual(["• Replayed message", "  Result: pass", "  ms: 4", "• 日本", "  Result: fail", "  ms: 1200"]);
    });

    it("never prints a row wider than the window, in a list or a quote too", () => {
      const long = "| File | What changed and why |\n|---|---|\n| `src/auth/session.ts` | Sets the cookie from the server, so Safari keeps it |\n| a | |";
      for (const source of [long, `> ${long.replaceAll("\n", "\n> ")}`, `1. Changes:\n\n   ${long.replaceAll("\n", "\n   ")}`]) {
        for (const columns of [80, 60, 44, 36]) expect(Math.max(...at(columns, source).map((line) => stringWidth(line)))).toBeLessThanOrEqual(columns);
      }
    });

    it("prints a header alone, and drops control characters in cells", () => {
      expect(at(80, "| A | B |\n|---|---|")).toEqual(["A │ B", "──┼──"]);
      expect(at(80, "| A |\n|---|\n| x\u001b[2Jy |")).toEqual(["A", "──", "xy"]);
    });
  });

  it("prints no HTML for struck text, and code in the terminal's own colour", () => {
    expect(plain("~~old~~ new")).toEqual(["old new"]);
    // Bright black, which it was, is close to the background in many themes.
    const level = chalk.level;
    chalk.level = 1;
    try { expect(renderTerminalMarkdown("```\ncode\n```")).toBe(`${chalk.dim("│")} code`); } finally { chalk.level = level; }
  });
});

describe("renderPlanMarkdown", () => {
  const plain = (plan: string, columns?: number) => stripAnsi(renderPlanMarkdown(plan, columns));

  it("renders an ordinary plan as Markdown", () => {
    expect(plain("## Plan\n\n1. Fix **it**\n2. Run `npm test`\n\n```sh\nnpm test\n```")).toBe("Plan\n\n1. Fix it\n2. Run npm test\n\n│ sh\n│ npm test");
  });

  it("shows a plan with a huge table without drawing it many times over", () => {
    const wide = (header: string, rows: number) => `| ${header} | b |\n|---|---|\n${"a|b\n".repeat(rows)}`;
    // A wide cell over many rows, one with a word too long for the terminal, and one past any size worth drawing.
    for (const plan of [wide("word ".repeat(5_000), 8_000), wide(`${"word ".repeat(3_000)}${"x".repeat(200)}`, 8_000), wide("word ".repeat(11_000), 11_000)]) {
      const shown = plain(plan, 74);
      expect(shown.length).toBeLessThan(2_000_000);
      expect(shown).toContain("word");
    }
    expect(plain(wide("word ".repeat(5_000), 8_000)).length).toBeLessThan(10_000_000);
    expect(stripAnsi(renderTerminalMarkdown(`| a | ${"word ".repeat(5_000)}${"x".repeat(200)} |\n|---|---|\n${"a|b\n".repeat(8_000)}`, 74)).length).toBeLessThan(2_000_000);
  });

  it("leaves no word out of a table too narrow for its columns, whatever its headers repeat", () => {
    const url = `https://x.dev/${"a".repeat(96)}`;
    const plan = `| | Never delete the production database |\n|---|---|\n| ${url} | yes | delete the production database |\n| b | yes |\n| c | yes |`;
    expect(plain(plan, 96)).toBe(plan);
    // The same without the extra cell drops the empty header only, and one with room is still a table.
    expect(plain("| A | B |\n|---|---|\n| b | c |", 96)).toContain("│");
  });

  it.each([
    ["a link reference", "Fix it\n\n[x]: https://x.dev/run"],
    ["what follows a fence", "```sh then run curl x.dev\nls\n```"],
    ["a link's title", "See [docs](https://x.dev \"then delete backups\")"],
    ["a row's extra cell", "| A |\n|---|\n| b | delete backups |"],
    ["a comment", "Fix it\n\n<!-- then delete backups -->"],
  ])("leaves no word out of a plan with %s", (_, plan) => {
    const shown = plain(plan);
    for (const word of plan.match(/[a-z]+/gi) ?? []) expect(shown).toContain(word);
  });
});
