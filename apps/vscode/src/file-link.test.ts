import { describe, expect, it } from "vitest";
import { parseWorkspaceFileReference, selectionLines } from "./file-link.js";

describe("selectionLines", () => {
  const at = (startLine: number, endLine: number, endCharacter: number, isEmpty = false) => ({ isEmpty, start: { line: startLine }, end: { line: endLine, character: endCharacter } });
  it("names the selected lines the way Claude Code mentions do", () => {
    expect(selectionLines(at(9, 19, 4))).toBe("L10-20");
    expect(selectionLines(at(4, 4, 7))).toBe("L5");
    // Whole lines selected by dragging to the start of the next line.
    expect(selectionLines(at(9, 12, 0))).toBe("L10-12");
    expect(selectionLines(at(3, 3, 0, true))).toBeUndefined();
  });
});

describe("parseWorkspaceFileReference", () => {
  it("accepts repository-relative paths and source locations", () => {
    expect(parseWorkspaceFileReference("README.md")).toEqual({ file: "README.md" });
    expect(parseWorkspaceFileReference("src/view.ts#L12C4")).toEqual({ file: "src/view.ts", line: 12, column: 4 });
    expect(parseWorkspaceFileReference("src/view.ts:18:3")).toEqual({ file: "src/view.ts", line: 18, column: 3 });
    expect(parseWorkspaceFileReference("package.json:12")).toEqual({ file: "package.json", line: 12 });
    expect(parseWorkspaceFileReference("README.md:5:2")).toEqual({ file: "README.md", line: 5, column: 2 });
  });

  it("accepts absolute and file URI references", () => {
    expect(parseWorkspaceFileReference("/repo/src/view.ts:8")).toEqual({ file: "/repo/src/view.ts", line: 8 });
    expect(parseWorkspaceFileReference("file:///repo/My%20File.ts#L5")).toEqual({ file: "/repo/My File.ts", line: 5 });
  });

  it("rejects external, fragment-only, remote, and malformed references", () => {
    expect(parseWorkspaceFileReference("https://example.com/file.ts")).toBeUndefined();
    expect(parseWorkspaceFileReference("javascript:alert(1)")).toBeUndefined();
    expect(parseWorkspaceFileReference("#section")).toBeUndefined();
    expect(parseWorkspaceFileReference("file://server/share/file.ts")).toBeUndefined();
    expect(parseWorkspaceFileReference("bad%2")).toBeUndefined();
  });
});
