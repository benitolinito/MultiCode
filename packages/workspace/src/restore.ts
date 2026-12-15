import { lstat, mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { committedAttributesArgs, git, gitRaw, gitWithEnv, inspectRepository } from "./git.js";

/** Reject paths that are absolute, contain `..`, or are otherwise not plain repository-relative file paths. */
export function assertRepositoryPath(file: string): string {
  if (!file || file.includes("\0") || file.includes("\\") || path.posix.isAbsolute(file) || /^[A-Za-z]:/.test(file)) throw new Error(`Invalid workspace path: ${file}`);
  const normalized = path.posix.normalize(file);
  if (normalized !== file || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith(".git/") || normalized === ".git") {
    throw new Error(`Workspace path escapes the repository: ${file}`);
  }
  return normalized;
}

function splitNul(value: string): string[] {
  return value.split("\0").filter(Boolean);
}

/** Files that differ between two trees (or commits), as repository-relative paths. */
export async function changedPathsBetween(cwd: string, from: string, to: string): Promise<string[]> {
  const repository = await inspectRepository(cwd);
  return splitNul(await gitRaw(repository.root, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]));
}

/** `mode blob` for each requested path present in the tree; absent paths are missing from the map. */
export async function treeEntries(cwd: string, treeish: string, paths: string[]): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  if (!paths.length) return entries;
  const repository = await inspectRepository(cwd);
  // `--full-tree` with literal pathspecs keeps results root-relative whatever the cwd.
  const output = await gitRaw(repository.root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", treeish, "--", ...paths]);
  for (const record of splitNul(output)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , object] = record.slice(0, tab).split(" ");
    entries.set(record.slice(tab + 1), `${mode} ${object}`);
  }
  return entries;
}

/**
 * Make the working-tree copies of `paths` match `sourceTree`: files present in
 * the tree are written from it, files absent from it are deleted. The real
 * index and HEAD are not touched.
 */
export async function restoreWorkspacePaths(cwd: string, sourceTree: string, paths: string[]): Promise<void> {
  const files = [...new Set(paths.map(assertRepositoryPath))];
  if (!files.length) return;
  const repository = await inspectRepository(cwd);
  const present = await treeEntries(cwd, sourceTree, files);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-restore-"));
  try {
    const restore = files.filter((file) => present.has(file));
    if (restore.length) {
      const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
      await gitWithEnv(repository.root, ["read-tree", sourceTree], environment);
      await gitWithEnv(repository.root, [...committedAttributesArgs, "--literal-pathspecs", "checkout-index", "-f", "--", ...restore], environment);
    }
    for (const file of files.filter((candidate) => !present.has(candidate))) {
      await unlink(path.join(repository.root, ...file.split("/"))).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

/** Index mode of a submodule's commit pointer (a gitlink). */
const gitlinkMode = "160000";

/**
 * Refuse a path that git would expand to more than itself: a directory on
 * disk, or one in the index or in HEAD (`head`, when reverting; e.g. a
 * deleted directory), so an action on "one file" never reaches the files
 * beneath it. A missing path is allowed, so a deletion can still be staged or
 * reverted. A submodule's directory is allowed when git tracks it as one
 * gitlink: in the index when staging, in HEAD when reverting. Git then moves
 * only its commit pointer and leaves the files in it alone (reverting passes
 * `--no-recurse-submodules`, so `submodule.recurse` cannot check it out).
 */
async function assertSingleFile(root: string, relative: string, head?: Map<string, string>): Promise<void> {
  const refuse = () => new Error(`Not changing ${relative}: it is a directory, not a file. Accept or revert the files in it one by one.`);
  const entry = await lstat(path.join(root, ...relative.split("/"))).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  const indexed = splitNul(await gitRaw(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", relative])).map((record) => {
    const tab = record.indexOf("\t");
    return { mode: record.slice(0, record.indexOf(" ")), name: record.slice(tab + 1) };
  });
  if ([...indexed.map(({ name }) => name), ...(head?.keys() ?? [])].some((name) => name !== relative)) throw refuse();
  if (!entry || entry.isFile() || entry.isSymbolicLink()) return;
  const indexGitlink = indexed.some(({ mode }) => mode === gitlinkMode);
  if (head && !head.has(relative) && indexGitlink) throw new Error(`Not reverting ${relative}: it is a newly added submodule. Remove it on the host directly.`);
  const gitlink = head ? head.get(relative)?.startsWith(`${gitlinkMode} `) : indexGitlink;
  if (!gitlink) throw refuse();
}

/** Discard every uncommitted change to one file, staged or not, returning it to HEAD (or deleting it when HEAD lacks it). */
export async function discardFileChanges(cwd: string, file: string): Promise<void> {
  const relative = assertRepositoryPath(file);
  const repository = await inspectRepository(cwd);
  const head = await treeEntries(cwd, "HEAD", [relative]);
  await assertSingleFile(repository.root, relative, head);
  const inHead = head.has(relative);
  if (inHead) {
    // `submodule.recurse=true` in the host's config would otherwise check out the recorded commit in a submodule and drop its uncommitted edits.
    await git(repository.root, [...committedAttributesArgs, "--literal-pathspecs", "restore", "--no-recurse-submodules", "--source=HEAD", "--staged", "--worktree", "--", relative]);
    return;
  }
  await git(repository.root, ["--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-q", "--", relative]);
  await unlink(path.join(repository.root, ...relative.split("/"))).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** Stage one file (including a deletion) in the repository's real index. */
export async function stageFile(cwd: string, file: string): Promise<void> {
  const relative = assertRepositoryPath(file);
  const repository = await inspectRepository(cwd);
  await assertSingleFile(repository.root, relative);
  // Adding hashes the file through its clean filter, chosen by HEAD's .gitattributes (see committedAttributesArgs).
  await git(repository.root, [...committedAttributesArgs, "--literal-pathspecs", "add", "-A", "--", relative]);
}
