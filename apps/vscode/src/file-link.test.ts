import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileReferenceHref, filesNamed, followLinksInside, parseWorkspaceFileReference, rankFileMatches, resolveChangedFile, resolveWorkspaceFile, roomRelativePath, selectionLines, textFileReferences } from "./file-link.js";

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

describe("fileReferenceHref", () => {
  it.each([
    ["src/app.ts", "src/app.ts"], ["session.ts", "session.ts"], ["package.json", "package.json"], ["src/app.ts:42", "src/app.ts#L42"], ["src/app.ts:42:5", "src/app.ts#L42C5"],
    ["src/app.ts:10-20", "src/app.ts#L10-20"], ["src\\app.ts:3", "src/app.ts#L3"], ["C:\\repo\\src\\app.ts:3", "C:/repo/src/app.ts#L3"], ["/repo/a.py", "/repo/a.py"],
    ["../notes.md", "../notes.md"], ["app/[id]/page.tsx", "app/%5Bid%5D/page.tsx"], ["node.js:4", "node.js#L4"],
  ])("links %s", (code, href) => {
    expect(fileReferenceHref(code)).toBe(href);
    // What the extension opens is the file that was written.
    expect(parseWorkspaceFileReference(href)?.file).toBe(code.replaceAll("\\", "/").replace(/:\d.*$/, ""));
  });

  it.each(["npm test", "console.log", "process.env", "Array.from", "maxAge", "node.js", "Next.js", "example.com:8080", "127.0.0.1:3000", "v1.2.3", "*.ts", ".ts", "src/", "https://x.dev/a.ts", "//host/share/a.ts", "\\\\host\\share\\a.ts", "command:a.ts"])("leaves %s alone", (code) => {
    expect(fileReferenceHref(code)).toBeUndefined();
  });

  it("stays quick on a long run of path characters", () => {
    const started = performance.now();
    textFileReferences("a/".repeat(50_000)); textFileReferences("a".repeat(100_000)); textFileReferences("a.".repeat(50_000) + ":");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("filesNamed", () => {
  it("finds the files a name without its folder can mean", () => {
    const files = ["src/auth/session.ts", "test/session.ts", "src/auth/user-session.ts", "session.tsx"];
    expect(filesNamed(files, "session.ts")).toEqual(["test/session.ts", "src/auth/session.ts"]);
    expect(filesNamed(files, "./auth/session.ts")).toEqual(["src/auth/session.ts"]);
    expect(filesNamed(files, "missing.ts")).toEqual([]);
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

/** No links, or those given by where they are. */
const links = (all: Record<string, string> = {}) => (target: string): string | undefined => all[target];

describe("followLinksInside", () => {
  const identity = (target: string) => target;
  const windows = (file: string, all: Record<string, string>) => followLinksInside("C:\\repo", path.win32.resolve("C:\\repo", file), identity, links(all), path.win32);
  const posix = (file: string, all: Record<string, string>) => followLinksInside("/repo", path.posix.resolve("/repo", file), identity, links(all), path.posix);

  it("follows links that stay inside, through folders and other links", () => {
    expect(posix("a/b.ts", {})).toBe("/repo/a/b.ts");
    expect(posix("cfg/x.json", { "/repo/cfg": "pkg/cfg", "/repo/pkg/cfg": "../real" })).toBe("/repo/real/x.json");
    expect(posix("cfg/x.json", { "/repo/cfg": "/repo/real" })).toBe("/repo/real/x.json");
    expect(windows("cfg/x.json", { "C:\\repo\\cfg": "c:\\repo\\real" })?.toLowerCase()).toBe("c:\\repo\\real\\x.json");
  });

  it("follows a link that goes into a folder and back out", () => {
    expect(posix("cfg/x.json", { "/repo/cfg": "sub/../real" })).toBe("/repo/real/x.json");
    expect(posix("cfg/x.json", { "/repo/cfg": "/repo/sub/../real" })).toBe("/repo/real/x.json");
    expect(windows("cfg/x.json", { "C:\\repo\\cfg": "sub\\..\\real" })).toBe("C:\\repo\\real\\x.json");
    // Back out of a folder that is a link itself: from where that one leads, except on Windows, which is left alone.
    expect(posix("cfg", { "/repo/cfg": "sub/../real", "/repo/sub": "deep/er" })).toBe("/repo/deep/real");
    expect(posix("cfg", { "/repo/cfg": "/repo/sub/../real", "/repo/sub": "deep/er" })).toBe("/repo/deep/real");
    expect(windows("cfg", { "C:\\repo\\cfg": "sub\\..\\real", "C:\\repo\\sub": "deep\\er" })).toBeUndefined();
  });

  it("refuses a link that leaves the root, and a loop", () => {
    for (const share of ["\\\\share.example\\x", "//share.example/x", "\\??\\UNC\\share.example\\x", "D:\\x", "..\\..\\x"]) expect(windows("cfg/x.json", { "C:\\repo\\cfg": share }), share).toBeUndefined();
    expect(posix("cfg", { "/repo/cfg": "../repo-two" })).toBeUndefined();
    expect(posix("cfg", { "/repo/cfg": "cfg" })).toBeUndefined();
    for (const outside of ["sub/../../x", "/repo/sub/../../x", "/other/../repo/real", "/repo/../repo/real"]) expect(posix("cfg", { "/repo/cfg": outside }), outside).toBeUndefined();
    for (const outside of ["sub\\..\\..\\x", "\\\\share.example\\x\\..\\y"]) expect(windows("cfg", { "C:\\repo\\cfg": outside }), outside).toBeUndefined();
    expect(posix("cfg", { "/repo/cfg": "sub/../real", "/repo/sub": "/other/deep" })).toBeUndefined();
  });

  it("looks at nothing past a link that leaves the root", () => {
    const linkTarget = vi.fn(links({ "C:\\repo\\a": "b", "C:\\repo\\b": "\\\\share.example\\x" }));
    followLinksInside("C:\\repo", "C:\\repo\\a\\c.ts", identity, linkTarget, path.win32);
    expect(linkTarget.mock.calls.flat()).toEqual(["C:\\repo\\a", "C:\\repo\\b"]);
  });
});

describe("resolveWorkspaceFile", () => {
  const identity = (target: string) => target;

  it("resolves files inside the workspace, as written or through its real path", () => {
    expect(resolveWorkspaceFile("C:\\repo", "src/a.ts", identity, links(), path.win32)).toBe("C:\\repo\\src\\a.ts");
    const realpath = (target: string) => target.replace(/^\/var\//, "/private/var/");
    expect(resolveWorkspaceFile("/var/repo", "/private/var/repo/a.ts", realpath, links(), path.posix)).toBe("/private/var/repo/a.ts");
  });

  it("never touches a target outside the workspace as written", () => {
    const realpath = vi.fn(identity);
    for (const file of ["//attacker.example/share/a.ts", "..\\..\\other\\a.ts", "D:\\other\\a.ts", "C:\\repo"]) {
      expect(resolveWorkspaceFile("C:\\repo", file, realpath, links(), path.win32), file).toBeUndefined();
    }
    expect(new Set(realpath.mock.calls.flat())).toEqual(new Set(["C:\\repo"]));
  });

  it("refuses a link whose real path leaves the workspace", () => {
    const realpath = (target: string) => target === "/repo/escape.ts" ? "/etc/passwd" : target;
    expect(resolveWorkspaceFile("/repo", "escape.ts", realpath, links(), path.posix)).toBeUndefined();
  });

  it("never resolves a link to a network share, for a file link or a changed file", () => {
    const realpath = vi.fn(identity), exists = vi.fn(() => true), shared = links({ "C:\\repo\\docs": "\\\\share.example\\x" });
    expect(resolveWorkspaceFile("C:\\repo", "docs/a.md", realpath, shared, path.win32)).toBeUndefined();
    expect(resolveChangedFile("C:\\repo", "docs/a.md", realpath, shared, exists, path.win32)).toBeUndefined();
    expect(realpath.mock.calls.flat().filter((target) => target !== "C:\\repo")).toEqual([]);
    expect(exists).not.toHaveBeenCalled();
  });
});

describe("resolveChangedFile", () => {
  const identity = (target: string) => target;
  const always = () => true;

  it("opens a changed file inside the workspace at the path the room names, not its real path", () => {
    const realpath = (target: string) => target.replace(/^\/var\//, "/private/var/");
    expect(resolveChangedFile("/var/repo", "src/a.ts", realpath, links(), always, path.posix)).toBe("/var/repo/src/a.ts");
  });

  it("refuses a link that leaves the workspace and a path outside it, but opens a deleted file", () => {
    const realpath = (target: string) => target === "/repo/escape.ts" ? "/etc/passwd" : target;
    expect(resolveChangedFile("/repo", "escape.ts", realpath, links(), always, path.posix)).toBeUndefined();
    expect(resolveChangedFile("/repo", "../other/a.ts", identity, links(), always, path.posix)).toBeUndefined();
    expect(resolveChangedFile("/repo", "/repo", identity, links(), always, path.posix)).toBeUndefined();
    const realpathNeverCalled = vi.fn(identity);
    expect(resolveChangedFile("/repo", "gone.ts", realpathNeverCalled, links(), () => false, path.posix)).toBe("/repo/gone.ts");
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
