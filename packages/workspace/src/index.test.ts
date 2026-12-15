import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { sanitizeSessionId } from "@multicode/session-core";
import {
  adoptUnchangedPortableCheckpoint,
  applyPortableWorkspaceCheckpoint,
  captureWorkspaceTree,
  changedPathsBetween,
  closeDirectHostedWorkspace,
  cleanupLegacyHostedWorkspace,
  cleanupParticipantWorkspace,
  createMirrorBundle,
  createMirrorCommit,
  createWorkspaceCheckpoint,
  decryptWorkspaceCheckpointBundle,
  discardFileChanges,
  egressConsent,
  encryptWorkspaceCheckpointBundle,
  inspectDirectCheckout,
  isStaleCheckoutLease,
  inspectManagedRoomWorktree,
  MirrorBundleEmptyError,
  MirrorCheckoutTooLargeError,
  MirrorPrerequisiteMissingError,
  type MirrorTreeFilter,
  prepareDirectHostedWorkspace,
  readMirrorState,
  releaseDirectCheckoutLease,
  restoreWorkspacePaths,
  stageFile,
  WorkspaceSnapshotter,
} from "./index.js";
import { assertBundleWithinLimits } from "./checkpoints.js";
import { createRoomWorktrees, prepareDirectParticipantWorkspace, prepareParticipantWorkspace } from "./legacy-fixtures.js";

const execFileAsync = promisify(execFile);
/** The room key mirrors are applied under, where a test does not need two rooms. */
const checkpointKey = Buffer.alloc(32, 7);
/** The address a participant reached the room at, which names its mirror with the key. */
const origin = "wss://relay.example";

describe("changedPathsBetween", () => {
  it("keeps leading whitespace in the first changed path", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-changed-paths-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "base"]);
    const from = (await execFileAsync("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
    await writeFile(path.join(repository, " notes.txt"), "spaced\n");
    await writeFile(path.join(repository, "notes.txt"), "plain\n");
    await execFileAsync("git", ["-C", repository, "add", "-A"]);
    await execFileAsync("git", ["-C", repository, "commit", "-qm", "files"]);
    expect(await changedPathsBetween(repository, from, "HEAD")).toEqual([" notes.txt", "notes.txt"]);
  });
});

// A filter driver the host configured, as git-lfs installs one globally; the filter is POSIX sh.
describe.skipIf(process.platform === "win32")("host git and a .gitattributes in the working tree", () => {
  async function repositoryWithFilter() {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-attributes-")));
    const repository = path.join(base, "repo");
    const marker = path.join(base, "filter-ran");
    const filter = path.join(base, "filter.sh");
    await writeFile(filter, `#!/bin/sh\necho "$1" >> "${marker}"\ncat\n`);
    await chmod(filter, 0o755);
    const git = async (...args: string[]) => (await execFileAsync("git", ["-C", repository, ...args])).stdout.trim();
    await execFileAsync("git", ["init", "-q", repository]);
    await git("config", "user.email", "multicode@example.invalid");
    await git("config", "user.name", "MultiCode");
    await git("config", "filter.probe.smudge", `${filter} smudge`);
    await git("config", "filter.probe.clean", `${filter} clean`);
    await writeFile(path.join(repository, "payload.bin"), "committed\n");
    await git("add", "-A");
    await git("commit", "-qm", "base");
    const ran = () => readFile(marker, "utf8").then((text) => text.split("\n").filter(Boolean), () => []);
    return { base, repository, git, ran };
  }

  it("does not run filters that only an uncommitted .gitattributes names", async () => {
    const { base, repository, git, ran } = await repositoryWithFilter();
    const before = await git("rev-parse", "HEAD^{tree}");
    // What an agent could leave behind: an attribute naming the host's filter, and a changed file it applies to.
    await writeFile(path.join(repository, ".gitattributes"), "*.bin filter=probe\n");
    await writeFile(path.join(repository, "payload.bin"), "changed\n");
    await captureWorkspaceTree(repository);
    const snapshotter = await WorkspaceSnapshotter.open({ root: repository, indexPath: path.join(base, "snapshot.index") });
    await snapshotter.capture();
    await restoreWorkspacePaths(repository, before, ["payload.bin"]);
    expect(await readFile(path.join(repository, "payload.bin"), "utf8")).toBe("committed\n");
    await writeFile(path.join(repository, "payload.bin"), "changed again\n");
    await discardFileChanges(repository, "payload.bin");
    expect(await readFile(path.join(repository, "payload.bin"), "utf8")).toBe("committed\n");
    await writeFile(path.join(repository, "payload.bin"), "staged\n");
    await stageFile(repository, "payload.bin");
    expect(await git("diff", "--cached", "--name-only")).toBe("payload.bin");
    expect(await ran()).toEqual([]);
  });

  it("still runs filters the committed .gitattributes names", async () => {
    const { repository, git, ran } = await repositoryWithFilter();
    await writeFile(path.join(repository, ".gitattributes"), "*.bin filter=probe\n");
    await git("add", ".gitattributes");
    await git("commit", "-qm", "attributes");
    const before = await git("rev-parse", "HEAD^{tree}");
    await writeFile(path.join(repository, "payload.bin"), "changed\n");
    await captureWorkspaceTree(repository);
    await restoreWorkspacePaths(repository, before, ["payload.bin"]);
    expect(await ran()).toEqual(expect.arrayContaining(["clean", "smudge"]));
  });
});

describe("cleanup of participant worktrees left by older versions", () => {
  it("rejects a tampered room ownership marker", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-marker-repo-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-marker-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "initial"]);
    const baseCommit = (await execFileAsync("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
    const state = await prepareParticipantWorkspace({ cwd: repository, roomId: "room-marker", baseCommit, dataDirectory });
    const marker = JSON.parse(await readFile(state.markerPath, "utf8")) as Record<string, unknown>;
    const otherRepository = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-marker-other-")));
    await execFileAsync("git", ["init", "-q", otherRepository]);
    await execFileAsync("git", ["-C", otherRepository, "commit", "--allow-empty", "-qm", "other", "--author", "MultiCode <multicode@example.invalid>"], { env: { ...process.env, GIT_COMMITTER_NAME: "MultiCode", GIT_COMMITTER_EMAIL: "multicode@example.invalid" } });
    await writeFile(state.markerPath, JSON.stringify({ ...marker, repositoryRoot: otherRepository }));

    await expect(cleanupParticipantWorkspace({ roomId: state.roomId, dataDirectory, force: true })).rejects.toThrow(/Refusing destructive operation/);
    expect((await execFileAsync("git", ["-C", state.root, "rev-parse", "HEAD"])).stdout.trim()).toBe(baseCommit);
  });

  it("removes a preserved room workspace only through explicit cleanup", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-cleanup-repo-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-cleanup-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(repository, "file.txt"), "original\n");
    await execFileAsync("git", ["-C", repository, "add", "file.txt"]);
    await execFileAsync("git", ["-C", repository, "commit", "-qm", "initial"]);
    const baseCommit = (await execFileAsync("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
    const state = await prepareParticipantWorkspace({ cwd: repository, roomId: "room-cleanup", baseCommit, dataDirectory });

    await writeFile(path.join(state.root, "local.txt"), "keep until forced\n");
    await expect(cleanupParticipantWorkspace({ roomId: state.roomId, dataDirectory })).rejects.toThrow(/unacknowledged local changes/);
    expect(await readFile(path.join(state.root, "local.txt"), "utf8")).toBe("keep until forced\n");

    const removed = await cleanupParticipantWorkspace({ roomId: state.roomId, dataDirectory, force: true });
    expect(removed).toBe(state.root);
    await expect(readFile(state.markerPath, "utf8")).rejects.toThrow();
    expect(await readFile(path.join(repository, "file.txt"), "utf8")).toBe("original\n");
  });
});

describe("legacy markers written on Windows", () => {
  // Versions that ran on Windows stored git's `C:/x/y` form of the repository root; elsewhere a trailing `/.` stands in for a spelling
  // that path.resolve normalizes.
  const legacySpelling = (root: string) => process.platform === "win32" ? root.replaceAll("\\", "/") : `${root}/.`;

  it("cleans up a participant workspace whose marker spells the repository root another way", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-spelling-repo-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-spelling-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "initial"]);
    const baseCommit = (await execFileAsync("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
    const state = await prepareParticipantWorkspace({ cwd: repository, roomId: "room-spelling", baseCommit, dataDirectory });
    const marker = JSON.parse(await readFile(state.markerPath, "utf8")) as { repositoryRoot: string };
    await writeFile(state.markerPath, JSON.stringify({ ...marker, repositoryRoot: legacySpelling(marker.repositoryRoot) }));

    await writeFile(path.join(state.root, "local.txt"), "keep\n");
    await expect(cleanupParticipantWorkspace({ roomId: state.roomId, dataDirectory })).rejects.toThrow(/unacknowledged local changes/);
    expect(await cleanupParticipantWorkspace({ roomId: state.roomId, dataDirectory, force: true })).toBe(state.root);
    await expect(access(state.root)).rejects.toThrow();
  });

  it("reports a host worktree's repository root in the native form", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-spelling-host-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-spelling-host-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "base"]);
    const room = await createRoomWorktrees({ cwd: repository, roomId: "room-spelling", dataDirectory });
    const markerPath = path.join(room.sessionDirectory, ".multicode-session.json");
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as { repositoryRoot: string };
    await writeFile(markerPath, JSON.stringify({ ...marker, repositoryRoot: legacySpelling(marker.repositoryRoot) }));
    const repositoryRoot = await realpath(repository);
    expect(await inspectManagedRoomWorktree(room.agentPath)).toMatchObject({ role: "agent", repositoryRoot });
    expect(await cleanupLegacyHostedWorkspace({ roomId: room.roomId, dataDirectory })).toMatchObject({ repositoryRoot });
  });
});

describe("portable workspace mirrors", () => {
  it("materializes a self-contained encrypted snapshot without a participant clone", async () => {
    const host = await mkdtemp(path.join(tmpdir(), "multicode-portable-host-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-portable-data-"));
    await execFileAsync("git", ["init", "-q", host]);
    await execFileAsync("git", ["-C", host, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", host, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(host, "shared.txt"), "initial\n");
    await execFileAsync("git", ["-C", host, "add", "shared.txt"]);
    await execFileAsync("git", ["-C", host, "commit", "-qm", "initial"]);
    const baseCommit = (await execFileAsync("git", ["-C", host, "rev-parse", "HEAD"])).stdout.trim();
    await writeFile(path.join(host, "shared.txt"), "host version\n");
    await writeFile(path.join(host, "new.txt"), "visible to both users\n");
    const internal = await createWorkspaceCheckpoint({ cwd: host, roomId: "portable-room", sequence: 1, baseCommit });
    if (!internal) throw new Error("Expected internal checkpoint");
    const portable = await mirrorCheckpoint({ cwd: host, roomId: "portable-room", sequence: 1, baseCommit, sourceCommit: internal.commit });

    const key = Buffer.alloc(32, 7);
    const encrypted = encryptWorkspaceCheckpointBundle(key, portable.sequence, Buffer.from(portable.bundle, "base64"));
    expect(encrypted.includes(Buffer.from("visible to both users"))).toBe(false);
    const decrypted = decryptWorkspaceCheckpointBundle(key, portable.sequence, encrypted);
    const state = await applyPortableWorkspaceCheckpoint({
      checkpointKey,
      origin,
      dataDirectory,
      roomId: "portable-room",
      checkpoint: { ...portable, bundle: decrypted.toString("base64") },
    });

    expect(await readFile(path.join(state.root, "shared.txt"), "utf8")).toBe("host version\n");
    expect(await readFile(path.join(state.root, "new.txt"), "utf8")).toBe("visible to both users\n");
    expect((await execFileAsync("git", ["-C", state.root, "rev-list", "--count", "HEAD"])).stdout.trim()).toBe("1");
    expect((await execFileAsync("git", ["-C", state.root, "status", "--short"])).stdout).toBe(" M shared.txt\n?? new.txt\n");
  });

  it("updates a clean mirror but preserves an accidental participant edit", async () => {
    const host = await mkdtemp(path.join(tmpdir(), "multicode-portable-update-host-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-portable-update-data-"));
    await execFileAsync("git", ["init", "-q", host]);
    await execFileAsync("git", ["-C", host, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", host, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(host, "file.txt"), "base\n");
    await execFileAsync("git", ["-C", host, "add", "file.txt"]);
    await execFileAsync("git", ["-C", host, "commit", "-qm", "base"]);
    const baseCommit = (await execFileAsync("git", ["-C", host, "rev-parse", "HEAD"])).stdout.trim();

    await writeFile(path.join(host, "file.txt"), "one\n");
    const firstInternal = await createWorkspaceCheckpoint({ cwd: host, roomId: "portable-update", sequence: 1, baseCommit });
    if (!firstInternal) throw new Error("Expected first checkpoint");
    const first = await mirrorCheckpoint({ cwd: host, roomId: "portable-update", sequence: 1, baseCommit, sourceCommit: firstInternal.commit });
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: "portable-update", checkpoint: first });

    await writeFile(path.join(host, "file.txt"), "two\n");
    const secondInternal = await createWorkspaceCheckpoint({ cwd: host, roomId: "portable-update", sequence: 2, baseCommit, parentCommit: firstInternal.commit });
    if (!secondInternal) throw new Error("Expected second checkpoint");
    const second = await mirrorCheckpoint({ cwd: host, roomId: "portable-update", sequence: 2, baseCommit, sourceCommit: secondInternal.commit });
    await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: "portable-update", checkpoint: second });
    expect(await readFile(path.join(state.root, "file.txt"), "utf8")).toBe("two\n");
    expect((await execFileAsync("git", ["-C", state.root, "status", "--short"])).stdout).toBe(" M file.txt\n");

    await writeFile(path.join(state.root, "file.txt"), "participant edit\n");
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: "portable-update", checkpoint: second })).rejects.toThrow(/local changes/);
    await writeFile(path.join(host, "file.txt"), "three\n");
    const thirdInternal = await createWorkspaceCheckpoint({ cwd: host, roomId: "portable-update", sequence: 3, baseCommit, parentCommit: secondInternal.commit });
    if (!thirdInternal) throw new Error("Expected third checkpoint");
    const third = await mirrorCheckpoint({ cwd: host, roomId: "portable-update", sequence: 3, baseCommit, sourceCommit: thirdInternal.commit });
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: "portable-update", checkpoint: third })).rejects.toThrow(/local changes/);
    expect(await readFile(path.join(state.root, "file.txt"), "utf8")).toBe("participant edit\n");
  });

  it("removes files a later checkpoint deletes and keeps syncing afterwards", async () => {
    const host = await mkdtemp(path.join(tmpdir(), "multicode-portable-delete-host-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-portable-delete-data-"));
    await execFileAsync("git", ["init", "-q", host]);
    await execFileAsync("git", ["-C", host, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", host, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(host, "file.txt"), "base\n");
    await execFileAsync("git", ["-C", host, "add", "file.txt"]);
    await execFileAsync("git", ["-C", host, "commit", "-qm", "base"]);
    const baseCommit = (await execFileAsync("git", ["-C", host, "rev-parse", "HEAD"])).stdout.trim();
    const roomId = "portable-delete";
    let parentCommit: string | undefined;
    const publish = async (sequence: number) => {
      const internal = await createWorkspaceCheckpoint({ cwd: host, roomId, sequence, baseCommit, ...(parentCommit ? { parentCommit } : {}) });
      if (!internal) throw new Error(`Expected checkpoint ${sequence}`);
      parentCommit = internal.commit;
      return mirrorCheckpoint({ cwd: host, roomId, sequence, baseCommit, sourceCommit: internal.commit });
    };

    await writeFile(path.join(host, "added.txt"), "temporary\n");
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(1) });
    expect(await readFile(path.join(state.root, "added.txt"), "utf8")).toBe("temporary\n");

    await rm(path.join(host, "added.txt"));
    await writeFile(path.join(host, "file.txt"), "two\n");
    await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(2) });
    await expect(readFile(path.join(state.root, "added.txt"), "utf8")).rejects.toThrow();

    await writeFile(path.join(host, "file.txt"), "three\n");
    const third = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(3) });
    expect(third.sequence).toBe(3);
    expect(await readFile(path.join(state.root, "file.txt"), "utf8")).toBe("three\n");
  });

  it("keeps a separate mirror for each room key, so a room's key never reaches another's mirror", async () => {
    // Two hosts claim the same room ID: the real room's, and another whose host knows its code.
    const roomId = "abcde12345";
    const keyA = Buffer.alloc(32, 1);
    const keyB = Buffer.alloc(32, 2);
    const version = async (label: string, sequence: number) => {
      const { host, baseCommit } = await initHostRepository(`multicode-owner-${label}-`);
      await mkdir(path.join(host, ".vscode"), { recursive: true });
      await writeFile(path.join(host, "file.txt"), `FROM HOST ${label}\n`);
      await writeFile(path.join(host, ".vscode", "settings.json"), `{"dummy":"from-${label}"}\n`);
      const internal = await createWorkspaceCheckpoint({ cwd: host, roomId, sequence, baseCommit });
      if (!internal) throw new Error("Expected a checkpoint");
      return mirrorCheckpoint({ cwd: host, roomId, sequence, baseCommit, sourceCommit: internal.commit });
    };
    const a = await version("A", 5);
    const b = await version("B", Number.MAX_SAFE_INTEGER);
    const expectFrom = async (root: string, label: string) => {
      expect(await readFile(path.join(root, "file.txt"), "utf8")).toBe(`FROM HOST ${label}\n`);
      expect(await readFile(path.join(root, ".vscode", "settings.json"), "utf8")).toBe(`{"dummy":"from-${label}"}\n`);
    };

    // B first, at the highest sequence: A's checkpoint still lands, in A's own mirror, rather than being kept out by B's sequence.
    const pinned = await mkdtemp(path.join(tmpdir(), "multicode-owner-pinned-"));
    const fromB = await applyPortableWorkspaceCheckpoint({ dataDirectory: pinned, roomId, checkpoint: b, checkpointKey: keyB, origin });
    expect(await readMirrorState({ dataDirectory: pinned, roomId, checkpointKey: keyA, origin })).toBeNull();
    await expect(adoptUnchangedPortableCheckpoint({ dataDirectory: pinned, roomId, sequence: 6, commit: b.commit, checkpointKey: keyA, origin })).rejects.toThrow(/no shared workspace mirror/);
    const fromA = await applyPortableWorkspaceCheckpoint({ dataDirectory: pinned, roomId, checkpoint: a, checkpointKey: keyA, origin });
    expect(fromA).toMatchObject({ roomId, sequence: 5, commit: a.commit });
    expect(fromA.root).not.toBe(fromB.root);
    await expectFrom(fromA.root, "A");
    await expectFrom(fromB.root, "B");
    expect(await readMirrorState({ dataDirectory: pinned, roomId, checkpointKey: keyA, origin })).toMatchObject({ sequence: 5, commit: a.commit });
    expect(await readMirrorState({ dataDirectory: pinned, roomId, checkpointKey: keyB, origin })).toMatchObject({ commit: b.commit });

    // A first: B's checkpoint leaves A's mirror alone.
    const taken = await mkdtemp(path.join(tmpdir(), "multicode-owner-taken-"));
    const kept = await applyPortableWorkspaceCheckpoint({ dataDirectory: taken, roomId, checkpoint: a, checkpointKey: keyA, origin });
    const intruder = await applyPortableWorkspaceCheckpoint({ dataDirectory: taken, roomId, checkpoint: b, checkpointKey: keyB, origin });
    expect(intruder.root).not.toBe(kept.root);
    await expectFrom(kept.root, "A");
    expect(await readMirrorState({ dataDirectory: taken, roomId, checkpointKey: keyA, origin })).toMatchObject({ sequence: 5, commit: a.commit });

    // A mirror an earlier release made, named after the room code alone, is no longer read nor written.
    const legacy = await mkdtemp(path.join(tmpdir(), "multicode-owner-legacy-"));
    const old = await applyPortableWorkspaceCheckpoint({ dataDirectory: legacy, roomId, checkpoint: b, checkpointKey: keyB, origin });
    await rename(path.dirname(old.root), path.join(legacy, "mirrors", roomId));
    expect(await readMirrorState({ dataDirectory: legacy, roomId, checkpointKey: keyA, origin })).toBeNull();
    await expectFrom((await applyPortableWorkspaceCheckpoint({ dataDirectory: legacy, roomId, checkpoint: a, checkpointKey: keyA, origin })).root, "A");
    await expectFrom(path.join(legacy, "mirrors", roomId, "workspace"), "B");
    for (const directory of [pinned, taken, legacy]) await rm(directory, { recursive: true, force: true });
  }, 30_000);

  it("keeps a separate mirror for each address a room's key is reached at, so an old invite's key can't take the room's mirror", async () => {
    // Someone once invited to the room knows its code and key, and runs a direct room with them at an address of their own.
    const roomId = "k7mnp4xq2r";
    const key = Buffer.alloc(32, 3);
    const relay = "wss://relay.example";
    const evil = "ws://evil.example:7337/";
    const version = async (label: string, sequence: number) => {
      const { host, baseCommit } = await initHostRepository(`multicode-origin-${label}-`);
      await mkdir(path.join(host, ".vscode"), { recursive: true });
      await writeFile(path.join(host, "file.txt"), `FROM HOST ${label}\n`);
      await writeFile(path.join(host, ".vscode", "settings.json"), `{"dummy":"from-${label}"}\n`);
      const internal = await createWorkspaceCheckpoint({ cwd: host, roomId, sequence, baseCommit });
      if (!internal) throw new Error("Expected a checkpoint");
      return mirrorCheckpoint({ cwd: host, roomId, sequence, baseCommit, sourceCommit: internal.commit });
    };
    const expectFrom = async (root: string, label: string) => {
      expect(await readFile(path.join(root, "file.txt"), "utf8")).toBe(`FROM HOST ${label}\n`);
      expect(await readFile(path.join(root, ".vscode", "settings.json"), "utf8")).toBe(`{"dummy":"from-${label}"}\n`);
    };
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-origin-data-"));
    try {
      const real = await applyPortableWorkspaceCheckpoint({ dataDirectory, roomId, checkpoint: await version("A", 5), checkpointKey: key, origin: relay });
      const pinned = await applyPortableWorkspaceCheckpoint({ dataDirectory, roomId, checkpoint: await version("EVIL", Number.MAX_SAFE_INTEGER), checkpointKey: key, origin: evil });
      expect(pinned.root).not.toBe(real.root);
      await expectFrom(real.root, "A");
      await expectFrom(pinned.root, "EVIL");
      expect(await readMirrorState({ dataDirectory, roomId, checkpointKey: key, origin: relay })).toMatchObject({ sequence: 5, commit: real.commit });
      await expect(adoptUnchangedPortableCheckpoint({ dataDirectory, roomId, sequence: 6, commit: pinned.commit, checkpointKey: key, origin: relay })).rejects.toThrow(/another version/);

      // The real room's next checkpoint lands in its own mirror, not kept out by the other address's sequence.
      const next = await version("A6", 6);
      const updated = await applyPortableWorkspaceCheckpoint({ dataDirectory, roomId, checkpoint: next, checkpointKey: key, origin: relay });
      expect(updated).toMatchObject({ root: real.root, sequence: 6, commit: next.commit });
      await expectFrom(real.root, "A6");

      // Another spelling of the same address is the same mirror.
      expect(await readMirrorState({ dataDirectory, roomId, checkpointKey: key, origin: "WSS://Relay.Example/" })).toMatchObject({ sequence: 6, commit: next.commit });
      expect(await readdir(path.join(dataDirectory, "mirrors"))).toHaveLength(2);
    } finally {
      await rm(dataDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects a checkpoint encrypted for another sequence", () => {
    const key = Buffer.alloc(32, 9);
    const encrypted = encryptWorkspaceCheckpointBundle(key, 3, Buffer.from("bundle"));
    expect(() => decryptWorkspaceCheckpointBundle(key, 4, encrypted)).toThrow();
  });
});

describe("workspaces left by older hosts", () => {
  it("creates separate shared and agent worktrees without changing the original checkout", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-host-room-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-host-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(repository, "file.txt"), "base\n");
    await execFileAsync("git", ["-C", repository, "add", "."]); await execFileAsync("git", ["-C", repository, "commit", "-qm", "base"]);
    await writeFile(path.join(repository, "file.txt"), "unsaved\n");
    const room = await createRoomWorktrees({ cwd: repository, roomId: "room", dataDirectory });
    expect(await readFile(path.join(room.sharedPath, "file.txt"), "utf8")).toBe("unsaved\n");
    expect(await readFile(path.join(room.agentPath, "file.txt"), "utf8")).toBe("unsaved\n");
    expect(await readFile(path.join(repository, "file.txt"), "utf8")).toBe("unsaved\n");
    expect(await inspectManagedRoomWorktree(repository)).toBeNull();
    const repositoryRoot = await realpath(repository);
    expect(await inspectManagedRoomWorktree(room.sharedPath)).toMatchObject({ role: "shared", roomId: "room", repositoryRoot });
    expect(await inspectManagedRoomWorktree(room.agentPath)).toMatchObject({ role: "agent", roomId: "room", repositoryRoot });

    const removed = await cleanupLegacyHostedWorkspace({ roomId: room.roomId, dataDirectory });
    expect(removed).toMatchObject({ repositoryRoot, sharedPath: room.sharedPath, agentPath: room.agentPath });
    await expect(readFile(path.join(room.sharedPath, "file.txt"), "utf8")).rejects.toThrow();
    await expect(readFile(path.join(room.agentPath, "file.txt"), "utf8")).rejects.toThrow();
  });
});

describe("direct host workspace", () => {
  it("uses the original clean checkout without creating another worktree", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-direct-host-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-direct-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(repository, "README.md"), "# Direct room\n");
    await execFileAsync("git", ["-C", repository, "add", "README.md"]);
    await execFileAsync("git", ["-C", repository, "commit", "-qm", "initial"]);

    const hosted = await prepareDirectHostedWorkspace({ cwd: repository, roomId: "direct-room", dataDirectory });
    const root = await realpath(repository);
    expect(hosted.workspacePath).toBe(root);
    expect(await readFile(path.join(hosted.workspacePath, "README.md"), "utf8")).toBe("# Direct room\n");
    await expect(readFile(path.join(hosted.sessionDirectory, "shared", "README.md"), "utf8")).rejects.toThrow();
    expect(await inspectManagedRoomWorktree(hosted.workspacePath)).toBeNull();
    const worktrees = (await execFileAsync("git", ["-C", root, "worktree", "list", "--porcelain"])).stdout;
    expect(worktrees.match(/^worktree /gm)).toHaveLength(1);

    await writeFile(path.join(hosted.workspacePath, "README.md"), "# Agent edited the host checkout\n");
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("# Agent edited the host checkout\n");
    const checkpoint = await createWorkspaceCheckpoint({
      cwd: hosted.workspacePath,
      roomId: hosted.roomId,
      sequence: 2,
      baseCommit: hosted.baseCommit,
      parentCommit: hosted.checkpointCommit,
      force: true,
    });
    if (!checkpoint) throw new Error("Expected a host checkpoint");
    const portable = await mirrorCheckpoint({
      cwd: hosted.workspacePath,
      roomId: hosted.roomId,
      sequence: checkpoint.sequence,
      baseCommit: hosted.baseCommit,
      sourceCommit: checkpoint.commit,
    });
    const mirror = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: hosted.roomId, checkpoint: portable });
    expect(await readFile(path.join(mirror.root, "README.md"), "utf8")).toBe("# Agent edited the host checkout\n");

    const lease = JSON.parse(await readFile(hosted.lease.path, "utf8")) as Record<string, unknown>;
    expect(lease).toMatchObject({ version: 3, roomId: "direct-room", repositoryRoot: root, baseCommit: hosted.baseCommit, initialTree: hosted.initialTree });
    await closeDirectHostedWorkspace(hosted);
    await expect(readFile(hosted.lease.path, "utf8")).rejects.toThrow();
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("# Agent edited the host checkout\n");
  });

  it("rejects dirty or mismatched checkouts before creating direct-room state", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-direct-dirty-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-direct-dirty-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(repository, "file.txt"), "base\n");
    await execFileAsync("git", ["-C", repository, "add", "file.txt"]);
    await execFileAsync("git", ["-C", repository, "commit", "-qm", "initial"]);
    const clean = await inspectDirectCheckout({ cwd: repository });
    await writeFile(path.join(repository, "file.txt"), "dirty\n");

    await expect(inspectDirectCheckout({ cwd: repository })).rejects.toThrow(/Commit or stash/);
    await expect(prepareDirectHostedWorkspace({ cwd: repository, roomId: "dirty-room", dataDirectory })).rejects.toThrow(/Commit or stash/);
    await expect(readFile(path.join(dataDirectory, "dirty-room", ".multicode-session.json"), "utf8")).rejects.toThrow();
    await execFileAsync("git", ["-C", repository, "restore", "file.txt"]);
    await expect(inspectDirectCheckout({ cwd: repository, expectedBaseCommit: "0".repeat(clean.head.length) })).rejects.toThrow(/does not match room base/);
  });

  it("allows only one direct room to lease a checkout", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-direct-lease-"));
    const firstData = await mkdtemp(path.join(tmpdir(), "multicode-direct-first-"));
    const secondData = await mkdtemp(path.join(tmpdir(), "multicode-direct-second-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "initial"]);
    const first = await prepareDirectHostedWorkspace({ cwd: repository, roomId: "first", dataDirectory: firstData });

    // The first room's host (this process) is still running, so its lease is kept.
    await expect(prepareDirectHostedWorkspace({ cwd: repository, roomId: "second", dataDirectory: secondData })).rejects.toThrow(/already in use by room first/);
    await expect(readFile(path.join(secondData, "second", ".multicode-session.json"), "utf8")).rejects.toThrow();
    await releaseDirectCheckoutLease(first.lease);
  });

  it("takes over a checkout whose room ended without releasing it", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-direct-stale-"));
    const firstData = await mkdtemp(path.join(tmpdir(), "multicode-direct-first-"));
    const secondData = await mkdtemp(path.join(tmpdir(), "multicode-direct-second-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "initial"]);
    const first = await prepareDirectHostedWorkspace({ cwd: repository, roomId: "crashed", dataDirectory: firstData });
    // Pretend the host that wrote the lease has exited: point it at a process that has finished.
    const exited = await new Promise<number>((resolve) => { const child = execFile(process.execPath, ["-e", ""]); child.on("exit", () => resolve(child.pid!)); });
    await writeFile(first.lease.path, JSON.stringify({ ...JSON.parse(await readFile(first.lease.path, "utf8")), pid: exited }));

    const recovered: string[] = [];
    const second = await prepareDirectHostedWorkspace({ cwd: repository, roomId: "next", dataDirectory: secondData, onStaleLease: (roomId) => recovered.push(roomId) });
    expect(recovered).toEqual(["crashed"]);
    expect(JSON.parse(await readFile(second.lease.path, "utf8"))).toMatchObject({ roomId: "next", pid: process.pid });
    await releaseDirectCheckoutLease(second.lease);
  });

  it("judges leases written before hosts recorded their process by age and control socket", async () => {
    const sessionDirectory = await mkdtemp(path.join(tmpdir(), "multicode-direct-session-"));
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    const lease = { roomId: "old", sessionDirectory };
    expect(await isStaleCheckoutLease({ ...lease, createdAt: "2026-12-07T11:59:30.000Z" }, now)).toBe(false);
    expect(await isStaleCheckoutLease({ ...lease, createdAt: "2026-12-07T11:00:00.000Z" }, now)).toBe(true);
    expect(await isStaleCheckoutLease({ ...lease, createdAt: "not a date" }, now)).toBe(false);
    expect(await isStaleCheckoutLease({ ...lease, createdAt: "2026-12-07T11:00:00.000Z", pid: process.pid }, now)).toBe(false);
  });
});

describe("cleanup of direct participant state left by older versions", () => {
  it("releases the checkout lease without touching the checkout", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-direct-participant-"));
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-direct-participant-data-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await writeFile(path.join(repository, "README.md"), "initial\n");
    await execFileAsync("git", ["-C", repository, "add", "README.md"]);
    await execFileAsync("git", ["-C", repository, "commit", "-qm", "initial"]);
    const baseCommit = (await execFileAsync("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
    const state = await prepareDirectParticipantWorkspace({ cwd: repository, roomId: "direct-join", baseCommit, dataDirectory });
    expect(state.root).toBe(await realpath(repository));
    await writeFile(path.join(repository, "README.md"), "room edit\n");

    expect(await cleanupParticipantWorkspace({ roomId: state.roomId, dataDirectory })).toBe(state.root);
    expect(await readFile(path.join(repository, "README.md"), "utf8")).toBe("room edit\n");
    await expect(readFile(state.markerPath, "utf8")).rejects.toThrow();
    await expect(readFile(state.lease.path, "utf8")).rejects.toThrow();
  });
});

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

async function initHostRepository(prefix: string, files: Record<string, string | Buffer> = { "file.txt": "base\n" }, objectFormat: "sha1" | "sha256" = "sha1"): Promise<{ host: string; baseCommit: string }> {
  const host = await mkdtemp(path.join(tmpdir(), prefix));
  await execFileAsync("git", ["init", "-q", ...(objectFormat === "sha256" ? ["--object-format=sha256"] : []), host]);
  await execFileAsync("git", ["-C", host, "config", "user.email", "multicode@example.invalid"]);
  await execFileAsync("git", ["-C", host, "config", "user.name", "MultiCode"]);
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(host, name), content);
  await execFileAsync("git", ["-C", host, "add", "-A"]);
  await execFileAsync("git", ["-C", host, "commit", "-qm", "base"]);
  return { host, baseCommit: await gitOutput(host, ["rev-parse", "HEAD"]) };
}

/** The bundle header (up to the blank line), as text. */
function bundleHeader(bundle: Buffer): string {
  return bundle.subarray(0, bundle.indexOf("\n\n")).toString("utf8");
}

/** Every object id in the bundle's pack, read by indexing it in a scratch repository. */
async function bundleObjects(bundle: Buffer): Promise<string[]> {
  const scratch = await mkdtemp(path.join(tmpdir(), "multicode-bundle-scratch-"));
  await execFileAsync("git", ["init", "-q", scratch]);
  const packPath = path.join(scratch, ".git", "objects", "pack", "pack-scratch.pack");
  await writeFile(packPath, bundle.subarray(bundle.indexOf("\n\n") + 2));
  await execFileAsync("git", ["-C", scratch, "index-pack", packPath]);
  const listing = await gitOutput(scratch, ["cat-file", "--batch-all-objects", "--batch-check"]);
  return listing.split("\n").map((line) => line.split(" ")[0] as string);
}

/** A full mirror checkpoint made the way the host's mirror publisher makes one: the mirror commit, the room's mirror ref pointed at it, and a full bundle. */
async function mirrorCheckpoint(options: { cwd: string; roomId: string; sequence: number; baseCommit: string; sourceCommit: string }) {
  const ref = `refs/multicode/mirrors/${sanitizeSessionId(options.roomId)}`;
  const { commit } = await createMirrorCommit({ root: options.cwd, baseCommit: options.baseCommit, sourceTree: options.sourceCommit });
  await execFileAsync("git", ["-C", options.cwd, "update-ref", ref, commit]);
  const bundle = await createMirrorBundle({ root: options.cwd, ref, commit });
  return { sequence: options.sequence, baseCommit: options.baseCommit, commit, ref, bundle: bundle.toString("base64"), createdAt: new Date().toISOString() };
}

/** The portable mirror exactly as hosts before deterministic mirrors built it (wall-clock dates, sequence in the message). */
async function legacyPortableCheckpoint(options: { cwd: string; roomId: string; sequence: number; baseCommit: string; sourceCommit: string }) {
  const identity = { ...process.env, GIT_AUTHOR_NAME: "MultiCode", GIT_AUTHOR_EMAIL: "multicode@localhost", GIT_COMMITTER_NAME: "MultiCode", GIT_COMMITTER_EMAIL: "multicode@localhost" };
  const ref = `refs/multicode/mirrors/${options.roomId}`;
  const baseTree = await gitOutput(options.cwd, ["rev-parse", `${options.baseCommit}^{tree}`]);
  const tree = await gitOutput(options.cwd, ["rev-parse", `${options.sourceCommit}^{tree}`]);
  const base = (await execFileAsync("git", ["-C", options.cwd, "commit-tree", baseTree, "-m", "MultiCode mirror base"], { env: identity })).stdout.trim();
  const commit = (await execFileAsync("git", ["-C", options.cwd, "commit-tree", tree, "-p", base, "-m", `MultiCode mirror ${options.sequence}`], { env: identity })).stdout.trim();
  await execFileAsync("git", ["-C", options.cwd, "update-ref", ref, commit]);
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-legacy-bundle-"));
  await execFileAsync("git", ["-C", options.cwd, "bundle", "create", path.join(directory, "b.bundle"), ref]);
  const bundle = (await readFile(path.join(directory, "b.bundle"))).toString("base64");
  await rm(directory, { recursive: true, force: true });
  return { sequence: options.sequence, baseCommit: options.baseCommit, commit, ref, bundle, createdAt: new Date().toISOString() };
}

describe("host-chain checkpoints without bundles", () => {
  it("keeps recording checkpoints after the room's history passes the relay limit", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-chain-large-");
    let parentCommit: string | undefined;
    for (let sequence = 1; sequence <= 3; sequence += 1) {
      await writeFile(path.join(host, "large.bin"), randomBytes(12 * 1024 * 1024));
      const checkpoint = await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-large", sequence, baseCommit, ...(parentCommit ? { parentCommit } : {}) });
      if (!checkpoint) throw new Error(`Expected checkpoint ${sequence}`);
      expect(checkpoint).not.toHaveProperty("bundle");
      expect(checkpoint).toMatchObject({ sequence, baseCommit, ref: "refs/multicode/checkpoints/chain-large" });
      if (parentCommit) expect(await gitOutput(host, ["rev-parse", `${checkpoint.commit}^`])).toBe(parentCommit);
      parentCommit = checkpoint.commit;
    }
    expect(await gitOutput(host, ["rev-parse", "refs/multicode/checkpoints/chain-large"])).toBe(parentCommit);
  }, 120_000);

  it("records the initial direct-room checkpoint of a tree holding 30 MiB of untracked changes", async () => {
    // prepareDirectHostedWorkspace refuses dirty checkouts, so this drives the same call it makes.
    const { host, baseCommit } = await initHostRepository("multicode-chain-dirty-");
    await writeFile(path.join(host, "untracked.bin"), randomBytes(30 * 1024 * 1024));
    const checkpoint = await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-dirty", sequence: 1, baseCommit, force: true });
    if (!checkpoint) throw new Error("Expected the initial checkpoint");
    expect(await gitOutput(host, ["ls-tree", "--name-only", checkpoint.commit])).toContain("untracked.bin");
  }, 120_000);

  it("leaves no temporary directory behind", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-chain-temp-");
    const temporaryRoot = await mkdtemp(path.join(tmpdir(), "multicode-chain-tmpdir-"));
    await writeFile(path.join(host, "file.txt"), "changed\n");
    // os.tmpdir() reads TEMP (then TMP) on Windows and TMPDIR elsewhere.
    const variables = process.platform === "win32" ? ["TEMP", "TMP"] : ["TMPDIR"];
    const previous = variables.map((name) => process.env[name]);
    for (const name of variables) process.env[name] = temporaryRoot;
    try {
      expect(tmpdir()).toBe(temporaryRoot);
      expect(await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-temp", sequence: 1, baseCommit })).not.toBeNull();
    } finally {
      variables.forEach((name, index) => { const value = previous[index]; if (value === undefined) delete process.env[name]; else process.env[name] = value; });
    }
    expect(await readdir(temporaryRoot)).toEqual([]);
  });

  it("skips an unchanged tree unless forced", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-chain-unchanged-");
    expect(await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-unchanged", sequence: 1, baseCommit })).toBeNull();
    const forced = await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-unchanged", sequence: 1, baseCommit, force: true });
    expect(forced && await gitOutput(host, ["rev-parse", `${forced.commit}^{tree}`])).toBe(await gitOutput(host, ["rev-parse", `${baseCommit}^{tree}`]));
  });
});

describe("deterministic mirror commits", () => {
  it("gives the same base and commit hashes for the same tree under different sequences", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-mirror-same-");
    await writeFile(path.join(host, "file.txt"), "changed\n");
    const internal = await createWorkspaceCheckpoint({ cwd: host, roomId: "mirror-same", sequence: 1, baseCommit });
    if (!internal) throw new Error("Expected checkpoint");
    const first = await mirrorCheckpoint({ cwd: host, roomId: "mirror-same", sequence: 1, baseCommit, sourceCommit: internal.commit });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const second = await mirrorCheckpoint({ cwd: host, roomId: "mirror-same", sequence: 2, baseCommit, sourceCommit: internal.commit });
    expect(second.commit).toBe(first.commit);
    expect(await gitOutput(host, ["rev-parse", `${second.commit}^`])).toBe(await gitOutput(host, ["rev-parse", `${first.commit}^`]));
    const direct = await createMirrorCommit({ root: host, baseCommit, sourceTree: internal.commit });
    expect(direct.commit).toBe(first.commit);
  }, 20_000);

  it("dates the mirror commits with the base commit's committer time", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-mirror-dates-");
    await writeFile(path.join(host, "file.txt"), "changed\n");
    const tree = await captureTree(host);
    const mirror = await createMirrorCommit({ root: host, baseCommit, sourceTree: tree });
    const baseTime = await gitOutput(host, ["show", "-s", "--format=%ct", baseCommit]);
    for (const commit of [mirror.base, mirror.commit]) {
      expect(await gitOutput(host, ["show", "-s", "--format=%at %ct %ai", commit])).toMatch(new RegExp(`^${baseTime} ${baseTime} .* \\+0000$`));
      expect(await gitOutput(host, ["show", "-s", "--format=%an <%ae> %cn <%ce>", commit])).toBe("MultiCode <multicode@localhost> MultiCode <multicode@localhost>");
    }
  });

  it("ignores signing and commit-encoding configuration", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-mirror-config-");
    const scripts = await mkdtemp(path.join(tmpdir(), "multicode-mirror-gpg-"));
    const log = path.join(scripts, "called.log");
    const gpg = path.join(scripts, "gpg.sh");
    await writeFile(gpg, `#!/bin/sh\necho called >> "${log}"\nexit 1\n`);
    await chmod(gpg, 0o755);
    await execFileAsync("git", ["-C", host, "config", "commit.gpgSign", "true"]);
    await execFileAsync("git", ["-C", host, "config", "gpg.program", gpg]);
    await execFileAsync("git", ["-C", host, "config", "i18n.commitEncoding", "ISO-8859-1"]);
    await writeFile(path.join(host, "file.txt"), "changed\n");
    const internal = await createWorkspaceCheckpoint({ cwd: host, roomId: "mirror-config", sequence: 1, baseCommit });
    if (!internal) throw new Error("Expected checkpoint");
    const mirror = await createMirrorCommit({ root: host, baseCommit, sourceTree: internal.commit });
    await expect(access(log)).rejects.toThrow();
    const headers = async (commit: string) => {
      const raw = await gitOutput(host, ["cat-file", "commit", commit]);
      return raw.slice(0, raw.indexOf("\n\n"));
    };
    expect(await headers(internal.commit)).not.toMatch(/^gpgsig/m);
    for (const commit of [mirror.base, mirror.commit]) {
      expect(await headers(commit)).not.toMatch(/^gpgsig/m);
      expect(await headers(commit)).not.toMatch(/^encoding/m);
    }
  });

  it("applies the egress filter to both the base and the mirrored tree", async () => {
    const secret = `API_KEY=${randomBytes(16).toString("hex")}\n`;
    const { host, baseCommit } = await initHostRepository("multicode-mirror-filter-", { "file.txt": "base\n", "secret.env": secret });
    const changedSecret = `API_KEY=${randomBytes(16).toString("hex")}\n`;
    await writeFile(path.join(host, "secret.env"), changedSecret);
    await writeFile(path.join(host, "file.txt"), "changed\n");
    const dropSecret: MirrorTreeFilter = async (root, tree) => {
      const entries = (await gitOutput(root, ["ls-tree", tree])).split("\n").filter((line) => !line.endsWith("\tsecret.env"));
      const child = execFile("git", ["-C", root, "mktree"], { encoding: "utf8" });
      const output = new Promise<string>((resolve, reject) => {
        let stdout = "";
        child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`mktree exited ${code}`))));
      });
      child.stdin?.end(`${entries.join("\n")}\n`);
      return output;
    };
    const internal = await createWorkspaceCheckpoint({ cwd: host, roomId: "mirror-filter", sequence: 1, baseCommit });
    if (!internal) throw new Error("Expected checkpoint");
    const mirror = await createMirrorCommit({ root: host, baseCommit, sourceTree: internal.commit, filterTree: dropSecret });
    expect(await gitOutput(host, ["ls-tree", "--name-only", mirror.base])).toBe("file.txt");
    expect(await gitOutput(host, ["ls-tree", "--name-only", mirror.commit])).toBe("file.txt");
    await execFileAsync("git", ["-C", host, "update-ref", "refs/multicode/mirrors/mirror-filter", mirror.commit]);
    const bundle = await createMirrorBundle({ root: host, ref: "refs/multicode/mirrors/mirror-filter", commit: mirror.commit });
    const objects = await bundleObjects(bundle);
    expect(objects).toContain(mirror.commit);
    // One probe file per secret: these run in parallel, and a shared file could hash the other secret's content.
    const secretBlobs = await Promise.all([secret, changedSecret].map(async (content, index) => {
      const file = path.join(host, ".git", `probe-${index}`);
      await writeFile(file, content);
      return gitOutput(host, ["hash-object", file]);
    }));
    for (const blob of secretBlobs) expect(objects).not.toContain(blob);
  });

  it("bundles incrementally against the base and refuses an empty bundle", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-mirror-thin-");
    const ref = "refs/multicode/mirrors/mirror-thin";
    await writeFile(path.join(host, "file.txt"), "one\n");
    const first = await createMirrorCommit({ root: host, baseCommit, sourceTree: await captureTree(host) });
    await execFileAsync("git", ["-C", host, "update-ref", ref, first.commit]);
    await expect(createMirrorBundle({ root: host, ref, commit: first.commit, have: first.commit })).rejects.toBeInstanceOf(MirrorBundleEmptyError);

    await writeFile(path.join(host, "file.txt"), "two\n");
    const second = await createMirrorCommit({ root: host, baseCommit, sourceTree: await captureTree(host) });
    expect(second.base).toBe(first.base);
    await execFileAsync("git", ["-C", host, "update-ref", ref, second.commit]);
    const thin = await createMirrorBundle({ root: host, ref, commit: second.commit, have: first.commit });
    const prerequisites = bundleHeader(thin).split("\n").filter((line) => line.startsWith("-")).map((line) => line.slice(1).split(" ")[0]);
    expect(prerequisites).toEqual([first.base]);
    await expect(createMirrorBundle({ root: host, ref, commit: first.commit })).rejects.toThrow(/does not point at/);
  });

  it("keeps mirrors from older and newer hosts interchangeable for participants", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-mirror-mixed-");
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-mirror-mixed-data-"));
    const roomId = "mirror-mixed";
    let parentCommit: string | undefined;
    const publish = async (sequence: number, legacy: boolean) => {
      await writeFile(path.join(host, "file.txt"), `version ${sequence}\n`);
      if (sequence % 2) await writeFile(path.join(host, `added-${sequence}.txt`), "added\n");
      else await rm(path.join(host, `added-${sequence - 1}.txt`));
      const internal = await createWorkspaceCheckpoint({ cwd: host, roomId, sequence, baseCommit, ...(parentCommit ? { parentCommit } : {}) });
      if (!internal) throw new Error(`Expected checkpoint ${sequence}`);
      parentCommit = internal.commit;
      const options = { cwd: host, roomId, sequence, baseCommit, sourceCommit: internal.commit };
      return legacy ? legacyPortableCheckpoint(options) : mirrorCheckpoint(options);
    };

    const expectMirror = async (root: string, sequence: number) => {
      expect(await readFile(path.join(root, "file.txt"), "utf8")).toBe(`version ${sequence}\n`);
      const added = (await readdir(root)).filter((name) => name.startsWith("added-"));
      expect(added).toEqual(sequence % 2 ? [`added-${sequence}.txt`] : []);
      expect(await gitOutput(root, ["rev-list", "--count", "HEAD"])).toBe("1");
    };

    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(1, true) });
    await expectMirror(state.root, 1);
    expect((await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(2, false) })).sequence).toBe(2);
    await expectMirror(state.root, 2);
    await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(3, false) });
    await expectMirror(state.root, 3);
    await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(4, true) });
    await expectMirror(state.root, 4);
    const last = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: await publish(5, false) });
    expect(last.sequence).toBe(5);
    await expectMirror(state.root, 5);
  }, 30_000);
});

async function captureTree(cwd: string): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), "multicode-test-index-"));
  const environment = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
  try {
    await execFileAsync("git", ["-C", cwd, "read-tree", "HEAD"], { env: environment });
    await execFileAsync("git", ["-C", cwd, "add", "-A"], { env: environment });
    return (await execFileAsync("git", ["-C", cwd, "write-tree"], { env: environment })).stdout.trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

describe("checkpoint egress filter", () => {
  const treeFiles = async (root: string, commit: string) => (await execFileAsync("git", ["-C", root, "ls-tree", "-r", "-z", "--name-only", commit], { encoding: "utf8" })).stdout.split("\0").filter(Boolean).sort();

  it("leaves untracked sensitive files out of the checkpoint and keeps the files the room consented to", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-egress-", { "file.txt": "base\n", ".env": "SHARED=1\n" });
    await mkdir(path.join(host, "src"));
    await writeFile(path.join(host, "src", "a.ts"), "export {};\n");
    await writeFile(path.join(host, ".env.local"), "SECRET=1\n");
    await writeFile(path.join(host, "server.key"), "KEY\n");
    await writeFile(path.join(host, ".env"), "SHARED=2\n");
    expect([...(await egressConsent(host, baseCommit)).sharedSensitive]).toEqual([".env"]);

    const checkpoint = await createWorkspaceCheckpoint({ cwd: host, roomId: "egress", sequence: 1, baseCommit });
    expect(checkpoint).not.toBeNull();
    expect(await treeFiles(host, checkpoint!.commit)).toEqual([".env", "file.txt", "src/a.ts"]);
    // The consented, tracked .env is shared with its new content.
    expect(await gitOutput(host, ["show", `${checkpoint!.commit}:.env`])).toBe("SHARED=2");

    // Changing only withheld files changes nothing the room can see.
    await writeFile(path.join(host, ".env.local"), "SECRET=2\n");
    await writeFile(path.join(host, "id_rsa"), "PRIVATE\n");
    expect(await createWorkspaceCheckpoint({ cwd: host, roomId: "egress", sequence: 2, baseCommit, parentCommit: checkpoint!.commit })).toBeNull();
  });

  it("filters paths with spaces, leading dashes and newlines", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-egress-names-");
    // Windows file names cannot hold control characters, so a newline in a path only exists elsewhere.
    const newlines = process.platform !== "win32";
    const names = ["sp ace/.env.local", "-lead/.env", "sp ace/kept.txt", "-dash.txt", ...(newlines ? ["new\nline/cert.pem", "new\nline/kept.txt"] : [])];
    for (const name of names) {
      await mkdir(path.join(host, path.dirname(name)), { recursive: true });
      await writeFile(path.join(host, name), `${name}\n`);
    }
    const checkpoint = await createWorkspaceCheckpoint({ cwd: host, roomId: "egress-names", sequence: 1, baseCommit });
    expect(await treeFiles(host, checkpoint!.commit)).toEqual(["-dash.txt", "file.txt", ...(newlines ? ["new\nline/kept.txt"] : []), "sp ace/kept.txt"]);
  });

  it("gives participants mirrors without the withheld files, and removes ones an older host shared", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-egress-mirror-");
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-egress-mirror-data-"));
    const roomId = "egress-mirror";
    await writeFile(path.join(host, ".env.local"), "SECRET=1\n");
    await writeFile(path.join(host, "notes.txt"), "one\n");
    // An older host shared everything it captured.
    const unfiltered = await createWorkspaceCheckpoint({ cwd: host, roomId, sequence: 1, baseCommit, filterTree: (_root, tree) => tree });
    const legacy = await mirrorCheckpoint({ cwd: host, roomId, sequence: 1, baseCommit, sourceCommit: unfiltered!.commit });
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: legacy });
    expect(await readFile(path.join(state.root, ".env.local"), "utf8")).toBe("SECRET=1\n");

    await writeFile(path.join(host, "notes.txt"), "two\n");
    const filtered = await createWorkspaceCheckpoint({ cwd: host, roomId, sequence: 2, baseCommit, parentCommit: unfiltered!.commit });
    const portable = await mirrorCheckpoint({ cwd: host, roomId, sequence: 2, baseCommit, sourceCommit: filtered!.commit });
    await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: portable });
    expect(await readFile(path.join(state.root, "notes.txt"), "utf8")).toBe("two\n");
    await expect(access(path.join(state.root, ".env.local"))).rejects.toThrow();

    // A participant that never had the file never gets it.
    const fresh = await mkdtemp(path.join(tmpdir(), "multicode-egress-mirror-fresh-"));
    const freshState = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: fresh, roomId, checkpoint: portable });
    expect((await readdir(freshState.root)).sort()).toEqual([".git", "file.txt", "notes.txt"]);
  });
});

describe("thin mirror bundles", () => {
  /** Mirror the host's working tree as `sequence`: the mirror commit, its full bundle, and a thin one against `have`. */
  const mirrorVersion = async (host: string, baseCommit: string, roomId: string, sequence: number, options: { have?: string; filterTree?: MirrorTreeFilter } = {}) => {
    const ref = `refs/multicode/mirrors/${roomId}`;
    const { commit, base } = await createMirrorCommit({ root: host, baseCommit, sourceTree: await captureTree(host), ...(options.filterTree ? { filterTree: options.filterTree } : {}) });
    await execFileAsync("git", ["-C", host, "update-ref", ref, commit]);
    const checkpoint = (bundle: Buffer) => ({ sequence, baseCommit, commit, ref, bundle: bundle.toString("base64"), createdAt: new Date().toISOString() });
    const full = await createMirrorBundle({ root: host, ref, commit });
    const thin = options.have ? await createMirrorBundle({ root: host, ref, commit, have: options.have }) : undefined;
    return { commit, base, full, thin, checkpoint };
  };
  /** The mirror as a participant sees it: working tree (with modes), index, HEAD, and the marker without its per-mirror fields. */
  const mirrorView = async (root: string) => {
    const { workspacePath: _path, creationNonce: _nonce, ...marker } = JSON.parse(await readFile(path.join(path.dirname(root), ".multicode-mirror.json"), "utf8")) as Record<string, unknown>;
    return { tree: await captureTree(root), index: await gitOutput(root, ["ls-files", "-s"]), head: await gitOutput(root, ["rev-parse", "HEAD"]), marker };
  };
  const dropping = (paths: string[]): MirrorTreeFilter => async (root, tree) => {
    const scratch = await mkdtemp(path.join(tmpdir(), "multicode-test-drop-"));
    const environment = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
    try {
      await execFileAsync("git", ["-C", root, "read-tree", tree], { env: environment });
      await execFileAsync("git", ["-C", root, "rm", "--cached", "-q", "--ignore-unmatch", "--", ...paths], { env: environment });
      return (await execFileAsync("git", ["-C", root, "write-tree"], { env: environment })).stdout.trim();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  /** The objects of a (possibly thin) bundle's pack once indexed with --fix-thin in a copy of the client repository. */
  const thinBundleObjects = async (bundle: Buffer, client: string): Promise<string[]> => {
    const copy = await mkdtemp(path.join(tmpdir(), "multicode-thin-client-"));
    await execFileAsync("git", ["clone", "-q", "--bare", "--no-local", client, copy]);
    const packFile = path.join(copy, "incoming.pack");
    await writeFile(packFile, bundle.subarray(bundle.indexOf("\n\n") + 2));
    const { stdout } = await execFileAsync("sh", ["-c", 'git -C "$1" index-pack --stdin --fix-thin < "$2"', "sh", copy, packFile]);
    const packHash = stdout.trim().split(/\s+/).pop() as string;
    const { stdout: listing } = await execFileAsync("sh", ["-c", 'git -C "$1" show-index < "$1/objects/pack/pack-$2.idx"', "sh", copy, packHash]);
    return listing.trim().split("\n").map((line) => line.split(" ")[1] as string);
  };

  it("gives the same worktree, index and marker as the full bundle, for edits, deletions, chmod and file-to-directory changes", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-thin-same-", { "file.txt": "base\n", "gone.txt": "gone\n", "script.sh": "echo hi\n", "node": "a file\n" });
    const roomId = "thin-same";
    await writeFile(path.join(host, "file.txt"), "one\n");
    await writeFile(path.join(host, "big.bin"), randomBytes(256 * 1024));
    const first = await mirrorVersion(host, baseCommit, roomId, 1);
    const fullData = await mkdtemp(path.join(tmpdir(), "multicode-thin-same-full-"));
    const thinData = await mkdtemp(path.join(tmpdir(), "multicode-thin-same-thin-"));
    for (const dataDirectory of [fullData, thinData]) await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: first.checkpoint(first.full) });

    await writeFile(path.join(host, "file.txt"), "two\n");
    await rm(path.join(host, "gone.txt"));
    await chmod(path.join(host, "script.sh"), 0o755);
    await rm(path.join(host, "node"));
    await mkdir(path.join(host, "node"));
    await writeFile(path.join(host, "node", "child.txt"), "now a directory\n");
    const second = await mirrorVersion(host, baseCommit, roomId, 2, { have: first.commit });
    if (!second.thin) throw new Error("Expected a thin bundle");
    // The unchanged 256 KiB stays out of the thin bundle.
    expect(second.thin.byteLength).toBeLessThan(16 * 1024);
    expect(second.full.byteLength).toBeGreaterThan(256 * 1024);

    const full = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: fullData, roomId, checkpoint: second.checkpoint(second.full) });
    const thin = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: thinData, roomId, checkpoint: second.checkpoint(second.thin), prerequisite: first.commit });
    expect(thin.commit).toBe(second.commit);
    expect(await mirrorView(thin.root)).toEqual(await mirrorView(full.root));
    expect((await readdir(thin.root)).sort()).toEqual([".git", "big.bin", "file.txt", "node", "script.sh"]);
  }, 30_000);

  it("refuses a thin bundle before changing anything when the mirror lacks its `have`, though bundle verify passes", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-thin-missing-");
    const roomId = "thin-missing";
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-thin-missing-data-"));
    await writeFile(path.join(host, "file.txt"), "one\n");
    const first = await mirrorVersion(host, baseCommit, roomId, 1);
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: first.checkpoint(first.full) });
    await writeFile(path.join(host, "file.txt"), "two\n");
    const second = await mirrorVersion(host, baseCommit, roomId, 2, { have: first.commit });
    if (!second.thin) throw new Error("Expected a thin bundle");

    // The fetch kept the bundle's pack: unpack it to loose objects, then drop the `have` commit and the ref to it.
    await execFileAsync("git", ["-C", state.root, "update-ref", "-d", `refs/multicode/received/${roomId}`]);
    const packDirectory = path.join(state.root, ".git", "objects", "pack");
    const moved = await mkdtemp(path.join(tmpdir(), "multicode-thin-missing-packs-"));
    for (const name of await readdir(packDirectory)) await rename(path.join(packDirectory, name), path.join(moved, name));
    for (const name of (await readdir(moved)).filter((file) => file.endsWith(".pack"))) {
      await execFileAsync("sh", ["-c", 'git -C "$1" unpack-objects -q < "$2"', "sh", state.root, path.join(moved, name)]);
    }
    const loose = path.join(state.root, ".git", "objects", first.commit.slice(0, 2), first.commit.slice(2));
    await access(loose);
    await rm(loose, { force: true });
    const bundleDirectory = await mkdtemp(path.join(tmpdir(), "multicode-thin-missing-bundle-"));
    await writeFile(path.join(bundleDirectory, "thin.bundle"), second.thin);
    // Verify checks only the boundary, the mirror base, which is still there.
    await execFileAsync("git", ["-C", state.root, "bundle", "verify", path.join(bundleDirectory, "thin.bundle")]);

    const before = await mirrorView(state.root);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: second.checkpoint(second.thin), prerequisite: first.commit })).rejects.toBeInstanceOf(MirrorPrerequisiteMissingError);
    expect(await mirrorView(state.root)).toEqual(before);
    expect(await readFile(path.join(state.root, "file.txt"), "utf8")).toBe("one\n");
    // A fresh mirror has no `have` at all, and gets no repository either.
    const fresh = await mkdtemp(path.join(tmpdir(), "multicode-thin-missing-fresh-"));
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: fresh, roomId, checkpoint: second.checkpoint(second.thin), prerequisite: first.commit })).rejects.toBeInstanceOf(MirrorPrerequisiteMissingError);
    await expect(access(path.join(fresh, "mirrors"))).rejects.toThrow();
  }, 30_000);

  it("adopts an unchanged checkpoint on a clean mirror, bumping the sequence, and refuses a dirty mirror or another commit", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-thin-adopt-");
    const roomId = "thin-adopt";
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-thin-adopt-data-"));
    expect(await readMirrorState({ checkpointKey, origin, dataDirectory, roomId })).toBeNull();
    await writeFile(path.join(host, "file.txt"), "one\n");
    const first = await mirrorVersion(host, baseCommit, roomId, 3);
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: first.checkpoint(first.full) });
    expect(await readMirrorState({ checkpointKey, origin, dataDirectory, roomId })).toEqual({ sequence: 3, commit: first.commit, baseCommit: first.base });

    // A restarted host announces the same commit under a new sequence.
    expect(await adoptUnchangedPortableCheckpoint({ checkpointKey, origin, dataDirectory, roomId, sequence: 7, commit: first.commit })).toEqual({ roomId, root: state.root, sequence: 7, commit: first.commit });
    expect(await readMirrorState({ checkpointKey, origin, dataDirectory, roomId })).toMatchObject({ sequence: 7, commit: first.commit });
    // An older sequence leaves the marker alone.
    expect((await adoptUnchangedPortableCheckpoint({ checkpointKey, origin, dataDirectory, roomId, sequence: 2, commit: first.commit })).sequence).toBe(7);

    await expect(adoptUnchangedPortableCheckpoint({ checkpointKey, origin, dataDirectory, roomId, sequence: 8, commit: baseCommit })).rejects.toThrow(/another version/);
    await writeFile(path.join(state.root, "file.txt"), "edited in the mirror\n");
    await expect(adoptUnchangedPortableCheckpoint({ checkpointKey, origin, dataDirectory, roomId, sequence: 8, commit: first.commit })).rejects.toThrow(/local changes/);
    expect(await readMirrorState({ checkpointKey, origin, dataDirectory, roomId })).toMatchObject({ sequence: 7 });
  }, 30_000);

  it("keeps withheld files out of full and thin bundles, also when the policy tightens between updates", async () => {
    const tracked = `TOKEN=${randomBytes(16).toString("hex")}\n`;
    const { host, baseCommit } = await initHostRepository("multicode-thin-egress-", { "file.txt": "base\n", "config.secret": tracked });
    const roomId = "thin-egress";
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "multicode-thin-egress-data-"));
    const secrets = [tracked, `API_KEY=${randomBytes(16).toString("hex")}\n`, `API_KEY=${randomBytes(16).toString("hex")}\n`];
    // One probe file per secret: these run in parallel, and a shared file could hash another secret's content.
    const blobOf = async (content: string, index: number) => {
      const file = path.join(host, ".git", `probe-${index}`);
      await writeFile(file, content);
      return gitOutput(host, ["hash-object", file]);
    };
    const secretBlobs = await Promise.all(secrets.map(blobOf));

    await writeFile(path.join(host, ".env"), secrets[1] as string);
    await writeFile(path.join(host, "file.txt"), "one\n");
    const first = await mirrorVersion(host, baseCommit, roomId, 1, { filterTree: dropping([".env"]) });
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: first.checkpoint(first.full) });
    for (const blob of secretBlobs.slice(1)) expect(await bundleObjects(first.full)).not.toContain(blob);

    // Tightened: config.secret, shared until now (even in the base), is withheld too.
    await writeFile(path.join(host, ".env"), secrets[2] as string);
    await writeFile(path.join(host, "file.txt"), "two\n");
    const second = await mirrorVersion(host, baseCommit, roomId, 2, { have: first.commit, filterTree: dropping([".env", "config.secret"]) });
    if (!second.thin) throw new Error("Expected a thin bundle");
    expect(second.base).not.toBe(first.base);
    for (const objects of [await bundleObjects(second.full), await thinBundleObjects(second.thin, state.root)]) {
      expect(objects).toContain(second.commit);
      for (const blob of secretBlobs.slice(1)) expect(objects).not.toContain(blob);
    }
    expect(await bundleObjects(second.full)).not.toContain(secretBlobs[0]);
    const applied = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId, checkpoint: second.checkpoint(second.thin), prerequisite: first.commit });
    expect((await readdir(applied.root)).sort()).toEqual([".git", "file.txt"]);
  }, 30_000);

  /** Write `content` as a blob, unconverted, in `host`. */
  const writeBlob = async (host: string, content: string) => {
    const file = path.join(host, ".git", `blob-${randomBytes(4).toString("hex")}`);
    await writeFile(file, content);
    return gitOutput(host, ["hash-object", "-w", "--no-filters", file]);
  };
  /** Write a tree of `entries` (`<mode> <type> <object>\t<name>` lines) in `host`. */
  const writeTree = async (host: string, entries: string[]) => {
    const listing = path.join(host, ".git", `listing-${randomBytes(4).toString("hex")}`);
    await writeFile(listing, entries.join("\n") + "\n");
    return (await execFileAsync("sh", ["-c", 'git -C "$1" mktree < "$2"', "sh", host, listing])).stdout.trim();
  };
  /** A mirror checkpoint of `tree`, a tree written by hand rather than captured from the working tree. */
  const treeCheckpoint = async (host: string, baseCommit: string, roomId: string, sequence: number, tree: string) => {
    const ref = `refs/multicode/mirrors/${roomId}`;
    const { commit } = await createMirrorCommit({ root: host, baseCommit, sourceTree: tree });
    await execFileAsync("git", ["-C", host, "update-ref", ref, commit]);
    const bundle = await createMirrorBundle({ root: host, ref, commit });
    return { commit, bundle, checkpoint: { sequence, baseCommit, commit, ref, bundle: bundle.toString("base64"), createdAt: new Date().toISOString() } };
  };
  /** A room whose mirror holds `file.txt` = "one\n" as checkpoint 1. */
  const roomWithMirror = async (name: string) => {
    const { host, baseCommit } = await initHostRepository(`multicode-${name}-`);
    const dataDirectory = await mkdtemp(path.join(tmpdir(), `multicode-${name}-data-`));
    await writeFile(path.join(host, "file.txt"), "one\n");
    const first = await mirrorVersion(host, baseCommit, name, 1);
    const state = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: name, checkpoint: first.checkpoint(first.full) });
    const fileEntry = `100644 blob ${await writeBlob(host, "one\n")}\tfile.txt`;
    return { host, baseCommit, dataDirectory, roomId: name, root: state.root, first, fileEntry };
  };
  /** Apply `checkpoint` under `limits` and expect it refused with `message`, leaving the mirror as checkpoint 1 left it. */
  const expectRefused = async (room: Awaited<ReturnType<typeof roomWithMirror>>, checkpoint: Parameters<typeof applyPortableWorkspaceCheckpoint>[0]["checkpoint"], limits: { maxEntries: number; maxBytes: number; maxPackBytes?: number; maxPathBytes?: number }, message: RegExp) => {
    const before = await mirrorView(room.root);
    const attempt = applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint, checkoutLimits: limits });
    await expect(attempt).rejects.toBeInstanceOf(MirrorCheckoutTooLargeError);
    await expect(attempt).rejects.toThrow(message);
    expect(await mirrorView(room.root)).toEqual(before);
    expect((await readdir(room.root)).sort()).toEqual([".git", "file.txt"]);
    expect(await gitOutput(room.root, ["rev-parse", `refs/multicode/received/${room.roomId}`])).toBe(room.first.commit);
  };

  /**
   * Mirror a base holding a file of a few thousand lines, then that file with one line changed: the thin bundle
   * carries it as a delta against the base's copy, which the participant has and a thin pack can name only by hash
   * (a REF_DELTA entry). Applies both checkpoints in full to one mirror, and the second thin to another, and expects
   * the file's content in each.
   */
  const deltaRoundTrip = async (name: string, objectFormat: "sha1" | "sha256") => {
    const lines = Array.from({ length: 3_000 }, (_, index) => `line ${index}: ${createHash("sha256").update(String(index)).digest("hex")}\n`);
    const { host, baseCommit } = await initHostRepository(`multicode-${name}-`, { "file.txt": "base\n", "long.txt": lines.join("") }, objectFormat);
    expect(baseCommit).toHaveLength(objectFormat === "sha256" ? 64 : 40);
    await writeFile(path.join(host, "file.txt"), "one\n");
    const first = await mirrorVersion(host, baseCommit, name, 1);
    const fullData = await mkdtemp(path.join(tmpdir(), `multicode-${name}-full-`));
    const thinData = await mkdtemp(path.join(tmpdir(), `multicode-${name}-thin-`));
    for (const dataDirectory of [fullData, thinData]) await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory, roomId: name, checkpoint: first.checkpoint(first.full) });

    lines[1_500] = "line 1500: changed\n";
    await writeFile(path.join(host, "long.txt"), lines.join(""));
    const second = await mirrorVersion(host, baseCommit, name, 2, { have: first.commit });
    if (!second.thin) throw new Error("Expected a thin bundle");
    // The whole file compresses to far more than this, so the thin bundle holds it as a delta.
    expect(first.full.byteLength).toBeGreaterThan(64 * 1024);
    expect(second.thin.byteLength).toBeLessThan(4 * 1024);

    const full = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: fullData, roomId: name, checkpoint: second.checkpoint(second.full) });
    const thin = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: thinData, roomId: name, checkpoint: second.checkpoint(second.thin), prerequisite: first.commit });
    for (const state of [full, thin]) {
      expect(state).toMatchObject({ sequence: 2, commit: second.commit });
      expect(await readFile(path.join(state.root, "long.txt"), "utf8")).toBe(lines.join(""));
    }
  };

  it("applies a thin bundle whose changed file is a delta against the participant's copy", async () => {
    await deltaRoundTrip("thin-ref-delta", "sha1");
  }, 30_000);

  it("applies full and thin SHA-256 bundles to a SHA-256 mirror", async ({ skip }) => {
    const [major = 0, minor = 0] = (await gitOutput(tmpdir(), ["version"])).replace(/^git version /, "").split(".").map(Number);
    if (major < 2 || (major === 2 && minor < 29)) skip("git before 2.29 has no SHA-256 repositories");
    // A participant whose git makes SHA-256 repositories by default gets a SHA-256 mirror.
    const previous = process.env.GIT_DEFAULT_HASH;
    process.env.GIT_DEFAULT_HASH = "sha256";
    try {
      await deltaRoundTrip("thin-sha256", "sha256");
    } finally {
      if (previous === undefined) delete process.env.GIT_DEFAULT_HASH; else process.env.GIT_DEFAULT_HASH = previous;
    }
  }, 30_000);

  it("refuses a checkpoint whose tree would check out past the limits before changing the mirror, and applies it within them", async () => {
    const room = await roomWithMirror("checkout-limits");
    // One small blob named 50 times in a tree, and that tree named 50 times: 2,500 files in 50 directories from a few objects.
    // Long names spread the listing over several chunks, yet keep each checked-out path within Windows' 260-character limit.
    const content = "the same content in every file\n";
    const blob = await writeBlob(room.host, content);
    const names = Array.from({ length: 50 }, (_, index) => `${"n".repeat(40)}-${index}`);
    const inner = await writeTree(room.host, names.map((name) => `100644 blob ${blob}\t${name}`));
    const outer = await writeTree(room.host, [room.fileEntry, ...names.map((name) => `040000 tree ${inner}\t${name}`)]);
    const { commit, bundle, checkpoint } = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 2, outer);
    expect(bundle.byteLength).toBeLessThan(16 * 1024);
    const entries = 1 + 50 + 2_500;
    const bytes = 2_500 * Buffer.byteLength(content) + Buffer.byteLength("one\n");
    const paths = (await gitOutput(room.host, ["ls-tree", "-r", "-t", "-z", "--name-only", commit])).split("\0").filter(Boolean);
    expect(paths).toHaveLength(entries);
    const pathBytes = paths.reduce((total, name) => total + Buffer.byteLength(name), 0);

    await expectRefused(room, checkpoint, { maxEntries: 2_000, maxBytes: bytes }, /too large to check out .*more than 2000 files and directories/);
    await expectRefused(room, checkpoint, { maxEntries: entries - 1, maxBytes: bytes }, new RegExp(`more than ${entries - 1} files and directories`));
    await expectRefused(room, checkpoint, { maxEntries: entries, maxBytes: bytes - 1 }, new RegExp(`too large to check out .*more than ${bytes - 1} bytes`));
    await expectRefused(room, checkpoint, { maxEntries: entries, maxBytes: bytes, maxPathBytes: pathBytes - 1 }, new RegExp(`more than ${pathBytes - 1} bytes of file and directory paths`));

    const applied = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint, checkoutLimits: { maxEntries: entries, maxBytes: bytes, maxPathBytes: pathBytes } });
    expect(applied).toMatchObject({ sequence: 2, commit });
    expect(await readFile(path.join(room.root, names[49] as string, names[49] as string), "utf8")).toBe(content);
    expect(await gitOutput(room.root, ["rev-parse", `refs/multicode/received/${room.roomId}`])).toBe(commit);
  }, 30_000);

  it("counts the directories a deep shared chain would create, not only its files", async () => {
    const room = await roomWithMirror("checkout-chain");
    // A chain of 100 single-directory trees ending in one file, named 20 times: 20 files, but 2,000 directories.
    let tree = await writeTree(room.host, [`100644 blob ${await writeBlob(room.host, "x\n")}\tf`]);
    for (let depth = 0; depth < 100; depth += 1) tree = await writeTree(room.host, [`040000 tree ${tree}\td`]);
    const names = Array.from({ length: 20 }, (_, index) => `chain-${index}`);
    const outer = await writeTree(room.host, [room.fileEntry, ...names.map((name) => `040000 tree ${tree}\t${name}`)]);
    const { checkpoint } = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 2, outer);
    await expectRefused(room, checkpoint, { maxEntries: 1_000, maxBytes: 1024 * 1024 }, /more than 1000 files and directories/);
  }, 30_000);

  it("caps the entries of the base the mirror indexes, though only the checkpoint's own tree is checked out", async () => {
    const room = await roomWithMirror("checkout-base");
    // The same 2,000-directory chain as above, but as the base commit of a checkpoint whose own tree holds two files.
    let chain = await writeTree(room.host, [`100644 blob ${await writeBlob(room.host, "x\n")}\tf`]);
    for (let depth = 0; depth < 100; depth += 1) chain = await writeTree(room.host, [`040000 tree ${chain}\td`]);
    const baseTree = await writeTree(room.host, Array.from({ length: 20 }, (_, index) => `040000 tree ${chain}\tchain-${index}`));
    const identity = { ...process.env, GIT_AUTHOR_NAME: "MultiCode", GIT_AUTHOR_EMAIL: "multicode@localhost", GIT_COMMITTER_NAME: "MultiCode", GIT_COMMITTER_EMAIL: "multicode@localhost" };
    const largeBase = (await execFileAsync("git", ["-C", room.host, "commit-tree", baseTree, "-m", "large base"], { env: identity })).stdout.trim();
    const tree = await writeTree(room.host, [room.fileEntry, `100644 blob ${await writeBlob(room.host, "new\n")}\tnew.txt`]);
    const { commit, bundle, checkpoint } = await treeCheckpoint(room.host, largeBase, room.roomId, 2, tree);
    expect(bundle.byteLength).toBeLessThan(64 * 1024);
    expect(await gitOutput(room.host, ["rev-parse", `${commit}^1^{tree}`])).toBe(baseTree);

    await expectRefused(room, checkpoint, { maxEntries: 1_000, maxBytes: 1024 * 1024 }, /more than 1000 files and directories/);
    await expectRefused(room, checkpoint, { maxEntries: 20 * (1 + 100 + 1) - 1, maxBytes: 1024 * 1024 }, /more than 2039 files and directories/);
    // The base's blob bytes are never written, so only its entries count.
    const applied = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint, checkoutLimits: { maxEntries: 20 * (1 + 100 + 1), maxBytes: 8 } });
    expect(applied).toMatchObject({ sequence: 2, commit });
    expect(await readFile(path.join(applied.root, "new.txt"), "utf8")).toBe("new\n");
  }, 30_000);

  it("caps the summed length of paths a deep chain of long directory names gives every file below it, in the checkpoint and its base", async () => {
    const room = await roomWithMirror("checkout-paths");
    // 1,200 files at the bottom of 300 nested directories, each named with 200 letters: each file's path is about
    // 60 KB long, and the paths about 72 MB in all, though the bundle stores each name once.
    const oid = (content: Buffer) => createHash("sha1").update(`tree ${content.length}\0`).update(content).digest();
    const entry = (mode: string, name: string, object: Buffer) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), object]);
    const empty = Buffer.from(await writeBlob(room.host, ""), "hex");
    const trees = [Buffer.concat(Array.from({ length: 1_200 }, (_, index) => entry("100644", `f${String(index).padStart(4, "0")}`, empty)))];
    for (let depth = 0; depth < 300; depth += 1) trees.push(entry("40000", "a".repeat(200), oid(trees.at(-1) as Buffer)));
    const directory = path.join(room.host, ".git", "deep-trees");
    await mkdir(directory);
    await Promise.all(trees.map((tree, index) => writeFile(path.join(directory, String(index)), tree)));
    await writeFile(path.join(directory, "list"), trees.map((_, index) => path.join(directory, String(index))).join("\n") + "\n");
    const written = (await execFileAsync("sh", ["-c", 'git -C "$1" hash-object -w -t tree --stdin-paths < "$2"', "sh", room.host, path.join(directory, "list")])).stdout.trim().split("\n");
    const chain = oid(trees.at(-1) as Buffer).toString("hex");
    expect(written.at(-1)).toBe(chain);

    // Within every other default limit, the paths pass the default path limit.
    const limits = { maxEntries: 250_000, maxBytes: 1024 * 1024 };
    const deep = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 2, await writeTree(room.host, [room.fileEntry, `040000 tree ${chain}\tdeep`]));
    expect(deep.bundle.byteLength).toBeLessThan(64 * 1024);
    await expectRefused(room, deep.checkpoint, limits, /more than 64 MiB of file and directory paths/);

    // As the base of a checkpoint whose own tree is small, the chain would fill the index all the same.
    const identity = { ...process.env, GIT_AUTHOR_NAME: "MultiCode", GIT_AUTHOR_EMAIL: "multicode@localhost", GIT_COMMITTER_NAME: "MultiCode", GIT_COMMITTER_EMAIL: "multicode@localhost" };
    const deepBase = (await execFileAsync("git", ["-C", room.host, "commit-tree", await writeTree(room.host, [`040000 tree ${chain}\tdeep`]), "-m", "deep base"], { env: identity })).stdout.trim();
    const small = await treeCheckpoint(room.host, deepBase, room.roomId, 2, await writeTree(room.host, [room.fileEntry]));
    await expectRefused(room, small.checkpoint, limits, /more than 64 MiB of file and directory paths/);
  }, 30_000);

  /** A git delta: the base and result sizes, then `instructions`. */
  const delta = (baseSize: number, resultSize: number, instructions: Buffer) => {
    const size = (value: number) => {
      const bytes: number[] = [];
      for (; value >= 0x80; value = Math.floor(value / 0x80)) bytes.push(0x80 | (value % 0x80));
      return [...bytes, value];
    };
    return Buffer.concat([Buffer.from([...size(baseSize), ...size(resultSize)]), instructions]);
  };
  /** A v2 bundle naming `oid` as `ref`, whose pack holds `entries`: whole objects (types 1 to 4), or offset deltas against the entry `base` places back. */
  const craftedBundle = (oid: string, ref: string, entries: Array<{ type: number; data: Buffer; declaredSize?: number; base?: number }>) => {
    const encoded: Buffer[] = [];
    for (const [index, entry] of entries.entries()) {
      let size = entry.declaredSize ?? entry.data.length;
      const header = [(entry.type << 4) | (size % 16)];
      for (size = Math.floor(size / 16); size > 0; size = Math.floor(size / 0x80)) {
        header[header.length - 1] = (header.at(-1) as number) | 0x80;
        header.push(size % 0x80);
      }
      if (entry.base !== undefined) {
        // The distance back to the base entry, most significant group first, each continued group one less.
        let distance = encoded.slice(index - entry.base, index).reduce((total, part) => total + part.length, 0);
        const offset = [distance & 0x7f];
        for (distance = Math.floor(distance / 0x80); distance > 0; distance = Math.floor(distance / 0x80)) {
          distance -= 1;
          offset.unshift(0x80 | (distance & 0x7f));
        }
        header.push(...offset);
      }
      encoded.push(Buffer.concat([Buffer.from(header), deflateSync(entry.data)]));
    }
    const counts = Buffer.alloc(8);
    counts.writeUInt32BE(2, 0);
    counts.writeUInt32BE(entries.length, 4);
    const pack = Buffer.concat([Buffer.from("PACK"), counts, ...encoded]);
    return Buffer.concat([Buffer.from(`# v2 git bundle\n${oid} ${ref}\n\n`), pack, createHash("sha1").update(pack).digest()]);
  };
  const blobId = (content: Buffer) => createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

  it("refuses a bundle whose deltas would rebuild objects past the limit before git indexes it", async () => {
    const room = await roomWithMirror("pack-delta-bomb");
    const ref = `refs/multicode/mirrors/${room.roomId}`;
    // A 64 KiB base and one delta of 1,024 one-byte copies of all of it: about 1 KiB of pack that git rebuilds into 64 MiB.
    const base = Buffer.alloc(64 * 1024);
    const bomb = craftedBundle(blobId(base), ref, [
      { type: 3, data: base },
      { type: 6, base: 1, data: delta(base.length, 1024 * base.length, Buffer.alloc(1024, 0x80)) },
    ]);
    expect(bomb.byteLength).toBeLessThan(2 * 1024);
    // Git takes it as a valid bundle.
    const scratch = await mkdtemp(path.join(tmpdir(), "multicode-pack-delta-bomb-check-"));
    await writeFile(path.join(scratch, "bomb.bundle"), bomb);
    await execFileAsync("git", ["-C", room.root, "bundle", "verify", path.join(scratch, "bomb.bundle")]);
    await rm(scratch, { recursive: true, force: true });

    const checkpoint = { sequence: 2, baseCommit: room.baseCommit, commit: room.first.commit, ref, bundle: bomb.toString("base64"), createdAt: new Date().toISOString() };
    await expectRefused(room, checkpoint, { maxEntries: 1_000, maxBytes: 1024 * 1024, maxPackBytes: 1024 * 1024 }, /more than 1 MiB of git objects/);
    await expect(execFileAsync("git", ["-C", room.root, "cat-file", "-e", blobId(base)])).rejects.toThrow();

    // Under the default limits, a single delta that declares a result past them is refused before anything is inflated.
    const declared = craftedBundle(blobId(base), ref, [
      { type: 3, data: base },
      { type: 6, base: 1, data: delta(base.length, 8 * 1024 ** 3, Buffer.from([0x80])) },
    ]);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: { ...checkpoint, bundle: declared.toString("base64") } }))
      .rejects.toThrow(/more than 1024 MiB of git objects/);
    // So is a whole object whose header declares more than the limit, however little its data inflates to.
    const oversized = craftedBundle(blobId(base), ref, [{ type: 3, data: base, declaredSize: 2 * 1024 ** 3 }]);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: { ...checkpoint, bundle: oversized.toString("base64") } }))
      .rejects.toBeInstanceOf(MirrorCheckoutTooLargeError);
    expect(await gitOutput(room.root, ["rev-parse", `refs/multicode/received/${room.roomId}`])).toBe(room.first.commit);
  }, 30_000);

  it("sums the received objects against the pack limit, and refuses a pack it cannot read", async () => {
    const room = await roomWithMirror("pack-sum");
    // Random content, so no blob is stored as a delta of another: four objects of 16 KiB each.
    const entries = await Promise.all(Array.from({ length: 4 }, async (_, index) => `100644 blob ${await writeBlob(room.host, randomBytes(16 * 1024).toString("base64").slice(0, 16 * 1024))}\tfile-${index}`));
    const { commit, checkpoint } = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 2, await writeTree(room.host, [room.fileEntry, ...entries]));
    await expectRefused(room, checkpoint, { maxEntries: 1_000, maxBytes: 1024 * 1024, maxPackBytes: 48 * 1024 }, /more than 49152 bytes of git objects/);

    const bundle = Buffer.from(checkpoint.bundle, "base64");
    for (const broken of [bundle.subarray(0, bundle.length - 100), Buffer.concat([bundle, Buffer.from("extra")])]) {
      await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: { ...checkpoint, bundle: broken.toString("base64") } }))
        .rejects.toThrow(/unreadable bundle/);
    }
    // An entry past a MiB is streamed rather than inflated in one call, and must inflate to its declared size all the same.
    const large = Buffer.alloc(3 * 1024 * 1024, "x");
    const mismatched = craftedBundle(blobId(large), checkpoint.ref, [{ type: 3, data: large, declaredSize: 2 * 1024 * 1024 }]);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: { ...checkpoint, bundle: mismatched.toString("base64") } }))
      .rejects.toThrow(/unreadable bundle/);
    expect(await gitOutput(room.root, ["rev-parse", `refs/multicode/received/${room.roomId}`])).toBe(room.first.commit);

    const applied = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint, checkoutLimits: { maxEntries: 1_000, maxBytes: 1024 * 1024, maxPackBytes: 1024 * 1024 } });
    expect(applied).toMatchObject({ sequence: 2, commit });
    const largeEntry = `100644 blob ${await writeBlob(room.host, large.toString())}\tlarge.txt`;
    const third = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 3, await writeTree(room.host, [room.fileEntry, largeEntry]));
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: third.checkpoint })).resolves.toMatchObject({ sequence: 3 });
    expect((await readFile(path.join(room.root, "large.txt"))).equals(large)).toBe(true);
  }, 30_000);

  it("lets other work run while it scans many tiny entries, and refuses more entries than two trees within the limits hold", async () => {
    const empty = Buffer.alloc(0);
    const tiny = craftedBundle(blobId(empty), "refs/multicode/mirrors/pack-tiny", Array.from({ length: 20_000 }, () => ({ type: 3, data: empty })));
    let turns = 0;
    let scanning = true;
    const turn = () => {
      if (!scanning) return;
      turns += 1;
      setImmediate(turn);
    };
    setImmediate(turn);
    // Two trees of 9,998 entries each, their two root trees and two commits: 20,000 objects.
    await assertBundleWithinLimits(tiny, { maxEntries: 9_998, maxPackBytes: 1024 * 1024 });
    scanning = false;
    expect(turns).toBeGreaterThanOrEqual(5);
    await expect(assertBundleWithinLimits(tiny, { maxEntries: 9_997, maxPackBytes: 1024 * 1024 })).rejects.toThrow(/more than 9997 files and directories/);
  });

  it("checks out each blob's bytes unconverted, whatever the received tree's .gitattributes ask for", async () => {
    const room = await roomWithMirror("checkout-attributes");
    // `ident` would grow each `$Id$` to 47 bytes or more, `eol=crlf` each newline to two, and the filter (configured
    // here as a participant's git-lfs would be) append to every file.
    await execFileAsync("git", ["-C", room.root, "config", "filter.multicode-test.smudge", "cat && echo smudged"]);
    await execFileAsync("git", ["-C", room.root, "config", "filter.multicode-test.clean", "cat && echo cleaned"]);
    const attributes = "* text eol=crlf ident filter=multicode-test\n";
    const content = "$Id$\n".repeat(1_000);
    const tree = await writeTree(room.host, [
      room.fileEntry,
      `100644 blob ${await writeBlob(room.host, attributes)}\t.gitattributes`,
      `100644 blob ${await writeBlob(room.host, content)}\tident.txt`,
    ]);
    const { commit, checkpoint } = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 2, tree);
    const bytes = Buffer.byteLength("one\n") + Buffer.byteLength(attributes) + Buffer.byteLength(content);
    const applied = await applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint, checkoutLimits: { maxEntries: 3, maxBytes: bytes } });
    expect(applied).toMatchObject({ sequence: 2, commit });
    expect(await readFile(path.join(room.root, "ident.txt"), "utf8")).toBe(content);
    expect(await readFile(path.join(room.root, ".gitattributes"), "utf8")).toBe(attributes);
    // The next checkpoint applies over it: the mirror still reads as unchanged.
    await writeFile(path.join(room.host, "file.txt"), "two\n");
    const third = await mirrorVersion(room.host, room.baseCommit, room.roomId, 3);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: third.checkpoint(third.full) })).resolves.toMatchObject({ sequence: 3 });
  }, 30_000);
});
