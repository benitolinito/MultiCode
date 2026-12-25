import { describe, expect, it } from "vitest";
import { renderChatMarkdown, renderPlanMarkdown } from "./markdown.js";

describe("renderChatMarkdown", () => {
  it("renders common Markdown used in agent responses", () => {
    const html = renderChatMarkdown("## Result\n\n- **Passed**\n- `npm test`\n\n```ts\nconst ok = true;\n```");

    expect(html).toContain("<h2>Result</h2>");
    expect(html).toContain("<strong>Passed</strong>");
    expect(html).toContain("<code>npm test</code>");
    expect(html).toContain('<code class="language-ts">');
    expect(html).toContain('<span class="tok-keyword">const</span>');
    expect(html).toContain('<span class="tok-constant">true</span>');
  });

  it("aligns table columns with classes, not style attributes the page's CSP refuses", () => {
    const html = renderChatMarkdown("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | 4 |");
    expect(html).not.toContain("style=");
    expect(html).toContain('<th class="align-left">a</th>');
    expect(html).toContain('<td class="align-center">2</td>');
    expect(html).toContain('<td class="align-right">3</td>');
    expect(html).toContain("<td>4</td>");
  });

  it("links the files an agent names", () => {
    const render = (source: string) => renderChatMarkdown(source).trim();
    expect(render("See `src/app.ts:42`.")).toBe('<p>See <a href="src/app.ts#L42"><code>src/app.ts:42</code></a>.</p>');
    expect(render("Fixed in src/lib.rs:10 (and docs/a.md:3-5).")).toBe('<p>Fixed in <a href="src/lib.rs#L10">src/lib.rs:10</a> (and <a href="docs/a.md#L3-5">docs/a.md:3-5</a>).</p>');
    // A name alone in plain text, a link's own text and code blocks stay as written.
    expect(render("Updated README.md with `npm test`")).toBe("<p>Updated README.md with <code>npm test</code></p>");
    expect(render("[`app.ts`](https://example.com/x)")).toBe('<p><a href="https://example.com/x"><code>app.ts</code></a></p>');
    expect(render("https://x.dev/a.ts:12")).toBe('<p><a href="https://x.dev/a.ts:12">https://x.dev/a.ts:12</a></p>');
    expect(render("```\nsrc/app.ts:42\n```")).not.toContain("<a");
    expect(render("`//attacker.example/share/a.ts:1` \\\\\\\\attacker\\share\\c.ts:1")).not.toContain("<a");
  });

  it("shows in a plan what Markdown leaves out, or else the plan as it was written", () => {
    expect(renderPlanMarkdown("1. **Fix** `src/app.ts:42`")).toBe(renderChatMarkdown("1. **Fix** `src/app.ts:42`"));
    expect(renderPlanMarkdown("[x]: https://e.dev 'also run rm -rf build'\n\nTidy up")).toContain("also run rm -rf build");
    expect(renderPlanMarkdown("[docs](https://e.dev/x 'then delete it') <https://b.dev>")).toContain('>docs</a> (https://e.dev/x &quot;then delete it&quot;) <a href="https://b.dev">https://b.dev</a>');
    const image = renderPlanMarkdown("![logo](https://e.dev/pixel)");
    expect(image).not.toContain("<img");
    expect(image).toContain("(https://e.dev/pixel)");
    expect(renderPlanMarkdown("```sh and push to main\nls\n```")).toContain('<p class="fence-info">sh and push to main</p>');
    // A row's cells past the table's columns.
    expect(renderPlanMarkdown("| a |\n|---|\n| b | <drop> tables |")).toBe('<pre class="plan-source">| a |\n|---|\n| b | &lt;drop&gt; tables |</pre>');
    expect(renderPlanMarkdown("[x](command:foo) <script>")).not.toMatch(/<script|href="command/);
  });

  it("does not activate raw HTML or unsafe links", () => {
    const html = renderChatMarkdown('<script>alert(1)</script>\n\n[open](javascript:alert(1))');

    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;");
  });

  it("keeps only web, mail and workspace file links live", () => {
    const html = renderChatMarkdown([
      "[web](https://example.com/a) [mail](mailto:ada@example.com) [file](src/app.ts#L3) [line](README.md:12) [up](../notes.md)",
      "[git](vscode://vscode.git/clone?url=x) [ins](vscode-insiders://x) [cmd](command:workbench.action.terminal.new) [local](file:///etc/hosts) [data](data:text/html,x)",
      "<vscode://vscode.git/clone?url=x>",
      // Shaped like `file:line`, to slip past the file-reference exception.
      "[js](javascript:1?alert(1):0) [JS](JaVaScRiPt:1#x) [vb](vbscript:1?x) [d](data:1?x) [c](command:12) [v](vscode:1?x) [f](file:1)",
      "<javascript:1?alert(1):0>",
      "[win](C:/Users/me/repo/src/app.ts#L12) [col](app.ts:4:2) [make](Makefile:12) [vi](vscode-insiders:2)",
      // Scheme-less network paths, which Windows would open over SMB.
      "[unc](//attacker.example/share/a.ts) [bs](%5C%5Cattacker%5Cshare%5Cb.ts) [raw](\\\\\\\\attacker\\\\share\\\\c.ts) [mix](/%5Cattacker/share/d.ts)",
    ].join("\n\n"));

    expect([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual([
      "https://example.com/a",
      "mailto:ada@example.com",
      "src/app.ts#L3",
      "README.md:12",
      "../notes.md",
      "C:/Users/me/repo/src/app.ts#L12",
      "app.ts:4:2",
      "Makefile:12",
    ]);
  });
});
