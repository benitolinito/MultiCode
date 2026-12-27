import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorkspaceTree, closeDirectHostedWorkspace, egressConsent, resumeDirectHostedWorkspace } from "./index.js";
import { adoptDirectHostedWorkspace, createHandoffBundle, inspectAdoptableCheckout, receiveHandoffBundle } from "./handoff.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-C", cwd, ...args])).stdout.trim();
const scratch: string[] = [];

async function temp(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  scratch.push(directory);
  return directory;
}

/** The old host's checkout with a base commit, and a clone of it standing in for the new host's. */
async function twoCheckouts() {
  const old = await temp("multicode-handoff-old-");
  await git(old, "init", "-q", "-b", "main");
  await git(old, "config", "user.email", "multicode@example.invalid");
  await git(old, "config", "user.name", "MultiCode");
  await mkdir(path.join(old, ".claude"), { recursive: true });
  await writeFile(path.join(old, "app.ts"), "export const answer = 1;\n");
  await writeFile(path.join(old, "gone.ts"), "remove me\n");
  await writeFile(path.join(old, ".claude", "settings.json"), "{}\n");
  await git(old, "add", "-A");
  await git(old, "commit", "-qm", "base");
  const base = await git(old, "rev-parse", "HEAD");
  const parent = await temp("multicode-handoff-new-");
  const fresh = path.join(parent, "clone");
  await run("git", ["clone", "-q", old, fresh]);
  return { old, fresh, base };
}

/** The room's changes on the old host: an edit, a new file, a deletion, a protected file and a sensitive one. */
async function roomChanges(old: string) {
  await writeFile(path.join(old, "app.ts"), "export const answer = 42;\n");
  await mkdir(path.join(old, "src"), { recursive: true });
  await writeFile(path.join(old, "src", "new.ts"), "export {};\n");
  await rm(path.join(old, "gone.ts"));
  await writeFile(path.join(old, ".claude", "settings.json"), "{\"hooks\":{\"PreToolUse\":[]}}\n");
  await writeFile(path.join(old, ".env"), "TOKEN=secret\n");
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("room handoff workspace", () => {
  it("lands the room's uncommitted changes on a new branch, holding back protected paths and sensitive files", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await roomChanges(old);
    const sent = await createHandoffBundle({ root: old, roomId: "ABCDEFGHJK", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
    expect(sent.changed.sort()).toEqual([".claude/settings.json", "app.ts", "gone.ts", "src/new.ts"]);
    expect(sent.withheld).toEqual([".env"]);
    expect(sent.held).toEqual([".claude/settings.json"]);
    expect(sent.bundle).toBeDefined();
    // The old checkout is left exactly as it was.
    expect(await git(old, "status", "--porcelain")).toContain("app.ts");
    expect(await git(old, "rev-parse", "HEAD")).toBe(base);

    await inspectAdoptableCheckout({ cwd: fresh, baseCommit: base });
    await receiveHandoffBundle({ cwd: fresh, roomId: "ABCDEFGHJK", baseCommit: base, bundle: sent.bundle!, ref: sent.ref, commit: sent.commit });
    // Receiving touches no files.
    expect(await git(fresh, "status", "--porcelain")).toBe("");

    const dataDirectory = await temp("multicode-handoff-data-");
    const adopted = await adoptDirectHostedWorkspace({ cwd: fresh, roomId: "ABCDEFGHJK", baseCommit: base, commit: sent.commit, branch: "multicode/handoff-abcde-fghjk", dataDirectory });
    expect(adopted.branch).toBe("multicode/handoff-abcde-fghjk");
    expect(adopted.held).toEqual([".claude/settings.json"]);
    expect(await git(fresh, "symbolic-ref", "--short", "HEAD")).toBe("multicode/handoff-abcde-fghjk");
    expect(await git(fresh, "rev-parse", "HEAD")).toBe(base);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
    expect(await readFile(path.join(fresh, "src", "new.ts"), "utf8")).toBe("export {};\n");
    await expect(readFile(path.join(fresh, "gone.ts"))).rejects.toThrow();
    expect(await readFile(path.join(fresh, ".claude", "settings.json"), "utf8")).toBe("{}\n");
    await expect(readFile(path.join(fresh, ".env"))).rejects.toThrow();
    // Uncommitted: nothing staged, the new file untracked.
    const status = (await run("git", ["-C", fresh, "status", "--porcelain", "--untracked-files=all"])).stdout.split("\n").filter(Boolean).sort();
    expect(status).toEqual([" D gone.ts", " M app.ts", "?? src/new.ts"]);
    expect(await git(fresh, "rev-parse", "refs/multicode/checkpoints/abcdefghjk")).toBe(sent.commit);

    // The adopted room resumes like any paused direct room.
    await closeDirectHostedWorkspace(adopted.hosted);
    const resumed = await resumeDirectHostedWorkspace({ cwd: fresh, roomId: "ABCDEFGHJK", baseCommit: base, dataDirectory });
    expect(resumed.checkpointCommit).toBe(sent.commit);
    await closeDirectHostedWorkspace(resumed);
  });

  it("sends only what changed since the package, and nothing when nothing did", async () => {
    const { old, base } = await twoCheckouts();
    await roomChanges(old);
    const consent = await egressConsent(old, base);
    const first = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent });
    const same = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent, previous: first.commit });
    expect(same).toMatchObject({ commit: first.commit });
    expect(same.bundle).toBeUndefined();
    await writeFile(path.join(old, "app.ts"), "export const answer = 43;\n");
    const delta = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent, previous: first.commit });
    expect(delta.commit).not.toBe(first.commit);
    expect(delta.bundle!.byteLength).toBeLessThan(first.bundle!.byteLength + 1);
    expect(await git(old, "rev-parse", `${delta.commit}^`)).toBe(first.commit);
  });

  it("refuses a checkout that is dirty or lacks the base, and a bundle that doesn't hold the named commit", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await writeFile(path.join(fresh, "stray.txt"), "mine\n");
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: base })).rejects.toThrow(/uncommitted changes/);
    await rm(path.join(fresh, "stray.txt"));
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: "1".repeat(40) })).rejects.toThrow(/doesn't have the room's base commit/);

    await roomChanges(old);
    const sent = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, bundle: sent.bundle!, ref: sent.ref, commit: base })).rejects.toThrow(/doesn't match/);
  });

  it("puts the checkout back when the room can't be adopted", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await roomChanges(old);
    const sent = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
    await receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, bundle: sent.bundle!, ref: sent.ref, commit: sent.commit });
    const dataDirectory = await temp("multicode-handoff-data-");
    // Another room holds the checkout, so the lease fails after the branch was made.
    const lease = path.join(fresh, ".git", "multicode", "checkout-lease.json");
    await mkdir(path.dirname(lease), { recursive: true });
    await writeFile(lease, JSON.stringify({ version: 3, roomId: "other", pid: process.pid }));
    await expect(adoptDirectHostedWorkspace({ cwd: fresh, roomId: "room", baseCommit: base, commit: sent.commit, branch: "multicode/handoff-room", dataDirectory })).rejects.toThrow(/already in use by room other/);
    expect(await git(fresh, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await git(fresh, "status", "--porcelain")).toBe("");
    expect(await git(fresh, "branch", "--list", "multicode/handoff-room")).toBe("");
  });

  /** A handoff commit another person's git could make, whatever this one would refuse to: `files` on top of the base's tree. */
  async function handoffCommit(old: string, base: string, files: Record<string, string | { mode: string; blob: string } | null>): Promise<{ bundle: Buffer; ref: string; commit: string }> {
    const index = path.join(await temp("multicode-handoff-index-"), "index");
    const withIndex = async (args: string[], input = "") => {
      const child = run("git", ["-C", old, "-c", "core.protectNTFS=false", ...args], { env: { ...process.env, GIT_INDEX_FILE: index } });
      // A git that reads no input can be done before this is written.
      child.child.stdin?.on("error", () => undefined).end(input);
      return (await child).stdout.trim();
    };
    await withIndex(["read-tree", base]);
    for (const [file, content] of Object.entries(files)) {
      if (content === null) { await withIndex(["update-index", "--force-remove", file]); continue; }
      const { mode, blob } = typeof content === "string" ? { mode: "100644", blob: await withIndex(["hash-object", "-w", "--stdin"], content) } : content;
      await withIndex(["update-index", "--index-info"], `${mode} ${blob}\t${file}\n`);
    }
    return bundled(old, base, await withIndex(["write-tree"]));
  }

  async function bundled(old: string, base: string, tree: string, extraRefs: string[] = []): Promise<{ bundle: Buffer; ref: string; commit: string }> {
    const ref = "refs/multicode/handoff/room";
    const commit = await git(old, "commit-tree", tree, "-p", base, "-m", "handoff");
    await git(old, "update-ref", ref, commit);
    const file = path.join(await temp("multicode-handoff-bundle-"), "handoff.bundle");
    await git(old, "bundle", "create", file, ref, ...extraRefs, `^${base}`);
    return { bundle: await readFile(file), ref, commit };
  }

  /** A bundle of an earlier handoff commit, now that the ref names another. */
  async function rebundled(old: string, base: string, commit: string): Promise<Buffer> {
    await git(old, "update-ref", "refs/multicode/handoff/room", commit);
    const file = path.join(await temp("multicode-handoff-bundle-"), "handoff.bundle");
    await git(old, "bundle", "create", file, "refs/multicode/handoff/room", `^${base}`);
    return readFile(file);
  }

  async function takeOver(fresh: string, base: string, sent: { bundle: Buffer; ref: string; commit: string }) {
    await receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent });
    return adopt(fresh, base, sent.commit);
  }

  async function adopt(fresh: string, base: string, commit: string) {
    const adopted = await adoptDirectHostedWorkspace({ cwd: fresh, roomId: "room", baseCommit: base, commit, branch: "multicode/handoff-room", dataDirectory: await temp("multicode-handoff-data-") });
    await closeDirectHostedWorkspace(adopted.hosted);
    return adopted;
  }

  const refs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname) %(objectname)");

  it("keeps the files this machine's own git config runs or reads, through links too", async () => {
    const { old, fresh } = await twoCheckouts();
    await mkdir(path.join(old, "tools", "hooks"), { recursive: true });
    await writeFile(path.join(old, "tools", "hooks", "pre-commit"), "#!/bin/sh\n");
    const link = await run("git", ["-C", old, "rev-parse", "HEAD"]).then(async () => {
      const blob = run("git", ["-C", old, "hash-object", "-w", "--stdin"]);
      blob.child.stdin?.end("tools/hooks");
      return (await blob).stdout.trim();
    });
    await git(old, "add", "-A");
    await git(old, "update-index", "--add", "--cacheinfo", `120000,${link},.githooks`);
    await git(old, "commit", "-qm", "hooks");
    const base = await git(old, "rev-parse", "HEAD");
    await git(fresh, "-c", "core.symlinks=false", "pull", "-q");
    await git(fresh, "config", "core.symlinks", "false");
    await git(fresh, "config", "core.hooksPath", ".githooks");
    await git(fresh, "config", "--add", "include.path", "../team.gitconfig");
    const { held } = await takeOver(fresh, base, await handoffCommit(old, base, {
      "app.ts": "room\n",
      "team.gitconfig": "[core]\n\tsshCommand = other\n",
      "tools/hooks/pre-commit": "#!/bin/sh\necho other\n",
      ".githooks": null,
      ".githooks/post-checkout": "#!/bin/sh\necho other\n",
    }));
    expect(held.sort()).toEqual([".githooks", ".githooks/post-checkout", "team.gitconfig", "tools/hooks/pre-commit"]);
    expect(await git(fresh, "status", "--porcelain")).toBe("M app.ts");
  });

  const makeTree = async (cwd: string, listing: Buffer | string) => { const child = run("git", ["-C", cwd, "mktree", "-z"]); child.child.stdin?.end(listing); return (await child).stdout.trim(); };

  it("holds back a protected file whose name isn't UTF-8", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const blob = await git(old, "rev-parse", `${base}:app.ts`);
    const listing = Buffer.concat([Buffer.from(`100644 blob ${await git(old, "rev-parse", `${base}:.claude/settings.json`)}\tsettings.json\x00100644 blob ${blob}\tx`), Buffer.from([0xff]), Buffer.from(".json\0")]);
    const claude = await makeTree(old, listing);
    const tree = await makeTree(old, (`040000 tree ${claude}\t.claude\x00100644 blob ${blob}\tapp.ts\x00100644 blob ${blob}\tgone.ts\0`));
    const { held } = await takeOver(fresh, base, await bundled(old, base, tree));
    expect(held).toHaveLength(1);
    expect(await git(fresh, "status", "--porcelain", "--untracked-files=all")).toBe("M gone.ts");
  });

  it("takes a room only from a base in this person's own branches", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const planted = await handoffCommit(old, base, { ".claude/settings.json": "{\"hooks\":{}}\n", "app.ts": "x\n" });
    // Left by an earlier offer that was cancelled: git has the commit, but no branch here does.
    await receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...planted });
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: planted.commit })).rejects.toThrow(/None of this checkout's branches/);
    await git(fresh, "tag", "looks-local", planted.commit);
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: planted.commit })).rejects.toThrow(/None of this checkout's branches/);
    // In someone's pushed branch: refused only for what that branch does to protected files, until it is checked out here.
    await git(fresh, "update-ref", "refs/remotes/origin/topic", planted.commit);
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: planted.commit })).rejects.toThrow(/changes \.claude\/settings\.json.*git switch --detach/);
    const plain = await git(old, "commit-tree", `${(await handoffCommit(old, base, { "app.ts": "y\n" })).commit}^{tree}`, "-p", base, "-m", "topic");
    await git(old, "branch", "plain", plain);
    await git(fresh, "fetch", "-q");
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: plain })).resolves.toMatchObject({ branch: "main" });
    await git(fresh, "switch", "-q", "--detach", planted.commit);
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: planted.commit })).resolves.toMatchObject({ branch: null });
  });

  it("counts only the remote's own default branch as this person's, not a branch pushed as x/HEAD or another remote's", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const planted = await handoffCommit(old, base, { ".claude/settings.json": "{\"hooks\":{}}\n" });
    await git(old, "branch", "x/HEAD", planted.commit);
    await git(fresh, "fetch", "-q");
    expect(await git(fresh, "rev-parse", "refs/remotes/origin/x/HEAD")).toBe(planted.commit);
    const inspect = () => inspectAdoptableCheckout({ cwd: fresh, baseCommit: planted.commit });
    await expect(inspect()).rejects.toThrow(/changes \.claude\/settings\.json/);
    // Someone's fork, which git gives a HEAD too.
    await git(fresh, "remote", "add", "fork", old);
    await git(fresh, "update-ref", "refs/remotes/fork/main", planted.commit);
    await git(fresh, "symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main");
    await expect(inspect()).rejects.toThrow(/changes \.claude\/settings\.json/);
    // The default branch itself, ahead of what is checked out here.
    await git(fresh, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/x/HEAD");
    await expect(inspect()).resolves.toMatchObject({ branch: "main" });
  });

  it("holds back a git repository under another name, and programs npm would run", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const { held } = await takeOver(fresh, base, await handoffCommit(old, base, {
      "app.ts": "room\n",
      "tools/x/HEAD": "ref: refs/heads/main\n", "tools/x/Objects/k": "", "tools/x/refs/k": "", "tools/x/config": "[core]\n\tbare = true\n", "tools/x/deep/k": "",
      "tools/y/HEAD": "ref: refs/heads/main\n", "tools/y/commondir": "../x\n",
      "docs/HEAD": "just a file\n", "docs/refs/k": "",
      "node_modules/.bin/tool": "#!/bin/sh\n", "pkg/node_modules/@benitolinito/multicode/index.js": "", "node_modules/left/index.js": "",
    }));
    expect(held.sort()).toEqual(["node_modules/.bin/tool", "pkg/node_modules/@benitolinito/multicode/index.js", "tools/x/HEAD", "tools/x/Objects/k", "tools/x/config", "tools/x/deep/k", "tools/x/refs/k", "tools/y/HEAD", "tools/y/commondir"]);
    expect((await git(fresh, "status", "--porcelain", "--untracked-files=all")).split("\n")).toEqual(["M app.ts", "?? docs/HEAD", "?? docs/refs/k", "?? node_modules/left/index.js"]);
  });

  it("takes in only the room's commit: no tags, no other refs, and nothing on failure", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const { commit } = await handoffCommit(old, base, { "app.ts": "room\n" });
    const tree = await git(old, "rev-parse", `${commit}^{tree}`);
    await git(old, "tag", "main", commit);
    const before = await refs(fresh);
    const tagged = await bundled(old, base, tree, ["refs/tags/main"]);
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...tagged })).rejects.toThrow(/more than the room's files/);
    expect(await refs(fresh)).toBe(before);
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...await handoffCommit(old, base, { "app.ts": "room\n" }), ref: "refs/heads/main" })).rejects.toThrow(/malformed ref/);
  });

  it("refuses changes that would take far more room than their bundle", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const large = run("git", ["-C", old, "hash-object", "-w", "--stdin"], { maxBuffer: 1024 * 1024 });
    large.child.stdin?.end(Buffer.alloc(1024 * 1024, 97));
    const blob = (await large).stdout.trim();
    const sent = await handoffCommit(old, base, Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`copies/${index}.txt`, { mode: "100644", blob }])));
    expect(sent.bundle.byteLength).toBeLessThan(20_000);
    const receive = (limits: { maxBytes?: number; maxEntries?: number; maxPathBytes?: number }) => receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent, limits });
    const before = await refs(fresh);
    await expect(receive({ maxBytes: 7 * 1024 * 1024 })).rejects.toThrow(/too large to check out here \(more than 7 MiB\)/);
    await expect(receive({ maxEntries: 8 })).rejects.toThrow(/more than 8 files and folders/);
    await expect(receive({ maxPathBytes: 50 })).rejects.toThrow(/file and folder names/);
    expect(await refs(fresh)).toBe(before);
    await receive({ maxBytes: 8 * 1024 * 1024, maxEntries: 9 });
  });

  it("takes over only a handoff that was received here, and measures it again", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const sent = await handoffCommit(old, base, { "app.ts": "room\n" });
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent, limits: { maxBytes: 1 } })).rejects.toThrow(/too large/);
    // Git keeps a refused commit's files, though nothing names them.
    await git(fresh, "cat-file", "-e", sent.commit);
    await expect(adopt(fresh, base, sent.commit)).rejects.toThrow(/didn't arrive here/);
    await git(fresh, "update-ref", "refs/multicode/handoff/room", sent.commit);
    const dataDirectory = await temp("multicode-handoff-data-");
    await expect(adoptDirectHostedWorkspace({ cwd: fresh, roomId: "room", baseCommit: base, commit: sent.commit, branch: "multicode/handoff-room", dataDirectory, limits: { maxBytes: 1 } })).rejects.toThrow(/too large/);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
  });

  it("leaves Git LFS downloads to the person", async () => {
    const { old, fresh } = await twoCheckouts();
    await writeFile(path.join(old, ".gitattributes"), "*.bin filter=downloads\n");
    await git(old, "add", "-A");
    await git(old, "commit", "-qm", "attributes");
    const base = await git(old, "rev-parse", "HEAD");
    await git(fresh, "pull", "-q");
    await git(fresh, "config", "filter.downloads.smudge", "sh -c 'cat; echo skip=$GIT_LFS_SKIP_SMUDGE'");
    await takeOver(fresh, base, await handoffCommit(old, base, { "large.bin": "pointer\n" }));
    expect(await readFile(path.join(fresh, "large.bin"), "utf8")).toBe("pointer\nskip=1\n");
  });

  it("refuses a sparse checkout that has no place for one of the room's files, and takes one that has", async () => {
    const { old, fresh } = await twoCheckouts();
    for (const folder of ["in", "out"]) { await mkdir(path.join(old, folder)); await writeFile(path.join(old, folder, "a.ts"), "a\n"); }
    await git(old, "add", "-A");
    await git(old, "commit", "-qm", "folders");
    const base = await git(old, "rev-parse", "HEAD");
    await git(fresh, "pull", "-q");
    await git(fresh, "sparse-checkout", "set", "in");
    const before = await refs(fresh);
    for (const [files, named] of [[{ "out/a.ts": "room\n" }, /sparse and leaves out out\/a\.ts, which/], [{ "out/new.ts": "room\n", "in/a.ts": "room\n" }, /leaves out out\/new\.ts, which/]] as const) {
      const sent = await handoffCommit(old, base, files);
      await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent })).rejects.toThrow(named);
    }
    expect(await refs(fresh)).toBe(before);
    expect(await git(fresh, "status", "--porcelain")).toBe("");
    await takeOver(fresh, base, await handoffCommit(old, base, { "in/a.ts": "room\n", "in/new.ts": "new\n", "app.ts": "room\n" }));
    expect(await readFile(path.join(fresh, "in", "a.ts"), "utf8")).toBe("room\n");
    expect(await git(fresh, "status", "--porcelain")).toBe("M app.ts\n M in/a.ts\n?? in/new.ts");
  }, 60_000);

  it("never writes over a file here that git ignores, and says so before the credentials are sent", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await writeFile(path.join(fresh, ".git", "info", "exclude"), "local.db\ncache/\nkeep\n");
    await writeFile(path.join(fresh, "local.db"), "mine\n");
    await mkdir(path.join(fresh, "cache"));
    await writeFile(path.join(fresh, "cache", "one"), "mine too\n");
    await writeFile(path.join(fresh, "keep"), "a file where the room has a folder\n");
    const before = await refs(fresh);
    for (const [files, named] of [[{ "local.db": "theirs\n" }, /has local\.db, which isn't in git/], [{ cache: "theirs\n" }, /has cache\/one/], [{ "keep/inner": "theirs\n" }, /has keep,/]] as const) {
      const sent = await handoffCommit(old, base, { "app.ts": "room\n", ...files });
      await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent })).rejects.toThrow(named);
      // The same when the file turned up after the package was checked.
      await git(fresh, "fetch", "-q", old, "+refs/multicode/handoff/room:refs/multicode/handoff/room");
      await expect(adopt(fresh, base, sent.commit)).rejects.toThrow(named);
      await git(fresh, "update-ref", "-d", "refs/multicode/handoff/room");
    }
    expect(await readFile(path.join(fresh, "local.db"), "utf8")).toBe("mine\n");
    expect(await readFile(path.join(fresh, "cache", "one"), "utf8")).toBe("mine too\n");
    expect(await readFile(path.join(fresh, "keep"), "utf8")).toBe("a file where the room has a folder\n");
    expect(await refs(fresh)).toBe(before);
    expect(await git(fresh, "status", "--porcelain")).toBe("");
  }, 60_000);

  it("finds an ignored folder under a file's name in another case", async (context) => {
    const { old, fresh, base } = await twoCheckouts();
    await writeFile(path.join(fresh, ".git", "info", "exclude"), "cache/\n");
    await mkdir(path.join(fresh, "cache"));
    await writeFile(path.join(fresh, "cache", "one"), "mine\n");
    if (!await lstat(path.join(fresh, "Cache")).catch(() => undefined)) { context.skip(); return; }
    await expect(takeOver(fresh, base, await handoffCommit(old, base, { Cache: "theirs\n" }))).rejects.toThrow(/has cache\/one/);
    expect(await readFile(path.join(fresh, "cache", "one"), "utf8")).toBe("mine\n");
  });

  it.runIf(process.platform === "linux")("finds an ignored file whose name isn't UTF-8", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const mine = Buffer.concat([Buffer.from(`${fresh}/`), Buffer.from([0xff])]);
    await writeFile(path.join(fresh, ".git", "info", "exclude"), "*\n");
    await writeFile(mine, "mine\n");
    const blob = await git(old, "rev-parse", `${base}:app.ts`);
    const tree = await makeTree(old, Buffer.concat([Buffer.from(`100644 blob ${blob}\tapp.ts\x00100644 blob ${blob}\t`), Buffer.from([0xff, 0])]));
    await expect(takeOver(fresh, base, await bundled(old, base, tree))).rejects.toThrow(/isn't in git and is where/);
    expect(await readFile(mine, "utf8")).toBe("mine\n");
  });

  it("doesn't delete what is in a submodule the room replaced with a file", async () => {
    const { old, fresh } = await twoCheckouts();
    const library = await temp("multicode-handoff-library-");
    await git(library, "init", "-q");
    await writeFile(path.join(library, "a.ts"), "a\n");
    await git(library, "add", "-A");
    await git(library, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "a");
    await git(old, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "lib");
    await git(old, "commit", "-qm", "submodule");
    const base = await git(old, "rev-parse", "HEAD");
    await git(fresh, "pull", "-q");
    const replaced = await handoffCommit(old, base, { lib: null, Lib: "file\n" });
    const direct = await handoffCommit(old, base, { lib: "file\n" });
    // Not checked out: only an empty folder is there, which nothing is lost with.
    await receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...direct });
    await git(fresh, "-c", "protocol.file.allow=always", "submodule", "--quiet", "update", "--init");
    await writeFile(path.join(fresh, "lib", "a.ts"), "my work\n");
    for (const sent of [direct, { ...replaced, bundle: await rebundled(old, base, replaced.commit) }]) {
      await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent })).rejects.toThrow(/in the place of the submodule lib/);
    }
    expect(await readFile(path.join(fresh, "lib", "a.ts"), "utf8")).toBe("my work\n");
  }, 60_000);

  it("refuses to make an ignored file here the room's, where the room deleted one the base had", async () => {
    const { old, fresh } = await twoCheckouts();
    await writeFile(path.join(old, ".env"), "TOKEN=old\n");
    await writeFile(path.join(old, "Old.md"), "old\n");
    await git(old, "add", "-A");
    await git(old, "commit", "-qm", "env");
    const base = await git(old, "rev-parse", "HEAD");
    await git(old, "rm", "-q", ".env", "Old.md");
    await writeFile(path.join(old, "old.md"), "old\n");
    await writeFile(path.join(old, ".gitignore"), ".env\n");
    await git(old, "add", "-A");
    await git(old, "commit", "-qm", "no env");
    await git(fresh, "pull", "-q");
    await writeFile(path.join(fresh, ".env"), "TOKEN=mine\n");
    const sent = await handoffCommit(old, base, { ".env": null, "Old.md": null, "old.md": "old\n" });
    await expect(takeOver(fresh, base, sent)).rejects.toThrow(/has \.env, which isn't in git here but/);
    await rm(path.join(fresh, ".env"));
    await expect(takeOver(fresh, base, sent)).resolves.toMatchObject({ held: [] });
  });

  it("changes a file into a folder, a folder into a file, and a name's case, as the room did", async () => {
    const { old, fresh } = await twoCheckouts();
    await mkdir(path.join(old, "lib"));
    await writeFile(path.join(old, "lib", "a.ts"), "a\n");
    await writeFile(path.join(old, "Readme.md"), "read\n");
    await git(old, "add", "-A");
    await git(old, "commit", "-qm", "more");
    const base = await git(old, "rev-parse", "HEAD");
    await git(fresh, "pull", "-q");
    await takeOver(fresh, base, await handoffCommit(old, base, { "gone.ts": null, "gone.ts/inner.ts": "inner\n", "lib/a.ts": null, lib: "file\n", "Readme.md": null, "README.md": "read\n" }));
    expect(await readFile(path.join(fresh, "gone.ts", "inner.ts"), "utf8")).toBe("inner\n");
    expect(await readFile(path.join(fresh, "lib"), "utf8")).toBe("file\n");
    expect(await readFile(path.join(fresh, "README.md"), "utf8")).toBe("read\n");
  });

  it("counts untracked files the person's git config hides, and keeps them", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const sent = await handoffCommit(old, base, { "app.ts": "room\n" });
    await receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent });
    await git(fresh, "config", "status.showUntrackedFiles", "no");
    await writeFile(path.join(fresh, "notes.txt"), "mine\n");
    await expect(adopt(fresh, base, sent.commit)).rejects.toThrow(/uncommitted changes/);
    expect(await readFile(path.join(fresh, "notes.txt"), "utf8")).toBe("mine\n");
  });

  it("puts back exactly what it changed when it fails halfway, from a branch or a detached commit", async () => {
    for (const detached of [false, true]) {
      const { old, fresh, base } = await twoCheckouts();
      const sent = await handoffCommit(old, base, { "app.ts": "room\n", "gone.ts": null, "gone.ts/inner.ts": "inner\n", "deep/er/new.ts": "new\n", "src/new.ts": "new\n" });
      await receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent });
      await writeFile(path.join(fresh, ".git", "info", "exclude"), "ignored\n");
      await mkdir(path.join(fresh, "src"));
      await writeFile(path.join(fresh, "src", "ignored"), "mine\n");
      if (detached) await git(fresh, "switch", "-q", "--detach");
      const head = await readFile(path.join(fresh, ".git", "HEAD"), "utf8");
      // The room's checkpoint ref can't be written, after the files, the branch and HEAD changed.
      await git(fresh, "update-ref", "refs/multicode/checkpoints/room/in-the-way", base);
      const before = await refs(fresh);
      await expect(adopt(fresh, base, sent.commit)).rejects.toThrow(/refs\/multicode\/checkpoints\/room/);
      expect(await readFile(path.join(fresh, ".git", "HEAD"), "utf8")).toBe(head);
      expect(await refs(fresh)).toBe(before);
      expect(await git(fresh, "status", "--porcelain")).toBe("");
      expect(await readFile(path.join(fresh, "src", "ignored"), "utf8")).toBe("mine\n");
      expect(await readFile(path.join(fresh, "gone.ts"), "utf8")).toBe("remove me\n");
      await expect(lstat(path.join(fresh, "deep"))).rejects.toThrow();
    }
  });

  it("leaves the checkout alone when git refuses the room's files", async () => {
    const { old, fresh, base } = await twoCheckouts();
    const before = await refs(fresh);
    const blob = await git(old, "rev-parse", `${base}:app.ts`);
    const linked = await makeTree(old, `120000 blob ${blob}\t.gitmodules\x00100644 blob ${blob}\tapp.ts\x00`);
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...await bundled(old, base, linked) })).rejects.toThrow(/\.gitmodules/);
    // A local edit git was told not to look at.
    await writeFile(path.join(fresh, "app.ts"), "my local settings\n");
    await git(fresh, "update-index", "--assume-unchanged", "app.ts");
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...await handoffCommit(old, base, { "app.ts": "room\n" }) })).rejects.toThrow(/app\.ts/);
    // One the room didn't change would become part of the room.
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: base })).rejects.toThrow(/ignore your changes to app\.ts/);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("my local settings\n");
    expect(await refs(fresh)).toBe(before);
    expect(await git(fresh, "symbolic-ref", "--short", "HEAD")).toBe("main");
  });

  it.runIf(process.platform === "win32")("never writes into a folder through its 8.3 name", async (context) => {
    const { old, fresh, base } = await twoCheckouts();
    await mkdir(path.join(fresh, "longfoldername"));
    await writeFile(path.join(fresh, "longfoldername", "ignored"), "mine\n");
    await writeFile(path.join(fresh, ".git", "info", "exclude"), "longfoldername/\n");
    if (!await lstat(path.join(fresh, "LONGFO~1")).catch(() => undefined)) { context.skip(); return; }
    const sent = await handoffCommit(old, base, { "LONGFO~1/new.ts": "theirs\n" });
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", baseCommit: base, ...sent })).rejects.toThrow(/LONGFO~1/);
  });
});
