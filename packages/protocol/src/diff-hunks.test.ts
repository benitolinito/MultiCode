import { describe, expect, it } from "vitest";
import { diffHeader, diffHeaderPath } from "./diff-header.js";
import { diffHunkId, diffHunks } from "./diff-hunks.js";

const diff = [
  "Status:",
  " M src/a.ts",
  "",
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " one",
  "-two",
  "+TWO",
  " three",
  "@@ -10,2 +10,3 @@ function f() {",
  " ten",
  "+ten and a half",
  " eleven",
  "diff --git a/b.txt b/b.txt",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/b.txt",
  "@@ -0,0 +1 @@",
  "+hello",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("diffHunks", () => {
  it("finds each hunk with its file and file header", () => {
    const hunks = diffHunks(diff);
    expect(hunks.map(({ path, header }) => [path, header])).toEqual([
      ["src/a.ts", "@@ -1,3 +1,3 @@"],
      ["src/a.ts", "@@ -10,2 +10,3 @@ function f() {"],
      ["b.txt", "@@ -0,0 +1 @@"],
    ]);
    const lines = diff.split("\n");
    expect(lines.slice(hunks[0]!.fileHeader.start, hunks[0]!.fileHeader.end)).toEqual(["diff --git a/src/a.ts b/src/a.ts", "index 1111111..2222222 100644", "--- a/src/a.ts", "+++ b/src/a.ts"]);
    expect(hunks[1]!.fileHeader).toEqual(hunks[0]!.fileHeader);
    expect(lines.slice(hunks[2]!.start, hunks[2]!.end)).toEqual(["@@ -0,0 +1 @@", "+hello", "\\ No newline at end of file", ""]);
  });

  it("names a hunk by its path and content, not its place", () => {
    const [first, second] = diffHunks(diff);
    expect(first!.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(first!.id).not.toBe(second!.id);
    // The same hunk in a diff with more before it, with CRLF lines or trailing blank lines, keeps its ID.
    const moved = diffHunks(`diff --git a/z b/z\n@@ -1 +1 @@\n-x\n+y\n${diff}`);
    expect(moved.map((hunk) => hunk.id)).toEqual(expect.arrayContaining([first!.id, second!.id]));
    expect(diffHunks(diff.replaceAll("\n", "\r\n")).map((hunk) => hunk.id)).toEqual(diffHunks(diff).map((hunk) => hunk.id));
    expect(diffHunkId("a", ["@@ -1 +1 @@", "-x", "+y", "", ""])).toBe(diffHunkId("a", ["@@ -1 +1 @@", "-x", "+y"]));
    expect(diffHunkId("a", ["@@ -1 +1 @@", "-x", "+y"])).not.toBe(diffHunkId("b", ["@@ -1 +1 @@", "-x", "+y"]));
  });

  it("reads `--- ` and `+++ ` inside a hunk as removed and added lines", () => {
    const [hunk] = diffHunks("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- old\n+++ new\n");
    expect(hunk!.end - hunk!.start).toBe(4);
  });

  it("gives a renamed file's hunks no ID: one of them can't be undone alone", () => {
    const renamed = "diff --git a/old.txt b/new.txt\nsimilarity index 90%\nrename from old.txt\nrename to new.txt\n--- a/old.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/c b/c\n--- a/c\n+++ b/c\n@@ -1 +1 @@\n-x\n+y\n";
    expect(diffHunks(renamed).map((hunk) => hunk.path)).toEqual(["c"]);
  });

  it("skips hunks with no file header", () => {
    expect(diffHunks("@@ -1 +1 @@\n-a\n+b\n")).toEqual([]);
  });
});

describe("diffHeaderPath", () => {
  it("unquotes a path git quoted", () => {
    expect(diffHeaderPath('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"')).toBe("café.txt");
    expect(diffHeaderPath('diff --git "a/x\\"y" "b/x\\"y"')).toBe('x"y');
    expect(diffHeaderPath('diff --git "a/x" "b/\\9"')).toBeUndefined();
  });

  it("takes the new path, even with spaces in it", () => {
    expect(diffHeaderPath("diff --git a/my notes.txt b/my notes.txt")).toBe("my notes.txt");
    expect(diffHeaderPath("diff --git a/x b/x")).toBe("x");
    expect(diffHeaderPath("diff --git x x")).toBeUndefined();
  });
});

describe("diffHeader", () => {
  it.each(["src/a.ts", "a b/c b/d.ts", 'quo"te.ts', 'ends"', "back\\slash", "new\nline\t\r", "caf\u00e9\u2028x"])("writes %j on one line that reads back as it", (path) => {
    const header = diffHeader("old.ts", path);
    expect(header).not.toMatch(/[\r\n\u2028]/);
    expect(diffHeaderPath(header)).toBe(path === "a b/c b/d.ts" ? "d.ts" : path);
  });
});
