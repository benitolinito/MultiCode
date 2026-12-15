import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { repositoryControlFiles, repositoryGitDirectories } from "./index.js";

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run("git", args, { cwd });

async function repository(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-control-files-")));
  await git(root, "init", "-q");
  return root;
}

describe("repositoryControlFiles", () => {
  it("reports include files and an in-workspace hooks path", async () => {
    const root = await repository();
    await writeFile(path.join(root, "shared.gitconfig"), "[user]\n\tname = Someone\n");
    await writeFile(path.join(root, ".gitconfig-extra"), "");
    await git(root, "config", "include.path", "../shared.gitconfig");
    await git(root, "config", "--add", "include.path", "../.gitconfig-extra");
    await git(root, "config", "core.hooksPath", ".githooks");
    await mkdir(path.join(root, "sub"));
    expect(await repositoryControlFiles(path.join(root, "sub"))).toEqual([".gitconfig-extra", ".githooks", "shared.gitconfig"]);
  });

  it("leaves out the top-level .git but keeps hooks paths spelled differently", async () => {
    const root = await repository();
    await git(root, "config", "core.hooksPath", ".git/hooks");
    expect(await repositoryControlFiles(root)).toEqual([]);
    await git(root, "config", "core.hooksPath", ".GIT/hooks");
    expect(await repositoryControlFiles(root)).toEqual([".GIT/hooks"]);
    await git(root, "config", "core.hooksPath", "vendor/.git/hooks");
    expect(await repositoryControlFiles(root)).toEqual(["vendor/.git/hooks"]);
  });

  it("leaves out paths outside the workspace", async () => {
    const root = await repository();
    await git(root, "config", "include.path", "../../outside.gitconfig");
    await git(root, "config", "core.hooksPath", "/usr/local/hooks");
    expect(await repositoryControlFiles(root)).toEqual([]);
  });
});

describe("repositoryGitDirectories", () => {
  it("returns the git directory of a plain repository", async () => {
    const root = await repository();
    expect(await repositoryGitDirectories(root)).toEqual([path.join(root, ".git")]);
  });

  it("returns a linked worktree's git directory and the common directory", async () => {
    const root = await repository();
    await writeFile(path.join(root, "a.txt"), "a\n");
    await git(root, "add", "a.txt");
    await git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a");
    const linked = path.join(path.dirname(root), `${path.basename(root)}-linked`);
    await git(root, "worktree", "add", "-q", linked);
    const directories = await repositoryGitDirectories(linked);
    expect(directories).toEqual([path.join(root, ".git", "worktrees", path.basename(linked)), path.join(root, ".git")]);
  });
});
