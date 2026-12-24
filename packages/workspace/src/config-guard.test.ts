import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorkspaceTree, createWorkspaceCheckpoint, GitConfigChangedError, git as gitInRoom, hardenedGitArgs, hardenedGitEnv, registerConfigGuard, RepositoryConfigGuard } from "./index.js";
import { gitRaw, hardenedGitArgsFor, noHooksPath } from "./git.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function repository(): Promise<{ root: string; baseCommit: string; marker: string; script: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-config-guard-"));
  // Windows refuses to remove a directory a process still runs in; a git child of a failed test may be exiting.
  cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(directory, "work");
  const remote = path.join(directory, "remote.git");
  await run("git", ["init", "-q", "-b", "main", root]);
  await run("git", ["init", "-q", "--bare", "-b", "main", remote]);
  await git(root, "config", "user.email", "t@example.com");
  await git(root, "config", "user.name", "T");
  await writeFile(path.join(root, "a.txt"), "one\n");
  await writeFile(path.join(root, ".gitattributes"), "*.txt filter=evil\n");
  await git(root, "add", ".");
  await git(root, "commit", "-qm", "base");
  await git(root, "remote", "add", "origin", remote);
  const marker = path.join(directory, "ran");
  const script = path.join(directory, "marker.sh");
  await writeFile(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
  await chmod(script, 0o755);
  return { root, baseCommit: await git(root, "rev-parse", "HEAD"), marker, script };
}

const exists = (file: string) => access(file).then(() => true, () => false);

describe("git hardening", () => {
  it("never runs the repository's fsmonitor or hooks during a checkpoint", async () => {
    const { root, baseCommit, marker } = await repository();
    const hook = `#!/bin/sh\ntouch '${marker}'\nexit 1\n`;
    await writeFile(path.join(path.dirname(root), "fsmonitor.sh"), hook);
    await chmod(path.join(path.dirname(root), "fsmonitor.sh"), 0o755);
    await git(root, "config", "core.fsmonitor", path.join(path.dirname(root), "fsmonitor.sh"));
    await writeFile(path.join(root, ".git", "hooks", "post-index-change"), hook);
    await chmod(path.join(root, ".git", "hooks", "post-index-change"), 0o755);
    // Control: plain git does run them.
    await git(root, "status");
    expect(await exists(marker)).toBe(true);
    await rm(marker);

    await writeFile(path.join(root, "a.txt"), "two\n");
    expect(await createWorkspaceCheckpoint({ cwd: root, roomId: "hardened", sequence: 1, baseCommit })).not.toBeNull();
    expect(await exists(marker)).toBe(false);
  });
});

describe("git timeout", () => {
  it.skipIf(process.platform === "win32")("stops git and the programs it started once the timeout passes", async () => {
    const { root } = await repository();
    const pidFile = path.join(path.dirname(root), "child.pid");
    // An alias runs in a shell that git starts, as fetch starts index-pack: the shell records its pid and becomes `sleep`,
    // which lets go of git's output, so only stopping it shows whether it was stopped.
    const started = Date.now();
    await expect(gitRaw(root, ["-c", `alias.pause=!echo $$ > '${pidFile}'; exec sleep 30 > /dev/null 2>&1`, "pause"], { timeoutMs: 500 })).rejects.toThrow(/timed out: git .* within 500 ms/);
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let waited = 0; alive() && waited < 5_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive()).toBe(false);
  });
});

describe("hooks path", () => {
  it("is /dev/null on Unix and a folder in the user's profile on Windows, never one under the drive root", () => {
    expect(noHooksPath("linux", "/home/ada")).toBe("/dev/null");
    expect(noHooksPath("darwin", "/Users/ada")).toBe("/dev/null");
    expect(noHooksPath("win32", "C:\\Users\\ada")).toBe("C:\\Users\\ada\\.multicode\\no-hooks");
    expect(noHooksPath("win32", "\\\\server\\home\\ada")).toBe("\\\\server\\home\\ada\\.multicode\\no-hooks");
    // Relative or drive-relative homes would make git look in the repository or the drive root.
    for (const home of ["", "ada", "\\Users\\ada", "C:ada"]) expect(noHooksPath("win32", home)).toBe("/dev/null");
    expect(hardenedGitArgsFor("win32", "C:\\Users\\ada")).toEqual(["-c", "core.fsmonitor=", "-c", "core.hooksPath=C:\\Users\\ada\\.multicode\\no-hooks", "-c", "submodule.recurse=false"]);
    expect(hardenedGitEnv("win32", "C:\\Users\\ada")).toMatchObject({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: "C:\\Users\\ada\\.multicode\\no-hooks", GIT_CONFIG_KEY_2: "submodule.recurse", GIT_CONFIG_VALUE_2: "false" });
    expect(hardenedGitArgs).toEqual(hardenedGitArgsFor());
  });
});

describe("RepositoryConfigGuard", () => {
  it("pauses git work while a filter is added to the local config, and resumes once it is removed", async () => {
    const { root, baseCommit, marker, script } = await repository();
    const guard = await RepositoryConfigGuard.snapshot(root);
    cleanup.push(registerConfigGuard(root, guard));
    expect(await guard.check()).toEqual({ ok: true });

    await git(root, "config", "filter.evil.clean", script);
    await writeFile(path.join(root, "a.txt"), "two\n");
    expect(await guard.check()).toEqual({ ok: false, changed: ["filter.evil.clean"] });
    await expect(createWorkspaceCheckpoint({ cwd: root, roomId: "guarded", sequence: 1, baseCommit })).rejects.toBeInstanceOf(GitConfigChangedError);
    await expect(captureWorkspaceTree(root)).rejects.toThrow(/git configuration changed during the room \(filter\.evil\.clean\)/);
    expect(await exists(marker)).toBe(false);

    await git(root, "config", "--unset", "filter.evil.clean");
    expect(await guard.check()).toEqual({ ok: true });
    expect(await createWorkspaceCheckpoint({ cwd: root, roomId: "guarded", sequence: 1, baseCommit })).not.toBeNull();
  });

  it("stops git once core.worktree points it at another folder, without a word about a submodule's own", async () => {
    const { root } = await repository();
    const elsewhere = path.join(path.dirname(root), "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "private.txt"), "not the room's\n");
    const guard = await RepositoryConfigGuard.snapshot(root);
    cleanup.push(registerConfigGuard(root, guard));
    await git(root, "config", "core.worktree", elsewhere);
    await expect(captureWorkspaceTree(root)).rejects.toBeInstanceOf(GitConfigChangedError);
    expect(await guard.check()).toEqual({ ok: false, changed: ["core.worktree"] });
    await git(root, "config", "core.worktree", root);
    expect((await RepositoryConfigGuard.snapshot(root)).riskyKeys()).toEqual(["remote.origin.url"]);
  });

  it("is not tripped by git push -u recording the upstream branch", async () => {
    const { root } = await repository();
    const guard = await RepositoryConfigGuard.snapshot(root);
    await git(root, "push", "-q", "-u", "origin", "main");
    expect(await git(root, "config", "branch.main.remote")).toBe("origin");
    expect(await guard.check()).toEqual({ ok: true });
  });

  it("notices an edit to a file the local config includes", async () => {
    const { root, script } = await repository();
    const shared = path.join(path.dirname(root), "shared.gitconfig");
    await writeFile(shared, "");
    await git(root, "config", "include.path", "../../shared.gitconfig");
    const guard = await RepositoryConfigGuard.snapshot(root);
    expect(guard.riskyKeys()).toEqual(["include.path", "remote.origin.url"]);
    expect(await guard.check()).toEqual({ ok: true });
    // Quoted, with backslashes escaped: a Windows path's `\U` is otherwise an invalid escape in a git config file.
    await writeFile(shared, `[diff "x"]\n\ttextconv = "${script.replaceAll("\\", "\\\\")}"\n`);
    expect(await guard.check()).toEqual({ ok: false, changed: ["diff.x.textconv"] });
  });

  it("guards the repository however its path is spelled", async () => {
    const { root, script } = await repository();
    // A junction on Windows (no privilege needed), a symlink elsewhere; either way a second spelling of the same directory, like an 8.3
    // short name is on Windows. The guard is registered under one spelling and git runs under the other.
    const alias = path.join(path.dirname(root), "alias");
    await symlink(root, alias, "junction");
    const guard = await RepositoryConfigGuard.snapshot(root);
    const unregisterRoot = registerConfigGuard(root, guard);
    cleanup.push(unregisterRoot);
    await git(root, "config", "filter.evil.clean", script);
    // A single git call at the alias: nothing else (such as a later call at git's own toplevel) would trip the guard.
    await expect(gitInRoom(alias, ["status"])).rejects.toBeInstanceOf(GitConfigChangedError);
    await git(root, "config", "--unset", "filter.evil.clean");
    // Only the guard registered under the alias is left, so the call below trips it and nothing else.
    unregisterRoot();

    const viaAlias = await RepositoryConfigGuard.snapshot(alias);
    cleanup.push(registerConfigGuard(alias, viaAlias));
    await git(root, "config", "filter.evil.clean", script);
    await expect(gitInRoom(await realpath(root), ["status"])).rejects.toBeInstanceOf(GitConfigChangedError);
  });

  it("leaves other repositories alone", async () => {
    const guarded = await repository();
    const other = await repository();
    const guard = await RepositoryConfigGuard.snapshot(guarded.root);
    cleanup.push(registerConfigGuard(guarded.root, guard));
    await git(guarded.root, "config", "filter.evil.clean", guarded.script);
    await expect(captureWorkspaceTree(guarded.root)).rejects.toBeInstanceOf(GitConfigChangedError);
    await expect(captureWorkspaceTree(other.root)).resolves.toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("git call sites", () => {
  it("run git only through packages/workspace/src/git.ts", async () => {
    const packages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const offenders: string[] = [];
    // e2e, test support and fixture generators drive real repositories as test harnesses, not as MultiCode.
    for (const name of (await readdir(packages)).filter((entry) => entry !== "e2e")) {
      const source = path.join(packages, name, "src");
      const files = await readdir(source, { recursive: true }).catch(() => [] as string[]);
      for (const file of files.filter((entry) => /\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) && !/testing|test-support|fixtures/.test(entry))) {
        const relative = path.join(name, "src", file);
        if (relative === path.join("workspace", "src", "git.ts")) continue;
        const text = await readFile(path.join(source, file), "utf8");
        if (/execFile(Async|Sync)?\(\s*["'`]git["'`]/.test(text) || /spawn(Sync)?\(\s*["'`]git["'`]/.test(text)) offenders.push(relative);
      }
    }
    expect(offenders).toEqual([]);
  });
});
