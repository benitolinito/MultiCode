import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { committedAttributesArgs, git, GitConfigChangedError, gitRaw } from "./git.js";

/**
 * Captures the working tree of a repository (tracked and untracked files,
 * honouring ignores) as a git tree, like captureWorkspaceTree, but through one
 * persistent private index whose stat cache survives between captures. Clean
 * tracked files then cost an lstat each instead of a rehash.
 *
 * Every capture re-seeds the index from HEAD with `read-tree -m`, which keeps
 * the stat data of entries that still match HEAD. So the result always equals
 * a fresh-index capture: a file staged by an earlier capture drops out once a
 * .gitignore change (or info/exclude) starts ignoring it, and a moved HEAD
 * needs no special case. The index is a disposable cache: it lives outside the
 * worktree and is rebuilt when it is missing or corrupt.
 */
export class WorkspaceSnapshotter {
  private tail: Promise<unknown> = Promise.resolve();

  private constructor(readonly root: string, private readonly indexPath: string) {}

  static async open(options: { root: string; indexPath: string }): Promise<WorkspaceSnapshotter> {
    // Native separators, as inspectRepository gives the root (Git for Windows prints `C:/x/y`).
    const root = path.resolve(await git(options.root, ["rev-parse", "--show-toplevel"]));
    const indexPath = path.resolve(options.indexPath);
    await mkdir(path.dirname(indexPath), { recursive: true, mode: 0o700 });
    // This process is the index's only writer (the checkout lease), so a lock left here is from a killed run.
    await rm(`${indexPath}.lock`, { force: true });
    return new WorkspaceSnapshotter(root, indexPath);
  }

  /** The working tree and the HEAD it was seeded from. Calls run one at a time, in order. */
  capture(): Promise<{ tree: string; head: string }> {
    const result = this.tail.then(() => this.captureOnce());
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async captureOnce(): Promise<{ tree: string; head: string }> {
    const head = await git(this.root, ["rev-parse", "HEAD"]);
    try {
      return { tree: await this.writeTree(head), head };
    } catch (error) {
      if (error instanceof GitConfigChangedError) throw error;
      // A corrupt or half-written cache: start it again once.
      await Promise.all([rm(this.indexPath, { force: true }), rm(`${this.indexPath}.lock`, { force: true })]);
      return { tree: await this.writeTree(head), head };
    }
  }

  private async writeTree(head: string): Promise<string> {
    const options = { env: { GIT_INDEX_FILE: this.indexPath }, maxBuffer: 40 * 1024 * 1024 };
    // Each step can rehash a racily clean file through its clean filter.
    await gitRaw(this.root, [...committedAttributesArgs, "read-tree", "-m", head], options);
    await gitRaw(this.root, [...committedAttributesArgs, "add", "-A", "--", "."], options);
    return (await gitRaw(this.root, [...committedAttributesArgs, "write-tree"], options)).trim();
  }
}
