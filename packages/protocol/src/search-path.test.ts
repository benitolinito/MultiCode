import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { foldersLeftOut, leaveWorkspaceOutOfPath, programLeftOut } from "./search-path.js";

const windows = process.platform === "win32";
let base: string;

beforeEach(() => { base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "multicode-search-path-"))); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const folder = (...names: string[]) => { const made = path.join(base, ...names); mkdirSync(made, { recursive: true }); return made; };
/** A folder with a repository in it, as `git init` leaves one. */
const repository = (...names: string[]) => { writeFileSync(path.join(folder(...names, ".git"), "HEAD"), "ref: refs/heads/main\n"); return path.join(base, ...names); };
const pathOf = (...folders: string[]): NodeJS.ProcessEnv => ({ PATH: folders.join(path.delimiter) });

/** The PATH folders left of `folders` for a room in `directory`. */
function kept(directory: string, folders: string[], home = folder("home")): string[] {
  const environment = pathOf(...folders);
  leaveWorkspaceOutOfPath(directory, environment, home);
  return environment.PATH!.split(path.delimiter);
}

describe("leaveWorkspaceOutOfPath", () => {
  it("takes out every folder of the checkout, whether it exists yet or not, and keeps the rest in order", () => {
    const repo = repository("home", "work", "repo");
    const package_ = folder("home", "work", "repo", "packages", "app");
    const [system, own] = [folder("usr", "bin"), folder("home", ".local", "bin")];
    const outer = path.join(base, "home", "node_modules", ".bin");
    expect(kept(package_, [path.join(package_, "node_modules", ".bin"), path.join(repo, "node_modules", ".bin"), outer, path.join(repo, ".venv", "bin"), system, repo, own])).toEqual([outer, system, own]);
    // Another folder whose name only begins the same.
    expect(kept(repo, [`${repo}-tools`, system])).toEqual([`${repo}-tools`, system]);
  });

  it("takes out relative and empty entries wherever the process runs", () => {
    const system = folder("usr", "bin");
    expect(kept(folder("elsewhere"), [".", "node_modules/.bin", "", "bin", system])).toEqual([system]);
  });

  it("never leaves PATH empty, which would mean the current folder", () => {
    const repo = repository("repo");
    expect(kept(repo, [path.join(repo, "bin"), "."])).toEqual([windows ? "" : "/usr/bin", ...(windows ? [] : ["/bin"])]);
    const none: NodeJS.ProcessEnv = {};
    expect(leaveWorkspaceOutOfPath(repo, none, base)).toEqual([]);
    expect(none).toEqual({});
  });

  it("follows links to and from the checkout", () => {
    const repo = repository("repo");
    const system = folder("usr", "bin");
    const [into, away, whole] = [path.join(base, "into"), path.join(repo, "away"), path.join(base, "whole")];
    symlinkSync(folder("repo", "tools"), into, "junction");
    symlinkSync(folder("outside"), away, "junction");
    symlinkSync(repo, whole, "junction");
    expect(kept(repo, [into, away, path.join(whole, "bin"), system])).toEqual([system]);
    expect(kept(whole, [path.join(whole, "bin"), path.join(repo, "bin"), system])).toEqual([system]);
  });

  it("keeps the person's own programs where the home folder is a repository, and takes out only its node_modules/.bin", () => {
    const home = repository("person");
    const own = [folder("person", ".local", "bin"), folder("person", ".nvm", "versions", "node", "v24.0.0", "bin"), folder("person", ".bun", "bin")];
    expect(kept(home, [path.join(home, "node_modules", ".bin"), ...own], home)).toEqual(own);
    expect(kept(folder("person", "notes"), [path.join(home, "Node_Modules", ".BIN"), ...own], home)).toEqual(own);
    // A project of its own in that home folder is the usual case again.
    const project = repository("person", "project");
    expect(kept(project, [path.join(project, "bin"), path.join(home, "node_modules", ".bin"), ...own], home)).toEqual([path.join(home, "node_modules", ".bin"), ...own]);
  });

  it("knows a linked worktree or submodule by its .git file, and is not stopped by a folder that only has the name", () => {
    const linked = folder("linked");
    writeFileSync(path.join(linked, ".git"), "gitdir: ../repo/.git/worktrees/linked\n");
    expect(kept(linked, [path.join(linked, "bin"), base])).toEqual([base]);
    const repo = repository("repo");
    folder("repo", "sub", ".git");
    expect(kept(path.join(repo, "sub"), [path.join(repo, "bin"), base])).toEqual([base]);
  });

  it.runIf(windows)("reads PATH under any case, and quoted folders, as Windows does", () => {
    const repo = repository("repo");
    const environment: NodeJS.ProcessEnv = { Path: `"${path.join(repo, "bin")}";${path.join(repo.toUpperCase(), "TOOLS")};C:\\Windows` };
    leaveWorkspaceOutOfPath(repo, environment, folder("home"));
    expect(environment.Path).toBe("C:\\Windows");
  });
});

describe("programLeftOut", () => {
  it("finds the program that only the checkout has, also in a process started with the cleaned PATH", () => {
    const repo = repository("repo");
    const bin = folder("repo", "node_modules", ".bin");
    const file = path.join(bin, windows ? "codex.cmd" : "codex");
    writeFileSync(file, "");
    const environment = pathOf(bin);
    expect(leaveWorkspaceOutOfPath(repo, environment, folder("home"))).toEqual([bin]);
    const inherited = { ...environment };
    expect(leaveWorkspaceOutOfPath(repo, inherited, folder("home"))).toEqual([]);
    expect(foldersLeftOut(inherited)).toEqual([bin]);
    expect(programLeftOut("codex", inherited)).toBe(file);
    expect(programLeftOut("claude", inherited)).toBeUndefined();
    expect(programLeftOut(path.join(bin, "codex"), inherited)).toBeUndefined();
  });
});
