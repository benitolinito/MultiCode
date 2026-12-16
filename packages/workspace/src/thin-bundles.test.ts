import { createHash, randomBytes } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  adoptUnchangedPortableCheckpoint,
  applyPortableWorkspaceCheckpoint,
  MirrorPrerequisiteMissingError,
  type MirrorTreeFilter,
  readMirrorState,
} from "./index.js";
import { execFileAsync, checkpointKey, origin, gitOutput, initHostRepository, bundleObjects, mirrorVersion, mirrorView } from "./mirror-test-support.js";

describe("thin mirror bundles", () => {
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
});
