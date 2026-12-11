import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { loadOrCreateRoomSecret } from "@multicode/session-core";
import { isSensitiveWorkspacePath, mayLeaveHost, roomContentKeys, sealContent, type CollaborationEvent, type EgressConsent, type WorkspaceDiff, type WorkspaceDiffFile } from "@multicode/protocol";
import { egressConsent, egressTreeFilter, GitConfigChangedError, gitDiffArgs, gitRaw, registerConfigGuard, RepositoryConfigGuard, type MirrorTreeFilter } from "@multicode/workspace";
import { parseWorkspaceNumstat } from "./workspace-diff.js";
import { err } from "./output.js";

export async function untrackedFileSummary(cwd: string, file: string): Promise<WorkspaceDiffFile> {
  try {
    const contents = await readFile(safeRoomFile(cwd, file).target);
    if (contents.includes(0)) return { path: file, additions: 0, deletions: 0, binary: true };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
    const additions = text ? text.split(/\r\n|\n|\r/).length - (/\r\n$|[\n\r]$/.test(text) ? 1 : 0) : 0;
    return { path: file, additions, deletions: 0 };
  } catch {
    return { path: file, additions: 0, deletions: 0, binary: true };
  }
}

const noConsent: EgressConsent = { sharedSensitive: new Set() };
/** Command-line room for the paths a filtered preview diff names; the text is cut at 96 000 characters anyway. */
const maxPathspecBytes = 128 * 1024;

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
 * The preview of the host workspace sent to the room. Paths are listed first
 * and those that may not leave the host (mayLeaveHost "preview") are dropped
 * from the status, the file list and the diff; untracked sensitive files are
 * never read.
 */
export async function readWorkspaceDiff(cwd: string, revision: string, consent: EgressConsent = noConsent): Promise<WorkspaceDiff> {
  const maxLength = 96_000;
  let combined: string;
  let files: WorkspaceDiffFile[] = [];
  try {
    const [status, numstat, untracked] = await Promise.all([
      gitRaw(cwd, ["--no-optional-locks", "status", "--porcelain=v1", "-z"], { maxBuffer: 4 * 1024 * 1024 }),
      gitRaw(cwd, ["--no-optional-locks", ...gitDiffArgs(["--numstat", "-z", "HEAD", "--"])], { maxBuffer: 4 * 1024 * 1024 }),
      gitRaw(cwd, ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"], { maxBuffer: 2 * 1024 * 1024 }),
    ]);
    const allowed = (file: string) => mayLeaveHost("preview", file.replace(/\/$/, ""), consent);
    const isTracked = (entry: StatusEntry) => entry.code !== "??" && entry.code !== "!!";
    const withheld = new Set<string>();
    const kept: StatusEntry[] = [];
    let trackedWithheld = false;
    for (const entry of parseStatus(status)) {
      if (allowed(entry.path) && (entry.from === undefined || allowed(entry.from))) { kept.push(entry); continue; }
      trackedWithheld ||= isTracked(entry);
      for (const file of [entry.path, entry.from]) if (file !== undefined) withheld.add(file);
    }
    let diffPaths: string[] | undefined;
    if (trackedWithheld) {
      diffPaths = [];
      let bytes = 0;
      for (const file of kept.filter(isTracked).flatMap((entry) => entry.from === undefined ? [entry.path] : [entry.path, entry.from])) {
        bytes += Buffer.byteLength(file) + 1;
        if (bytes > maxPathspecBytes) break;
        diffPaths.push(file);
      }
    }
    // Only the kept tracked paths are diffed when anything is withheld, so a `git add`-ed secret never reaches the text.
    const diff = diffPaths?.length === 0
      ? ""
      : await gitRaw(cwd, ["--no-optional-locks", ...(diffPaths ? ["--literal-pathspecs"] : []), ...gitDiffArgs(["--unified=3", "HEAD", "--", ...(diffPaths ?? [])])]);
    const statusText = kept.map((entry) => `${entry.code} ${entry.from === undefined ? "" : `${shownPath(entry.from)} -> `}${shownPath(entry.path)}`).join("\n");
    combined = [`Status:\n${statusText || "(clean)"}`, diff.trim()].filter(Boolean).join("\n\n");
    files = parseWorkspaceNumstat(numstat).filter((file) => file.path.length <= 2_048 && allowed(file.path) && !withheld.has(file.path)).slice(0, 64);
    const trackedPaths = new Set(files.map((file) => file.path));
    const untrackedPaths = untracked.split("\0").filter((file) => file && file.length <= 2_048 && !trackedPaths.has(file) && allowed(file)).slice(0, 64 - files.length);
    files.push(...await Promise.all(untrackedPaths.map((file) => untrackedFileSummary(cwd, file))));
  } catch (error) {
    if (error instanceof GitConfigChangedError) throw error;
    combined = `Unable to read workspace diff: ${error instanceof Error ? error.message : String(error)}`;
  }
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  return {
    revision,
    text: combined.slice(0, maxLength),
    truncated: combined.length > maxLength,
    createdAt: new Date().toISOString(),
    additions,
    deletions,
    files,
  };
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

/**
 * The host's git safety for one room: the local git config tripwire, with one
 * host-only alert while it is tripped, and the room's consent to share
 * sensitive files with the checkpoint egress filter built from it.
 */
export class HostGitSafety {
  readonly checkpointFilter: MirrorTreeFilter;
  private paused = false;
  private readonly announced = new Set<string>();

  private constructor(readonly consent: EgressConsent, baseCommit: string, private readonly unregister: () => void) {
    this.checkpointFilter = egressTreeFilter({ point: "checkpoint", consent, reference: baseCommit, onWithheld: (paths) => this.announce(paths) });
  }

  /** Call as the first git work once the room's checkout is prepared or resumed: a restart re-baselines the tripwire. */
  static async start(workspacePath: string, baseCommit: string): Promise<HostGitSafety> {
    let unregister = () => undefined as void;
    try {
      const guard = await RepositoryConfigGuard.snapshot(workspacePath);
      unregister = registerConfigGuard(workspacePath, guard);
      const risky = guard.riskyKeys();
      if (risky.length) console.error(err.info("◆", `This repository's local git config sets ${risky.join(", ")}. MultiCode's own git work skips hooks and fsmonitor; changing these keys during the room pauses sharing until it restarts.`));
    } catch (error) {
      console.error(err.warning(`Could not read the repository's git config, so changes to it will not pause the room: ${error instanceof Error ? error.message : String(error)}`));
    }
    return new HostGitSafety(await egressConsent(workspacePath, baseCommit), baseCommit, unregister);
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


export class AgentPreviewWatcher {
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private revision = 0;
  private turnId = "idle";
  /** What was last published, so an unchanged workspace isn't sent again every couple of seconds. */
  private published: string | undefined;

  constructor(
    private readonly workspacePath: string,
    private readonly publish: (turnId: string, revision: number, diff: WorkspaceDiff) => Promise<void> | void,
    /** `handled` takes errors the host reports itself, such as the git config tripwire. */
    private readonly options: { consent?: EgressConsent; handled?: (error: unknown) => boolean } = {},
  ) {}

  start(): void {
    try {
      this.watcher = watch(this.workspacePath, { recursive: true }, (_event, filename) => {
        const file = filename?.toString().split(path.sep).join("/") ?? "";
        if (!file || /(^|\/)(\.git|node_modules|dist|build|\.cache|coverage)(\/|$)/.test(file) || isSensitiveWorkspacePath(file)) return;
        this.schedule();
      });
    } catch { /* Periodic reconciliation below is the portable watcher fallback. */ }
    this.reconcileTimer = setInterval(() => this.schedule(), 2_000);
    this.reconcileTimer.unref();
  }

  beginTurn(turnId: string): void { this.turnId = turnId; this.revision = 0; this.published = undefined; this.schedule(); }
  reconcileNow(): void { this.schedule(0); }
  close(): void { this.watcher?.close(); this.watcher = undefined; if (this.timer) clearTimeout(this.timer); if (this.reconcileTimer) clearInterval(this.reconcileTimer); }

  private schedule(delay = 200): void {
    if (this.timer) clearTimeout(this.timer);
    const onError = (error: unknown) => {
      if (!this.options.handled?.(error)) console.error(err.warning(`Agent preview reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    this.timer = setTimeout(() => { this.timer = undefined; void this.reconcile().catch(onError); }, delay);
  }

  private async reconcile(): Promise<void> {
    const candidateRevision = this.revision + 1;
    const first = await readWorkspaceDiff(this.workspacePath, `${this.turnId}:${candidateRevision}`, this.options.consent);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await readWorkspaceDiff(this.workspacePath, `${this.turnId}:${candidateRevision}`, this.options.consent);
    const hash = createHash("sha256").update(second.text).digest("hex");
    if (createHash("sha256").update(first.text).digest("hex") !== hash) { this.schedule(); return; }
    // Each relayed message costs the relay a request; only changes are worth one.
    if (hash === this.published) return;
    this.revision = candidateRevision;
    this.published = hash;
    await this.publish(this.turnId, candidateRevision, second);
  }
}

export class HostWorkspaceWatcher {
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly workspacePath: string, private readonly publish: () => Promise<void>) {}

  start(): void {
    try {
      this.watcher = watch(this.workspacePath, { recursive: true }, (_event, filename) => {
        const file = filename?.toString().split(path.sep).join("/") ?? "";
        if (!file || /(^|\/)(\.git|node_modules|dist|build|\.cache|coverage)(\/|$)/.test(file) || isSensitiveWorkspacePath(file)) return;
        this.schedule();
      });
    } catch { /* Periodic reconciliation below is the portable watcher fallback. */ }
    this.reconcileTimer = setInterval(() => this.schedule(0), 2_000);
    this.reconcileTimer.unref();
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) clearTimeout(this.timer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
  }

  private schedule(delay = 1_000): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.publish().catch((error: unknown) => console.error(err.warning(`Workspace synchronization failed: ${error instanceof Error ? error.message : String(error)}`)));
    }, delay);
  }
}
