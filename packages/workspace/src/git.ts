import { type ChildProcess, execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { access, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { programPath } from "@multicode/protocol/windows-command";
import { type ManagedRoomWorktree, type RepositoryInfo } from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * Prepended to every git call MultiCode makes: no fsmonitor program and no
 * hooks. It blocks only those two: a repository's own config can still run
 * programs through other settings, such as a `filter.<driver>.clean` or
 * `.process` command while git status or add reads the worktree, so git work
 * in a repository is only as safe as that repository's config. An empty
 * fsmonitor reads as false on git 2.36+ and as "no hook" before; `=false`
 * would make old git run a program called `false`.
 */
export const hardenedGitArgs: readonly string[] = hardenedGitArgsFor();

/** `hardenedGitArgs` for a platform and home directory; exported for tests. */
export function hardenedGitArgsFor(platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  return ["-c", "core.fsmonitor=", "-c", `core.hooksPath=${noHooksPath(platform, home)}`, "-c", "submodule.recurse=false"];
}

/** The same overrides as environment variables, for programs such as `gh` that run git themselves (git 2.31+; older git ignores them). */
export function hardenedGitEnv(platform: NodeJS.Platform = process.platform, home = homedir()): NodeJS.ProcessEnv {
  return { GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "", GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: noHooksPath(platform, home), GIT_CONFIG_KEY_2: "submodule.recurse", GIT_CONFIG_VALUE_2: "false" };
}

/**
 * A hooks directory nobody else can fill. On Unix `/dev/null` is a device, so `/dev/null/<hook>` never exists. Git for Windows has no
 * such device path: it looks for `\dev\null\<hook>` (and `<hook>.exe`) on the current drive, where any local user may create folders
 * in the drive root, and it runs any file it finds there. Windows points at a folder in the user's own profile instead, which MultiCode
 * never creates. Values given with `-c` or GIT_CONFIG_VALUE_n are taken literally, so the backslashes need no escaping.
 */
export function noHooksPath(platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (platform !== "win32") return "/dev/null";
  // Only a drive or UNC path: a relative hooksPath would be read from the repository itself, and `\x` from the current drive's root.
  // Without such a profile, keep the old value rather than either.
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(home) ? path.win32.join(home, ".multicode", "no-hooks") : "/dev/null";
}

/**
 * Global options for host git that checks files out of a snapshot or hashes
 * the working tree (undo, revert, capture and the status check before them,
 * the room's preview of the workspace diff, and staging a file):
 * git reads attributes from HEAD's
 * committed .gitattributes, not the working tree's, so a .gitattributes an
 * agent wrote cannot pick the filter programs, such as Git LFS's download,
 * that git runs on those files. Attributes not yet committed don't apply
 * either. `attr.tree` needs git 2.43; older git ignores it. With an unborn
 * HEAD git falls back to the working tree's, but inspectRepository refuses a
 * repository without a commit, so these commands never run there.
 */
export const committedAttributesArgs: readonly string[] = ["-c", "attr.tree=HEAD"];

/**
 * `git status` arguments that never look inside a submodule's working tree: git would run its own status there, under the
 * submodule's config and attributes, whose filters are programs an agent can write. A submodule whose commit moved still
 * shows. The flag has to be on the command line: a `.gitmodules` in the working tree overrides `diff.ignoreSubmodules`.
 */
export function gitStatusArgs(...args: string[]): string[] {
  return ["status", "--porcelain=v1", "--ignore-submodules=dirty", ...args];
}

/**
 * `git diff` arguments that never look inside a submodule's working tree (see `gitStatusArgs`), never run external diff programs or textconv filters from the repository's config, and give
 * the patch `git apply` and `parseDiff` read whatever that config says of colours, `a/` and `b/`, or submodules.
 */
export function gitDiffArgs(args: string[]): string[] {
  return ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--ignore-submodules=dirty", ...args];
}

/** Something that can tell whether a repository's local git config changed since the room started; see config-guard.ts. */
export interface GitConfigCheck {
  check(): Promise<{ ok: true } | { ok: false; changed: string[] }>;
}

/** Thrown by the git helpers while a registered repository's local git config differs from its baseline. */
export class GitConfigChangedError extends Error {
  readonly keys: string[];
  constructor(keys: string[]) {
    super(`The repository's git configuration changed during the room (${keys.slice(0, 5).join(", ") || "unknown keys"}). MultiCode paused workspace sharing, previews and pull requests until it is restored. Review .git/config; restart the room to accept the change.`);
    this.name = "GitConfigChangedError";
    this.keys = keys;
  }
}

const configGuards = new Map<string, GitConfigCheck>();

/**
 * Gate every git call under `root` on `guard`: while it reports a change, the
 * git helpers throw GitConfigChangedError instead of running git. Returns the
 * function that removes the gate.
 */
export function registerConfigGuard(root: string, guard: GitConfigCheck): () => void {
  const roots = [...new Set([path.resolve(root), safeRealpath(root)])];
  for (const entry of roots) configGuards.set(entry, guard);
  return () => { for (const entry of roots) if (configGuards.get(entry) === guard) configGuards.delete(entry); };
}

/**
 * The canonical path: symlinks and junctions resolved, and on Windows 8.3 short names (`RUNNER~1`) expanded, which only the native
 * realpath does. Git reports the long form, so a root registered in the short one would otherwise never match.
 */
function safeRealpath(target: string): string {
  try { return realpathSync.native(target); } catch { return path.resolve(target); }
}

const isWithin = (root: string, target: string) => {
  // path.win32.relative compares case-insensitively, as Windows does.
  const relative = path.relative(root, target);
  return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
};

async function assertConfigUnchanged(cwd: string): Promise<void> {
  if (!configGuards.size) return;
  // Both forms of the working directory: a caller may name the repository through another spelling than the one registered.
  const targets = [...new Set([path.resolve(cwd), safeRealpath(cwd)])];
  const guards = new Set<GitConfigCheck>();
  for (const [root, guard] of configGuards) if (targets.some((target) => isWithin(root, target))) guards.add(guard);
  for (const guard of guards) {
    const result = await guard.check();
    if (!result.ok) throw new GitConfigChangedError(result.changed);
  }
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  /** `latin1` keeps every byte, one per character: for a patch to write back out, whose files may not be UTF-8. Default `utf8`. */
  encoding?: "utf8" | "latin1";
  /** Written to git's standard input. */
  input?: string | Buffer;
  /** Stop git, and outside Windows the programs it started too (see `killProcessTree`), once it has run this long, and reject. */
  timeoutMs?: number;
}

/**
 * SIGKILL `child` and, outside Windows, every process below it as `ps` lists
 * them at that moment, such as the index-pack a fetch starts: those would
 * otherwise run on after git stops. Where `ps` cannot list them (and on
 * Windows), only `child` itself is stopped. A program git started then runs
 * to its end, and since it holds git's stderr open, the timed-out call
 * rejects only once it exits.
 */
async function killProcessTree(child: ChildProcess): Promise<void> {
  const { pid } = child;
  const tree = pid === undefined ? [] : [pid];
  if (pid !== undefined && process.platform !== "win32") {
    const listing = await execFileAsync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).then(({ stdout }) => stdout, () => "");
    const children = new Map<number, number[]>();
    for (const line of listing.split("\n")) {
      const [processId, parentId] = line.trim().split(/\s+/).map(Number);
      if (!processId || !parentId) continue;
      children.set(parentId, [...(children.get(parentId) ?? []), processId]);
    }
    for (let index = 0; index < tree.length; index += 1) tree.push(...(children.get(tree[index] as number) ?? []));
  }
  child.kill("SIGKILL");
  for (const processId of tree.slice(1)) {
    try { process.kill(processId, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** Git processes started here that have not exited yet, and who waits for the next of them to exit. */
const runningGit = new Set<ChildProcess>();
const gitExitWaiters = new Set<() => void>();

function tracked<T extends ChildProcess>(child: T): T {
  if (child.pid === undefined) return child;
  runningGit.add(child);
  const forget = () => { if (runningGit.delete(child)) for (const waiter of [...gitExitWaiters]) waiter(); };
  child.once("exit", forget);
  child.once("error", forget);
  return child;
}

/**
 * Resolves once no git process this module started is running, or once `timeoutMs` has passed. A process that exits
 * with git work under way leaves its git running, and on Windows a running git keeps the folder it runs in from
 * being removed or renamed until it ends. A caller that exits should check `runningGitProcesses()` again in the same
 * synchronous step as `process.exit`, since a git may start between this resolving and the caller going on.
 */
export async function gitProcessesExited(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (runningGit.size && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const done = () => { gitExitWaiters.delete(done); clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, deadline - Date.now());
      gitExitWaiters.add(done);
    });
  }
}

/** How many git processes this module started are still running. */
export function runningGitProcesses(): number { return runningGit.size; }

async function runGit(cwd: string, args: string[], options: GitOptions & { guarded: boolean; retry: boolean }): Promise<string> {
  if (options.guarded) await assertConfigUnchanged(cwd);
  const { timeoutMs } = options;
  for (let attempt = 0; ; attempt += 1) {
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      // git runs in mirrors and workspaces that others write; on Windows a git.exe there must not run instead of the user's.
      const run = execFileAsync(programPath("git"), [...hardenedGitArgs, ...args], {
        cwd,
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
        encoding: options.encoding ?? "utf8",
        maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
      });
      tracked(run.child);
      if (options.input !== undefined) {
        // Git may exit before it reads everything; its exit code says why, not the broken pipe.
        run.child.stdin?.on("error", () => undefined);
        run.child.stdin?.end(options.input);
      }
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          void killProcessTree(run.child);
        }, timeoutMs);
      }
      try {
        return (await run).stdout;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      if (timedOut) throw new Error(`Command timed out: git ${args.join(" ")} (did not finish within ${timeoutMs} ms)`);
      if (!options.retry || attempt >= 7 || !isGitLockContention(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25 * (2 ** attempt), 1_000)));
    }
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  return (await gitRaw(cwd, args)).trim();
}

/** Like `git`, but returns stdout untouched; use it for `-z` output, where paths may begin with whitespace. */
export function gitRaw(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  return runGit(cwd, args, { ...options, guarded: true, retry: true });
}

/** For the config guard's own reads only: skips the guard, which would otherwise check itself. */
export function gitRawUnguarded(cwd: string, args: string[]): Promise<string> {
  return runGit(cwd, args, { guarded: false, retry: true });
}

/**
 * Run git and hand its stdout to `onData` chunk by chunk as it arrives, so
 * output of any length is read without being held. When `onData` throws, git
 * is stopped and the call rejects with that error at once. Otherwise it
 * resolves when git exits with 0.
 */
export async function gitStream(cwd: string, args: string[], onData: (chunk: Buffer) => void): Promise<void> {
  await assertConfigUnchanged(cwd);
  await new Promise<void>((resolve, reject) => {
    const child = tracked(spawn(programPath("git"), [...hardenedGitArgs, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }));
    let settled = false;
    let stderr = "";
    const settle = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (error === undefined) resolve(); else reject(error);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      try { onData(chunk); } catch (error) { settle(error); }
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8"); });
    child.on("error", (error) => settle(error));
    child.on("close", (code, signal) => {
      if (code === 0) settle();
      else settle(new Error(`Command failed: git ${args.join(" ")} (${signal ?? `exit code ${code}`})${stderr.trim() ? `\n${stderr.trim()}` : ""}`));
    });
  });
}

function isGitLockContention(error: unknown): boolean {
  const value = error as { message?: unknown; stderr?: unknown };
  const detail = [value?.message, value?.stderr].filter((part): part is string => typeof part === "string").join("\n");
  return /Unable to create [^\r\n]*\.lock[^\r\n]*File exists|Another git process seems to be running/i.test(detail);
}

export async function gitWithEnv(cwd: string, args: string[], environment: NodeJS.ProcessEnv): Promise<string> {
  return (await runGit(cwd, args, { env: environment, maxBuffer: 40 * 1024 * 1024, guarded: true, retry: false })).trim();
}

/** Index mode of a submodule's commit pointer (a gitlink). */
export const gitlinkMode = "160000";

/** A path read from git as `latin1`, one character per byte, as text: for judging, showing and the file system. */
export const utf8Name = (raw: string): string => Buffer.from(raw, "latin1").toString("utf8");

/** A name as git stores it, one character per byte: the reverse of `utf8Name`. */
export const rawName = (name: string): string => Buffer.from(name).toString("latin1");

/** Room for a listing of every path in a large repository. */
export const listingBuffer = 256 * 1024 * 1024;

export interface ChangedPath {
  /** As git stores it, one character per byte, so a name that isn't UTF-8 goes back to git unchanged. */
  raw: string;
  /** For judging and showing. */
  name: string;
  status: string;
  /** The mode it had before ("000000" when it is new). */
  oldMode: string;
  /** The mode it has afterwards ("000000" when it is gone). */
  mode: string;
  /** What it holds afterwards, as a git object. */
  object: string;
}

/** The files that differ between two commits or trees. */
export async function changedPaths(root: string, from: string, to: string): Promise<ChangedPath[]> {
  const fields = (await gitRaw(root, ["diff-tree", "-r", "--no-renames", "--no-abbrev", "--raw", "-z", from, to], { encoding: "latin1", maxBuffer: listingBuffer })).split("\0");
  const changes: ChangedPath[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode = "", mode = "", , object = "", status = ""] = (fields[index] as string).replace(/^:/, "").split(" ");
    const raw = fields[index + 1] as string;
    changes.push({ raw, name: utf8Name(raw), status, oldMode, mode, object });
  }
  return changes;
}

/**
 * `git add -A` for the whole working tree, or for one `file`, that never runs git inside a submodule: `add` has no flag
 * against it, and would run the submodule's own filters there (see `gitStatusArgs`). So submodules are left out of the
 * `add`, and `update-index` records the commit each is at, which it reads without looking at the files. Filters for the
 * other files come from HEAD's attributes (see `committedAttributesArgs`). `env` names another index.
 */
export async function addWorkingTree(root: string, options: { file?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const { file } = options, run = { ...(options.env ? { env: options.env } : {}), maxBuffer: 40 * 1024 * 1024 };
  const only = file === undefined ? [] : ["--", file];
  // Paths as latin1, one character per byte: on Linux a name need not be UTF-8.
  const listed = (await gitRaw(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--full-name", ...only], { ...run, encoding: "latin1" })).split("\0");
  const pathOf = (record: string) => record.slice(record.indexOf("\t") + 1);
  const gitlinks = listed.flatMap((record) => record.startsWith(`${gitlinkMode} `) ? [pathOf(record)] : []);
  /** Repositories with no commit yet, which git can't record and refuses the whole `add` for. */
  let unborn: string[] = [];
  if (!gitlinks.length) {
    try {
      await gitRaw(root, [...committedAttributesArgs, ...(file === undefined ? [] : ["--literal-pathspecs"]), "add", "-A", "--", file ?? "."], run);
      return;
    } catch (error) {
      if (file === undefined) unborn = await unbornRepositories(root, run);
      if (!unborn.length) throw error;
    }
  }
  const updateIndex = async (flags: string[], paths: string[]) => {
    if (paths.length) await gitRaw(root, [...committedAttributesArgs, "update-index", ...flags, "-z", "--stdin"], { ...run, input: Buffer.from(`${paths.join("\0")}\0`, "latin1") });
  };
  // Git refuses a path behind a link, and a submodule whose folder became a link or a file is gone.
  const kept: string[] = [], gone: string[] = [];
  for (const gitlink of gitlinks) (await inRealFolders(root, gitlink) ? kept : gone).push(gitlink);
  await updateIndex(["--force-remove"], gone);
  if (file === undefined) {
    const bracketed = listed.map(pathOf).filter((tracked) => tracked.startsWith("["));
    const addAll = async () => {
      const excluded: string[] = [];
      for (const gitlink of kept) excluded.push(await excluding(root, gitlink, bracketed));
      // Git names an untracked repository with a slash at the end.
      for (const repository of unborn) excluded.push(`${await excluding(root, repository, bracketed)}/**`);
      const input = Buffer.from([".", ...excluded].map((pathspec) => `${pathspec}\0`).join(""), "latin1");
      await gitRaw(root, [...committedAttributesArgs, "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { ...run, input });
    };
    try {
      await addAll();
    } catch (error) {
      if (!unborn.length) unborn = await unbornRepositories(root, run);
      if (!unborn.length) throw error;
      await addAll();
    }
  }
  await updateIndex(["--add", "--remove"], kept);
}

/** The untracked repositories inside `root` that have no commit yet, such as one a command just made with `git init`. */
async function unbornRepositories(root: string, run: { env?: NodeJS.ProcessEnv; maxBuffer: number }): Promise<string[]> {
  const others = (await gitRaw(root, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"], { ...run, encoding: "latin1" })).split("\0");
  const unborn: string[] = [];
  // Git lists the files of a folder, but a repository as the folder itself.
  for (const repository of others.flatMap((other) => other.endsWith("/") ? [other.slice(0, -1)] : [])) {
    // Records the commit it is at, as `add` would, without running git inside it; and fails when there is none.
    const recorded = await gitRaw(root, [...committedAttributesArgs, "update-index", "--add", "-z", "--stdin"], { ...run, input: Buffer.from(`${repository}\0`, "latin1") }).then(() => true, () => false);
    if (!recorded) unborn.push(repository);
  }
  return unborn;
}

/**
 * A pathspec that leaves out exactly `file`. Git refuses an `add` that names a path in an ignored folder, even to leave it
 * out, but takes only the part before the first wildcard for the name: so the first byte is a `[v]` class of its own. It
 * also leaves out what has the pattern itself for a name, so that byte is repeated (`[vv]`) until nothing in `root` or
 * among `bracketed`, the tracked paths that start with a bracket, does. All paths have one character per byte.
 */
async function excluding(root: string, file: string, bracketed: readonly string[]): Promise<string> {
  // A `]` ends the class unless it is first or escaped, and Git for Windows would take the escape for a slash.
  const bytes = (character: string, count = 1) => character === "]" ? `]${"\\]".repeat(count - 1)}` : (character === "\\" ? "\\\\" : character).repeat(count);
  // `[!` and `[^` would negate; a class never matches the slash put first instead. A backslash escapes the next byte.
  const first = file.charAt(0), start = "!^".includes(first) ? "[/" : "[";
  const rest = [...file.slice(1)].map((character) => "*?[\\".includes(character) ? `[${bytes(character)}]` : character).join("");
  for (let count = 1; ; count += 1) {
    const pattern = `${start}${bytes(first, count)}]${rest}`;
    const tracked = bracketed.some((name) => name === pattern || name.startsWith(`${pattern}/`));
    if ((first === "]" && process.platform === "win32") || !tracked && !(await lstat(inRoot(root, pattern)).then(() => true, () => false))) return `:(exclude,glob)${pattern}`;
  }
}

/** The path of `file`, which has one character per byte, in `root`. */
const inRoot = (root: string, file: string): Buffer => Buffer.concat([Buffer.from(`${root}/`), Buffer.from(file, "latin1")]);

/** The same for the file system: as text when the name is UTF-8 (Windows takes long paths only that way), else its bytes. */
export function onDisk(root: string, file: string): string | Buffer {
  const name = utf8Name(file);
  return rawName(name) === file ? path.join(root, name) : inRoot(root, file);
}

/** Whether every folder on the way to `file` is a folder, not a link to one. */
export async function inRealFolders(root: string, file: string): Promise<boolean> {
  const names = file.split("/");
  for (let depth = 1; depth < names.length; depth += 1) {
    if (!(await lstat(inRoot(root, names.slice(0, depth).join("/"))).then((entry) => entry.isDirectory(), () => false))) return false;
  }
  return true;
}

export async function inspectRepository(cwd: string): Promise<RepositoryInfo> {
  let root: string;
  try {
    // Git for Windows prints `C:/x/y`; the native form matches what realpath and path.resolve give elsewhere (and what users see).
    root = path.resolve(await git(cwd, ["rev-parse", "--show-toplevel"]));
  } catch (error) {
    if (error instanceof GitConfigChangedError) throw error;
    throw new Error(`${cwd} is not inside a Git repository. Open a repository, or run git init there and make a first commit.`);
  }

  const [head, branch, status, gitDir] = await Promise.all([
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch((error: unknown) => {
      if (error instanceof GitConfigChangedError) throw error;
      // A repository from git init: HEAD names a branch with no commit yet.
      throw new Error(`${root} has no commits yet. Make a first commit (git add -A, then git commit -m "Initial commit"), then try again.`);
    }),
    git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""),
    // Status hashes changed files through their clean filters, so it reads attributes as undo and capture do.
    // Untracked files count even where the person's git config hides them (status.showUntrackedFiles): a room shares them.
    git(root, [...committedAttributesArgs, ...gitStatusArgs("--untracked-files=normal")]),
    git(root, ["rev-parse", "--git-dir"]),
  ]);

  const absoluteGitDir = path.resolve(root, gitDir);
  const markers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];
  const markerStates = await Promise.all(
    markers.map((marker) => access(path.join(absoluteGitDir, marker)).then(() => true, () => false)),
  );
  const operationInProgress = markerStates.some(Boolean);

  return {
    root,
    head,
    branch: branch || null,
    dirty: status.length > 0,
    changedPaths: statusPaths(status).slice(0, maxListedChanges),
    operationInProgress,
  };
}

/**
 * Tracked files that differ from the commit while `git status` says nothing, since git was told not to look at them
 * (`git update-index --skip-worktree` or `--assume-unchanged`): often local settings. A room's own index has no such mark,
 * so it would share them. A file that isn't there doesn't count: a sparse checkout marks those it leaves out the same way.
 */
export async function hiddenChanges(root: string): Promise<string[]> {
  const listed = await gitRaw(root, ["ls-files", "-v", "-s", "-z", "--full-name"], { encoding: "latin1", maxBuffer: listingBuffer });
  // `S` is skip-worktree, and a small letter assume-unchanged; then what update-index reads.
  const marked = listed.split("\0").flatMap((record) => /^[Sa-z] /.test(record) && !record.startsWith(`${gitlinkMode} `, 2) ? [`${record.slice(2)}\0`] : []);
  if (!marked.length) return [];
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-hidden-"));
  try {
    const run = { env: { GIT_INDEX_FILE: path.join(directory, "index") }, maxBuffer: listingBuffer };
    await gitRaw(root, ["update-index", "-z", "--index-info"], { ...run, input: Buffer.from(marked.join(""), "latin1") });
    return (await gitRaw(root, [...committedAttributesArgs, "-c", "diff.autoRefreshIndex=true", ...gitDiffArgs(["--name-only", "-z", "--diff-filter=d"])], run)).split("\0").filter(Boolean);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** How many uncommitted paths `inspectRepository` keeps for messages. */
export const maxListedChanges = 1000;

/** The paths in `git status --porcelain=v1` output (a rename's new path), for display: quoted names keep their escapes. */
export function statusPaths(status: string): string[] {
  return status.split("\n").flatMap((line) => {
    // The first line may have lost its leading space to trimming.
    const entry = line.replace(/^[ MADRCTU?!]{1,2}\s+/, "");
    if (!entry || entry === line) return [];
    const renamed = entry.lastIndexOf(" -> ");
    const pathText = renamed >= 0 ? entry.slice(renamed + 4) : entry;
    return [pathText.length > 1 && pathText.startsWith('"') && pathText.endsWith('"') ? pathText.slice(1, -1) : pathText];
  });
}

/** "a, b, c and 4 more": a list of files for a message, cut at `shown`. A name with a control character is quoted, so it can't add a line to the message. */
export function listForMessage(items: readonly string[], shown = 5, total = items.length): string {
  const listed = items.slice(0, shown).map((item) => /[\u0000-\u001f\u007f-\u009f]/.test(item) ? JSON.stringify(item) : item);
  const more = total - listed.length;
  if (more <= 0) return listed.length > 1 ? `${listed.slice(0, -1).join(", ")} and ${listed[listed.length - 1]}` : listed.join("");
  return `${listed.join(", ")} and ${more} more`;
}

export async function inspectManagedRoomWorktree(cwd: string): Promise<ManagedRoomWorktree | null> {
  const repository = await inspectRepository(cwd);
  const sessionDirectory = path.dirname(repository.root);
  const markerPath = path.join(sessionDirectory, ".multicode-session.json");
  let marker: unknown;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    return null;
  }
  if (!marker || typeof marker !== "object") return null;
  const value = marker as Record<string, unknown>;
  if (![2, 3].includes(value.version as number) || typeof value.roomId !== "string" || typeof value.repositoryRoot !== "string") return null;
  const current = path.resolve(repository.root);
  const role = value.version === 2 && typeof value.sharedPath === "string" && path.resolve(value.sharedPath) === current
    ? "shared"
    : typeof value.agentPath === "string" && path.resolve(value.agentPath) === current
      ? "agent"
      : null;
  if (!role) return null;
  // Markers written on Windows before roots were normalized hold git's `C:/x/y` form.
  return { version: value.version as 2 | 3, role, roomId: value.roomId, repositoryRoot: path.resolve(value.repositoryRoot), sessionDirectory };
}
