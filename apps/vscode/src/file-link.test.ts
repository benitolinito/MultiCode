import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseWorkspaceFileReference, rankFileMatches, resolveChangedFile, resolveWorkspaceFile, roomRelativePath, selectionLines } from "./file-link.js";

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
    expect(parseWorkspaceFileReference("Makefile:12")).toEqual({ file: "Makefile", line: 12 });
  });

  it("accepts absolute and file URI references", () => {
    expect(parseWorkspaceFileReference("/repo/src/view.ts:8")).toEqual({ file: "/repo/src/view.ts", line: 8 });
    expect(parseWorkspaceFileReference("file:///repo/My%20File.ts#L5")).toEqual({ file: "/repo/My File.ts", line: 5 });
    expect(parseWorkspaceFileReference("C:/repo/src/view.ts#L3")).toEqual({ file: "C:/repo/src/view.ts", line: 3 });
    expect(parseWorkspaceFileReference("C:%5Crepo%5Cview.ts:7")).toEqual({ file: "C:\\repo\\view.ts", line: 7 });
  });

  it("rejects external, fragment-only, remote, and malformed references", () => {
    expect(parseWorkspaceFileReference("https://example.com/file.ts")).toBeUndefined();
    expect(parseWorkspaceFileReference("javascript:alert(1)")).toBeUndefined();
    expect(parseWorkspaceFileReference("javascript:1?alert(1):0")).toBeUndefined();
    expect(parseWorkspaceFileReference("vscode:1#x")).toBeUndefined();
    expect(parseWorkspaceFileReference("command:12")).toBeUndefined();
    expect(parseWorkspaceFileReference("VSCode-Insiders:3")).toBeUndefined();
    expect(parseWorkspaceFileReference("#section")).toBeUndefined();
    expect(parseWorkspaceFileReference("file://server/share/file.ts")).toBeUndefined();
    expect(parseWorkspaceFileReference("bad%2")).toBeUndefined();
  });

  it("rejects network paths, which Windows would resolve over SMB", () => {
    for (const href of ["//attacker.example/share/a.ts", "\\\\attacker\\share\\b.ts", "%5C%5Cattacker%5Cshare%5Cb.ts", "/\\attacker/share/c.ts:3", "%2F%2Fattacker/share/d.ts", "file:////attacker/share/e.ts", "file:///%5C%5Cattacker%5Cshare%5Cf.ts"]) {
      expect(parseWorkspaceFileReference(href), href).toBeUndefined();
    }
  });
});

describe("resolveWorkspaceFile", () => {
  const identity = (target: string) => target;

  it("resolves files inside the workspace, as written or through its real path", () => {
    expect(resolveWorkspaceFile("C:\\repo", "src/a.ts", identity, path.win32)).toBe("C:\\repo\\src\\a.ts");
    const realpath = (target: string) => target.replace(/^\/var\//, "/private/var/");
    expect(resolveWorkspaceFile("/var/repo", "/private/var/repo/a.ts", realpath, path.posix)).toBe("/private/var/repo/a.ts");
  });

  it("never touches a target outside the workspace as written", () => {
    const realpath = vi.fn(identity);
    for (const file of ["//attacker.example/share/a.ts", "..\\..\\other\\a.ts", "D:\\other\\a.ts", "C:\\repo"]) {
      expect(resolveWorkspaceFile("C:\\repo", file, realpath, path.win32), file).toBeUndefined();
    }
    expect(realpath.mock.calls.map(([target]) => target)).toEqual(["C:\\repo", "C:\\repo", "C:\\repo", "C:\\repo"]);
  });

  it("refuses a link whose real path leaves the workspace", () => {
    const realpath = (target: string) => target === "/repo/escape.ts" ? "/etc/passwd" : target;
    expect(resolveWorkspaceFile("/repo", "escape.ts", realpath, path.posix)).toBeUndefined();
  });
});

describe("resolveChangedFile", () => {
  const identity = (target: string) => target;
  const always = () => true;

  it("opens a changed file inside the workspace at the path the room names, not its real path", () => {
    const realpath = (target: string) => target.replace(/^\/var\//, "/private/var/");
    expect(resolveChangedFile("/var/repo", "src/a.ts", realpath, always, path.posix)).toBe("/var/repo/src/a.ts");
  });

  it("refuses a link that leaves the workspace and a path outside it, but opens a deleted file", () => {
    const realpath = (target: string) => target === "/repo/escape.ts" ? "/etc/passwd" : target;
    expect(resolveChangedFile("/repo", "escape.ts", realpath, always, path.posix)).toBeUndefined();
    expect(resolveChangedFile("/repo", "../other/a.ts", identity, always, path.posix)).toBeUndefined();
    expect(resolveChangedFile("/repo", "/repo", identity, always, path.posix)).toBeUndefined();
    const realpathNeverCalled = vi.fn(identity);
    expect(resolveChangedFile("/repo", "gone.ts", realpathNeverCalled, () => false, path.posix)).toBe("/repo/gone.ts");
    expect(realpathNeverCalled).not.toHaveBeenCalled();
  });
});

describe("roomRelativePath", () => {
  it("gives the path inside the room with forward slashes", () => {
    expect(roomRelativePath("/repo", "/repo/src/a.ts", path.posix)).toBe("src/a.ts");
    expect(roomRelativePath("/repo", "src/a.ts", path.posix)).toBe("src/a.ts");
    expect(roomRelativePath("C:\\repo", "C:\\repo\\src\\a.ts", path.win32)).toBe("src/a.ts");
  });

  it("accepts names that only start with two dots, and refuses the root and anything outside it", () => {
    expect(roomRelativePath("/repo", "/repo/..env", path.posix)).toBe("..env");
    expect(roomRelativePath("/repo", "/repo/...md", path.posix)).toBe("...md");
    for (const target of ["/repo", "/", "/other/a.ts", "../a.ts", "src/../../a.ts", "/repo-two/a.ts"]) expect(roomRelativePath("/repo", target, path.posix), target).toBeUndefined();
    expect(roomRelativePath("C:\\repo", "D:\\repo\\a.ts", path.win32)).toBeUndefined();
  });
});

describe("rankFileMatches", () => {
  const files = ["README.md", "src/app.ts", "src/app.test.ts", "src/lib/apple.ts", "docs/apps/guide.md", "src/x/y/z.ts"];

  it("ranks an exact name, then a name prefix, a name match, a path match and an in-order match", () => {
    expect(rankFileMatches(files, "app.ts")).toEqual(["src/app.ts", "src/app.test.ts", "src/lib/apple.ts"]);
    expect(rankFileMatches(files, "app")).toEqual(["src/app.ts", "src/app.test.ts", "src/lib/apple.ts", "docs/apps/guide.md"]);
    expect(rankFileMatches(files, "APPLE")).toEqual(["src/lib/apple.ts"]);
    expect(rankFileMatches(files, "srcyz")).toEqual(["src/x/y/z.ts"]);
    expect(rankFileMatches(files, "nothing")).toEqual([]);
  });

  it("offers the shallowest files first with no query, at most twelve", () => {
    expect(rankFileMatches(files, " ")[0]).toBe("README.md");
    expect(rankFileMatches(Array.from({ length: 30 }, (_, index) => `f${index}.ts`), "")).toHaveLength(12);
  });
});
