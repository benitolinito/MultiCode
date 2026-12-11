import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import type { WorkspaceCheckpoint } from "@multicode/protocol";
import { WorkspaceSnapshotter } from "@multicode/workspace";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointPublisher } from "./checkpoint-publisher.js";

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** A publisher over a temp git repo with one commit (restored from `savedSequence` if given), recording what it sends to the room. */
async function publisher(savedSequence?: number) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-checkpoint-publisher-")));
  roots.push(root);
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await run("git", args, { cwd: root });
  await writeFile(path.join(root, "a.txt"), "one\n");
  await run("git", ["add", "."], { cwd: root });
  await run("git", ["commit", "-qm", "base"], { cwd: root });
  const baseCommit = (await run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const sent: { checkpoint: WorkspaceCheckpoint; to?: string }[] = [];
  const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath: path.join(root, ".git", "multicode-test.index") });
  const checkpoints = new CheckpointPublisher({
    authority: { withWorkspaceLock: (operation) => operation() },
    room: { publishWorkspaceCheckpoint: (checkpoint, to) => { sent.push({ checkpoint, ...(to ? { to } : {}) }); } },
    safety: { checkpointFilter: async (_root, tree) => tree, resumed: () => undefined },
    snapshotter,
    workspacePath: root,
    roomId: "K7MNP4XQ2R",
    baseCommit,
    key: randomBytes(32),
    ...(savedSequence === undefined ? {} : { start: { sequence: savedSequence, parent: baseCommit } }),
  });
  return { root, baseCommit, checkpoints, sent };
}

describe("CheckpointPublisher", () => {
  it("publishes only a changed tree unless forced, numbering from 1 for a new room", async () => {
    const { root, baseCommit, checkpoints, sent } = await publisher();
    expect(checkpoints.state).toEqual({ sequence: 0, parent: baseCommit });
    await checkpoints.publish();
    expect(sent).toHaveLength(0);
    await checkpoints.publish(true);
    expect(sent.map((entry) => entry.checkpoint.sequence)).toEqual([1]);
    await checkpoints.publish();
    expect(sent).toHaveLength(1);
    await writeFile(path.join(root, "a.txt"), "two\n");
    await checkpoints.publish();
    expect(sent.map((entry) => entry.checkpoint.sequence)).toEqual([1, 2]);
    expect(checkpoints.state.sequence).toBe(2);
    expect(checkpoints.state.parent).not.toBe(baseCommit);
  });

  it("skips 1000 ahead of a restored room's saved numbering", async () => {
    const { checkpoints, sent } = await publisher(7);
    expect(checkpoints.state.sequence).toBe(1_007);
    await checkpoints.publish(true);
    expect(sent[0]?.checkpoint.sequence).toBe(1_008);
  });

  it("refuses to send the latest checkpoint before one is published, then sends it to just that participant", async () => {
    const { checkpoints, sent } = await publisher();
    await expect(checkpoints.sendLatestTo("p1")).rejects.toThrow("No workspace checkpoint is available yet");
    await checkpoints.publish(true);
    await checkpoints.sendLatestTo("p1");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ checkpoint: sent[0]?.checkpoint, to: "p1" });
  });
});
