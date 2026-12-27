import { createHash, randomUUID } from "node:crypto";
import { constants, watch } from "node:fs";
import path from "node:path";
import { open, realpath } from "node:fs/promises";
import { openedTarget } from "@multicode/agent-adapters";
import { loadOrCreateRoomSecret } from "@multicode/session-core";
import { diffHeaderPath, isSensitiveWorkspacePath, mayLeaveHost, roomContentKeys, sealContent, truncateUtf8, type CollaborationEvent, type EgressConsent, type WorkspaceDiff, type WorkspaceDiffCommits, type WorkspaceDiffFile } from "@multicode/protocol";
import { committedAttributesArgs, egressTreeFilter, GitConfigChangedError, gitDiffArgs, gitRaw, gitStatusArgs, listForMessage, registerConfigGuard, RepositoryConfigGuard, SharedSensitiveFiles, type MirrorTreeFilter } from "@multicode/workspace";
import { parseWorkspaceNumstat } from "./workspace-diff.js";
import { err } from "./output.js";

/** Untracked files are read this many bytes at a time, so a large one is never held in memory whole. */
const untrackedChunkBytes = 64 * 1024;
/**
 * Bytes of untracked files one summary reads to count their lines. The agent can leave large files, or many hard
 * links to one, and the summary runs before every turn is reported finished, so an unbounded count would hold the
 * turn and the queue behind it. A file larger than what is left shows as binary, as git shows a very large file.
 */
const untrackedSummaryBytes = 16 * 1024 * 1024;

/** `budget.bytes` is what is left of untrackedSummaryBytes, and goes down by what this read. */
async function untrackedFileSummary(cwd: string, file: string, budget: { bytes: number }): Promise<WorkspaceDiffFile> {
  const binary = { path: file, additions: 0, deletions: 0, binary: true };
  try {
    // The agent can leave a FIFO, a device or a link to one among the untracked files. Opened without following
    // links or waiting for a writer, and read only as a regular file up to the size it had when opened, none of them
    // can hold one of the host's few file-system threads, fill its memory, or report on a file outside the workspace.
    // Its folder can be a link by now too, so what was opened is checked as well.
    const { target } = safeRoomFile(cwd, file);
    const [root, folder] = await Promise.all([realpath(cwd), realpath(path.dirname(target))]);
    const inside = path.relative(root, folder);
    if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return binary;
    const real = path.join(folder, path.basename(target));
    const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!await openedTarget(handle, real)) return binary;
      const info = await handle.stat();
      if (!info.isFile() || info.size > budget.bytes) return binary;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const chunk = Buffer.alloc(Math.min(untrackedChunkBytes, info.size));
      let breaks = 0;
      let last: number | undefined;
      for (let position = 0; position < info.size;) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, info.size - position), position);
        if (!bytesRead) break;
        budget.bytes -= bytesRead;
        const bytes = chunk.subarray(0, bytesRead);
        if (bytes.includes(0)) return binary;
        decoder.decode(bytes, { stream: true });
        // A line ends at \r\n, \n or \r, so a \n right after a \r (in this chunk or the last) ends no new line.
        for (const byte of bytes) {
          if (byte === 0x0d || (byte === 0x0a && last !== 0x0d)) breaks += 1;
          last = byte;
        }
        position += bytesRead;
      }
      decoder.decode();
      const additions = last === undefined ? 0 : breaks + (last === 0x0a || last === 0x0d ? 0 : 1);
      return { path: file, additions, deletions: 0 };
    } finally {
      await handle.close();
    }
  } catch {
    return binary;
  }
}

const noConsent: EgressConsent = { sharedSensitive: new Set() };
/**
 * Command-line room for the paths a preview's diff names: Windows allows 32 767 characters in all. Each path is in the
 * diff's text about four times, and that is cut at 96 KB, so more would hardly show. Three more a path: its space and quotes.
 */
const maxPathspecBytes = 24 * 1024;

interface StatusEntry { code: string; path: string; from?: string }

/** `git status --porcelain=v1 -z`: `XY path`, followed by the source path for renames and copies. */
function parseStatus(text: string): StatusEntry[] {
  const records = text.split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string;
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    entries.push({ code, path: record.slice(3), ...(/[RC]/.test(code) ? { from: records[++index] ?? "" } : {}) });
  }
  return entries;
}

const shownPath = (file: string) => /[\s"\\\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file;

/**
 * The parts of a diff that are of `files`. A path given to git also stands for everything below a folder of that name, and
 * a file can become such a folder at any time.
 */
function diffOf(files: ReadonlySet<string>, diff: string): string {
  return diff.split(/^(?=diff --git )/m).filter((part) => files.has(diffHeaderPath(part.split("\n", 1)[0] as string) ?? "")).join("");
}

/**
 * The preview of the host workspace sent to the room. Paths are listed first
 * and those that may not leave the host (mayLeaveHost "preview") are dropped
 * from the status, the file list and the diff; untracked sensitive files are
 * never read.
 */
export async function readWorkspaceDiff(cwd: string, revision: string, consent: EgressConsent = noConsent): Promise<WorkspaceDiff> {
  /** UTF-8 bytes of diff text kept, so a multibyte diff still fits one sealed frame. */
  const maxBytes = 96 * 1024;
  let combined: string;
  let files: WorkspaceDiffFile[] = [];
  let cut = false;
  try {
    // Status and diff against the working tree hash changed files through their clean filters: the filters come from
    // HEAD's .gitattributes, so one the agent wrote cannot choose which of the host's filter programs run.
    const [status, numstat, untracked] = await Promise.all([
      gitRaw(cwd, [...committedAttributesArgs, "--no-optional-locks", ...gitStatusArgs("-z")], { maxBuffer: 4 * 1024 * 1024 }),
      gitRaw(cwd, [...committedAttributesArgs, "--no-optional-locks", ...gitDiffArgs(["--numstat", "-z", "HEAD", "--"])], { maxBuffer: 4 * 1024 * 1024 }),
      gitRaw(cwd, ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"], { maxBuffer: 2 * 1024 * 1024 }),
    ]);
    const isTracked = (entry: StatusEntry) => entry.code !== "??" && entry.code !== "!!";
    const entries = parseStatus(status);
    // Sensitive files the host agreed to share are shown as they were read when that was checked, not as git finds them.
    const agreed = new Set(consent instanceof SharedSensitiveFiles ? entries.filter(isTracked).flatMap((entry) => [entry.path, entry.from ?? ""]).filter((file) => consent.sharedSensitive.has(file)) : []);
    const shared = consent instanceof SharedSensitiveFiles ? await consent.diff([...agreed]) : { text: "", withheld: new Set<string>() };
    const allowed = (file: string) => mayLeaveHost("preview", file.replace(/\/$/, ""), consent) && !shared.withheld.has(file);
    const withheld = new Set<string>();
    const kept: StatusEntry[] = [];
    for (const entry of entries) {
      if (allowed(entry.path) && (entry.from === undefined || allowed(entry.from))) { kept.push(entry); continue; }
      for (const file of [entry.path, entry.from]) if (file !== undefined) withheld.add(file);
    }
    // Only the kept tracked paths are ever diffed and shown, so a secret `git add`-ed before or since the status never reaches the text.
    const diffPaths: string[] = [];
    let pathBytes = 0;
    for (const { path: file, from } of kept.filter(isTracked)) {
      const names = (from === undefined ? [file] : [file, from]).filter((name) => !agreed.has(name));
      pathBytes += names.reduce((bytes, name) => bytes + Buffer.byteLength(name) + 3, 0);
      if (pathBytes > maxPathspecBytes) { cut = true; break; }
      diffPaths.push(...names);
    }
    const diff = diffPaths.length
      ? diffOf(new Set(diffPaths), await gitRaw(cwd, [...committedAttributesArgs, "--no-optional-locks", "--literal-pathspecs", ...gitDiffArgs(["--unified=3", "HEAD", "--", ...diffPaths])]))
      : "";
    const statusText = kept.map((entry) => `${entry.code} ${entry.from === undefined ? "" : `${shownPath(entry.from)} -> `}${shownPath(entry.path)}`).join("\n");
    combined = [`Status:\n${statusText || "(clean)"}`, diff.trim(), shared.text.trim()].filter(Boolean).join("\n\n");
    files = parseWorkspaceNumstat(numstat).filter((file) => file.path.length <= 2_048 && allowed(file.path) && !withheld.has(file.path)).slice(0, 64);
    const trackedPaths = new Set(files.map((file) => file.path));
    const untrackedPaths = untracked.split("\0").filter((file) => file && file.length <= 2_048 && !trackedPaths.has(file) && allowed(file)).slice(0, 64 - files.length);
    // One at a time, in git's order, so the same files are counted each time the budget runs out.
    const budget = { bytes: untrackedSummaryBytes };
    for (const file of untrackedPaths) files.push(await untrackedFileSummary(cwd, file, budget));
  } catch (error) {
    if (error instanceof GitConfigChangedError) throw error;
    combined = `Unable to read workspace diff: ${error instanceof Error ? error.message : String(error)}`;
  }
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  return {
    revision,
    text: truncateUtf8(combined, maxBytes),
    truncated: cut || Buffer.byteLength(combined) > maxBytes,
    createdAt: new Date().toISOString(),
    additions,
    deletions,
    files,
  };
}

/** The checkout as a turn begins: its commit, and when. */
export interface TurnStart { head: string; at: number }

export async function readTurnStart(cwd: string): Promise<TurnStart | undefined> {
  const at = Date.now();
  return gitRaw(cwd, ["rev-parse", "--verify", "HEAD"]).then((head) => ({ head: head.trim(), at }), () => undefined);
}

/**
 * The commits made since `start`, which the turn's diff, being against HEAD, no longer shows. By date too, so that pulling or
 * switching branches doesn't count the commits that brings in.
 */
export async function commitsSince(cwd: string, start: TurnStart): Promise<WorkspaceDiffCommits | undefined> {
  // Commit dates are whole seconds.
  const since = new Date(Math.floor(start.at / 1_000) * 1_000).toISOString();
  const log = await gitRaw(cwd, ["log", "--no-show-signature", "--no-color", "-z", "--format=%s", `--since=${since}`, "--max-count=1000", `${start.head}..HEAD`]).catch(() => "");
  if (!log) return undefined;
  const subjects = log.replace(/\0$/, "").split("\0");
  return { count: subjects.length, subjects: subjects.slice(0, 5).map((subject) => subject.slice(0, 200)) };
}

export function safeRoomFile(root: string, file: string): { fileId: string; target: string } {
  if (!file || file.includes("\0") || file.includes("\\") || path.posix.isAbsolute(file)) throw new Error("Invalid collaborative file path");
  const normalized = path.posix.normalize(file);
  if (normalized !== file || normalized === "." || normalized.startsWith("../") || /^[A-Za-z]:/.test(normalized)) throw new Error("Collaborative file path escapes the room workspace");
  const target = path.resolve(root, ...normalized.split("/"));
  const canonicalRoot = path.resolve(root);
  if (!target.startsWith(`${canonicalRoot}${path.sep}`)) throw new Error("Workspace file path escapes the room workspace");
  return { fileId: normalized, target };
}

const howToShare = "To share them as they are now, pause the room and run multicode host --resume --include-sensitive.";

/**
 * The host's git safety for one room: the local git config tripwire, with one
 * host-only alert while it is tripped, and the room's consent to share
 * sensitive files with the checkpoint egress filter built from it.
 */
export class HostGitSafety {
  readonly checkpointFilter: MirrorTreeFilter;
  private paused = false;
  private readonly announced = new Set<string>();

  private constructor(readonly consent: SharedSensitiveFiles, baseCommit: string, private readonly unregister: () => void, private readonly handedOver: boolean) {
    this.checkpointFilter = egressTreeFilter({ point: "checkpoint", consent, reference: baseCommit, onWithheld: (paths) => this.announce(paths) });
  }

  /**
   * Call as the first git work once the room's checkout is prepared or resumed: a restart re-baselines the tripwire. `share`
   * says what the host agreed to (see SharedSensitiveFiles.start): by default, just now, to the checkout as it is.
   */
  static async start(workspacePath: string, baseCommit: string, share: { confirmed: boolean; sharedIn?: string; handedOver?: boolean } = { confirmed: true }): Promise<HostGitSafety> {
    let unregister = () => undefined as void;
    try {
      const guard = await RepositoryConfigGuard.snapshot(workspacePath);
      unregister = registerConfigGuard(workspacePath, guard);
      const risky = guard.riskyKeys();
      if (risky.length) console.error(err.info("◆", `This repository's local git config sets ${risky.join(", ")}. MultiCode's own git work skips hooks and fsmonitor; changing these keys during the room pauses sharing until it restarts.`));
    } catch (error) {
      console.error(err.warning(`Could not read the repository's git config, so changes to it will not pause the room: ${error instanceof Error ? error.message : String(error)}`));
    }
    const consent = await SharedSensitiveFiles.start(workspacePath, baseCommit, share);
    const handedOver = share.handedOver === true && !share.confirmed;
    if (handedOver && consent.sharedSensitive.size) console.error(err.info("◆", `This room came from another host, so your changes to ${listForMessage([...consent.sharedSensitive])} stay on this machine: they look like secrets. ${howToShare}`));
    return new HostGitSafety(consent, baseCommit, unregister, handedOver);
  }

  /** True, after alerting the host once, when `error` is the tripwire; any other error is the caller's. */
  pausedBy(error: unknown): boolean {
    if (!(error instanceof GitConfigChangedError)) return false;
    if (!this.paused) console.error(err.warning(error.message));
    this.paused = true;
    return true;
  }

  /** Call after git work succeeds, so a later change alerts again. */
  resumed(): void {
    if (this.paused) console.error(err.success("The repository's git configuration is restored; workspace sharing resumed."));
    this.paused = false;
  }

  close(): void { this.unregister(); }

  private announce(paths: string[]): void {
    const fresh = paths.filter((file) => !this.announced.has(file));
    for (const file of fresh) this.announced.add(file);
    if (fresh.length) console.error(err.info("◆", `Not sharing ${fresh.length === 1 ? "a sensitive file" : `${fresh.length} sensitive files`} with the room: ${fresh.slice(0, 5).join(", ")}${fresh.length > 5 ? ", …" : ""}`));
    // Said when the room started if it came from another host.
    const replaced = this.handedOver ? [] : fresh.filter((file) => this.consent.sharedSensitive.has(file));
    if (replaced.length) console.error(err.info("◆", `You agreed to share ${listForMessage(replaced)}, but what is there now was changed while the room was paused, or is another file moved there, so it stays on this machine. ${howToShare}`));
  }
}

export class RoomAuthority {
  private workspaceTail: Promise<void> = Promise.resolve();

  private constructor(private readonly contentKey: Buffer) {}

  static async create(options: {
    roomId: string;
    /** The room code, as in the invite. */
    code: string;
    secret: string;
    workspacePath: string;
    sessionDirectory: string;
  }): Promise<RoomAuthority> {
    const secret = await loadOrCreateRoomSecret(path.join(options.sessionDirectory, "room-secret"), options.secret);
    return new RoomAuthority(roomContentKeys(secret, options.code).content);
  }

  withWorkspaceLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueueWorkspace(operation);
  }

  async close(): Promise<void> { await this.workspaceTail; }

  previewEvent(turnId: string, revision: number, diff: WorkspaceDiff): CollaborationEvent {
    return this.encryptedEvent("agent.preview", "__preview__", new TextEncoder().encode(JSON.stringify({ turnId, revision, diff })));
  }

  private encryptedEvent(kind: "agent.preview", file: string, payload: Uint8Array): CollaborationEvent {
    const encrypted = sealContent(this.contentKey, file, payload);
    return {
      id: randomUUID(),
      kind,
      payload: Buffer.from(JSON.stringify(encrypted)).toString("base64url"),
      actorId: "host",
      committedAt: new Date().toISOString(),
    };
  }

  private enqueueWorkspace<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.workspaceTail.then(operation);
    this.workspaceTail = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** What WorkspaceWatch needs from fs.watch; injectable for tests. */
export interface WatchHandle { on(event: "error", listener: (error: unknown) => void): unknown; close(): void }
export type WatchFactory = (root: string, onChange: (filename: string | null) => void) => WatchHandle;

const recursiveWatch: WatchFactory = (root, onChange) => watch(root, { recursive: true }, (_event, filename) => onChange(filename?.toString() ?? null));

interface WatchSubscriber { changed(file: string): void; healthChanged(): void }

/**
 * One recursive fs.watch of the room workspace, shared by every watcher (on
 * Linux each recursive watch costs an inotify watch per directory). An error
 * from the watch closes it and leaves it unhealthy, so subscribers fall back
 * to polling; it never reaches the process as an unhandled 'error'.
 */
export class WorkspaceWatch {
  private handle: WatchHandle | undefined;
  private failed = false;
  private readonly subscribers = new Set<WatchSubscriber>();

  constructor(private readonly root: string, private readonly factory: WatchFactory = recursiveWatch) {}

  get healthy(): boolean { return !this.failed; }

  /** Opens the watch with the first subscriber and closes it after the last. Returns the unsubscribe function. */
  subscribe(subscriber: WatchSubscriber): () => void {
    this.subscribers.add(subscriber);
    if (!this.handle && !this.failed) {
      try {
        this.handle = this.factory(this.root, (filename) => {
          const file = filename?.split(path.sep).join("/") ?? "";
          if (file) for (const entry of this.subscribers) entry.changed(file);
        });
        this.handle.on("error", (error) => this.fail(error));
      } catch (error) {
        this.fail(error);
      }
    }
    return () => {
      this.subscribers.delete(subscriber);
      if (!this.subscribers.size) { this.handle?.close(); this.handle = undefined; }
    };
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.handle?.close();
    this.handle = undefined;
    console.error(err.warning(`Watching the workspace for changes stopped (${error instanceof Error ? error.message : String(error)}); checking it every few seconds instead.`));
    for (const entry of this.subscribers) entry.healthChanged();
  }
}

/** A subscriber to the shared watch with a periodic reconcile whose interval may follow its state. */
abstract class ReconcilingWatcher {
  private unsubscribe: (() => void) | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;

  protected constructor(protected readonly watch: WorkspaceWatch, private readonly ignored: RegExp) {}

  start(): void {
    this.unsubscribe ??= this.watch.subscribe({
      changed: (file) => { if (!this.ignored.test(file) && !isSensitiveWorkspacePath(file)) this.changed(); },
      healthChanged: () => this.rearm(),
    });
    this.rearm();
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    this.stopped();
  }

  protected get started(): boolean { return this.unsubscribe !== undefined; }

  /** Restart the periodic reconcile, after its interval may have changed. */
  protected rearm(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    if (!this.started) return;
    this.reconcileTimer = setInterval(() => this.reconcileTick(), this.reconcileInterval());
    this.reconcileTimer.unref();
  }

  protected abstract changed(): void;
  protected abstract reconcileTick(): void;
  protected abstract reconcileInterval(): number;
  protected abstract stopped(): void;
}

/** The preview is a UI convenience, not the source of truth, so it skips build output as well. */
const previewIgnored = /(^|\/)(\.git|node_modules|dist|build|\.cache|coverage)(\/|$)/;

export class AgentPreviewWatcher extends ReconcilingWatcher {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private revision = 0;
  private turnId = "idle";
  private inTurn = false;
  /** What was last published, so an unchanged workspace isn't sent again every couple of seconds. */
  private published: string | undefined;
  /** One reconcile at a time: two would number their previews alike, and clients keep only the first. */
  private reconciling = false;
  private reconcileAgain = false;
  /** Bumped by each turn, so a reconcile begun in the last one publishes nothing. */
  private generation = 0;

  constructor(
    private readonly workspacePath: string,
    private readonly publish: (turnId: string, revision: number, diff: WorkspaceDiff) => Promise<void> | void,
    /** `handled` takes errors the host reports itself, such as the git config tripwire; `read` is for tests. */
    private readonly options: { consent?: EgressConsent; handled?: (error: unknown) => boolean; watch?: WorkspaceWatch; read?: typeof readWorkspaceDiff } = {},
  ) {
    super(options.watch ?? new WorkspaceWatch(workspacePath), previewIgnored);
  }

  /** Starts watching and sends the first preview soon after. */
  override start(): void { super.start(); this.schedule(); }
  beginTurn(turnId: string): void { this.turnId = turnId; this.revision = 0; this.published = undefined; this.generation += 1; this.inTurn = true; this.rearm(); this.schedule(); }
  /** Back to the idle reconcile interval; the last turn's id stays on later previews. */
  endTurn(): void { this.inTurn = false; this.rearm(); }
  reconcileNow(): void { this.schedule(0); }

  protected changed(): void { this.schedule(); }
  protected reconcileTick(): void { this.schedule(); }
  protected reconcileInterval(): number { return !this.inTurn ? 30_000 : this.watch.healthy ? 5_000 : 2_000; }
  protected stopped(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }

  private schedule(delay = 200): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, delay);
  }

  private async run(): Promise<void> {
    if (this.reconciling) { this.reconcileAgain = true; return; }
    this.reconciling = true;
    try {
      await this.reconcile();
    } catch (error) {
      if (!this.options.handled?.(error)) console.error(err.warning(`Agent preview reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
    } finally {
      this.reconciling = false;
    }
    if (this.reconcileAgain) { this.reconcileAgain = false; this.schedule(0); }
  }

  private async reconcile(): Promise<void> {
    const read = this.options.read ?? readWorkspaceDiff;
    const { turnId, generation } = this;
    const candidateRevision = this.revision + 1;
    const first = await read(this.workspacePath, `${turnId}:${candidateRevision}`, this.options.consent);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await read(this.workspacePath, `${turnId}:${candidateRevision}`, this.options.consent);
    // A new turn began meanwhile, and scheduled its own first preview.
    if (generation !== this.generation) return;
    const hash = createHash("sha256").update(second.text).digest("hex");
    if (createHash("sha256").update(first.text).digest("hex") !== hash) { this.schedule(); return; }
    // Each relayed message costs the relay a request; only changes are worth one.
    if (hash === this.published) return;
    this.revision = candidateRevision;
    this.published = hash;
    await this.publish(turnId, candidateRevision, second);
  }
}

/** Build output may be tracked, so only git's own data is skipped (and sensitive files, which never leave). */
const checkpointIgnored = /(^|\/)\.git(\/|$)/;
const publishDebounceMs = 1_000;
const publishMaxWaitMs = 5_000;

/**
 * Publishes workspace checkpoints: 1 s after changes settle, but no later than
 * 5 s after the first pending one, so a continuous writer cannot defer them.
 * A reconcile runs every 30 s, or every 5 s while the watch is broken.
 */
export class HostWorkspaceWatcher extends ReconcilingWatcher {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingSince: number | undefined;

  constructor(workspacePath: string, private readonly publish: () => Promise<void>, watch: WorkspaceWatch = new WorkspaceWatch(workspacePath)) {
    super(watch, checkpointIgnored);
  }

  /** Something probably changed the workspace (an agent's tool or command finished); bursts coalesce. */
  nudge(): void { if (this.started) this.schedule(); }

  protected changed(): void { this.schedule(); }
  protected reconcileTick(): void { this.flush(); }
  protected reconcileInterval(): number { return this.watch.healthy ? 30_000 : 5_000; }
  protected stopped(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.pendingSince = undefined; }

  private schedule(): void {
    const now = Date.now();
    this.pendingSince ??= now;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), Math.max(0, Math.min(publishDebounceMs, this.pendingSince + publishMaxWaitMs - now)));
  }

  private flush(): void {
    this.stopped();
    void this.publish().catch((error: unknown) => console.error(err.warning(`Workspace synchronization failed: ${error instanceof Error ? error.message : String(error)}`)));
  }
}
