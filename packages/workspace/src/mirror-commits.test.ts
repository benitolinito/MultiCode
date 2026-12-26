import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyPortableWorkspaceCheckpoint,
  createMirrorBundle,
  createMirrorCommit,
  createWorkspaceCheckpoint,
  egressConsent,
  egressTreeFilter,
  MirrorBundleEmptyError,
  type MirrorTreeFilter,
} from "./index.js";
import {
  execFileAsync,
  checkpointKey,
  origin,
  gitOutput,
  initHostRepository,
  bundleHeader,
  bundleObjects,
  mirrorCheckpoint,
  legacyPortableCheckpoint,
  captureTree,
} from "./mirror-test-support.js";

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

  it("records an export on its own ref and leaves the room's checkpoint chain where it is", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-chain-export-");
    await writeFile(path.join(host, "one.txt"), "one\n");
    const first = await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-export", sequence: 1, baseCommit });
    await writeFile(path.join(host, "two.txt"), "two\n");
    const second = await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-export", sequence: 2, baseCommit, parentCommit: first!.commit });
    // What `multicode export` does: a commit straight on the base.
    const exported = await createWorkspaceCheckpoint({ cwd: host, roomId: "chain-export", sequence: 3, baseCommit, parentCommit: baseCommit, force: true, refFolder: "exports" });
    expect(exported).toMatchObject({ ref: "refs/multicode/exports/chain-export" });
    expect(await gitOutput(host, ["rev-parse", "refs/multicode/checkpoints/chain-export"])).toBe(second!.commit);
    expect(await gitOutput(host, ["rev-parse", "refs/multicode/exports/chain-export"])).toBe(exported!.commit);
    expect(await gitOutput(host, ["rev-parse", `${exported!.commit}^`])).toBe(baseCommit);
  });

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

  it("leaves out sensitive files whose names are not UTF-8", async () => {
    const { host, baseCommit } = await initHostRepository("multicode-egress-bytes-");
    const git = (args: string[], input?: Buffer) => execFileSync("git", ["-C", host, ...args], input ? { input } : {}).toString("latin1").trim();
    const blob = git(["hash-object", "-w", "--stdin"], Buffer.from("SECRET=1\n"));
    // Made as git objects, since only Linux has file names like these.
    const folder = git(["mktree", "-z"], Buffer.from(`100644 blob ${blob}\t.env\x00100644 blob ${blob}\tkept.txt\0`));
    const base = git(["ls-tree", "-z", baseCommit]);
    const tree = git(["mktree", "-z"], Buffer.from(`${base}40000 tree ${folder}\tcaf\u00e9\0`, "latin1"));

    const withheld: string[] = [];
    const filter = egressTreeFilter({ point: "checkpoint", consent: await egressConsent(host, baseCommit), reference: baseCommit, onWithheld: (paths) => withheld.push(...paths) });
    const filtered = await filter(host, tree);
    expect(git(["ls-tree", "-r", "-z", "--name-only", filtered]).split("\0").filter(Boolean).sort()).toEqual(["caf\u00e9/kept.txt", "file.txt"]);
    expect(withheld).toEqual(["caf\ufffd/.env"]);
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
