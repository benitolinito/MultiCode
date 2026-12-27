import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorkspaceTree, committedAttributesArgs, discardFileChanges, git as gitInRoom, gitDiffArgs, gitRaw, gitStatusArgs, inspectRepository, stageFile, WorkspaceSnapshotter } from "./index.js";

const run = promisify(execFile);
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))); });

/**
 * A checkout whose submodule has a `.git` an agent wrote: its attributes and config name a clean filter that leaves a
 * marker. Git runs it when it hashes a changed file of the submodule, which needs an edit that keeps the file's size.
 */
async function planted() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-submodule-")));
  directories.push(base);
  const root = path.join(base, "repo"), sub = path.join(root, "sub [1]"), marker = path.join(base, "ran");
  await mkdir(sub, { recursive: true });
  const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "core.autocrlf=false", ...args], { cwd })).stdout.trim();
  for (const cwd of [root, sub]) {
    await git(cwd, "init", "-q");
    await git(cwd, "config", "user.email", "t@example.com");
    await git(cwd, "config", "user.name", "T");
    await git(cwd, "config", "core.autocrlf", "false");
  }
  await writeFile(path.join(sub, "a.txt"), "v000\n");
  await git(sub, "add", ".");
  await git(sub, "commit", "-qm", "sub");
  await writeFile(path.join(root, "f.txt"), "one\n");
  // `ignore = none` in the working tree outranks diff.ignoreSubmodules, so only a flag keeps git out.
  await writeFile(path.join(root, ".gitmodules"), '[submodule "sub"]\n\tpath = "sub [1]"\n\turl = ./sub\n\tignore = none\n');
  await git(root, "-c", "advice.addEmbeddedRepo=false", "add", ".");
  await git(root, "commit", "-qm", "base");
  await mkdir(path.join(sub, ".git", "info"), { recursive: true });
  await writeFile(path.join(sub, ".git", "info", "attributes"), "*.txt filter=x\n");
  await git(sub, "config", "filter.x.clean", `sh -c 'echo ran >> "${marker.replaceAll("\\", "/")}"; cat'`);
  let edits = 0;
  const edit = async () => { edits += 1; await rm(marker, { force: true }); await writeFile(path.join(sub, "a.txt"), `v${String(edits).padStart(3, "0")}\n`); };
  const ran = () => readFile(marker, "utf8").then(() => true, () => false);
  const gitlink = async (tree: string) => (await git(root, "ls-tree", tree, "--", "sub [1]")).split(/\s/)[2];
  return { base, root, sub, git: (...args: string[]) => git(root, ...args), subGit: (...args: string[]) => git(sub, ...args), edit, ran, gitlink };
}

describe("host git and a submodule whose .git an agent wrote", () => {
  it("runs none of its filters for a status, a diff, a capture or a staged file", async () => {
    const { base, root, edit, ran, git } = await planted();
    // The fixture does reach the filter: git's own commands run it.
    for (const args of [["status", "--porcelain=v1"], ["diff", "HEAD"], ["add", "-A"]]) {
      await edit();
      await git(...args);
      expect(await ran(), args.join(" ")).toBe(true);
    }
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath: path.join(base, "session", "index") });
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["inspect", () => inspectRepository(root)],
      ["status", () => gitRaw(root, [...committedAttributesArgs, ...gitStatusArgs("-z")])],
      ["diff", () => gitRaw(root, [...committedAttributesArgs, ...gitDiffArgs(["HEAD"])])],
      ["capture", () => captureWorkspaceTree(root)],
      ["first snapshot", () => snapshotter.capture()],
      ["next snapshot", () => snapshotter.capture()],
      ["stage the submodule", () => stageFile(root, "sub [1]")],
      ["stage a file", () => stageFile(root, "f.txt")],
      ["revert the submodule", () => discardFileChanges(root, "sub [1]")],
    ];
    for (const [name, call] of calls) {
      await edit();
      await call();
      expect(await ran(), name).toBe(false);
    }
  }, 60_000);

  it("still captures the commit the submodule is at, and every other change", async () => {
    const { root, sub, subGit, git, gitlink } = await planted();
    const before = await gitlink("HEAD");
    await writeFile(path.join(root, "f.txt"), "two\n");
    await writeFile(path.join(root, "new.txt"), "new\n");
    await subGit("commit", "--allow-empty", "-qm", "moved");
    const moved = await subGit("rev-parse", "HEAD");
    expect(moved).not.toBe(before);
    const tree = await captureWorkspaceTree(root);
    expect(await gitlink(tree)).toBe(moved);
    expect(await git("show", `${tree}:f.txt`)).toBe("two");
    expect(await git("show", `${tree}:new.txt`)).toBe("new");
    expect(await gitRaw(root, gitStatusArgs())).toContain("sub [1]");
    await stageFile(root, "sub [1]");
    expect(await git("ls-files", "-s", "--", ":(literal)sub [1]")).toContain(moved);

    // Without a .git the recorded commit stays; without the folder the submodule is gone.
    await rename(path.join(sub, ".git"), path.join(root, "..", "held"));
    expect(await gitlink(await captureWorkspaceTree(root))).toBe(before);
    await rm(sub, { recursive: true, force: true });
    expect(await gitlink(await captureWorkspaceTree(root))).toBeUndefined();
  }, 60_000);

  it("captures a submodule in an ignored folder, and one whose folder became a link", async () => {
    const { base, root, sub, git, ran, edit } = await planted();
    const vendored = path.join(root, "vendor", "deep");
    await mkdir(path.dirname(vendored), { recursive: true });
    await rename(sub, vendored);
    await git("-c", "advice.addEmbeddedRepo=false", "add", "-A");
    await git("commit", "-qm", "vendored");
    const at = async (tree: string) => (await git("ls-tree", "-r", tree, "--", "vendor")).split(/\s+/);
    const recorded = (await at("HEAD"))[2];
    await writeFile(path.join(root, ".gitignore"), "vendor/\n");
    await writeFile(path.join(root, "f.txt"), "two\n");
    // A repository inside this one that is no submodule yet is recorded as git records it.
    await mkdir(path.join(root, "nested"));
    await run("git", ["init", "-q"], { cwd: path.join(root, "nested") });
    await run("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "--allow-empty", "-qm", "n"], { cwd: path.join(root, "nested") });
    await edit().catch(() => undefined);
    const tree = await captureWorkspaceTree(root);
    expect(await ran()).toBe(false);
    expect((await at(tree))[2]).toBe(recorded);
    expect(await git("show", `${tree}:f.txt`)).toBe("two");
    expect(await git("show", `${tree}:.gitignore`)).toBe("vendor/");
    expect(await git("ls-tree", tree, "--", "nested")).toMatch(/^160000 /);

    await rm(path.join(root, ".gitignore"));
    await rename(path.join(root, "vendor"), path.join(base, "elsewhere"));
    // Windows needs a privilege for a real link; git takes a junction for a folder.
    const real = await symlink(path.join(base, "elsewhere"), path.join(root, "vendor"), "dir").then(() => true, () => false);
    if (!real) await symlink(path.join(base, "elsewhere"), path.join(root, "vendor"), "junction");
    const linked = await captureWorkspaceTree(root);
    if (real) expect((await at(linked))[0]).toBe("120000");
    expect(await git("show", `${linked}:f.txt`)).toBe("two");
  }, 60_000);

  it.each([["beside a submodule", true], ["without one", false]])("captures every other change when a repository inside has no commit yet, %s", async (_name, submodule) => {
    const { base, root, sub, git, gitlink } = await planted();
    if (!submodule) {
      await rm(sub, { recursive: true, force: true });
      await git("commit", "-qam", "no submodule");
    }
    const snapshotter = await WorkspaceSnapshotter.open({ root, indexPath: path.join(base, "session", "index") });
    await snapshotter.capture();
    for (const name of ["[fresh]", "born"]) {
      await mkdir(path.join(root, "apps", name), { recursive: true });
      await run("git", ["init", "-q"], { cwd: path.join(root, "apps", name) });
      await writeFile(path.join(root, "apps", name, "a.txt"), "a\n");
    }
    await run("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "--allow-empty", "-qm", "n"], { cwd: path.join(root, "apps", "born") });
    await writeFile(path.join(root, "f.txt"), "two\n");
    await writeFile(path.join(root, "apps", "new.txt"), "new\n");
    for (const tree of [await captureWorkspaceTree(root), (await snapshotter.capture()).tree, (await snapshotter.capture()).tree]) {
      expect(await git("show", `${tree}:f.txt`)).toBe("two");
      expect(await git("ls-tree", "--name-only", `${tree}:apps`)).toBe("born\nnew.txt");
      expect(await gitlink(tree)).toBe(submodule ? await gitlink("HEAD") : undefined);
    }
  }, 60_000);

  it("leaves out only the submodule, whatever its name, and keeps a folder's recorded case", async () => {
    const { root, git } = await planted();
    const names = ["!bang/s[1]", "^hat/sub", "-dash/sub", "]b/sub", "日本/sub", "vendor/sub"], marker = path.join(root, "..", "ran").replaceAll("\\", "/");
    for (const name of names) {
      const folder = path.join(root, name), inner = (...args: string[]) => run("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "core.autocrlf=false", ...args], { cwd: folder });
      await mkdir(folder, { recursive: true });
      await inner("init", "-q");
      await writeFile(path.join(folder, "a.txt"), "v000\n");
      await inner("add", ".");
      await inner("commit", "-qm", "sub");
    }
    await mkdir(path.join(root, "dir"));
    await writeFile(path.join(root, "dir", "k"), "k\n");
    await writeFile(path.join(root, "xendor"), "x\n");
    // Named as the pathspec that leaves out vendor/sub is spelled, and as the next one is.
    const lookalikes = ["[v]endor/sub", "[vv]endor/sub", ...(process.platform === "win32" ? [] : ["[]]b/sub"])];
    for (const name of lookalikes) {
      await mkdir(path.join(root, name), { recursive: true });
      await writeFile(path.join(root, name, "old"), "o\n");
    }
    await git("-c", "advice.addEmbeddedRepo=false", "add", "-A");
    await git("commit", "-qm", "named");
    for (const name of names) {
      const folder = path.join(root, name);
      await mkdir(path.join(folder, ".git", "info"), { recursive: true });
      await writeFile(path.join(folder, ".git", "info", "attributes"), "*.txt filter=x\n");
      await run("git", ["config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`], { cwd: folder });
      await writeFile(path.join(folder, "a.txt"), "v001\n");
    }
    await writeFile(path.join(root, ".gitignore"), names.map((name) => `${name.split("/")[0]?.replace(/^!/, "\\!")}/\n`).join(""));
    await writeFile(path.join(root, "xendor"), "y\n");
    await writeFile(path.join(root, "[v]endor", "sub", "new"), "n\n");
    for (const name of lookalikes) await rm(path.join(root, name, "old"));
    await rename(path.join(root, "dir"), path.join(root, "Dir"));
    await writeFile(path.join(root, "Dir", "new"), "n\n");
    await rm(marker, { force: true });
    const tree = await captureWorkspaceTree(root);
    expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
    const changed = (await git("diff-tree", "-r", "--no-renames", "--name-only", "HEAD", tree)).split("\n").filter((name) => !name.startsWith("["));
    const bracketed = (await git("diff-tree", "-r", "--no-renames", "--name-status", "HEAD", tree, "--", ...lookalikes.map((name) => `:(literal)${name}`))).split("\n");
    expect(bracketed.sort()).toEqual(["A\t[v]endor/sub/new", ...lookalikes.map((name) => `D\t${name}/old`)].sort());
    // Where case matters, the folder was renamed; elsewhere git keeps the name it has.
    expect(changed).toEqual(await git("config", "core.ignorecase").catch(() => "") === "true" ? [".gitignore", "dir/new", "xendor"] : [".gitignore", "Dir/k", "Dir/new", "dir/k", "xendor"]);
  }, 60_000);

  // Linux alone takes such a name; macOS and Windows hold names as Unicode.
  it.runIf(process.platform === "linux")("leaves out a submodule whose name isn't UTF-8", async () => {
    const { root, git } = await planted();
    const marker = path.join(root, "..", "ran-bytes");
    const shell = async (script: string) => { await run("sh", ["-ec", script], { cwd: root }); };
    const name = "s$(printf '\\351')b";
    await shell(`mkdir "${name}"; cd "${name}"; git init -q; echo v000 > a.txt; git add .; git -c user.email=t@example.com -c user.name=T commit -qm sub`);
    await git("-c", "advice.addEmbeddedRepo=false", "add", "-A");
    await git("commit", "-qm", "bytes");
    await shell(`cd "${name}"; echo "*.txt filter=x" > .git/info/attributes; git config filter.x.clean "sh -c 'echo ran >> \\"${marker}\\"; cat'"; echo v001 > a.txt`);
    await rm(marker, { force: true });
    const tree = await captureWorkspaceTree(root);
    expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
    expect(await git("diff-tree", "-r", "--name-only", "HEAD", tree)).toBe("");
  }, 60_000);

  it("runs none of them when it switches commits, though the user's git follows submodules", async () => {
    const { root, git, subGit, ran, edit } = await planted();
    await git("config", "submodule.recurse", "true");
    await git("config", "submodule.sub.active", "true");
    await git("config", "submodule.sub.url", "./sub");
    await git("branch", "before");
    await edit();
    await subGit("commit", "-qam", "changed");
    await git("add", "sub [1]");
    await git("commit", "-qm", "moved");
    await git("branch", "after");
    const marker = path.join(root, "..", "ran"), forget = () => rm(marker, { force: true });
    // Every file git writes out goes through this one; the clean filter depends on timing.
    await subGit("config", "filter.x.smudge", `sh -c 'echo ran >> "${marker.replaceAll("\\", "/")}"; cat'`);
    await forget();
    // The fixture does reach the filter: git's own command runs it.
    await git("read-tree", "-m", "-u", "HEAD", "before");
    expect(await ran()).toBe(true);
    await git("reset", "-q", "--hard", "HEAD");
    await forget();
    await gitInRoom(root, ["switch", "--quiet", "before"]);
    await gitInRoom(root, ["read-tree", "-m", "-u", "HEAD", "after"]);
    await gitInRoom(root, ["reset", "--quiet", "--hard", "HEAD"]);
    expect(await ran()).toBe(false);
  }, 60_000);
});
