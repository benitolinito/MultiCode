import { execFile } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { access, chmod, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitConfigChangedError, registerConfigGuard, RepositoryConfigGuard, SharedSensitiveFiles } from "@multicode/workspace";
import { EventEmitter } from "node:events";
import { AgentPreviewWatcher, HostGitSafety, HostWorkspaceWatcher, commitsSince, readTurnStart, readWorkspaceDiff, WorkspaceWatch, type WatchFactory } from "./room-workspace.js";

const fsSpy = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: (...args: Parameters<typeof actual.open>) => { fsSpy.opened.push(String(args[0])); return actual.open(...args); } };
});

const gitSpy = vi.hoisted(() => ({ beforeDiff: undefined as (() => Promise<unknown>) | undefined }));
vi.mock("@multicode/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multicode/workspace")>();
  return { ...actual, gitRaw: async (...args: Parameters<typeof actual.gitRaw>) => {
    if (args[1].includes("--unified=3")) await gitSpy.beforeDiff?.();
    return actual.gitRaw(...args);
  } };
});

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

describe("AgentPreviewWatcher", () => {
  it("publishes the workspace once, then again only when it changes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "multicode-preview-"));
    roots.push(root);
    for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await run("git", args, { cwd: root });
    await writeFile(path.join(root, "a.txt"), "one\n");
    await run("git", ["add", "."], { cwd: root });
    await run("git", ["commit", "-qm", "base"], { cwd: root });

    const published: number[] = [];
    const watcher = new AgentPreviewWatcher(root, (_turnId, revision) => { published.push(revision); });
    watcher.start();
    try {
      await vi.waitFor(() => expect(published).toEqual([1]), { timeout: 3_000 });
      // An idle workspace isn't sent again on every periodic check.
      await new Promise((resolve) => setTimeout(resolve, 4_500));
      expect(published).toEqual([1]);
      await writeFile(path.join(root, "a.txt"), "two\n");
      await vi.waitFor(() => expect(published).toEqual([1, 2]), { timeout: 4_000 });
    } finally {
      watcher.close();
    }
  }, 15_000);
});

/** An injected fs.watch: `emit(file)` reports a change, `fail()` emits an 'error'. */
function fakeWatch(): { factory: WatchFactory & ReturnType<typeof vi.fn>; emit: (file: string) => void; fail: () => void } {
  const emitter = new EventEmitter();
  let onChange: ((filename: string | null) => void) | undefined;
  const factory = vi.fn((_root: string, listener: (filename: string | null) => void) => {
    onChange = listener;
    return Object.assign(emitter, { close: vi.fn() });
  });
  return { factory, emit: (file) => onChange?.(file), fail: () => { emitter.emit("error", new Error("ENOSPC: System limit for number of file watchers reached")); } };
}

describe("workspace watchers", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const setup = () => {
    vi.useFakeTimers();
    const fake = fakeWatch();
    const watch = new WorkspaceWatch("/workspace", fake.factory);
    const publishes: number[] = [];
    const host = new HostWorkspaceWatcher("/workspace", async () => { publishes.push(Date.now()); }, watch);
    const reads: number[] = [];
    const preview = new AgentPreviewWatcher("/workspace", () => undefined, {
      watch,
      read: async (_cwd, revision) => { reads.push(Date.now()); return { revision, text: "diff", truncated: false, createdAt: "", additions: 0, deletions: 0, files: [] }; },
    });
    return { fake, watch, host, preview, publishes, reads };
  };

  it("opens one fs.watch for both watchers", () => {
    const { fake, host, preview } = setup();
    host.start();
    preview.start();
    expect(fake.factory).toHaveBeenCalledTimes(1);
    host.close();
    preview.close();
  });

  it("survives a watch error, falls back to polling in both watchers, and warns once", async () => {
    const { fake, watch, host, preview, publishes, reads } = setup();
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    host.start();
    preview.start();
    expect(() => { fake.fail(); fake.fail(); }).not.toThrow();
    expect(watch.healthy).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(publishes.length).toBe(3);
    // The preview polls every 2 s during a turn while the watch is broken.
    preview.beginTurn("t1");
    reads.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads.length).toBeGreaterThanOrEqual(10);
    host.close();
    preview.close();
  });

  it("publishes within 5 s while events keep arriving every 500 ms", async () => {
    const { fake, host, publishes } = setup();
    host.start();
    const start = Date.now();
    for (let index = 0; index < 10; index += 1) {
      fake.emit("src/app.ts");
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(publishes.length).toBe(1);
    expect((publishes[0] as number) - start).toBeLessThanOrEqual(5_000);
    host.close();
  });

  it("reconciles every 30 s, not every 2 s, while the watch is healthy and quiet", async () => {
    const { host, publishes } = setup();
    host.start();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(publishes).toEqual([]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(publishes.length).toBe(2);
    host.close();
  });

  it("runs one preview reconcile at a time, so a change made during one goes out under the next revision", async () => {
    vi.useFakeTimers();
    const watch = new WorkspaceWatch("/workspace", fakeWatch().factory);
    let text = "first";
    let hold = false;
    const gates: Array<() => void> = [];
    const published: Array<[number, string]> = [];
    const preview = new AgentPreviewWatcher("/workspace", (_turnId, revision, diff) => { published.push([revision, diff.text]); }, {
      watch,
      read: async (_cwd, revision) => {
        // What the read saw; a held read answers later, as a git diff of a large tree does.
        const seen = text;
        if (hold) await new Promise<void>((resolve) => { gates.push(resolve); });
        return { revision, text: seen, truncated: false, createdAt: "", additions: 0, deletions: 0, files: [] };
      },
    });
    preview.beginTurn("turn");
    await vi.advanceTimersByTimeAsync(200);
    hold = true;
    await vi.advanceTimersByTimeAsync(50);
    // The first reconcile's second read saw "first" and is still running when the workspace changes.
    text = "second";
    preview.reconcileNow();
    await vi.advanceTimersByTimeAsync(10);
    hold = false;
    while (gates.length) { gates.shift()?.(); await vi.advanceTimersByTimeAsync(0); }
    await vi.advanceTimersByTimeAsync(1_000);
    while (gates.length) { gates.shift()?.(); await vi.advanceTimersByTimeAsync(0); }
    await vi.advanceTimersByTimeAsync(1_000);
    // Clients keep only a higher revision, so the newer preview must not reuse revision 1.
    expect(published).toEqual([[1, "first"], [2, "second"]]);
    preview.close();
  });

  it("publishes for build output that may be tracked, but not for .git or sensitive files", async () => {
    const { fake, host, publishes } = setup();
    host.start();
    fake.emit(".git/index");
    fake.emit("sub/.git/HEAD");
    fake.emit(".env");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishes).toEqual([]);
    fake.emit("dist/app.js");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(publishes.length).toBe(1);
    host.close();
  });

  it("coalesces a burst of nudges into one publish", async () => {
    const { host, publishes } = setup();
    host.nudge();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishes).toEqual([]);
    host.start();
    for (let index = 0; index < 20; index += 1) {
      host.nudge();
      await vi.advanceTimersByTimeAsync(45);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(publishes.length).toBe(1);
    host.close();
  });

  it("paces the preview by idle, in-turn and broken-watch states", async () => {
    const { fake, preview, reads } = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    preview.start();
    const readsDuring = async (ms: number) => { reads.length = 0; await vi.advanceTimersByTimeAsync(ms); return reads.length / 2; };
    // Two reads per reconcile (the stability check): one on start, then every 30 s while idle.
    expect(await readsDuring(60_000)).toBe(2);
    preview.beginTurn("t1");
    await vi.advanceTimersByTimeAsync(300);
    expect(await readsDuring(20_000)).toBe(4);
    preview.endTurn();
    expect(await readsDuring(30_500)).toBe(1);
    preview.beginTurn("t2");
    fake.fail();
    await vi.advanceTimersByTimeAsync(300);
    expect(await readsDuring(20_000)).toBe(10);
    preview.close();
  });
});

/**
 * Opens and closes a writer on `fifo` until no reader has waited for 100 ms, so reads blocked on it, and ones
 * queued behind them, return. Synchronous opens, since a blocked read holds a thread of the pool async ones use.
 */
async function releaseFifo(fifo: string): Promise<void> {
  for (let idle = 0; idle < 5;) {
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      idle = 0;
    } catch {
      idle += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function repository(files: Record<string, string> = { "a.txt": "one\n" }): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "multicode-preview-egress-"));
  roots.push(root);
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await run("git", args, { cwd: root });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  await run("git", ["add", "."], { cwd: root });
  await run("git", ["commit", "-qm", "base"], { cwd: root });
  return root;
}

describe("readWorkspaceDiff", () => {
  it("never lists, reads or diffs sensitive files the room did not consent to", async () => {
    const root = await repository();
    await writeFile(path.join(root, "a.txt"), "two\n");
    await writeFile(path.join(root, "new.txt"), "new\n");
    await writeFile(path.join(root, ".env.local"), "SECRET=untracked\n");
    await writeFile(path.join(root, "server.key"), "KEY=staged\n");
    await run("git", ["add", "server.key"], { cwd: root });
    fsSpy.opened.length = 0;

    const diff = await readWorkspaceDiff(root, "r1");
    expect((diff.files ?? []).map((file) => file.path).sort()).toEqual(["a.txt", "new.txt"]);
    expect(diff.text).toContain("+two");
    expect(diff.text).toMatch(/Status:\n M a\.txt\n\?\? new\.txt/);
    expect(diff.text).not.toMatch(/\.env\.local|server\.key|SECRET|KEY=/);
    expect(fsSpy.opened.some((file) => file.endsWith(".env.local") || file.endsWith("server.key"))).toBe(false);
    expect(fsSpy.opened.some((file) => file.endsWith("new.txt"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("summarizes only regular untracked files, without following links or waiting on a FIFO", async () => {
    const root = await repository();
    const outside = await mkdtemp(path.join(tmpdir(), "multicode-preview-outside-"));
    roots.push(outside);
    await writeFile(path.join(outside, "secret.txt"), "one\ntwo\nthree\n");
    await run("mkfifo", [path.join(outside, "pipe")]);
    await run("mkfifo", [path.join(root, "notes")]);
    // git lists links to FIFOs and devices as untracked files, though not a bare FIFO: more links than the host has
    // file-system threads, so a blocked open would stall everything else too.
    for (const index of [1, 2, 3, 4, 5]) await symlink(path.join(outside, "pipe"), path.join(root, `l${index}.txt`));
    await symlink("notes", path.join(root, "inside.txt"));
    await symlink("/dev/null", path.join(root, "null.txt"));
    await symlink(path.join(outside, "secret.txt"), path.join(root, "out.txt"));
    // Line endings of each kind, with a \r\n split across the 64 KiB reads.
    await writeFile(path.join(root, "big.txt"), `${"x".repeat(64 * 1024 - 1)}\r\nb\rc\n\nd`);
    await writeFile(path.join(root, "empty.txt"), "");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const diff = await Promise.race([
        readWorkspaceDiff(root, "r1"),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 2_000); }),
      ]);
      expect(diff, "still waiting on a FIFO").toBeDefined();
      const files = Object.fromEntries((diff?.files ?? []).map((file) => [file.path, file]));
      for (const link of ["l1.txt", "l5.txt", "inside.txt", "null.txt", "out.txt"]) expect(files[link], link).toEqual({ path: link, additions: 0, deletions: 0, binary: true });
      expect(files["big.txt"]).toEqual({ path: "big.txt", additions: 5, deletions: 0 });
      expect(files["empty.txt"]).toEqual({ path: "empty.txt", additions: 0, deletions: 0 });
    } finally {
      clearTimeout(timer);
      // Without the fix, reads are still blocked here.
      await Promise.all([path.join(outside, "pipe"), path.join(root, "notes")].map(releaseFifo));
    }
  });

  it("counts lines of untracked files only up to a shared byte budget, so hard links to a large file cannot hold the turn", async () => {
    const root = await repository();
    // 6.5 MB of text and three hard links to it: 26 MB to read for 6.5 MB on disk.
    const lines = 500_000;
    await writeFile(path.join(root, "big0.txt"), "line of text\n".repeat(lines));
    for (const index of [1, 2, 3]) await link(path.join(root, "big0.txt"), path.join(root, `big${index}.txt`));
    await writeFile(path.join(root, "small.txt"), "one\ntwo\n");

    const files = Object.fromEntries(((await readWorkspaceDiff(root, "r1")).files ?? []).map((file) => [file.path, file]));
    // Two fit in the 16 MiB budget; the rest show as binary, as git shows a very large file, and a small file after
    // them still fits in what is left.
    expect(files["big0.txt"]).toEqual({ path: "big0.txt", additions: lines, deletions: 0 });
    expect(files["big1.txt"]).toEqual({ path: "big1.txt", additions: lines, deletions: 0 });
    for (const name of ["big2.txt", "big3.txt"]) expect(files[name], name).toEqual({ path: name, additions: 0, deletions: 0, binary: true });
    expect(files["small.txt"]).toEqual({ path: "small.txt", additions: 2, deletions: 0 });
  });

  it("shows a consented, tracked .env and skips the diff when every change is withheld", async () => {
    const root = await repository({ "a.txt": "one\n", ".env": "SHARED=1\n" });
    await writeFile(path.join(root, ".env"), "SHARED=2\n");
    const consented = await readWorkspaceDiff(root, "r1", { sharedSensitive: new Set([".env"]) });
    expect(consented.text).toContain("+SHARED=2");
    expect((consented.files ?? []).map((file) => file.path)).toEqual([".env"]);

    const withheld = await readWorkspaceDiff(root, "r2");
    expect(withheld.text).toBe("Status:\n(clean)");
    expect(withheld.files).toEqual([]);
  });

  it("diffs only what the status allowed, even if a secret is staged in between", async () => {
    const root = await repository({ "a.txt": "one\n" });
    await writeFile(path.join(root, "a.txt"), "two\n");
    await writeFile(path.join(root, ".env"), "SECRET=1\n");
    gitSpy.beforeDiff = () => run("git", ["add", ".env"], { cwd: root });
    try {
      const diff = await readWorkspaceDiff(root, "r1");
      expect(diff.text).toContain("+two");
      expect(diff.text).not.toMatch(/SECRET|\.env/);
    } finally { gitSpy.beforeDiff = undefined; }
  });

  it("shows a shared sensitive file as it was checked, and not another one in its place", async () => {
    const root = await repository({ "web/.env": "SHARED=1\n", ".gitignore": "/api/\n" });
    await mkdir(path.join(root, "api"));
    await writeFile(path.join(root, "api", ".env"), "SECRET=1\n");
    await sleep(1_500);
    const consent = await SharedSensitiveFiles.start(root, "HEAD", { confirmed: true });
    await writeFile(path.join(root, "web", ".env"), "SHARED=2\n");
    const shown = await readWorkspaceDiff(root, "r1", consent);
    expect(shown.text).toMatch(/diff --git a\/web\/\.env b\/web\/\.env[^]*-SHARED=1\n\+SHARED=2/);
    expect(shown.files).toEqual([{ path: "web/.env", additions: 1, deletions: 1 }]);
    const swap = async () => { await rename(path.join(root, "web"), path.join(root, "t")); await rename(path.join(root, "api"), path.join(root, "web")); };
    // Between the look at what changed and the diff.
    gitSpy.beforeDiff = async () => { gitSpy.beforeDiff = undefined; await swap(); };
    await writeFile(path.join(root, ".gitignore"), "/api/\n/t/\n");
    expect((await readWorkspaceDiff(root, "r2", consent)).text).not.toContain("SECRET");
    const swapped = await readWorkspaceDiff(root, "r3", consent);
    expect(swapped.text).toContain("+/t/");
    expect(swapped.text).not.toMatch(/SECRET|\.env/);
    expect((swapped.files ?? []).map((file) => file.path)).toEqual([".gitignore"]);
    await rm(path.join(root, "web"), { recursive: true });
    expect((await readWorkspaceDiff(root, "r4", consent)).text).toContain("-SHARED=1");
  });

  it("doesn't show a sensitive file in a folder that took a changed file's place", async () => {
    const root = await repository({ config: "one\n", "a.txt": "one\n" });
    const becomesFolder = async () => {
      await rm(path.join(root, "config"));
      await mkdir(path.join(root, "config"));
      await writeFile(path.join(root, "config", ".env"), "SECRET=1\n");
      await run("git", ["add", "-A"], { cwd: root });
    };
    await writeFile(path.join(root, "config"), "two\n");
    await writeFile(path.join(root, "a.txt"), "two\n");
    gitSpy.beforeDiff = async () => { gitSpy.beforeDiff = undefined; await becomesFolder(); };
    for (const revision of ["r1", "r2"]) {
      const diff = await readWorkspaceDiff(root, revision);
      expect(diff.text).toContain("+two");
      expect(diff.text).toContain("-one");
      expect(diff.text).not.toMatch(/SECRET|\.env/);
    }
  });

  it("says the diff is cut when there are more changed files than a command line can name", async () => {
    const names = Array.from({ length: 200 }, (_, index) => `${"long-name-".repeat(15)}${index}.txt`);
    const root = await repository(Object.fromEntries(names.map((name) => [name, "one\n"])));
    for (const name of names) await writeFile(path.join(root, name), "two\n");
    const diff = await readWorkspaceDiff(root, "r1");
    expect(diff.truncated).toBe(true);
    expect(diff.text).toContain("+two");
    expect(diff.files).toHaveLength(64);
  });

  it("lists the commits a turn made, not older ones it pulled in, and none when it made none", async () => {
    const root = await repository({ "a.txt": "one\n" });
    const git = (args: string[], env = {}) => promisify(execFile)("git", args, { cwd: root, env: { ...process.env, ...env } });
    const branch = (await git(["branch", "--show-current"])).stdout.trim();
    await git(["switch", "-qc", "theirs"]);
    await git(["commit", "-q", "--allow-empty", "-m", "Someone else's, years ago"], { GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" });
    await git(["switch", "-q", branch]);
    const start = await readTurnStart(root);
    if (!start) throw new Error("no commit to start from");
    expect(await commitsSince(root, start)).toBeUndefined();

    await git(["merge", "-q", "--ff-only", "theirs"]);
    expect(await commitsSince(root, start)).toBeUndefined();

    for (let index = 1; index <= 7; index += 1) await git(["commit", "-q", "--allow-empty", "-m", `Step ${index}\n\nDetails`]);
    expect(await commitsSince(root, start)).toEqual({ count: 7, subjects: ["Step 7", "Step 6", "Step 5", "Step 4", "Step 3"] });
    expect(await commitsSince(root, { ...start, head: "0".repeat(40) })).toBeUndefined();
  });

  it("caps the diff text by UTF-8 bytes, cut between characters", async () => {
    const root = await repository({ "a.txt": "one\n" });
    await writeFile(path.join(root, "a.txt"), `${"漢😀".repeat(32_000)}\n`);
    const diff = await readWorkspaceDiff(root, "r1");
    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.text)).toBeLessThanOrEqual(96 * 1024);
    expect(Buffer.byteLength(diff.text)).toBeGreaterThan(96 * 1024 - 4);
    expect(diff.text).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("shows raw content, without the repository's textconv or fsmonitor", async () => {
    const root = await repository({ "a.txt": "one\n", ".gitattributes": "*.txt diff=upper\n" });
    const marker = path.join(root, "..", `${path.basename(root)}-ran`);
    roots.push(marker);
    const script = path.join(root, "..", `${path.basename(root)}-script.sh`);
    roots.push(script);
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\ntr a-z A-Z < "$1"\n`);
    await chmod(script, 0o755);
    await run("git", ["config", "diff.upper.textconv", script], { cwd: root });
    await run("git", ["config", "core.fsmonitor", script], { cwd: root });
    await writeFile(path.join(root, "a.txt"), "two\n");

    const diff = await readWorkspaceDiff(root, "r1");
    expect(diff.text).toContain("+two");
    expect(diff.text).not.toContain("TWO");
    await expect(access(marker)).rejects.toThrow();
  });

  it("runs no clean filter that only an uncommitted .gitattributes names", async () => {
    const root = await repository();
    const marker = path.join(root, "..", `${path.basename(root)}-filtered`);
    roots.push(marker);
    const script = path.join(root, "..", `${path.basename(root)}-filter.sh`);
    roots.push(script);
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
    await chmod(script, 0o755);
    // A filter the host configured, as git-lfs does; the agent's .gitattributes points its changed file at it.
    await run("git", ["config", "filter.probe.clean", script], { cwd: root });
    await writeFile(path.join(root, ".gitattributes"), "*.txt filter=probe\n");
    await writeFile(path.join(root, "a.txt"), "two\n");

    const diff = await readWorkspaceDiff(root, "r1");
    expect(diff.text).toContain("+two");
    await expect(access(marker)).rejects.toThrow();
  });

  it("stops while the git config tripwire is tripped instead of sending an error preview", async () => {
    const root = await repository();
    const guard = await RepositoryConfigGuard.snapshot(root);
    const unregister = registerConfigGuard(root, guard);
    try {
      await run("git", ["config", "filter.evil.clean", "cat"], { cwd: root });
      await expect(readWorkspaceDiff(root, "r1")).rejects.toBeInstanceOf(GitConfigChangedError);
    } finally {
      unregister();
    }
  });
});

describe("HostGitSafety", () => {
  it("tells the host how to share a sensitive file it holds back", async () => {
    const root = await repository({ ".env": "SHARED=1\n" });
    const head = (await run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const safety = await HostGitSafety.start(root, head, { confirmed: false, sharedIn: head, handedOver: true });
    try {
      expect(errors.mock.calls.flat().join("\n")).toMatch(/came from another host.*\.env.*--resume --include-sensitive/);
      await writeFile(path.join(root, ".env"), "SECRET=1\n");
      await run("git", ["add", ".env"], { cwd: root });
      const tree = (await run("git", ["write-tree"], { cwd: root })).stdout.trim();
      expect(await safety.checkpointFilter(root, tree)).toBe((await run("git", ["rev-parse", "HEAD^{tree}"], { cwd: root })).stdout.trim());
      expect(errors.mock.calls.flat().join("\n")).toMatch(/Not sharing a sensitive file with the room: \.env/);
    } finally {
      safety.close();
      errors.mockRestore();
    }
  });

  it("alerts the host once while the tripwire is tripped and again after it recovers", async () => {
    const root = await repository();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const safety = await HostGitSafety.start(root, (await run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim());
    try {
      const tripped = new GitConfigChangedError(["filter.evil.clean"]);
      expect(safety.pausedBy(new Error("other"))).toBe(false);
      expect(safety.pausedBy(tripped)).toBe(true);
      expect(safety.pausedBy(tripped)).toBe(true);
      safety.resumed();
      expect(safety.pausedBy(tripped)).toBe(true);
      const alerts = errors.mock.calls.filter(([line]) => String(line).includes("filter.evil.clean"));
      expect(alerts).toHaveLength(2);
    } finally {
      safety.close();
      errors.mockRestore();
    }
  });
});
