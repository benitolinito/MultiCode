import { describe, expect, it } from "vitest";
import { highlightCode, languageForPath, renderWorkspaceDiff } from "./syntax-highlight.js";

describe("syntax highlighting", () => {
  it("uses semantic token classes and escapes untrusted code", () => {
    const html = highlightCode('const enabled = true; node("<script>")', "ts");

    expect(html).toContain('class="tok-keyword">const</span>');
    expect(html).toContain('class="tok-constant">true</span>');
    expect(html).toContain('class="tok-function">node</span>');
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("renders representative code exactly as the regex tokenizer did", () => {
    const cases: Array<[string, string, string]> = [
      ["const total = items.map((item) => item.price * 2); // sum\n/* note */ obj .\n  prop = \"say \\\"hi\\\"\" + 'c' + `t`;", "ts", "<span class=\"tok-keyword\">const</span> total <span class=\"tok-operator\">=</span> items.<span class=\"tok-function\">map</span>((item) <span class=\"tok-operator\">=&gt;</span> item.<span class=\"tok-property\">price</span> <span class=\"tok-operator\">*</span> <span class=\"tok-number\">2</span>); <span class=\"tok-comment\">// sum</span>\n<span class=\"tok-comment\">/* note */</span> obj .\n  <span class=\"tok-property\">prop</span> <span class=\"tok-operator\">=</span> <span class=\"tok-string\">&quot;say \\&quot;hi\\&quot;&quot;</span> <span class=\"tok-operator\">+</span> <span class=\"tok-string\">&#39;c&#39;</span> <span class=\"tok-operator\">+</span> <span class=\"tok-string\">`t`</span>;"],
      ["def run(x):\n    # comment\n    return None if x.value else 0x1F", "python", "<span class=\"tok-keyword\">def</span> <span class=\"tok-function\">run</span>(x)<span class=\"tok-operator\">:</span>\n    <span class=\"tok-comment\"># comment</span>\n    <span class=\"tok-keyword\">return</span> <span class=\"tok-constant\">None</span> <span class=\"tok-keyword\">if</span> x.<span class=\"tok-property\">value</span> <span class=\"tok-keyword\">else</span> <span class=\"tok-number\">0x1F</span>"],
      [".card { color : red; margin: 0 }", "css", ".<span class=\"tok-property\">card</span> { <span class=\"tok-property\">color</span> <span class=\"tok-operator\">:</span> red; <span class=\"tok-property\">margin</span><span class=\"tok-operator\">:</span> <span class=\"tok-number\">0</span> }"],
      ["<!-- note --><div class=\"x\">", "html", "<span class=\"tok-comment\">&lt;!-- note --&gt;</span><span class=\"tok-operator\">&lt;</span>div <span class=\"tok-keyword\">class</span><span class=\"tok-operator\">=</span><span class=\"tok-string\">&quot;x&quot;</span><span class=\"tok-operator\">&gt;</span>"],
      // Openers that never close fall back to one-character and operator tokens.
      ["\"open \\\n'never /* closed <!-- either", "js", "<span class=\"tok-string\">&quot;</span>open \\\n<span class=\"tok-string\">&#39;</span>never <span class=\"tok-comment\">/*</span> closed <span class=\"tok-comment\">&lt;!--</span> either"],
    ];
    for (const [source, language, html] of cases) expect(highlightCode(source, language)).toBe(html);
  });

  it("takes a language named like a built-in object property as unknown", () => {
    for (const language of ["constructor", "__proto__", "toString"]) expect(highlightCode("const x", language)).toBe('<span class="tok-keyword">const</span> x');
  });

  it("highlights in time linear in the source's length", () => {
    const time = (source: string) => {
      let best = Infinity;
      for (let run = 0; run < 5; run += 1) {
        const started = performance.now();
        highlightCode(source, "js");
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    // Plain identifiers, and openers that never close (each one would otherwise scan to the end again).
    for (const unit of ["a ", '"\\', "/* ", "<!-- "]) {
      const small = time(unit.repeat(Math.ceil(40_000 / unit.length)));
      const large = time(unit.repeat(Math.ceil(320_000 / unit.length)));
      expect(large).toBeLessThan(1_000);
      // Eight times the input: about eight to thirteen times the time (small inputs run disproportionately fast), where
      // quadratic work would take sixty-four. A 4x input with a limit of 10 left too little room: busy macOS runners
      // measured 10.3 and 12.1.
      expect(large / Math.max(small, 1)).toBeLessThan(32);
    }
  });

  it("selects a language from common file extensions", () => {
    expect(languageForPath("src/view.tsx")).toBe("typescript");
    expect(languageForPath("scripts/release.sh")).toBe("shell");
    expect(languageForPath("README.md")).toBe("markdown");
  });

  it("renders colored, numbered unified diff rows", () => {
    const html = renderWorkspaceDiff([
      "Status:",
      " M src/view.ts",
      "",
      "diff --git a/src/view.ts b/src/view.ts",
      "index 111..222 100644",
      "--- a/src/view.ts",
      "+++ b/src/view.ts",
      "@@ -4,2 +4,2 @@",
      "-const oldValue = false;",
      "+const newValue = true;",
    ].join("\n"));

    expect(html).toContain("src/view.ts");
    expect(html).toContain('class="diff-line diff-delete"');
    expect(html).toContain('class="diff-line diff-add"');
    expect(html).toContain('class="tok-keyword">const</span>');
    expect(html).toContain('class="tok-constant">true</span>');
    expect(html).toContain('class="diff-gutter">4</span>');
  });

  it("says when a file's mode or kind changes, also when nothing else does", () => {
    const notes = (...header: string[]) => [...renderWorkspaceDiff(["diff --git a/run.js b/run.js", ...header].join("\n")).matchAll(/diff-meta"[^>]*>.*?<code>(.*?)<\/code>/g)].map((match) => match[1]);
    expect(notes("old mode 100644", "new mode 100755")).toEqual(["Made executable"]);
    expect(notes("old mode 100755", "new mode 100644")).toEqual(["No longer executable"]);
    expect(notes("new file mode 100755", "index 000..111")).toEqual(["New executable file"]);
    expect(notes("deleted file mode 120000", "index 111..000")).toEqual(["Deleted symbolic link"]);
    expect(notes("index 111..222 120000", "--- a/run.js", "+++ b/run.js", "@@ -1 +1 @@", "-a", "+b")[0]).toBe("Symbolic link: this is where it points");
    expect(notes("new file mode 100644", "index 000..111", "@@ -0,0 +1 @@ here", "+new mode 100755")).toEqual(["here"]);
  });

  it("spells out characters that hide or reorder text, and leaves tabs and emoji alone", () => {
    const html = renderWorkspaceDiff("diff --git a/a\u202eb.txt b/a\u202eb.txt\n@@ -1 +1 @@\n-x\u2066y\n+\tok \u2764\ufe0f\u200b");
    expect(html).toContain("a&lt;U+202E&gt;b.txt</div>");
    expect(html).not.toMatch(/[\u2066\u200b]/);
    expect(html).toContain("2066");
    expect(html).toContain("\tok \u2764\ufe0f");
  });

  it("keeps removed `-- ` and added `++ ` lines inside a hunk", () => {
    const html = renderWorkspaceDiff([
      "diff --git a/schema.sql b/schema.sql",
      "--- a/schema.sql",
      "+++ b/schema.sql",
      "@@ -10,2 +10,2 @@",
      "--- old comment",
      "+++ counter",
      " select 1;",
    ].join("\n"));

    expect(html).toContain("old comment");
    expect(html).toContain("counter");
    expect(html).not.toContain("a/schema.sql");
    // The context line after them keeps its numbers: old 11, new 11.
    expect(html).toMatch(/diff-context"><span class="diff-marker"><\/span><span class="diff-gutter">11<\/span><span class="diff-gutter">11<\/span>/);
  });

  it("names a file by the last ` b/` of its header, and reads a long header line in linear time", () => {
    const heading = (header: string) => /class="diff-file-heading">([^<]*)</.exec(renderWorkspaceDiff(`${header}\n@@ -1 +1 @@\n+x`))?.[1];
    expect(heading("diff --git a/x b/y b/z")).toBe("z");
    expect(heading("diff --git a/x b/y b/")).toBe("y b/");
    expect(heading("diff --git a/ b/y")).toBeUndefined();
    // A line terminator other than \n keeps the line from being a header at all.
    expect(heading("diff --git a/x b/y\r b/z")).toBeUndefined();
    expect(heading("diff --git a/x b/y ")).toBeUndefined();

    const time = (separators: number) => {
      const source = `diff --git a/x${" b/".repeat(separators)}\rq\n@@ -1 +1 @@\n+x`;
      let best = Infinity;
      for (let run = 0; run < 5; run += 1) {
        const started = performance.now();
        renderWorkspaceDiff(source);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const small = time(20_000);
    const large = time(80_000);
    expect(large).toBeLessThan(500);
    expect(large / Math.max(small, 2)).toBeLessThan(10);
  });
});
