import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changedFileToOpen, editorPosition, fileMention, rankWorkspaceFiles, WorkspaceFileIndex, workspaceFileList } from "./workspace-files.js";

describe("rankWorkspaceFiles", () => {
  const files = ["README.md", "docs/guide/readme-extra.md", "src/app.ts", "src/application.ts", "src/view/app-shell.ts", "test/apps/fixture.json", "src/a/p/p.ts"];

  it("puts exact names first, then name prefixes, names, paths and characters in order", () => {
    expect(rankWorkspaceFiles(files, "app.ts")).toEqual(["src/app.ts", "src/a/p/p.ts", "src/application.ts", "src/view/app-shell.ts"]);
    expect(rankWorkspaceFiles(files, "app")).toEqual(["src/app.ts", "src/application.ts", "src/view/app-shell.ts", "test/apps/fixture.json", "src/a/p/p.ts"]);
    expect(rankWorkspaceFiles(files, "  README ")).toEqual(["README.md", "docs/guide/readme-extra.md"]);
    expect(rankWorkspaceFiles(files, "zzz")).toEqual([]);
  });

  it("lists shallow files first when nothing is typed, and keeps to the limit", () => {
    expect(rankWorkspaceFiles(files, "")[0]).toBe("README.md");
    expect(rankWorkspaceFiles(files, "", 2)).toEqual(["README.md", "src/app.ts"]);
    expect(rankWorkspaceFiles(Array.from({ length: 30 }, (_, index) => `f${index}.ts`), "f")).toHaveLength(12);
  });
});

describe("workspaceFileList", () => {
  it("names files relative to the workspace, sorted, without any outside it", () => {
    expect(workspaceFileList("/repo", ["/repo/src/b.ts", "/repo/a.ts", "/other/c.ts", "/repo"], path.posix)).toEqual(["a.ts", "src/b.ts"]);
    expect(workspaceFileList("C:\\repo", ["C:\\repo\\src\\b.ts", "D:\\repo\\a.ts"], path.win32)).toEqual(["src/b.ts"]);
  });
});

describe("WorkspaceFileIndex", () => {
  it("lists the workspace once per root until the listing is 30 seconds old", async () => {
    let now = 1_000;
    const list = vi.fn(async (root: string) => [`${root}/src/app.ts`, `${root}/README.md`]);
    const index = new WorkspaceFileIndex(list, () => now);
    expect(await index.search("/repo", "app")).toEqual(["src/app.ts"]);
    expect(await index.search("/repo", "read")).toEqual(["README.md"]);
    expect(list).toHaveBeenCalledTimes(1);
    now += 30_001;
    await index.search("/repo", "");
    expect(list).toHaveBeenCalledTimes(2);
    await index.search("/other", "");
    expect(list).toHaveBeenLastCalledWith("/other");
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe("fileMention", () => {
  it("mentions a workspace file with its selected lines, and nothing outside the workspace", () => {
    expect(fileMention("/repo", "/repo/src/app.ts", undefined, path.posix)).toBe("src/app.ts");
    expect(fileMention("/repo", "/repo/src/app.ts", "L10-20", path.posix)).toBe("src/app.ts#L10-20");
    expect(fileMention("C:\\repo", "C:\\repo\\src\\app.ts", "L3", path.win32)).toBe("src/app.ts#L3");
    expect(fileMention("/repo", "/elsewhere/app.ts", "L1", path.posix)).toBeUndefined();
    expect(fileMention("/repo", "/repo", undefined, path.posix)).toBeUndefined();
  });
});

describe("editorPosition", () => {
  const lengths = [10, 0, 4];
  const at = (location: { line?: number; column?: number }) => editorPosition(location, lengths.length, (line) => lengths[line] ?? 0);
  it("converts a 1-based location and keeps it inside the document", () => {
    expect(at({})).toEqual({ line: 0, character: 0 });
    expect(at({ line: 3, column: 2 })).toEqual({ line: 2, character: 1 });
    expect(at({ line: 99, column: 99 })).toEqual({ line: 2, character: 4 });
    expect(at({ line: 2, column: 5 })).toEqual({ line: 1, character: 0 });
    expect(editorPosition({ line: 4 }, 0, () => 0)).toEqual({ line: 0, character: 0 });
  });
});

describe.skipIf(process.platform === "win32")("changedFileToOpen", () => {
  let root: string | undefined;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });

  it("opens changed and deleted files inside the workspace and refuses links that leave it", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "multicode-files-")));
    root = base;
    const workspace = path.join(base, "repo");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    writeFileSync(path.join(workspace, "src", "app.ts"), "");
    writeFileSync(path.join(base, "secret.txt"), "");
    symlinkSync(path.join(base, "secret.txt"), path.join(workspace, "escape.txt"));
    symlinkSync(path.join(workspace, "missing.ts"), path.join(workspace, "dangling.ts"));

    expect(changedFileToOpen(workspace, "src/app.ts")).toBe(path.join(workspace, "src", "app.ts"));
    expect(changedFileToOpen(workspace, "src/deleted.ts")).toBe(path.join(workspace, "src", "deleted.ts"));
    expect(changedFileToOpen(workspace, "../secret.txt")).toBeUndefined();
    expect(changedFileToOpen(workspace, "escape.txt")).toBeUndefined();
    expect(changedFileToOpen(workspace, "dangling.ts")).toBeUndefined();
  });
});
