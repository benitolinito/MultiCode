import chalk from "chalk";
import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";
import { renderTerminalMarkdown } from "./markdown.js";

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

  it("prints no HTML for struck text, and code in the terminal's own colour", () => {
    expect(plain("~~old~~ new")).toEqual(["old new"]);
    // Bright black, which it was, is close to the background in many themes.
    const level = chalk.level;
    chalk.level = 1;
    try { expect(renderTerminalMarkdown("```\ncode\n```")).toBe(`${chalk.dim("│")} code`); } finally { chalk.level = level; }
  });
});
