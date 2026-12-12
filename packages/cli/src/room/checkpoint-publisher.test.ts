import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WorkspaceSnapshotter } from "@multicode/workspace";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointPublisher } from "./checkpoint-publisher.js";

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** A publisher over a temp git repo with one commit (restored from `savedSequence` if given), recording what it hands the mirror. */
async function publisher(savedSequence?: number) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-checkpoint-publisher-")));
  roots.push(root);
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await run("git", args, { cwd: root });
  await writeFile(path.join(root, "a.txt"), "one\n");
  await run("git", ["add", "."], { cwd: root });
  await run("git", ["commit", "-qm", "base"], { cwd: root });
  const baseCommit = (await run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const sent: { sequence: number; sourceTree: string }[] = [];
  const warnings: unknown[] = [];
  let mirrorFails = false;
  const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath: path.join(root, ".git", "multicode-test.index") });
  const checkpoints = new CheckpointPublisher({
    authority: { withWorkspaceLock: (operation) => operation() },
    safety: { checkpointFilter: async (_root, tree) => tree, resumed: () => undefined },
    snapshotter,
    roomId: "K7MNP4XQ2R",
    baseCommit,
    mirror: { update: async ({ sequence, sourceTree }) => { if (mirrorFails) throw new Error("mirror broke"); sent.push({ sequence, sourceTree }); } },
    warn: (error) => warnings.push(error),
    ...(savedSequence === undefined ? {} : { start: { sequence: savedSequence, parent: baseCommit } }),
  });
  return { root, baseCommit, checkpoints, sent, warnings, failMirror: () => { mirrorFails = true; } };
}

describe("CheckpointPublisher", () => {
  it("publishes only a changed tree unless forced, numbering from 1 for a new room", async () => {
    const { root, baseCommit, checkpoints, sent } = await publisher();
    expect(checkpoints.state).toEqual({ sequence: 0, parent: baseCommit });
    await checkpoints.publish();
    expect(sent).toHaveLength(0);
    await checkpoints.publish(true);
    expect(sent.map((entry) => entry.sequence)).toEqual([1]);
    await checkpoints.publish();
    expect(sent).toHaveLength(1);
    await writeFile(path.join(root, "a.txt"), "two\n");
    await checkpoints.publish();
    expect(sent.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(checkpoints.state.sequence).toBe(2);
    expect(checkpoints.state.parent).not.toBe(baseCommit);
  });

  it("skips 1000 ahead of a restored room's saved numbering", async () => {
    const { checkpoints, sent } = await publisher(7);
    expect(checkpoints.state.sequence).toBe(1_007);
    await checkpoints.publish(true);
    expect(sent[0]?.sequence).toBe(1_008);
  });

  it("hands each checkpoint to the mirror, and a mirror failure is warned about, never thrown", async () => {
    const { root, checkpoints, sent, warnings, failMirror } = await publisher();
    await checkpoints.publish(true);
    await checkpoints.mirrored();
    expect(sent).toEqual([{ sequence: 1, sourceTree: checkpoints.state.parent }]);
    failMirror();
    await writeFile(path.join(root, "a.txt"), "two\n");
    await expect(checkpoints.publish()).resolves.toBeUndefined();
    await expect(checkpoints.mirrored()).resolves.toBeUndefined();
    expect(checkpoints.state.sequence).toBe(2);
    expect(warnings).toEqual([new Error("mirror broke")]);
  });
});
