import { lstatSync, unlinkSync, type Stats } from "node:fs";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { diffHunks } from "@multicode/protocol";
import { addWorkingTree, committedAttributesArgs, git, gitDiffArgs, gitlinkMode, gitRaw, gitWithEnv, inspectRepository, onDisk, utf8Name } from "./git.js";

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

/** Room for a listing of every path in a large repository. */
const listingBuffer = 256 * 1024 * 1024;

/** A name as git stores it, one character per byte: the reverse of `utf8Name`. */
const rawName = (name: string): string => Buffer.from(name).toString("latin1");

/**
 * Files that differ between two trees (or commits), as repository-relative paths. Here and in the next two functions
 * paths have one character per byte, since a name need not be UTF-8 and git has to be given the same bytes back; show
 * and judge them as `utf8Name` gives them.
 */
export async function changedPathsBetween(cwd: string, from: string, to: string): Promise<string[]> {
  const repository = await inspectRepository(cwd);
  return splitNul(await gitRaw(repository.root, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to], { encoding: "latin1", maxBuffer: listingBuffer }));
}

/** `mode blob` for each requested path present in the tree, and for the files in it where it is a folder; absent paths are missing from the map. */
export async function treeEntries(cwd: string, treeish: string, paths: string[]): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  if (!paths.length) return entries;
  const repository = await inspectRepository(cwd);
  const wanted = new Set(paths);
  // The whole tree: a command line takes neither every name nor any number of them.
  for (const record of splitNul(await gitRaw(repository.root, ["ls-tree", "-r", "-z", "--full-tree", treeish], { encoding: "latin1", maxBuffer: listingBuffer }))) {
    const tab = record.indexOf("\t"), file = record.slice(tab + 1);
    let found = wanted.has(file);
    for (let slash = file.indexOf("/"); !found && slash >= 0; slash = file.indexOf("/", slash + 1)) found = wanted.has(file.slice(0, slash));
    if (!found) continue;
    const [mode, , object] = record.slice(0, tab).split(" ");
    entries.set(file, `${mode} ${object}`);
  }
  return entries;
}

/**
 * Delete one file of the working tree, and never one that a link in its path leads to, outside the workspace perhaps. In
 * one step after the look, since a command that still runs could put such a link there. A file that is gone is fine.
 */
function unlinkInside(root: string, file: string): void {
  const look = (target: string | Buffer): Stats | undefined => {
    try { return lstatSync(target); } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
  };
  for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1)) {
    const folder = look(onDisk(root, file.slice(0, slash)));
    if (folder?.isSymbolicLink()) throw new Error(`Not deleting ${utf8Name(file)}: ${utf8Name(file.slice(0, slash))} is a link now.`);
    if (!folder?.isDirectory()) return;
  }
  const target = onDisk(root, file);
  if (look(target)) unlinkSync(target);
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
    // First, so a file that took a folder's place, or the other way round, is out of the way of what goes back there.
    for (const file of files.filter((candidate) => !present.has(candidate))) unlinkInside(repository.root, file);
    const restore = files.filter((file) => present.has(file));
    if (restore.length) {
      const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
      await gitWithEnv(repository.root, ["read-tree", sourceTree], environment);
      await gitRaw(repository.root, [...committedAttributesArgs, "checkout-index", "-f", "-z", "--stdin"], { env: environment, input: Buffer.from(`${restore.join("\0")}\0`, "latin1") });
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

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

/** `treeEntries` of HEAD for one path, by name as text. */
async function headEntries(cwd: string, relative: string): Promise<Map<string, string>> {
  return new Map([...await treeEntries(cwd, "HEAD", [rawName(relative)])].map(([file, entry]) => [utf8Name(file), entry]));
}

/** Discard every uncommitted change to one file, staged or not, returning it to HEAD (or deleting it when HEAD lacks it). */
export async function discardFileChanges(cwd: string, file: string): Promise<void> {
  const relative = assertRepositoryPath(file);
  const repository = await inspectRepository(cwd);
  const head = await headEntries(cwd, relative);
  await assertSingleFile(repository.root, relative, head);
  const inHead = head.has(relative);
  if (inHead) {
    // `submodule.recurse=true` in the host's config would otherwise check out the recorded commit in a submodule and drop its uncommitted edits.
    await git(repository.root, [...committedAttributesArgs, "--literal-pathspecs", "restore", "--no-recurse-submodules", "--source=HEAD", "--staged", "--worktree", "--", relative]);
    return;
  }
  // A path in neither HEAD, the index nor the working tree has nothing to discard: refused, so a request can't name
  // (and the room and the agent can't be told about) a file that isn't there.
  const indexed = await gitRaw(repository.root, ["--literal-pathspecs", "ls-files", "-z", "--full-name", "--", relative]);
  const exists = await lstat(path.join(repository.root, ...relative.split("/"))).then(() => true, () => false);
  if (!indexed && !exists) throw new Error(`Not changing ${relative}: there is no such file.`);
  // An ignored file (a local database, say) is no change the room can see, and neither git nor an undo could bring it back.
  if (!indexed && !await gitRaw(repository.root, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--full-name", "--", relative])) {
    throw new Error(`Not changing ${relative}: git ignores it, so it isn't one of the changes here.`);
  }
  await git(repository.root, ["--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-q", "--", relative]);
  unlinkInside(repository.root, rawName(relative));
}

/** Stage one file (including a deletion) in the repository's real index. */
export async function stageFile(cwd: string, file: string): Promise<void> {
  const relative = assertRepositoryPath(file);
  const repository = await inspectRepository(cwd);
  await assertSingleFile(repository.root, relative);
  // Adding hashes the file through its clean filter, chosen by HEAD's .gitattributes (see committedAttributesArgs).
  await addWorkingTree(repository.root, { file: relative });
}

/**
 * Discard one hunk of a file's uncommitted change: the hunk of the host's own `git diff HEAD` for the file whose
 * `diffHunkId` is `hunkId`, so a request can only undo a change that is there. The working tree loses the hunk; so does
 * the index when the change was staged. Throws when no such hunk is left, e.g. because the file changed since.
 */
export async function discardFileHunk(cwd: string, file: string, hunkId: string): Promise<void> {
  const relative = assertRepositoryPath(file);
  const repository = await inspectRepository(cwd);
  await assertSingleFile(repository.root, relative, await headEntries(cwd, relative));
  // The same diff as the room's preview, with the blank lines `git apply` expects whatever the host's config says, byte for byte.
  const diff = await gitRaw(repository.root, [
    ...committedAttributesArgs, "-c", "diff.suppressBlankEmpty=false", "--no-optional-locks", "--literal-pathspecs",
    ...gitDiffArgs(["--unified=3", "HEAD", "--", relative]),
  ], { maxBuffer: 32 * 1024 * 1024, encoding: "latin1" });
  // The room named the hunk by its text as UTF-8, which has the same lines.
  const hunk = diffHunks(Buffer.from(diff, "latin1").toString("utf8")).find((candidate) => candidate.path === relative && candidate.id === hunkId);
  if (!hunk) throw new Error(`That change is no longer in ${relative}: the file changed since the room saw it.`);
  const lines = diff.split("\n");
  // A mode change belongs to the whole file, not to this hunk: leave it as it is.
  const header = lines.slice(hunk.fileHeader.start, hunk.fileHeader.end).filter((line) => !/^(?:old|new) mode /.test(line));
  const body = lines.slice(hunk.start, hunk.end);
  while (body.length && body.at(-1) === "") body.pop();
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-hunk-"));
  try {
    const patch = path.join(temporaryDirectory, "hunk.patch");
    await writeFile(patch, `${[...header, ...body].join("\n")}\n`, { encoding: "latin1", mode: 0o600 });
    // `git apply` on the working tree crashes with attr.tree set (git 2.50) and would otherwise pick filters from the
    // working tree's .gitattributes. So the hunk is undone in a scratch index holding the file as it is now, and the
    // result written back with checkout-index, both with HEAD's attributes, as restoreWorkspacePaths does.
    const scratch = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
    const entry = async (environment?: NodeJS.ProcessEnv) => {
      const args = ["--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", "--", relative];
      return (environment ? await gitWithEnv(repository.root, args, environment) : await gitRaw(repository.root, args)).split("\0")[0]?.split("\t")[0] ?? "";
    };
    await gitWithEnv(repository.root, ["read-tree", "HEAD"], scratch);
    await addWorkingTree(repository.root, { file: relative, env: scratch });
    const before = await entry(scratch);
    await gitWithEnv(repository.root, [...committedAttributesArgs, "apply", "-R", "--cached", "--whitespace=nowarn", patch], scratch);
    const after = await entry(scratch);
    if (after) {
      await gitWithEnv(repository.root, [...committedAttributesArgs, "--literal-pathspecs", "checkout-index", "-f", "--", relative], scratch);
    } else {
      unlinkInside(repository.root, rawName(relative));
    }
    // When the whole change was staged the index loses the hunk too; a partly staged file's index is left alone.
    if (await entry() === before) {
      if (after) {
        const [mode, object] = after.split(" ");
        await git(repository.root, ["--literal-pathspecs", "update-index", "--add", "--cacheinfo", `${mode},${object},${relative}`]);
      } else {
        await git(repository.root, ["--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "-q", "--", relative]);
      }
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
