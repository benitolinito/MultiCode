import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorkspaceTree, GitConfigChangedError, registerConfigGuard, WorkspaceSnapshotter } from "./index.js";

const run = promisify(execFile);
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function setup(): Promise<{ root: string; indexPath: string; git: (...args: string[]) => Promise<string> }> {
  const base = await mkdtemp(path.join(tmpdir(), "multicode-snapshotter-"));
  directories.push(base);
  const root = path.join(base, "repo");
  await mkdir(root);
  const git = async (...args: string[]) => (await run("git", args, { cwd: root })).stdout.trim();
  await git("init", "-q");
  await git("config", "user.email", "t@example.com");
  await git("config", "user.name", "T");
  await writeFile(path.join(root, "a.txt"), "aaaa\n");
  await writeFile(path.join(root, "b.txt"), "bbbb\n");
  await writeFile(path.join(root, ".gitignore"), "ignored.log\n");
  await git("add", ".");
  await git("commit", "-qm", "base");
  return { root, indexPath: path.join(base, "session", "snapshot.index"), git };
}

const file = (root: string, name: string) => path.join(root, ...name.split("/"));

describe("WorkspaceSnapshotter", () => {
  it("captures the same tree as a fresh index after every kind of change", async () => {
    const { root, indexPath, git } = await setup();
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath });
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["first capture", async () => undefined],
      // Same size, same second as the capture before: git's racy-clean case.
      ["same-size edit", () => writeFile(file(root, "a.txt"), "AAAA\n")],
      ["add", () => writeFile(file(root, "c.txt"), "new\n")],
      ["delete", () => unlink(file(root, "b.txt"))],
      ["rename", () => rename(file(root, "c.txt"), file(root, "d.txt"))],
      ["chmod +x", () => chmod(file(root, "d.txt"), 0o755)],
      ["symlink", () => symlink("a.txt", file(root, "link"))],
      ["file replaced by a directory", async () => { await unlink(file(root, "d.txt")); await mkdir(file(root, "d.txt")); await writeFile(file(root, "d.txt/inner"), "x\n"); }],
      ["nested untracked directory", async () => { await mkdir(file(root, "deep/er/still"), { recursive: true }); await writeFile(file(root, "deep/er/still/f"), "f\n"); }],
      ["gitignored file", () => writeFile(file(root, "ignored.log"), "noise\n")],
      ["tracked but ignored (force-added)", async () => { await writeFile(file(root, "forced.log"), "f\n"); await appendFile(file(root, ".gitignore"), "forced.log\n"); await git("add", "-f", "forced.log"); }],
      ["commit (HEAD moves)", async () => { await git("add", "-A"); await git("commit", "-qm", "two"); }],
      ["edit of the force-added file", () => writeFile(file(root, "forced.log"), "changed\n")],
      ["reset --hard to the commit with the forced file", async () => { await writeFile(file(root, "scratch.txt"), "s\n"); await git("add", "-A"); await git("commit", "-qm", "three"); await git("reset", "-q", "--hard", "HEAD~1"); }],
      // The spec's missed case: captured once, then newly ignored while HEAD stays put.
      ["untracked file captured", () => writeFile(file(root, "later.tmp"), "t\n")],
      ["then matched by a new .gitignore line", () => appendFile(file(root, ".gitignore"), "later.tmp\n")],
      ["untracked file captured (exclude)", () => writeFile(file(root, "excluded.tmp"), "e\n")],
      ["then matched by .git/info/exclude", async () => { await mkdir(file(root, ".git/info"), { recursive: true }); await appendFile(file(root, ".git/info/exclude"), "excluded.tmp\n"); }],
      ["same-size edit again", () => writeFile(file(root, "a.txt"), "aAaA\n")],
    ];
    for (const [name, step] of steps) {
      await step();
      const [snapshot, fresh] = [await snapshotter.capture(), await captureWorkspaceTree(root)];
      expect(snapshot.tree, name).toBe(fresh);
      expect(snapshot.head, name).toBe(await git("rev-parse", "HEAD"));
    }
    const listing = await git("ls-tree", "-r", "--name-only", (await snapshotter.capture()).tree);
    expect(listing).not.toMatch(/later\.tmp|excluded\.tmp|ignored\.log/);
    expect(listing).toContain("forced.log");
  }, 60_000);

  it("runs concurrent captures one at a time", async () => {
    const { root, indexPath } = await setup();
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath });
    await writeFile(file(root, "a.txt"), "edited\n");
    const trees = await Promise.all(Array.from({ length: 20 }, () => snapshotter.capture()));
    expect(new Set(trees.map((result) => result.tree))).toEqual(new Set([await captureWorkspaceTree(root)]));
  }, 60_000);

  it("clears a stale lock when it opens", async () => {
    const { root, indexPath } = await setup();
    await mkdir(path.dirname(indexPath), { recursive: true });
    await writeFile(`${indexPath}.lock`, "");
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath });
    expect((await snapshotter.capture()).tree).toBe(await captureWorkspaceTree(root));
  });

  it("rebuilds a corrupt index", async () => {
    const { root, indexPath } = await setup();
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath });
    await snapshotter.capture();
    await writeFile(file(root, "a.txt"), "after corruption\n");
    await writeFile(indexPath, randomBytes(4_096));
    expect((await snapshotter.capture()).tree).toBe(await captureWorkspaceTree(root));
    expect((await readFile(indexPath)).subarray(0, 4).toString()).toBe("DIRC");
  });

  it("stops on the git config tripwire without rebuilding the cache", async () => {
    const { root, indexPath } = await setup();
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath });
    await snapshotter.capture();
    const cached = await readFile(indexPath);
    const unregister = registerConfigGuard(root, { check: async () => ({ ok: false, changed: ["core.fsmonitor"] }) });
    try {
      await expect(snapshotter.capture()).rejects.toBeInstanceOf(GitConfigChangedError);
    } finally {
      unregister();
    }
    expect(await readFile(indexPath)).toEqual(cached);
    expect((await snapshotter.capture()).tree).toBe(await captureWorkspaceTree(root));
  });

  it("resolves the repository root once, from a subdirectory too", async () => {
    const { root, indexPath } = await setup();
    await mkdir(file(root, "sub"));
    await writeFile(file(root, "sub/x.txt"), "x\n");
    const snapshotter = await WorkspaceSnapshotter.open({ root: file(root, "sub"), indexPath });
    expect((await snapshotter.capture()).tree).toBe(await captureWorkspaceTree(root));
  });
});

// Perf smoke, not run in CI: MULTICODE_PERF=1 npx vitest run packages/workspace/src/snapshotter.test.ts
describe.skipIf(!process.env.MULTICODE_PERF)("WorkspaceSnapshotter performance", () => {
  it("makes a repeat capture of a 20k-file repository more than 10x faster than a fresh index", async () => {
    const { root, indexPath, git } = await setup();
    for (let directory = 0; directory < 200; directory += 1) {
      await mkdir(file(root, `d${directory}`));
      await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(file(root, `d${directory}/f${index}.txt`), `${directory}/${index}\n`)));
    }
    await git("add", "-A");
    await git("commit", "-qm", "many");
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath });
    await snapshotter.capture();
    const timed = async (operation: () => Promise<unknown>) => { const start = performance.now(); await operation(); return performance.now() - start; };
    const repeat = await timed(() => snapshotter.capture());
    const fresh = await timed(() => captureWorkspaceTree(root));
    console.log(`snapshotter ${repeat.toFixed(0)} ms, fresh index ${fresh.toFixed(0)} ms`);
    expect(repeat * 10).toBeLessThan(fresh);
  }, 300_000);
});
