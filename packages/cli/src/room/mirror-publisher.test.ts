import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { createMirrorBundle, decryptWorkspaceCheckpointBundle, encryptWorkspaceCheckpointBundle, MirrorTooLargeError, type MirrorTreeFilter } from "@multicode/workspace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MirrorPublisher, type SealedCheckpoint } from "./mirror-publisher.js";

vi.mock("@multicode/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multicode/workspace")>();
  return { ...actual, createMirrorBundle: vi.fn(actual.createMirrorBundle), encryptWorkspaceCheckpointBundle: vi.fn(actual.encryptWorkspaceCheckpointBundle) };
});

const run = promisify(execFile);
const git = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => (await run("git", args, { cwd, ...(env ? { env: { ...process.env, ...env } } : {}) })).stdout.trim();
const roots: string[] = [];
beforeEach(() => { vi.mocked(createMirrorBundle).mockClear(); vi.mocked(encryptWorkspaceCheckpointBundle).mockClear(); });
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

/** Drops `secret.env` from a tree, as the egress filter would. */
const dropSecret: MirrorTreeFilter = async (root, tree) => {
  const entries = (await git(root, ["ls-tree", tree])).split("\n").filter((line) => line && !line.endsWith("\tsecret.env"));
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["mktree"], { cwd: root }, (error, stdout) => { if (error) reject(error); else resolve(stdout.trim()); });
    child.stdin?.end(entries.map((line) => `${line}\n`).join(""));
  });
};

/** A MirrorPublisher over a temp repository whose base holds 200 KiB of random data, with a fake room. */
async function harness(options: { cacheBytes?: number; filterTree?: MirrorTreeFilter } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-mirror-publisher-")));
  roots.push(root);
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await git(root, args);
  await writeFile(path.join(root, "big.bin"), randomBytes(200 * 1024));
  await writeFile(path.join(root, "a.txt"), "base\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "base"]);
  const baseCommit = await git(root, ["rev-parse", "HEAD"]);
  const key = randomBytes(32);
  const announced: WorkspaceCheckpointDescriptor[] = [];
  const sent: Array<{ to: string } & SealedCheckpoint> = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let demand = false;
  const publisher = new MirrorPublisher({
    root, roomId: "K7MNP4XQ2R", baseCommit, checkpointKey: key,
    ...(options.filterTree ? { filterTree: options.filterTree } : {}),
    room: {
      announceWorkspaceCheckpoint: (descriptor) => { announced.push(descriptor); },
      sendWorkspaceCheckpoint: (to, sealed) => { sent.push({ to, ...sealed }); },
      broadcastError: (message) => { errors.push(message); },
    },
    hasMirrorDemand: () => demand,
    warn: (message) => warnings.push(message),
    ...(options.cacheBytes ? { cacheBytes: options.cacheBytes } : {}),
  });
  let sequence = 0;
  /** Write `files` and record the worktree as the next checkpoint. */
  const change = async (files: Record<string, string | Buffer> = {}, at = ++sequence) => {
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(root, name), content);
    const index = { GIT_INDEX_FILE: path.join(root, ".git", "test-mirror.index") };
    await git(root, ["add", "-A"], index);
    const tree = await git(root, ["write-tree"], index);
    await publisher.update({ sequence: at, sourceTree: tree, createdAt: new Date().toISOString() });
    return at;
  };
  const builds = () => vi.mocked(createMirrorBundle).mock.calls.map(([call]) => call.have ?? "full");
  // The room ID lowercased, as sanitizeSessionId names the session directory. Spelled out, not
  // looked up: git resolves a loose ref case-insensitively on macOS and Windows, so only an
  // exact string comparison (below) catches a wrong case there.
  const ref = "refs/multicode/mirrors/k7mnp4xq2r";
  const mirrorBase = async () => git(root, ["rev-parse", `${ref}^`]);
  return { root, key, publisher, announced, sent, errors, warnings, change, builds, ref, mirrorBase, setDemand: (value: boolean) => { demand = value; } };
}

describe("MirrorPublisher", () => {
  it("builds nothing without demand, then announces the latest once a mirror joins, against the mirror base", async () => {
    const { publisher, announced, change, builds, ref, mirrorBase, setDemand } = await harness();
    await change({ "a.txt": "one\n" });
    await change({ "a.txt": "two\n" });
    await change({ "a.txt": "three\n" });
    expect(createMirrorBundle).not.toHaveBeenCalled();
    expect(encryptWorkspaceCheckpointBundle).not.toHaveBeenCalled();
    expect(announced).toEqual([]);

    setDemand(true);
    publisher.demand();
    publisher.demand();
    await vi.waitFor(() => expect(announced).toHaveLength(1));
    expect(announced.map((descriptor) => descriptor.sequence)).toEqual([3]);
    expect(announced[0]?.ref).toBe(ref);
    expect(builds()).toEqual([await mirrorBase()]);
  });

  it("announces a later change thin against the previous announced commit, unlike the full bundle served on request", async () => {
    const { publisher, announced, sent, change, builds, key, setDemand } = await harness();
    setDemand(true);
    await change({ "mid.bin": randomBytes(64 * 1024) });
    const first = announced[0] as WorkspaceCheckpointDescriptor;
    await change({ "a.txt": "changed\n" });
    const second = announced[1] as WorkspaceCheckpointDescriptor;
    expect(builds()[1]).toBe(first.commit);
    // Neither what the mirror base holds (the 200 KiB) nor what the previous version added (the 64 KiB).
    expect(second.bundleBytes).toBeLessThan(8 * 1024);
    expect(second).not.toHaveProperty("prerequisite");

    // A client holding the previous version is served the announce bundle from the cache, naming its prerequisite.
    await publisher.bundleFor("p1", second.sequence, { have: first.commit });
    expect(builds()).toHaveLength(2);
    expect(sent[0]?.descriptor.bundleHash).toBe(second.bundleHash);
    expect(sent[0]?.descriptor.prerequisite).toBe(first.commit);

    await publisher.bundleFor("p2", second.sequence);
    expect(builds()[2]).toBe("full");
    const full = sent[1] as SealedCheckpoint;
    expect(full.descriptor).toMatchObject({ sequence: second.sequence, commit: second.commit });
    expect(full.descriptor).not.toHaveProperty("prerequisite");
    expect(full.descriptor.bundleBytes).toBeGreaterThan(260 * 1024);
    expect(decryptWorkspaceCheckpointBundle(key, second.sequence, full.bundle).subarray(0, 16).toString()).toMatch(/^# v[23] git bundle/);
  });

  it("builds a full bundle once for concurrent requests", async () => {
    const { publisher, announced, sent, change, builds, setDemand } = await harness();
    setDemand(true);
    const sequence = await change({ "a.txt": "one\n" });
    expect(announced).toHaveLength(1);
    await Promise.all([publisher.bundleFor("p1", sequence, { windowed: true }), publisher.bundleFor("p2", sequence)]);
    expect(builds().filter((have) => have === "full")).toHaveLength(1);
    expect(sent.map((entry) => entry.to)).toEqual(["p1", "p2"]);
    expect(sent[0]?.descriptor.bundleHash).toBe(sent[1]?.descriptor.bundleHash);
  });

  it("announces nothing for a forced checkpoint with no change, or a change only to a filtered file", async () => {
    const { announced, change, setDemand } = await harness({ filterTree: dropSecret });
    setDemand(true);
    await change({ "a.txt": "one\n" });
    await change();
    await change({ "secret.env": "TOKEN=1\n" });
    await change({ "secret.env": "TOKEN=2\n" });
    expect(announced.map((descriptor) => descriptor.sequence)).toEqual([1]);
    await change({ "a.txt": "two\n" });
    expect(announced.map((descriptor) => descriptor.sequence)).toEqual([1, 5]);
  });

  it("ignores a request for the welcome's version while a newer one is being announced; the joiner gets one transfer, of the newer", async () => {
    const { publisher, announced, sent, change, setDemand } = await harness();
    setDemand(true);
    const m = await change({ "a.txt": "m\n" });
    // Everyone mirroring left; the workspace moved on.
    setDemand(false);
    const n = await change({ "a.txt": "n\n" });
    expect(announced.map((descriptor) => descriptor.sequence)).toEqual([m]);
    // A mirror joins (its welcome names M) and asks for M at once.
    setDemand(true);
    publisher.demand();
    await publisher.bundleFor("joiner", m);
    await vi.waitFor(() => expect(announced.map((descriptor) => descriptor.sequence)).toEqual([m, n]));
    await publisher.bundleFor("joiner", n);
    expect(sent.map((entry) => ({ to: entry.to, sequence: entry.descriptor.sequence }))).toEqual([{ to: "joiner", sequence: n }]);
  });

  it("serves the welcome's version to a joiner who asked while an announce that then failed was running", async () => {
    const { publisher, announced, sent, change, setDemand } = await harness();
    setDemand(true);
    const m = await change({ "a.txt": "m\n" });
    setDemand(false);
    await change({ "a.txt": "too big\n" });
    setDemand(true);
    vi.mocked(createMirrorBundle).mockRejectedValueOnce(new MirrorTooLargeError(40 * 1024 * 1024));
    publisher.demand();
    // No newer version will be announced, so the joiner must not be left waiting for one.
    await publisher.bundleFor("joiner", m);
    expect(announced.map((descriptor) => descriptor.sequence)).toEqual([m]);
    expect(sent.map((entry) => ({ to: entry.to, sequence: entry.descriptor.sequence }))).toEqual([{ to: "joiner", sequence: m }]);
  });

  it("warns once about an oversized announce and leaves mirrors (and the ref) at the last version", async () => {
    const { root, publisher, announced, sent, errors, warnings, change, ref, setDemand } = await harness();
    setDemand(true);
    const first = await change({ "a.txt": "one\n" });
    vi.mocked(createMirrorBundle).mockRejectedValueOnce(new MirrorTooLargeError(40 * 1024 * 1024)).mockRejectedValueOnce(new MirrorTooLargeError(41 * 1024 * 1024));
    await change({ "a.txt": "huge\n" });
    await change({ "a.txt": "huger\n" });
    expect(announced.map((descriptor) => descriptor.sequence)).toEqual([first]);
    expect(errors).toEqual(["The shared workspace change is too large to mirror; mirrors stay at the last version"]);
    expect(warnings).toHaveLength(1);
    expect(await git(root, ["rev-parse", ref])).toBe(announced[0]?.commit);
    // Mirrors can still fetch the last version.
    await publisher.bundleFor("p1", first);
    expect(sent.map((entry) => entry.descriptor.commit)).toEqual([announced[0]?.commit]);
    // The next change that fits is announced, and a later streak warns again.
    await change({ "a.txt": "small\n" });
    expect(announced).toHaveLength(2);
    vi.mocked(createMirrorBundle).mockRejectedValueOnce(new MirrorTooLargeError(40 * 1024 * 1024));
    await change({ "a.txt": "huge again\n" });
    expect(errors).toHaveLength(2);
  });

  it("fails only the requester of an oversized full bundle, with a clear message, and builds it once", async () => {
    const { publisher, sent, errors, change, builds, setDemand } = await harness();
    setDemand(true);
    const sequence = await change({ "a.txt": "one\n" });
    vi.mocked(createMirrorBundle).mockRejectedValueOnce(new MirrorTooLargeError(50 * 1024 * 1024));
    await expect(publisher.bundleFor("p1", sequence)).rejects.toThrow("The shared workspace is too large to mirror (50 MiB; the limit is 32 MiB)");
    await expect(publisher.bundleFor("p2", sequence)).rejects.toThrow("too large to mirror");
    expect(builds().filter((have) => have === "full")).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("caps the cache, evicting full bundles first", async () => {
    const { publisher, announced, sent, change, builds, setDemand } = await harness({ cacheBytes: 350 * 1024 });
    setDemand(true);
    await change({ "a.txt": "one\n" });
    const first = announced[0] as WorkspaceCheckpointDescriptor;
    await change({ "mid.bin": randomBytes(100 * 1024) });
    const second = announced[1] as WorkspaceCheckpointDescriptor;
    const sequence = await change({ "a.txt": "three\n" });
    await publisher.bundleFor("p1", sequence);
    await publisher.bundleFor("p1", sequence);
    expect(builds().filter((have) => have === "full")).toHaveLength(1);
    // The announce bundle (a few bytes) and the full one (300 KiB) fit; one against the first version (100 KiB) more does not, so the full one goes.
    await publisher.bundleFor("p2", sequence, { have: first.commit });
    expect(builds().slice(3)).toEqual(["full", first.commit]);
    await publisher.bundleFor("p3", sequence, { have: second.commit });
    await publisher.bundleFor("p2", sequence, { have: first.commit });
    expect(builds()).toHaveLength(5);
    await publisher.bundleFor("p1", sequence);
    expect(builds()).toHaveLength(6);
    expect(sent).toHaveLength(6);
  });

  it("sends a full bundle for a `have` that is no mirror commit here, and a thin one for an older host's mirror commit", async () => {
    const { root, publisher, announced, sent, change, builds, mirrorBase, setDemand } = await harness();
    setDemand(true);
    await change({ "a.txt": "one\n" });
    const first = announced[0] as WorkspaceCheckpointDescriptor;
    const sequence = await change({ "a.txt": "two\n" });
    const base = await mirrorBase();
    const identity = { GIT_AUTHOR_NAME: "MultiCode", GIT_AUTHOR_EMAIL: "multicode@localhost", GIT_COMMITTER_NAME: "MultiCode", GIT_COMMITTER_EMAIL: "multicode@localhost" };
    const tree = await git(root, ["rev-parse", `${first.commit}^{tree}`]);
    const commitTree = (...args: string[]) => git(root, ["commit-tree", "--no-gpg-sign", tree, ...args], identity);
    const rejected = {
      repository: await git(root, ["rev-parse", "HEAD"]),
      base,
      twoParents: await commitTree("-p", base, "-p", first.commit, "-m", "MultiCode mirror"),
      hostChain: await commitTree("-p", base, "-m", "MultiCode checkpoint 4"),
      otherAuthor: await git(root, ["commit-tree", "--no-gpg-sign", tree, "-p", base, "-m", "MultiCode mirror"]),
      pruned: "0123456789abcdef".repeat(2) + "01234567",
      announced: announced[1]?.commit as string,
      malformed: "--output=/tmp/x",
    };
    for (const [name, have] of Object.entries(rejected)) {
      const before = sent.length;
      await publisher.bundleFor(name, sequence, { have });
      expect(sent.slice(before).map((entry) => entry.descriptor.prerequisite ?? "full"), name).toEqual(["full"]);
    }
    expect(builds().filter((have) => have !== "full").slice(2)).toEqual([]);

    const legacy = await commitTree("-p", base, "-m", "MultiCode mirror 7");
    await publisher.bundleFor("legacy", sequence, { have: legacy });
    expect(builds().at(-1)).toBe(legacy);
    expect(sent.at(-1)?.descriptor.prerequisite).toBe(legacy);
  });

  it("builds few thin bundles at a time, one for each person, and gives the rest the full one", async () => {
    const { publisher, announced, sent, change, builds, setDemand } = await harness();
    setDemand(true);
    let sequence = 0;
    for (let index = 0; index < 9; index += 1) sequence = await change({ "a.txt": `${index}\n` });
    const built = builds().length;
    // Neither what is announced nor what it was built against, whose bundle is kept.
    const haves = announced.slice(0, -2).map(({ commit }) => commit);
    await Promise.all([
      ...haves.slice(0, 3).map((have) => publisher.bundleFor("p1", sequence, { have })),
      ...haves.slice(1).map((have, index) => publisher.bundleFor(`other-${index}`, sequence, { have })),
    ]);
    expect(sent).toHaveLength(9);
    const thin = builds().slice(built).filter((have) => have !== "full");
    expect(thin.length).toBeLessThanOrEqual(4);
    expect(builds().slice(built).filter((have) => have === "full")).toHaveLength(1);
    expect(sent.filter(({ to, descriptor }) => to === "p1" && descriptor.prerequisite).length).toBeLessThanOrEqual(1);
    // Once they are built, the next person can have one.
    await publisher.bundleFor("p1", sequence, { have: haves.at(-1) as string });
    expect(sent.at(-1)?.descriptor.prerequisite).toBe(haves.at(-1));
  });

  it("falls back to the full bundle when the thin build fails", async () => {
    const { publisher, announced, sent, change, builds, setDemand } = await harness();
    setDemand(true);
    await change({ "a.txt": "one\n" });
    await change({ "a.txt": "two\n" });
    const first = announced[0] as WorkspaceCheckpointDescriptor;
    const sequence = await change({ "a.txt": "three\n" });
    vi.mocked(createMirrorBundle).mockRejectedValueOnce(new Error("fatal: bad object"));
    await publisher.bundleFor("p1", sequence, { have: first.commit });
    expect(builds().slice(3)).toEqual([first.commit, "full"]);
    expect(sent.map((entry) => entry.descriptor.prerequisite ?? "full")).toEqual(["full"]);
  });
});
