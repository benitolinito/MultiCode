import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { applyPortableWorkspaceCheckpoint, createMirrorBundle, createMirrorCommit, MirrorCheckoutTooLargeError } from "./index.js";
import { assertBundleWithinLimits } from "./checkpoints.js";
import { execFileAsync, checkpointKey, origin, gitOutput, initHostRepository, mirrorVersion, mirrorView } from "./mirror-test-support.js";

describe("mirror checkout and pack limits", () => {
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
  /** A SHA-1 tree object's raw id, as the hosts these tests make use. */
  const treeId = (content: Buffer) => createHash("sha1").update(`tree ${content.length}\0`).update(content).digest();
  /** One entry of a raw tree object, naming the raw id `object`. */
  const treeEntry = (mode: string, name: string, object: Buffer) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), object]);
  /** Write raw tree objects in `host` with one git process rather than one each, and return the last one's id. */
  const writeTreeObjects = async (host: string, trees: Buffer[]) => {
    const directory = await mkdtemp(path.join(host, ".git", "trees-"));
    await Promise.all(trees.map((tree, index) => writeFile(path.join(directory, String(index)), tree)));
    await writeFile(path.join(directory, "list"), trees.map((_, index) => path.join(directory, String(index))).join("\n") + "\n");
    const written = (await execFileAsync("sh", ["-c", 'git -C "$1" hash-object -w -t tree --stdin-paths < "$2"', "sh", host, path.join(directory, "list")])).stdout.trim().split("\n");
    const last = treeId(trees.at(-1) as Buffer).toString("hex");
    expect(written.at(-1)).toBe(last);
    return last;
  };
  /** A chain of `depth` single-directory trees, each naming the one below `d`, ending in a tree holding one file `f`. */
  const writeTreeChain = async (host: string, depth: number) => {
    const trees = [treeEntry("100644", "f", Buffer.from(await writeBlob(host, "x\n"), "hex"))];
    for (let level = 0; level < depth; level += 1) trees.push(treeEntry("40000", "d", treeId(trees.at(-1) as Buffer)));
    return writeTreeObjects(host, trees);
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
    const tree = await writeTreeChain(room.host, 100);
    const names = Array.from({ length: 20 }, (_, index) => `chain-${index}`);
    const outer = await writeTree(room.host, [room.fileEntry, ...names.map((name) => `040000 tree ${tree}\t${name}`)]);
    const { checkpoint } = await treeCheckpoint(room.host, room.baseCommit, room.roomId, 2, outer);
    await expectRefused(room, checkpoint, { maxEntries: 1_000, maxBytes: 1024 * 1024 }, /more than 1000 files and directories/);
  }, 30_000);

  it("caps the entries of the base the mirror indexes, though only the checkpoint's own tree is checked out", async () => {
    const room = await roomWithMirror("checkout-base");
    // The same 2,000-directory chain as above, but as the base commit of a checkpoint whose own tree holds two files.
    const chain = await writeTreeChain(room.host, 100);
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
    const empty = Buffer.from(await writeBlob(room.host, ""), "hex");
    const trees = [Buffer.concat(Array.from({ length: 1_200 }, (_, index) => treeEntry("100644", `f${String(index).padStart(4, "0")}`, empty)))];
    for (let depth = 0; depth < 300; depth += 1) trees.push(treeEntry("40000", "a".repeat(200), treeId(trees.at(-1) as Buffer)));
    const chain = await writeTreeObjects(room.host, trees);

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

  it("refuses a bundle whose header names more than one hash format, or another than the mirror's", async () => {
    const room = await roomWithMirror("bundle-header");
    await writeFile(path.join(room.host, "file.txt"), "two\n");
    const next = await mirrorVersion(room.host, room.baseCommit, room.roomId, 2);
    const body = next.full.subarray(next.full.indexOf("\n") + 1);
    const apply = (header: string) => applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: next.checkpoint(Buffer.concat([Buffer.from(header), body])) });
    for (const header of [
      "# v3 git bundle\n@object-format=sha256\n@object-format=sha1\n",
      "# v3 git bundle\n@object-format=sha1\n@object-format=sha1\n",
      "# v3 git bundle\n@filter=blob:none\n",
      "# v2 git bundle\n@object-format=sha1\n",
    ]) await expect(apply(header)).rejects.toThrow(/unreadable bundle/);
    // A pack of nothing, which is as long as its header and checksum either way.
    const empty = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]), Buffer.alloc(32)]);
    const sha256 = Buffer.concat([Buffer.from(`# v3 git bundle\n@object-format=sha256\n${"0".repeat(64)} refs/multicode/mirrors/${room.roomId}\n\n`), empty]);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: next.checkpoint(sha256) })).rejects.toThrow(/another git hash format/);
    await expect(apply("# v3 git bundle\n@object-format=sha1\n")).resolves.toMatchObject({ sequence: 2 });
  }, 30_000);

  it("takes only the room's own ref from a bundle, and no tags", async () => {
    const room = await roomWithMirror("bundle-refs");
    await writeFile(path.join(room.host, "file.txt"), "two\n");
    const next = await mirrorVersion(room.host, room.baseCommit, room.roomId, 2);
    await execFileAsync("git", ["-C", room.host, "tag", "extra", next.commit]);
    const file = path.join(room.host, ".git", "tagged.bundle");
    await execFileAsync("git", ["-C", room.host, "bundle", "create", file, `refs/multicode/mirrors/${room.roomId}`, "refs/tags/extra"]);
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: next.checkpoint(await readFile(file)) })).rejects.toThrow(/more than the shared workspace/);
    expect(await gitOutput(room.root, ["tag"])).toBe("");
    await expect(applyPortableWorkspaceCheckpoint({ checkpointKey, origin, dataDirectory: room.dataDirectory, roomId: room.roomId, checkpoint: next.checkpoint(next.full) })).resolves.toMatchObject({ sequence: 2 });
  }, 30_000);
});
