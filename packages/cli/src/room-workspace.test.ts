import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitConfigChangedError, registerConfigGuard, RepositoryConfigGuard } from "@multicode/workspace";
import { AgentPreviewWatcher, HostGitSafety, readWorkspaceDiff } from "./room-workspace.js";

const fsSpy = vi.hoisted(() => ({ readFile: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: (...args: Parameters<typeof actual.readFile>) => { fsSpy.readFile.push(String(args[0])); return actual.readFile(...args); } };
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

async function repository(files: Record<string, string> = { "a.txt": "one\n" }): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "multicode-preview-egress-"));
  roots.push(root);
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await run("git", args, { cwd: root });
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(root, name), content);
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
    fsSpy.readFile.length = 0;

    const diff = await readWorkspaceDiff(root, "r1");
    expect((diff.files ?? []).map((file) => file.path).sort()).toEqual(["a.txt", "new.txt"]);
    expect(diff.text).toContain("+two");
    expect(diff.text).toMatch(/Status:\n M a\.txt\n\?\? new\.txt/);
    expect(diff.text).not.toMatch(/\.env\.local|server\.key|SECRET|KEY=/);
    expect(fsSpy.readFile.some((file) => file.endsWith(".env.local") || file.endsWith("server.key"))).toBe(false);
    expect(fsSpy.readFile.some((file) => file.endsWith("new.txt"))).toBe(true);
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
