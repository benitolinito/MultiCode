/**
 * Handing a direct room's checkout to another machine ("Hand off the room").
 *
 * The old host commits the room's working tree, filtered as checkpoints are, as one commit on the room's base and
 * sends it as a thin bundle (`createHandoffBundle`). The new host fetches it into its own clone of the repository
 * (`receiveHandoffBundle`), then, once the room's credentials arrive, puts it in place as uncommitted changes on a
 * new branch at the base and leases the checkout as a direct room (`adoptDirectHostedWorkspace`).
 *
 * The bundle comes from another person's machine, so what the new host had stays its own:
 * - Protected paths (agent and editor settings, hooks, CI) the room changed, and files the new host's own git config
 *   reads or runs, stay as they are at the base: another machine's settings never start running here.
 * - The base has to be in the new host's own branches, since everything in it counts as the new host's already.
 * - A file here that isn't in git is never written over or deleted, whether the room is taken over or that fails.
 */
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { foldPolicyCase, mayLeaveHost, normalizePolicyPath, protectedWorkspaceRule, type EgressConsent } from "@multicode/protocol";
import { sanitizeSessionId, sessionEndpoint } from "@multicode/session-core";
import { assertReceivedBundle, egressConsent, egressTreeFilter, mirrorCheckoutLimits, type MirrorCheckoutLimits } from "./checkpoints.js";
import { repositoryControlFiles } from "./control-files.js";
import { acquireDirectCheckoutLease, releaseDirectCheckoutLease } from "./direct-host.js";
import { git, gitRaw, gitStream, gitWithEnv, gitlinkMode, inspectRepository, listForMessage, onDisk, utf8Name } from "./git.js";
import { type DirectCheckoutLease, type DirectHostedWorkspace } from "./types.js";

const handoffIdentity = {
  GIT_AUTHOR_NAME: "MultiCode",
  GIT_AUTHOR_EMAIL: "multicode@localhost",
  GIT_COMMITTER_NAME: "MultiCode",
  GIT_COMMITTER_EMAIL: "multicode@localhost",
};

const commitPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const receiveTimeoutMs = 120_000;
/** Room for a listing of every path in a large repository. */
const listingBuffer = 256 * 1024 * 1024;

/** So checking files out never downloads them from a Git LFS server: that could be any amount, and what the room itself changed isn't there yet. */
const withoutLfsDownloads = { GIT_LFS_SKIP_SMUDGE: "1" };

/** The ref a handoff commit travels under, on both machines. */
export function handoffRef(roomId: string): string { return `refs/multicode/handoff/${sanitizeSessionId(roomId)}`; }
const handoffRefPattern = /^refs\/multicode\/handoff\/[A-Za-z0-9_-]+$/;

export interface HandoffBundle {
  /** The commit holding the room's tree, on the base (or on `previous`). */
  commit: string;
  ref: string;
  /** The thin bundle; absent when the tree is `previous`'s, so there is nothing new to send. */
  bundle?: Buffer;
  /** Paths that differ from the base. */
  changed: string[];
  /** Sensitive paths that stay on this machine (see egressTreeFilter). */
  withheld: string[];
  /** Changed protected paths, which the new host keeps as they are at the base. */
  held: string[];
}

/**
 * Commit `tree` (the room's raw working tree) for a handoff, filtered as a checkpoint is, and bundle what the new
 * host lacks: everything past the base, or past `previous` (an earlier handoff commit it already has).
 */
export async function createHandoffBundle(options: { root: string; roomId: string; baseCommit: string; tree: string; consent: EgressConsent; previous?: string }): Promise<HandoffBundle> {
  const withheld: string[] = [];
  const tree = await egressTreeFilter({ point: "checkpoint", consent: options.consent, reference: options.baseCommit, onWithheld: (paths) => withheld.push(...paths) })(options.root, options.tree);
  const changed = (await gitRaw(options.root, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", options.baseCommit, tree])).split("\0").filter(Boolean);
  const held = changed.filter((file) => protectedWorkspaceRule(file));
  const ref = handoffRef(options.roomId);
  if (options.previous && await git(options.root, ["rev-parse", `${options.previous}^{tree}`]) === tree) {
    return { commit: options.previous, ref, changed, withheld, held };
  }
  const commit = await gitWithEnv(options.root, ["commit-tree", "--no-gpg-sign", tree, "-p", options.previous ?? options.baseCommit, "-m", "MultiCode room handoff"], handoffIdentity);
  await git(options.root, ["update-ref", ref, commit]);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-handoff-"));
  try {
    const bundlePath = path.join(temporaryDirectory, "handoff.bundle");
    await git(options.root, ["bundle", "create", bundlePath, ref, `^${options.baseCommit}`, ...(options.previous ? [`^${options.previous}`] : [])]);
    return { commit, ref, bundle: await readFile(bundlePath), changed, withheld, held };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

/**
 * Whether this checkout can take a room over: a clean checkout of the room's repository whose own branches have the
 * room's base commit. Returns the checkout's real root; throws a message for the person, saying what to do.
 */
export async function inspectAdoptableCheckout(options: { cwd: string; baseCommit: string }): Promise<{ root: string; branch: string | null }> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) throw new Error("Finish the current merge, rebase, cherry-pick, or revert in this checkout first");
  if (repository.dirty) throw new Error("This checkout has uncommitted changes; commit or stash them, or run from a clean clone of the room's repository");
  if (!commitPattern.test(options.baseCommit)) throw new Error("The room's base commit is malformed");
  const present = await git(repository.root, ["cat-file", "-e", `${options.baseCommit}^{commit}`]).then(() => true, () => false);
  if (!present) throw new Error(`This checkout doesn't have the room's base commit ${options.baseCommit.slice(0, 12)}; fetch it (or run from a clone of the room's repository) first`);
  const root = await realpath(repository.root);
  await assertOwnBase(root, options.baseCommit);
  return { root, branch: repository.branch };
}

/**
 * The base is taken as it is, agent settings and hooks included, so it has to be this person's: in a branch of theirs or
 * in their remote's default branch. That git has the commit proves nothing, since an earlier offer's files are kept in git
 * too. A base only in some other remote branch, which anyone who can push may have written, is fine as long as that
 * branch changed no protected file; checking it out here first is how the person says they trust it.
 */
async function assertOwnBase(root: string, baseCommit: string): Promise<void> {
  const own = ["HEAD", "--branches", ...await defaultBranches(root)];
  const outside = async (...refs: string[]) => await git(root, ["rev-list", "--max-count=1", baseCommit, "--not", ...own, ...refs]) !== "";
  if (!await outside()) return;
  const short = baseCommit.slice(0, 12);
  if (await outside("--remotes")) throw new Error(`None of this checkout's branches has the room's base commit ${short}; pull or fetch the branch the room is on first, or check that commit out here (git switch --detach ${short}) if you trust it`);
  const fork = await git(root, ["merge-base", "HEAD", baseCommit]).catch(() => "HEAD");
  const holds = await holdRule(root, baseCommit, baseCommit);
  const files = (await changedPaths(root, fork, baseCommit)).map((change) => change.name).filter(holds);
  if (files.length) throw new Error(`The room starts from commit ${short}, a branch you haven't checked out that changes ${listForMessage(files)}, which can run code or steer the agent here. Look at that branch first and, if you trust it, check it out (git switch --detach ${short}), then take the room over`);
}

/**
 * The default branch of the remote the current branch follows, of `origin`, and of the only remote there is. By exact name:
 * in a pattern `*` takes slashes too, so it would find a pushed branch called `x/HEAD`, and only git makes the real one a
 * pointer to another branch.
 */
async function defaultBranches(root: string): Promise<string[]> {
  const remotes = (await git(root, ["remote"])).split(/\r?\n/).filter(Boolean);
  const branch = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
  const followed = branch && await git(root, ["config", "--get", `branch.${branch}.remote`]).catch(() => "");
  const found: string[] = [];
  for (const remote of remotes.filter((name) => remotes.length === 1 || name === "origin" || name === followed)) {
    const ref = `refs/remotes/${remote}/HEAD`;
    const target = await git(root, ["symbolic-ref", "--quiet", ref]).catch(() => "");
    if (target.startsWith(`refs/remotes/${remote}/`) && await refValue(root, target)) found.push(target);
  }
  return found;
}

interface ChangedPath {
  /** As git stores it, one character per byte, so a name that isn't UTF-8 goes back to git unchanged. */
  raw: string;
  /** For judging and showing. */
  name: string;
  status: string;
  /** The mode it had before ("000000" when it is new). */
  oldMode: string;
  /** The mode it has afterwards ("000000" when it is gone). */
  mode: string;
}

/** The files that differ between two commits or trees. */
async function changedPaths(root: string, from: string, to: string): Promise<ChangedPath[]> {
  const fields = (await gitRaw(root, ["diff-tree", "-r", "--no-renames", "--raw", "-z", from, to], { encoding: "latin1", maxBuffer: listingBuffer })).split("\0");
  const changes: ChangedPath[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode = "", mode = "", , , status = ""] = (fields[index] as string).replace(/^:/, "").split(" ");
    const raw = fields[index + 1] as string;
    changes.push({ raw, name: utf8Name(raw), status, oldMode, mode });
  }
  return changes;
}

const startsWith = (segments: readonly string[], start: readonly string[]) => start.length <= segments.length && start.every((segment, index) => segments[index] === segment);

/** The folders of `tree` that git takes for a repository whatever their name, whose config then runs programs: HEAD with objects and refs, or with commondir. Folded, as paths. */
async function repositoryFolders(root: string, tree: string): Promise<Set<string>> {
  const parts = new Map<string, Set<string>>();
  for (const file of (await gitRaw(root, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", tree], { maxBuffer: listingBuffer })).split("\0")) {
    const segments = normalizePolicyPath(file);
    for (const [index, segment] of segments.entries()) {
      if (!index || !["head", "objects", "refs", "commondir"].includes(segment)) continue;
      const folder = segments.slice(0, index).join("/");
      parts.set(folder, (parts.get(folder) ?? new Set()).add(segment));
    }
  }
  return new Set([...parts].flatMap(([folder, names]) => names.has("head") && (names.has("commondir") || names.has("objects") && names.has("refs")) ? [folder] : []));
}

/** Where npx and npm scripts look for programs before the system's own folders, MultiCode among them; and node_modules itself as a link or file. */
const runsFromNodeModules = (segments: readonly string[]) => segments.some((segment, index) => segment === "node_modules" && (index === segments.length - 1 || [".bin", "@benitolinito"].includes(segments[index + 1] as string)));

/**
 * Which files of `tree` a handoff never changes here: protected paths, credential files the repository doesn't have,
 * programs npm would run, a git repository's own files, and what this machine's own git config reads or runs in the
 * checkout (a `core.hooksPath` such as `.githooks`, an included config file). A link among them at the base protects what
 * it leads to as well.
 */
async function holdRule(root: string, baseCommit: string, tree: string): Promise<(file: string) => boolean> {
  const repositories = await repositoryFolders(root, tree);
  const consent = await egressConsent(root, baseCommit);
  const own = (await repositoryControlFiles(root)).map((file) => normalizePolicyPath(file));
  const links = (await gitRaw(root, ["ls-tree", "-r", "-z", "--full-tree", baseCommit], { maxBuffer: listingBuffer })).split("\0")
    .flatMap((record) => record.startsWith("120000 ") ? [{ file: record.slice(record.indexOf("\t") + 1), blob: record.split(/[ \t]/)[2] as string }] : []);
  const protect = (file: string) => {
    const segments = normalizePolicyPath(file);
    if (segments.length && segments[0] !== ".." && !own.some((entry) => entry.join("/") === segments.join("/"))) own.push(segments);
  };
  // A link can lead to another one, so go round until nothing is added.
  for (let round = 0, before = -1; round < 8 && before !== own.length; round += 1) {
    before = own.length;
    for (const link of links) {
      const segments = normalizePolicyPath(link.file);
      const through = own.filter((entry) => startsWith(entry, segments));
      if (!through.length && !protectedWorkspaceRule(link.file) && !own.some((entry) => startsWith(segments, entry))) continue;
      const target = path.posix.join(path.posix.dirname(link.file), await gitRaw(root, ["cat-file", "blob", link.blob]));
      if (target.startsWith("/") || target === "." || target === ".." || target.startsWith("../")) continue;
      if (!through.length) protect(target);
      for (const entry of through) protect([target, ...entry.slice(segments.length)].join("/"));
    }
  }
  return (file) => {
    if (protectedWorkspaceRule(file) || !mayLeaveHost("checkpoint", file, consent)) return true;
    const segments = normalizePolicyPath(file);
    if (runsFromNodeModules(segments) || repositories.size && segments.some((_, index) => repositories.has(segments.slice(0, index).join("/")))) return true;
    // A file or link in the place of a folder on the way there would replace what is in it.
    return own.some((entry) => startsWith(segments, entry) || startsWith(entry, segments));
  };
}

/** The tree to put in place: the handoff's, with held files (see `holdRule`) as they are at the base. */
async function landingTree(root: string, baseCommit: string, commit: string): Promise<{ tree: string; held: string[] }> {
  const holds = await holdRule(root, baseCommit, commit);
  const heldIn = async (tree: string) => (await changedPaths(root, baseCommit, tree)).filter((change) => holds(change.name));
  const tree = await git(root, ["rev-parse", `${commit}^{tree}`]);
  const held = await heldIn(tree);
  if (!held.length) return { tree, held: [] };
  const landing = await treeWithout(root, commit, baseCommit, held.map((change) => change.raw));
  const left = await heldIn(landing);
  if (left.length) throw new Error(`The room's files can't be put in place without changing ${listForMessage(left.map((change) => change.name))} here`);
  return { tree: landing, held: held.map((change) => change.name) };
}

type HandoffLimits = Partial<Pick<MirrorCheckoutLimits, "maxEntries" | "maxBytes" | "maxPathBytes">>;

const tooLarge = (limit: string) => new Error(`The room's changes are too large to check out here (more than ${limit})`);

/**
 * Refuse a handoff whose changes would take too much of this machine. A small bundle can name one large file many times,
 * so what counts is every path the handoff adds or changes, not the bundle's size, and nothing for what the base has.
 */
async function assertChangesWithinLimits(root: string, baseCommit: string, commit: string, limits: Required<HandoffLimits>): Promise<void> {
  const uses = new Map<string, number>();
  let entries = 0, pathBytes = 0, header = "", inPath = false;
  // :<old mode> <new mode> <old object> <new object> <status> NUL <path> NUL, with every folder too (-t).
  await gitStream(root, ["diff-tree", "-r", "-t", "--no-renames", "--no-abbrev", "--raw", "-z", baseCommit, commit], (chunk) => {
    for (let offset = 0; offset < chunk.length;) {
      const end = chunk.indexOf(0, offset);
      const stop = end === -1 ? chunk.length : end;
      if (inPath) {
        pathBytes += stop - offset;
        if (pathBytes > limits.maxPathBytes) throw tooLarge(`${Math.floor(limits.maxPathBytes / 1024 / 1024)} MiB of file and folder names`);
      } else {
        header += chunk.toString("latin1", offset, stop);
        if (header.length > 256) throw new Error("The room's handoff has an unreadable file list");
      }
      if (end === -1) break;
      if (!inPath) {
        const [, mode = "", , object = ""] = header.split(" ");
        header = "";
        entries += 1;
        if (entries > limits.maxEntries) throw tooLarge(`${limits.maxEntries} files and folders`);
        if (mode.startsWith("10") || mode === "120000") uses.set(object, (uses.get(object) ?? 0) + 1);
      }
      inPath = !inPath;
      offset = end + 1;
    }
  });
  if (!uses.size) return;
  const sizes = await gitRaw(root, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { input: `${[...uses.keys()].join("\n")}\n`, maxBuffer: listingBuffer });
  let bytes = 0;
  for (const line of sizes.split("\n").filter(Boolean)) {
    const [object = "", size = ""] = line.split(" ");
    if (!/^\d+$/.test(size)) throw new Error("The room's handoff is missing some of its files");
    bytes += Number(size) * (uses.get(object) ?? 1);
  }
  if (bytes > limits.maxBytes) throw tooLarge(`${Math.floor(limits.maxBytes / 1024 / 1024)} MiB`);
}

const sameName = (left: string, right: string) => foldPolicyCase(left) === foldPolicyCase(right);

/**
 * Check that a sparse checkout has a place for each of the room's files. Git writes none outside it and says nothing, so
 * the room would carry on without those changes. Git decides which, in an index and a folder of its own.
 */
async function assertNotSparse(root: string, from: string, tree: string, changes: readonly ChangedPath[]): Promise<void> {
  if (await git(root, ["config", "--type=bool", "--get", "core.sparseCheckout"]).catch(() => "") !== "true") return;
  const scratch = await mkdtemp(path.join(tmpdir(), "multicode-sparse-"));
  try {
    const index = path.join(scratch, "index"), files = path.join(scratch, "files");
    await copyFile(path.resolve(root, await git(root, ["rev-parse", "--git-path", "index"])), index);
    await mkdir(files);
    const run = { env: { ...withoutLfsDownloads, GIT_INDEX_FILE: index, GIT_WORK_TREE: files }, maxBuffer: listingBuffer };
    await gitRaw(root, ["read-tree", "-m", "-u", from, tree], run);
    const skipped = new Set((await gitRaw(root, ["ls-files", "-t", "-z", "--full-name"], { ...run, encoding: "latin1" })).split("\0").flatMap((record) => record.startsWith("S ") ? [record.slice(2)] : []));
    // A file the room deleted is in no index: one that isn't checked out here is gone either way.
    const missing = changes.filter((change) => skipped.has(change.raw)).map((change) => change.name);
    if (missing.length) throw new Error(`This checkout is sparse and leaves out ${listForMessage(missing)}, which the room changed. Run "git sparse-checkout disable", or use a full checkout, then try again`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Check that no file here that isn't in git is where the room's files go: git would replace an ignored one without
 * asking. Nor one the base has and the room deleted: with the base checked out it would count as the room's again, and be
 * shared. `changes` lead from what is checked out to the room's files. Returns the folders that aren't there yet (as git
 * stores them), which are the handoff's to remove again.
 */
async function assertNothingInTheWay(root: string, changes: readonly ChangedPath[], baseCommit: string, tree: string): Promise<Set<string>> {
  const removed = changes.filter((change) => change.status === "D");
  const gone = new Set(removed.map((change) => change.raw));
  // Where names ignore case, a file in git that is only renamed (Readme.md to README.md) is found at its new name too.
  const renamedFrom = new Map(removed.map((change) => [foldPolicyCase(change.name), change.raw]));
  const onlyRenamed = async (file: string, found: { dev: number; ino: number }): Promise<boolean> => {
    const before = renamedFrom.get(foldPolicyCase(file));
    const old = before === undefined ? undefined : await lstat(onDisk(root, before)).catch(() => undefined);
    return old !== undefined && old.dev === found.dev && old.ino === found.ino;
  };
  /** What isn't in git at or below `raw`, by the name it has here: git goes by exact names, and the disk may not. */
  const notInGit = async (raw: string): Promise<string[]> => {
    const file = utf8Name(raw), actual: string[] = [];
    if (typeof onDisk(root, raw) !== "string") return [file];
    for (const name of file.split("/")) {
      const names = await readdir(path.join(root, ...actual));
      const found = names.includes(name) ? name : names.find((entry) => sameName(entry.normalize("NFC"), name.normalize("NFC")));
      if (found === undefined) return [file];
      actual.push(found);
    }
    return (await gitRaw(root, ["--literal-pathspecs", "ls-files", "--others", "-z", "--", actual.join("/")])).split("\0").filter(Boolean);
  };
  const folders = new Map<string, "folder" | "missing" | "replaced" | "blocked">();
  const missing = new Set<string>();
  const inTheWay = new Set<string>();
  const folderState = async (folder: string): Promise<"folder" | "missing" | "replaced" | "blocked"> => {
    if (folder === ".") return "folder";
    const known = folders.get(folder);
    if (known) return known;
    const parent = await folderState(path.posix.dirname(folder));
    let state = parent;
    if (parent === "folder") {
      const target = onDisk(root, folder);
      const found = await lstat(target).catch(() => undefined);
      if (!found) state = "missing";
      // An 8.3 name (GITHOO~1) is another folder's: writing there would change that one.
      else if (found.isDirectory()) state = typeof target !== "string" || !folder.includes("~") || sameName(path.basename(await realpath(target)), path.basename(target)) ? "folder" : "blocked";
      else state = gone.has(folder) ? "replaced" : "blocked";
      if (state === "blocked") inTheWay.add(utf8Name(folder));
    }
    if (state === "missing") missing.add(folder);
    folders.set(folder, state);
    return state;
  };
  for (const change of changes) {
    if (change.status !== "A" || await folderState(path.posix.dirname(change.raw)) !== "folder") continue;
    const found = await lstat(onDisk(root, change.raw)).catch(() => undefined);
    if (!found || await onlyRenamed(change.name, found)) continue;
    // A folder in the place of a file is fine when all of it is in git, which removes it.
    const kept = found.isDirectory() ? await notInGit(change.raw) : [change.name];
    for (const file of kept.slice(0, 5)) inTheWay.add(file);
  }
  if (inTheWay.size) throw new Error(`This checkout has ${listForMessage([...inTheWay])}, which isn't in git and is where the room's files go. Move it away, or run from a clean clone of the room's repository, then take the room over`);
  await assertSubmodulesKept(root, changes);

  const shared = new Set<string>();
  for (const change of await changedPaths(root, baseCommit, tree)) {
    if (change.status !== "D" || gone.has(change.raw) || await folderState(path.posix.dirname(change.raw)) !== "folder") continue;
    const found = await lstat(onDisk(root, change.raw)).catch(() => undefined);
    if (found && !found.isDirectory()) for (const file of await notInGit(change.raw)) shared.add(file);
  }
  if (shared.size) throw new Error(`This checkout has ${listForMessage([...shared])}, which isn't in git here but is in the commit the room starts from, so the room would share your copy. Move it away, or run from a clean clone of the room's repository, then take the room over`);
  return missing;
}

/** Git replaces a submodule with a file by deleting its folder, whatever is in there: work that isn't committed, or not pushed. */
async function assertSubmodulesKept(root: string, changes: readonly ChangedPath[]): Promise<void> {
  const files = new Set(changes.filter((change) => (change.status === "A" || change.status === "T") && change.mode !== gitlinkMode).map((change) => foldPolicyCase(change.name)));
  const lost: string[] = [];
  for (const change of changes) {
    if (change.oldMode !== gitlinkMode || change.mode === gitlinkMode) continue;
    const segments = foldPolicyCase(change.name).split("/");
    if (!segments.some((_, index) => files.has(segments.slice(0, index + 1).join("/")))) continue;
    if ((await readdir(onDisk(root, change.raw)).catch(() => [])).length) lost.push(change.name);
  }
  if (lost.length) throw new Error(`The room put a file in the place of ${lost.length === 1 ? "the submodule" : "the submodules"} ${listForMessage(lost)}, and what you have there would be deleted. Run "git submodule deinit" for it, or run from a clean clone of the room's repository, then take the room over`);
}

/**
 * Fetch a handoff bundle into this checkout's handoff ref, checking it holds `commit` and that its files can be put in
 * place here, so a handoff that can't work fails before the room's credentials are sent. Touches no files.
 */
export async function receiveHandoffBundle(options: { cwd: string; roomId: string; baseCommit: string; bundle: Buffer; ref: string; commit: string; limits?: HandoffLimits }): Promise<void> {
  if (!commitPattern.test(options.commit)) throw new Error("The handoff names a malformed commit");
  if (!handoffRefPattern.test(options.ref)) throw new Error("The handoff names a malformed ref");
  const { root } = await inspectAdoptableCheckout(options);
  await assertReceivedBundle(root, options.bundle, { maxEntries: mirrorCheckoutLimits.maxEntries, maxPackBytes: mirrorCheckoutLimits.maxPackBytes });
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-handoff-"));
  const localRef = handoffRef(options.roomId);
  const mismatch = "The room's handoff commit doesn't match what the host sent";
  try {
    const bundlePath = path.join(temporaryDirectory, "handoff.bundle");
    await writeFile(bundlePath, options.bundle);
    await git(root, ["bundle", "verify", bundlePath]);
    // Only the one ref: git would take tags along, and a tag named like a branch is what `git reset --hard main` finds.
    const heads = (await git(root, ["bundle", "list-heads", bundlePath])).split("\n").map((line) => line.trim());
    if (heads.length !== 1 || !heads[0]?.endsWith(` ${options.ref}`)) throw new Error("The room's handoff holds more than the room's files");
    if (heads[0] !== `${options.commit} ${options.ref}`) throw new Error(mismatch);
    try {
      await gitRaw(root, ["-c", "pack.threads=1", "fetch", "--no-recurse-submodules", "--no-tags", "--no-prune", bundlePath, `+${options.ref}:${localRef}`], { timeoutMs: receiveTimeoutMs });
      if (await git(root, ["rev-parse", localRef]) !== options.commit) throw new Error(mismatch);
      await assertOnBase(root, options.baseCommit, options.commit);
      await assertChangesWithinLimits(root, options.baseCommit, options.commit, { ...mirrorCheckoutLimits, ...options.limits });
      const { tree } = await landingTree(root, options.baseCommit, options.commit);
      const changes = await changedPaths(root, "HEAD", tree);
      await assertNothingInTheWay(root, changes, options.baseCommit, tree);
      await git(root, ["read-tree", "-n", "-m", "-u", "HEAD", tree]);
      await assertNotSparse(root, "HEAD", tree, changes);
    } catch (error) {
      await git(root, ["update-ref", "-d", localRef]).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function assertOnBase(root: string, baseCommit: string, commit: string): Promise<void> {
  await git(root, ["merge-base", "--is-ancestor", baseCommit, commit]).catch(() => { throw new Error("The handoff commit is not on the room's base"); });
}

/** The first `multicode/handoff-<code>` branch name not taken, with a number after it when it is. */
async function freeBranch(root: string, wanted: string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const name = attempt === 1 ? wanted : `${wanted}-${attempt}`;
    const taken = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).then(() => true, () => false);
    if (!taken) return name;
  }
}

const refValue = (root: string, ref: string) => git(root, ["rev-parse", "--verify", "--quiet", ref]).catch(() => "");

/** What `adoptDirectHostedWorkspace` put in place; `held`: the files it kept as they were here. */
export interface AdoptedWorkspace { hosted: DirectHostedWorkspace; branch: string; held: string[] }

/**
 * Take a room's checkout over on this machine: lease the clean checkout, put the handoff commit's tree in place as
 * uncommitted changes on a new branch at the room's base (held files kept as at the base, see `holdRule`), and write the
 * session marker that `resumeDirectHostedWorkspace` reads. The handoff commit becomes the room's checkpoint parent,
 * kept reachable on the room's checkpoint ref. `finish` saves what the caller needs to carry the room on. On failure, its
 * own included, the checkout goes back to the branch it was on, unchanged.
 */
export async function adoptDirectHostedWorkspace(options: {
  cwd: string;
  roomId: string;
  baseCommit: string;
  /** The handoff commit, already received (see `receiveHandoffBundle`). */
  commit: string;
  /** The branch to create at the base; a number is added when it is taken. */
  branch: string;
  dataDirectory?: string;
  finish?: (adopted: AdoptedWorkspace) => Promise<void>;
  limits?: HandoffLimits;
}): Promise<AdoptedWorkspace> {
  const { root } = await inspectAdoptableCheckout({ cwd: options.cwd, baseCommit: options.baseCommit });
  const commit = await git(root, ["rev-parse", "--verify", `${options.commit}^{commit}`]);
  const { roomId, directory: sessionDirectory } = sessionEndpoint(options.roomId, { root: options.dataDirectory });
  // Git keeps the files of a handoff that was refused, so that it has the commit isn't enough.
  if (await refValue(root, handoffRef(roomId)) !== commit) throw new Error("The room's files didn't arrive here; ask for the room again");
  await assertOnBase(root, options.baseCommit, commit);
  await assertChangesWithinLimits(root, options.baseCommit, commit, { ...mirrorCheckoutLimits, ...options.limits });
  await mkdir(path.dirname(sessionDirectory), { recursive: true, mode: 0o700 });
  try {
    await mkdir(sessionDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`This machine already has a session for room ${roomId}; end it (multicode end) first`);
    throw error;
  }

  let lease: DirectCheckoutLease | undefined;
  const undo: Array<() => Promise<unknown>> = [];
  try {
    const initialTree = await git(root, ["rev-parse", `${options.baseCommit}^{tree}`]);
    const branch = await freeBranch(root, options.branch);
    lease = await acquireDirectCheckoutLease({ repository: { root, head: options.baseCommit, branch, dirty: false, changedPaths: [], operationInProgress: false, initialTree }, roomId, sessionDirectory });
    // Again, now that no room writes here.
    const { branch: previousBranch } = await inspectAdoptableCheckout({ cwd: root, baseCommit: options.baseCommit });
    const previousHead = await git(root, ["rev-parse", "HEAD"]);
    const { tree, held } = await landingTree(root, options.baseCommit, commit);
    const changes = await changedPaths(root, previousHead, tree);
    const newFolders = await assertNothingInTheWay(root, changes, options.baseCommit, tree);
    // What git itself refuses, it refuses here, before any file changes.
    await git(root, ["read-tree", "-n", "-m", "-u", previousHead, tree]);
    await assertNotSparse(root, previousHead, tree, changes);

    const index = path.resolve(root, await git(root, ["rev-parse", "--git-path", "index"]));
    const savedIndex = path.join(sessionDirectory, "index-before-handoff");
    await copyFile(index, savedIndex);
    undo.push(async () => {
      await removeAdded(root, changes, newFolders);
      await copyFile(savedIndex, index);
      const existing = changes.filter((change) => change.status !== "A").map((change) => `${change.raw}\0`).join("");
      if (existing) await gitRaw(root, ["checkout-index", "-f", "-q", "-u", "-z", "--stdin"], { input: Buffer.from(existing, "latin1") });
    });
    // From what is checked out straight to the room's files; the branch and the index follow, so they stay uncommitted.
    await gitRaw(root, ["read-tree", "-m", "-u", previousHead, tree], { env: withoutLfsDownloads });
    const branchRef = `refs/heads/${branch}`;
    await git(root, ["update-ref", "-m", "branch: Created for a MultiCode room", branchRef, options.baseCommit, "0".repeat(options.baseCommit.length)]);
    undo.push(() => git(root, ["update-ref", "-d", branchRef, options.baseCommit]));
    const moved = (from: string, to: string) => `checkout: moving from ${from} to ${to}`;
    undo.push(() => previousBranch
      ? git(root, ["symbolic-ref", "-m", moved(branch, previousBranch), "HEAD", `refs/heads/${previousBranch}`])
      : git(root, ["update-ref", "--no-deref", "-m", moved(branch, previousHead), "HEAD", previousHead]));
    await git(root, ["symbolic-ref", "-m", moved(previousBranch ?? previousHead, branch), "HEAD", branchRef]);
    await git(root, ["reset", "--quiet"]);
    const checkpointRef = `refs/multicode/checkpoints/${roomId}`;
    const previousCheckpoint = await refValue(root, checkpointRef);
    undo.push(() => git(root, previousCheckpoint ? ["update-ref", checkpointRef, previousCheckpoint] : ["update-ref", "-d", checkpointRef]));
    await git(root, ["update-ref", checkpointRef, commit]);
    await writeFile(path.join(sessionDirectory, ".multicode-session.json"), JSON.stringify({
      version: 4,
      roomId,
      repositoryRoot: root,
      workspacePath: root,
      baseCommit: options.baseCommit,
      initialTree,
      checkpointCommit: commit,
      leasePath: lease.path,
      creationNonce: lease.nonce,
    }, null, 2), { mode: 0o600 });
    const adopted: AdoptedWorkspace = {
      hosted: { roomId, workspacePath: root, baseCommit: options.baseCommit, initialTree, checkpointCommit: commit, sessionDirectory, lease },
      branch,
      held,
    };
    await options.finish?.(adopted);
    await git(root, ["update-ref", "-d", handoffRef(roomId)]).catch(() => undefined);
    await rm(savedIndex, { force: true }).catch(() => undefined);
    return adopted;
  } catch (error) {
    let restored = true;
    for (const step of undo.reverse()) await step().catch(() => { restored = false; });
    if (lease) await releaseDirectCheckoutLease(lease).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    if (!restored) throw new Error(`${error instanceof Error ? error.message : String(error)}. Not everything in ${root} could be put back; git status there shows what differs`, { cause: error });
    throw error;
  }
}

/**
 * Take back the files a handoff added, and the folders made for them. Only those: `assertNothingInTheWay` found nothing
 * there before, and a folder that holds anything else stays.
 */
async function removeAdded(root: string, changes: readonly ChangedPath[], newFolders: ReadonlySet<string>): Promise<void> {
  const real = new Map<string, boolean>([[".", true]]);
  const isRealFolder = async (folder: string): Promise<boolean> => {
    const known = real.get(folder);
    if (known !== undefined) return known;
    // Never through a link: what lies behind one isn't the handoff's.
    const answer = await isRealFolder(path.posix.dirname(folder)) && await lstat(onDisk(root, folder)).then((found) => found.isDirectory(), () => false);
    real.set(folder, answer);
    return answer;
  };
  for (const change of changes) {
    if (change.status !== "A" || !await isRealFolder(path.posix.dirname(change.raw))) continue;
    const target = onDisk(root, change.raw);
    await (change.mode === gitlinkMode ? rmdir(target) : unlink(target)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
  for (const folder of [...newFolders].sort((left, right) => right.length - left.length)) await rmdir(onDisk(root, folder)).catch(() => undefined);
}

/** `commit`'s tree with `paths` (as git stores them) as they are in `reference` (removed when they were not there). */
async function treeWithout(root: string, commit: string, reference: string, paths: string[]): Promise<string> {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-handoff-"));
  try {
    const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
    const pathspecs = path.join(temporaryDirectory, "pathspecs");
    await writeFile(pathspecs, `${paths.join("\0")}\0`, "latin1");
    await gitWithEnv(root, ["read-tree", commit], environment);
    await gitWithEnv(root, ["--literal-pathspecs", "reset", "-q", reference, `--pathspec-from-file=${pathspecs}`, "--pathspec-file-nul"], environment);
    return await gitWithEnv(root, ["write-tree"], environment);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
