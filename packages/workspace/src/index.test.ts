import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  adoptUnchangedPortableCheckpoint,
  applyPortableWorkspaceCheckpoint,
  captureWorkspaceTree,
  changedPathsBetween,
  closeDirectHostedWorkspace,
  cleanupLegacyHostedWorkspace,
  cleanupParticipantWorkspace,
  createWorkspaceCheckpoint,
  decryptWorkspaceCheckpointBundle,
  discardFileChanges,
  discardFileHunk,
  encryptWorkspaceCheckpointBundle,
  inspectDirectCheckout,
  isStaleCheckoutLease,
  inspectManagedRoomWorktree,
  prepareDirectHostedWorkspace,
  readMirrorState,
  releaseDirectCheckoutLease,
  resumeDirectHostedWorkspace,
  restoreWorkspacePaths,
  stageFile,
  WorkspaceSnapshotter,
} from "./index.js";
import { diffHunks } from "@multicode/protocol";
import { controlAddress, sessionEndpoint, writeSessionToken } from "@multicode/session-core";
import { createRoomWorktrees, prepareDirectParticipantWorkspace, prepareParticipantWorkspace } from "./legacy-fixtures.js";
import { execFileAsync, checkpointKey, origin, initHostRepository, mirrorCheckpoint } from "./mirror-test-support.js";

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

describe("deleting files", () => {
  it("never deletes through a link that took a folder's place", async () => {
    const { host } = await initHostRepository("multicode-linked-folder-");
    const outside = await mkdtemp(path.join(tmpdir(), "multicode-linked-outside-"));
    await writeFile(path.join(outside, "name"), "not the room's\n");
    await mkdir(path.join(host, "d"));
    await writeFile(path.join(host, "d", "name"), "the room's\n");
    await execFileAsync("git", ["-C", host, "add", "-A"]);
    await rm(path.join(host, "d"), { recursive: true });
    await symlink(outside, path.join(host, "d"), "junction");
    await expect(restoreWorkspacePaths(host, "HEAD", ["d/name"])).rejects.toThrow(/d is a link now/);
    await expect(discardFileChanges(host, "d/name")).rejects.toThrow();
    expect(await readFile(path.join(outside, "name"), "utf8")).toBe("not the room's\n");
    // Nor writes through one.
    const tree = (await execFileAsync("git", ["-C", host, "write-tree"])).stdout.trim();
    await expect(restoreWorkspacePaths(host, tree, ["d/name"])).rejects.toThrow(/d is a link now/);
    expect(await readFile(path.join(outside, "name"), "utf8")).toBe("not the room's\n");
  });

  it("never puts a file back over a folder, or a file in its folder's place, that holds something else", async () => {
    const { host } = await initHostRepository("multicode-taken-", { conf: "file\n" });
    await mkdir(path.join(host, "dir"));
    await writeFile(path.join(host, "dir", "inner"), "inner\n");
    await execFileAsync("git", ["-C", host, "add", "-A"]);
    await execFileAsync("git", ["-C", host, "commit", "-qm", "dir"]);
    await rm(path.join(host, "conf"));
    await mkdir(path.join(host, "conf"));
    await writeFile(path.join(host, "conf", "mine"), "mine\n");
    await rm(path.join(host, "dir"), { recursive: true });
    await writeFile(path.join(host, "dir"), "mine too\n");
    await expect(restoreWorkspacePaths(host, "HEAD", ["conf"])).rejects.toThrow(/folder conf is in its place/);
    await expect(restoreWorkspacePaths(host, "HEAD", ["dir/inner"])).rejects.toThrow(/dir is a file now/);
    await expect(discardFileChanges(host, "dir/inner")).rejects.toThrow(/dir is no longer a folder/);
    expect(await readFile(path.join(host, "conf", "mine"), "utf8")).toBe("mine\n");
    expect(await readFile(path.join(host, "dir"), "utf8")).toBe("mine too\n");
  });

  it("puts a file back where a folder is now, and a folder where a file is", async () => {
    const { host } = await initHostRepository("multicode-swapped-", { file: "file\n", other: "other\n" });
    await mkdir(path.join(host, "folder"));
    await writeFile(path.join(host, "folder", "inner"), "inner\n");
    await execFileAsync("git", ["-C", host, "add", "-A"]);
    const before = (await execFileAsync("git", ["-C", host, "write-tree"])).stdout.trim();
    await rm(path.join(host, "file"));
    await mkdir(path.join(host, "file"));
    await writeFile(path.join(host, "file", "new"), "new\n");
    await rm(path.join(host, "folder"), { recursive: true });
    await writeFile(path.join(host, "folder"), "a file\n");
    await restoreWorkspacePaths(host, before, ["file", "file/new", "folder", "folder/inner"]);
    expect(await readFile(path.join(host, "file"), "utf8")).toBe("file\n");
    expect(await readFile(path.join(host, "folder", "inner"), "utf8")).toBe("inner\n");
  });
});

describe("discardFileHunk", () => {
  const original = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  const edited = original.replace("line 2\n", "line two\n").replace("line 28\n", "line twenty-eight\n");
  const hunksOf = async (host: string) => diffHunks((await execFileAsync("git", ["-C", host, "diff", "HEAD"])).stdout);

  it("undoes only the named hunk, in the working tree and in the index", async () => {
    const { host } = await initHostRepository("multicode-hunk-", { "notes.txt": original });
    await writeFile(path.join(host, "notes.txt"), edited);
    await execFileAsync("git", ["-C", host, "add", "notes.txt"]);
    const hunks = await hunksOf(host);
    expect(hunks.map((hunk) => hunk.path)).toEqual(["notes.txt", "notes.txt"]);
    await discardFileHunk(host, "notes.txt", hunks[1]!.id);
    expect(await readFile(path.join(host, "notes.txt"), "utf8")).toBe(original.replace("line 2\n", "line two\n"));
    expect((await execFileAsync("git", ["-C", host, "show", ":notes.txt"])).stdout).toBe(original.replace("line 2\n", "line two\n"));
    expect((await hunksOf(host)).map((hunk) => hunk.id)).toEqual([hunks[0]!.id]);
  });

  it("removes a staged new file whose only hunk is discarded, and leaves an unstaged change's index alone", async () => {
    const { host } = await initHostRepository("multicode-hunk-new-", { "notes.txt": original });
    await writeFile(path.join(host, "added.txt"), "fresh\n");
    await writeFile(path.join(host, "notes.txt"), edited);
    await execFileAsync("git", ["-C", host, "add", "added.txt"]);
    const hunks = await hunksOf(host);
    await discardFileHunk(host, "added.txt", hunks.find((hunk) => hunk.path === "added.txt")!.id);
    await expect(readFile(path.join(host, "added.txt"))).rejects.toThrow();
    await discardFileHunk(host, "notes.txt", hunks.find((hunk) => hunk.path === "notes.txt")!.id);
    expect((await execFileAsync("git", ["-C", host, "status", "--porcelain"])).stdout).toBe(" M notes.txt\n");
  });

  it("discards a hunk in a file whose name git quotes", async () => {
    const { host } = await initHostRepository("multicode-hunk-quoted-", { "café.txt": original });
    await writeFile(path.join(host, "café.txt"), edited);
    const hunks = await hunksOf(host);
    expect(hunks.map((hunk) => hunk.path)).toEqual(["café.txt", "café.txt"]);
    await discardFileHunk(host, "café.txt", hunks[0]!.id);
    expect(await readFile(path.join(host, "café.txt"), "utf8")).toBe(original.replace("line 28\n", "line twenty-eight\n"));
  });

  it("discards a hunk in a file that is not UTF-8, whatever the host's git config does to diffs", async () => {
    const text = (value: string) => Buffer.from(value, "latin1");
    const { host } = await initHostRepository("multicode-hunk-latin1-", { "notes.txt": "x\n" });
    await writeFile(path.join(host, "notes.txt"), text(`caf\u00e9\n${original}`));
    await execFileAsync("git", ["-C", host, "commit", "-qam", "latin1"]);
    await writeFile(path.join(host, "notes.txt"), text(`caf\u00e9\n${edited}na\u00efve\n`));
    const hunks = await hunksOf(host);
    for (const [key, value] of [["color.ui", "always"], ["diff.noprefix", "true"]] as const) await execFileAsync("git", ["-C", host, "config", key, value]);
    await discardFileHunk(host, "notes.txt", hunks[0]!.id);
    expect(await readFile(path.join(host, "notes.txt"), "latin1")).toBe(`caf\u00e9\n${edited.replace("line two\n", "line 2\n")}na\u00efve\n`);
  });

  it("refuses a hunk that is no longer in the file", async () => {
    const { host } = await initHostRepository("multicode-hunk-gone-", { "notes.txt": original });
    await writeFile(path.join(host, "notes.txt"), edited);
    const [first] = await hunksOf(host);
    await writeFile(path.join(host, "notes.txt"), edited.replace("line two\n", "line 2 again\n"));
    await expect(discardFileHunk(host, "notes.txt", first!.id)).rejects.toThrow(/no longer in notes.txt/);
    await expect(discardFileHunk(host, "other.txt", first!.id)).rejects.toThrow(/no longer in other.txt/);
  });

  it("works when the host's git config drops the a/ and b/ prefixes", async () => {
    const { host } = await initHostRepository("multicode-hunk-noprefix-", { "notes.txt": original });
    await writeFile(path.join(host, "notes.txt"), edited);
    const hunks = await hunksOf(host);
    await execFileAsync("git", ["-C", host, "config", "diff.noprefix", "true"]);
    await discardFileHunk(host, "notes.txt", hunks[0]!.id);
    expect(await readFile(path.join(host, "notes.txt"), "utf8")).toBe(original.replace("line 28\n", "line twenty-eight\n"));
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
    for (const directory of [pinned, taken, legacy]) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

  it("leaves a room with the host that still answers for it, and takes it back once nothing does", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-direct-live-"));
    // Short on purpose: a Unix socket path must fit in about 104 bytes.
    const dataDirectory = await mkdtemp(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "mc-live-"));
    await execFileAsync("git", ["init", "-q", repository]);
    await execFileAsync("git", ["-C", repository, "config", "user.email", "multicode@example.invalid"]);
    await execFileAsync("git", ["-C", repository, "config", "user.name", "MultiCode"]);
    await execFileAsync("git", ["-C", repository, "commit", "--allow-empty", "-qm", "initial"]);
    const roomId = path.basename(dataDirectory).toLowerCase();
    const hosted = await prepareDirectHostedWorkspace({ cwd: repository, roomId, dataDirectory });
    // Another process holds the lease, and something listens where a room's host does.
    const other = execFile(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    const exited = new Promise((resolve) => other.once("exit", resolve));
    const endpoint = sessionEndpoint(roomId, { root: dataDirectory });
    const token = await writeSessionToken(endpoint.tokenPath);
    const host = createServer((socket) => socket.on("error", () => undefined).destroy());
    try {
      await writeFile(hosted.lease.path, JSON.stringify({ ...JSON.parse(await readFile(hosted.lease.path, "utf8")), pid: other.pid }));
      await new Promise<void>((resolve) => host.listen(controlAddress(endpoint.socketPath, token), resolve));
      const resume = () => resumeDirectHostedWorkspace({ cwd: repository, roomId, baseCommit: hosted.baseCommit, dataDirectory, waitMs: 50 });
      await expect(resume()).rejects.toThrow(/is still running/);
      expect(JSON.parse(await readFile(hosted.lease.path, "utf8"))).toMatchObject({ pid: other.pid });

      // The process id was reused after a restart: it is alive, but it is not the room's host.
      await new Promise((resolve) => host.close(resolve));
      const resumed = await resume();
      expect(JSON.parse(await readFile(resumed.lease.path, "utf8"))).toMatchObject({ pid: process.pid });
      await releaseDirectCheckoutLease(resumed.lease);
    } finally {
      host.close();
      other.kill();
      await exited;
    }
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
    const second = await prepareDirectHostedWorkspace({ cwd: repository, roomId: "next", dataDirectory: secondData, onStaleLease: (owner) => recovered.push(owner) });
    expect(recovered).toEqual(["room crashed"]);
    expect(JSON.parse(await readFile(second.lease.path, "utf8"))).toMatchObject({ roomId: "next", pid: process.pid });

    // The lease is a file anything in the checkout can change: what it says its room is called isn't repeated.
    const changed = { ...JSON.parse(await readFile(second.lease.path, "utf8")), roomId: "x\u001b]0;title\u0007" };
    await writeFile(second.lease.path, JSON.stringify(changed));
    const next = { cwd: repository, roomId: "third", dataDirectory: secondData, onStaleLease: (owner: string) => recovered.push(owner) };
    await expect(prepareDirectHostedWorkspace(next)).rejects.toThrow(`already in use by another room (process ${process.pid})`);
    await writeFile(second.lease.path, JSON.stringify({ ...changed, pid: exited }));
    const third = await prepareDirectHostedWorkspace(next);
    expect(recovered).toEqual(["room crashed", "another room"]);
    await releaseDirectCheckoutLease(third.lease);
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
