import { lstatSync, readdirSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { diffHunks, foldPolicyCase } from "@multicode/protocol";
import { addWorkingTree, committedAttributesArgs, git, gitDiffArgs, gitlinkMode, gitRaw, gitWithEnv, inspectRepository, listingBuffer, onDisk, rawName, utf8Name } from "./git.js";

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

/** Whatever is at `target`, a link itself rather than what it leads to; undefined when nothing is. */
function look(target: string | Buffer): Stats | undefined {
  try { return lstatSync(target); } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** The folders on the way to `file`, outermost first. */
function foldersTo(file: string): string[] {
  const folders: string[] = [];
  for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1)) folders.push(file.slice(0, slash));
  return folders;
}

/**
 * Which of `files`, the paths that differ between the trees `before` and `after`, an undo can put back as in `before`
 * with nothing lost but what `after` holds. `current` is the working tree now. The rest is left alone: a file changed
 * since `after`; one whose place is taken by something no snapshot holds, such as a file git ignores, or by a file under
 * another case; a submodule or nested repository, whose files git doesn't have; and whatever stood above, below or in the
 * place of one of those, since the turn swapped them.
 */
export async function undoablePaths(cwd: string, trees: { before: string; after: string; current: string }, files: readonly string[]): Promise<Set<string>> {
  const { root } = await inspectRepository(cwd);
  const [before, after, current] = await Promise.all([trees.before, trees.after, trees.current].map((tree) => treeEntries(cwd, tree, [...files]))) as [Map<string, string>, Map<string, string>, Map<string, string>];
  const isGitlink = (entry: string | undefined) => entry?.startsWith(`${gitlinkMode} `) === true;
  const folded = new Map(files.map((file) => [file, foldPolicyCase(utf8Name(file))]));
  const sameName = new Map<string, string[]>();
  for (const [file, name] of folded) sameName.set(name, [...sameName.get(name) ?? [], file]);
  const undoable = new Set(files);
  /** The folded names left alone, and the folders on the way to them. */
  const kept = new Set<string>(), above = new Set<string>();
  const leave = (file: string) => {
    undoable.delete(file);
    const name = folded.get(file) as string;
    kept.add(name);
    for (const folder of foldersTo(name)) above.add(folder);
  };
  for (const file of files) if (after.get(file) !== current.get(file) || isGitlink(before.get(file)) || isGitlink(after.get(file))) leave(file);

  const folders = new Set<string>();
  /** The first thing on the way to `file` that is no folder, else what is at `file`; undefined when its place is free. */
  const inPlaceOf = async (file: string) => {
    const at = async (name: string) => lstat(onDisk(root, name), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    for (const name of foldersTo(file)) {
      if (folders.has(name)) continue;
      const found = await at(name);
      if (!found) return undefined;
      if (!found.isDirectory()) return { name, found };
      folders.add(name);
    }
    const found = await at(file);
    return found && { name: file, found };
  };
  const removed = (file: string) => undoable.has(file) && !before.has(file);
  const onlyRemoved = async (folder: string): Promise<boolean> => {
    for (const entry of await readdir(onDisk(root, folder), { withFileTypes: true, encoding: "buffer" })) {
      const name = `${folder}/${entry.name.toString("latin1")}`;
      if (!(entry.isDirectory() ? await onlyRemoved(name) : removed(name))) return false;
    }
    return true;
  };
  const isClear = async (file: string): Promise<boolean> => {
    const there = await inPlaceOf(file);
    if (!there) return true;
    if (after.has(file)) return there.name === file && !there.found.isDirectory();
    if (there.found.isDirectory()) return onlyRemoved(file);
    // Where names ignore case, this can be a file the undo removes under the name the turn gave it.
    for (const name of sameName.get(foldPolicyCase(utf8Name(there.name))) ?? []) {
      if (!removed(name)) continue;
      const same = name === there.name ? there.found : (await inPlaceOf(name))?.found;
      if (same && same.dev === there.found.dev && same.ino === there.found.ino) return true;
    }
    return false;
  };
  // Leaving one path alone can keep another's place taken, so go round until nothing more is left alone.
  for (let size = -1; size !== undoable.size;) {
    size = undoable.size;
    for (const file of undoable) {
      const name = folded.get(file) as string;
      if (kept.has(name) || above.has(name) || foldersTo(name).some((folder) => kept.has(folder)) || !await isClear(file)) leave(file);
    }
  }
  return undoable;
}

/** Refuse to write or delete `file` where a link stands in its path: that would reach outside the workspace, perhaps. False when its folder is gone, or a file is there instead. */
function inOwnFolder(root: string, file: string, action: string): boolean {
  for (const name of foldersTo(file)) {
    const folder = look(onDisk(root, name));
    if (folder?.isSymbolicLink()) throw new Error(`Not ${action} ${utf8Name(file)}: ${utf8Name(name)} is a link now.`);
    if (!folder?.isDirectory()) return false;
  }
  return true;
}

/**
 * Delete one file of the working tree, and never one that a link in its path leads to, outside the workspace perhaps. In
 * one step after the look, since a command that still runs could put such a link there. A file that is gone is fine.
 */
function unlinkInside(root: string, file: string): void {
  if (!inOwnFolder(root, file, "deleting")) return;
  const target = onDisk(root, file);
  if (look(target)) unlinkSync(target);
}

/** Make sure git can write `file` without deleting anything else: it would replace a folder there with all that is in it, and a file or link in the place of a folder on the way. */
function makeWay(root: string, file: string): void {
  if (!inOwnFolder(root, file, "restoring")) {
    const taken = foldersTo(file).find((name) => { const found = look(onDisk(root, name)); return found && !found.isDirectory(); });
    if (taken !== undefined) throw new Error(`Not restoring ${utf8Name(file)}: ${utf8Name(taken)} is a file now.`);
    return;
  }
  const removeEmpty = (folder: string) => {
    for (const entry of readdirSync(onDisk(root, folder), { withFileTypes: true, encoding: "buffer" })) if (entry.isDirectory()) removeEmpty(`${folder}/${entry.name.toString("latin1")}`);
    try { rmdirSync(onDisk(root, folder)); } catch (error) { throw new Error(`Not restoring ${utf8Name(file)}: the folder ${utf8Name(folder)} is in its place.`, { cause: error }); }
  };
  if (look(onDisk(root, file))?.isDirectory()) removeEmpty(file);
}

/**
 * Make the working-tree copies of `paths` match `sourceTree`: files present in
 * the tree are written from it, files absent from it are deleted. Nothing else
 * is written over or deleted. The real index and HEAD are not touched.
 */
export async function restoreWorkspacePaths(cwd: string, sourceTree: string, paths: string[]): Promise<void> {
  const files = [...new Set(paths.map(assertRepositoryPath))];
  if (!files.length) return;
  const repository = await inspectRepository(cwd);
  const present = await treeEntries(cwd, sourceTree, files);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-restore-"));
  try {
    const restore = files.filter((file) => present.has(file));
    const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
    if (restore.length) await gitWithEnv(repository.root, ["read-tree", sourceTree], environment);
    // First, so a file that took a folder's place, or the other way round, is out of the way of what goes back there.
    for (const file of files.filter((candidate) => !present.has(candidate))) unlinkInside(repository.root, file);
    if (restore.length) {
      // Git leaves the folder of a submodule as it is.
      for (const file of restore) if (!present.get(file)?.startsWith(`${gitlinkMode} `)) makeWay(repository.root, file);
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
  // Putting it back would replace a file, or go through a link, that took the place of its folder.
  if (head?.has(relative)) for (const folder of foldersTo(relative)) {
    const found = look(path.join(root, ...folder.split("/")));
    if (found && !found.isDirectory()) throw new Error(`Not reverting ${relative}: ${folder} is no longer a folder. Revert or move that first.`);
  }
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
