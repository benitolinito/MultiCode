import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPreviewWatcher } from "./room-workspace.js";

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
