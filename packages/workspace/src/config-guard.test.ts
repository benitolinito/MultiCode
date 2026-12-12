import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorkspaceTree, createWorkspaceCheckpoint, GitConfigChangedError, registerConfigGuard, RepositoryConfigGuard } from "./index.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function repository(): Promise<{ root: string; baseCommit: string; marker: string; script: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-config-guard-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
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
    const { root, baseCommit, marker, script } = await repository();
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
    await writeFile(shared, `[diff "x"]\n\ttextconv = ${script}\n`);
    expect(await guard.check()).toEqual({ ok: false, changed: ["diff.x.textconv"] });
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
