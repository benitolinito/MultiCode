import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { committedFileCheck, repositoryConfigFiles, repositoryControlFiles, repositoryGitDirectories } from "./index.js";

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

  it("reports what the host's global config names in the workspace", async () => {
    const root = await repository();
    const configuration = path.join(root, "dotfiles", "gitconfig");
    await mkdir(path.dirname(configuration));
    await writeFile(configuration, "[core]\n\thooksPath = .githooks\n[include]\n\tpath = more.gitconfig\n");
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = configuration;
    try {
      expect(await repositoryControlFiles(root)).toEqual([".githooks", "dotfiles/gitconfig", "dotfiles/more.gitconfig"]);
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    }
  });

  it("leaves out paths outside the workspace", async () => {
    const root = await repository();
    await git(root, "config", "include.path", "../../outside.gitconfig");
    await git(root, "config", "core.hooksPath", "/usr/local/hooks");
    expect(await repositoryControlFiles(root)).toEqual([]);
  });
});

describe("repositoryConfigFiles", () => {
  it("reports each config file git reads, in .git and out of it, and no hooks path", async () => {
    const root = await repository();
    await writeFile(path.join(root, ".git", "private.inc"), "[user]\n\tname = Someone\n");
    await git(root, "config", "include.path", "private.inc");
    await git(root, "config", "--add", "include.path", "../missing.gitconfig");
    await git(root, "config", "core.hooksPath", ".githooks");
    const files = (await repositoryConfigFiles(root)).filter((file) => file.startsWith(root));
    expect(files).toEqual([path.join(root, ".git", "config"), path.join(root, ".git", "private.inc"), path.join(root, "missing.gitconfig")]);
  });
});

describe("committedFileCheck", () => {
  it("takes only a file as the commit it started at has it, from a subfolder too", async () => {
    const root = await repository();
    await mkdir(path.join(root, "pkg"));
    for (const file of [".npmrc", "pkg/.npmrc"]) await writeFile(path.join(root, file), "registry=https://example.invalid\nx=1\n");
    await git(root, "add", ".");
    await git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a");
    const committed = await committedFileCheck(root);
    const nested = await committedFileCheck(path.join(root, "pkg"));
    expect([await committed(".npmrc"), await committed("pkg/.npmrc"), await nested(".npmrc")]).toEqual([true, true, true]);
    // As a checkout with Windows line endings has it.
    await writeFile(path.join(root, ".npmrc"), "registry=https://example.invalid\r\nx=1\r\n");
    expect(await committed(".npmrc")).toBe(true);
    await writeFile(path.join(root, ".npmrc"), "registry=https://example.invalid\n//example.invalid/:_authToken=t\n");
    expect(await committed(".npmrc")).toBe(false);
    // Committing it later doesn't make it something the room already has.
    await git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "b");
    expect(await committed(".npmrc")).toBe(false);
    for (const file of ["missing", "pkg", "../outside"]) expect(await committed(file), file).toBe(false);
  });

  it("has none to give before the first commit", async () => {
    await expect(committedFileCheck(await repository())).rejects.toThrow();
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
