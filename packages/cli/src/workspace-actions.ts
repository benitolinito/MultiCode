import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { AgentPolicy, openedTarget, resolveRealTarget } from "@multicode/agent-adapters";
import {
  assertRepositoryPath,
  captureWorkspaceTree,
  changedPathsBetween,
  discardFileChanges,
  discardFileHunk,
  rawName,
  restoreWorkspacePaths,
  stageFile,
  treeEntries,
  utf8Name,
} from "@multicode/workspace";
import { mayLeaveHost, type EgressConsent, type EgressPoint, type WorkspaceAction, type WorkspaceActionAppliedEvent, type WorkspaceDiff } from "@multicode/protocol";
import { safeRoomFile } from "./room-workspace.js";

const noConsent: EgressConsent = { sharedSensitive: new Set() };
/**
 * Whether an undo may change a file and name it to the room: the rule for one file a member picks, and the preview's,
 * which keeps back the name of a changed credential file too. The host may have saved a secret there while the turn ran.
 * `file` is as `changedPathsBetween` gives it.
 */
const undoable = (file: string): boolean => (["workspace-action", "preview"] as const).every((point) => mayLeaveHost(point, utf8Name(file), noConsent));

/**
 * Resolve a workspace-relative path for a room member's request through the
 * agent policy, so a symlink cannot lead the host outside the workspace or into
 * MultiCode's own data. Returns the real path, or why the path is refused.
 */
async function resolveRoomTarget(policy: AgentPolicy, cwd: string, file: string, point: EgressPoint): Promise<{ target: string } | { refused: string }> {
  const { target: requested } = safeRoomFile(cwd, file);
  const verdict = await policy.evaluate({ operation: "read", path: file });
  if (verdict.decision === "deny") return { refused: verdict.message ?? "path escapes the room workspace" };
  const target = await resolveRealTarget(requested, { trusted: policy.workspace });
  // The link may have been swapped since the verdict: judge the resolved path too, which is the one that gets used.
  if (!policy.isWithin(policy.workspace, target)) return { refused: "path escapes the room workspace" };
  const resolved = await policy.evaluate({ operation: "read", path: target });
  if (resolved.decision !== "allow") return { refused: resolved.decision === "deny" ? resolved.message ?? "path escapes the room workspace" : "it is a sensitive file or git data" };
  const real = path.relative(policy.workspace, target).split(path.sep).join("/");
  // Both the name used and the file it leads to must be allowed out: a link named notes.txt may point at .env.
  if (verdict.decision === "ask" || !mayLeaveHost(point, file, noConsent) || !mayLeaveHost(point, real, noConsent)) return { refused: "it is a sensitive file or git data" };
  return { target };
}

type WorkspaceLock = <T>(operation: () => Promise<T>) => Promise<T>;

/** A rewind that undid some turns and then failed: `applied` reports the turns it did undo. */
export class PartialRewindError extends Error {
  constructor(readonly applied: WorkspaceActionAppliedEvent, cause: unknown) {
    super(`Rewound ${applied.turnIds?.length ?? 0} of the turns, then stopped: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** An accept of a file that is no longer as the diff it names showed it. */
export class FileChangedError extends Error {
  constructor(file: string) { super(`Not accepting ${file}: it changed since that diff. Look at its latest changes first.`); }
}

export interface TurnRecord {
  before: string;
  after?: string;
  /** Whether the turn changed any files an undo may change; only such a turn can be undone. */
  changed?: boolean;
  undone?: boolean;
  /** Who prompted it. */
  author?: string;
}

const maxRememberedTurns = 20;

/** The undo history a restarted host carries on with; see `TurnHistory.snapshot`. */
export interface TurnHistorySnapshot {
  turns: Array<[string, TurnRecord]>;
  completed: string[];
  /** Turns still running when the snapshot was taken. */
  active?: string[];
}

/**
 * Remembers the workspace before and after each agent turn so turns can be
 * undone, newest first, and applies room members' per-file revert and accept
 * requests.
 */
export class TurnHistory {
  private pendingBefore: string | undefined;
  private pendingAuthor: string | undefined;
  private readonly turns = new Map<string, TurnRecord>();
  private readonly activeTurns = new Set<string>();
  /** The last turn that began since this host started. */
  private latestTurn: string | undefined;
  /** Completed turns with snapshots, oldest first. */
  private readonly completed: string[] = [];

  private policy: Promise<AgentPolicy> | undefined;

  /**
   * `capture` writes the workspace as a tree; the host passes its persistent
   * WorkspaceSnapshotter, which must serialize its own calls (beforePrompt
   * and turnCompleted run outside `lock`).
   */
  constructor(
    private readonly cwd: string,
    private readonly lock: WorkspaceLock = (operation) => operation(),
    policy?: Promise<AgentPolicy>,
    private readonly capture: () => Promise<string> = () => captureWorkspaceTree(cwd),
  ) {
    this.policy = policy;
  }

  /** Call right before a prompt is handed to the agent. */
  async beforePrompt(author?: string): Promise<void> {
    this.pendingBefore = await this.capture().catch(() => undefined);
    this.pendingAuthor = author;
  }

  /**
   * Completed turns and their snapshots. The snapshots are Git tree IDs in the
   * repository's object store, so they outlive the process.
   */
  snapshot(): TurnHistorySnapshot {
    const kept = (turnId: string) => this.completed.includes(turnId) || this.activeTurns.has(turnId);
    return {
      turns: [...this.turns].filter(([turnId]) => kept(turnId)).map(([turnId, record]) => [turnId, { ...record }]),
      completed: [...this.completed],
      active: [...this.activeTurns].filter((turnId) => this.turns.has(turnId)),
    };
  }

  /**
   * Carry on the history of an earlier run of the host. A turn that was still
   * running when it stopped is finished with the workspace as it is now, so
   * the work it did before the restart can still be undone.
   */
  async restore(snapshot: TurnHistorySnapshot): Promise<void> {
    for (const [turnId, record] of snapshot.turns.slice(-maxRememberedTurns)) {
      if (typeof record?.before !== "string") continue;
      this.turns.set(turnId, { ...record });
    }
    for (const turnId of snapshot.completed.slice(-maxRememberedTurns)) if (this.turns.has(turnId) && !this.completed.includes(turnId)) this.completed.push(turnId);
    for (const turnId of snapshot.active ?? []) if (this.turns.has(turnId) && !this.completed.includes(turnId)) await this.turnCompleted(turnId);
  }

  /**
   * The newest turn that changed files and is not yet undone. Turns that
   * changed nothing are skipped, so undoing again walks back past them.
   */
  undoTarget(): { turnId: string; author?: string } | undefined {
    for (let index = this.completed.length - 1; index >= 0; index -= 1) {
      const turnId = this.completed[index] as string;
      const record = this.turns.get(turnId);
      if (!record) return undefined;
      if (record.undone || !record.changed) continue;
      return { turnId, ...(record.author ? { author: record.author } : {}) };
    }
    return undefined;
  }

  turnStarted(turnId: string): void {
    this.activeTurns.add(turnId);
    this.latestTurn = turnId;
    if (this.turns.has(turnId) || !this.pendingBefore) return;
    this.turns.set(turnId, { before: this.pendingBefore, ...(this.pendingAuthor ? { author: this.pendingAuthor } : {}) });
    this.pendingBefore = undefined;
    this.pendingAuthor = undefined;
    while (this.turns.size > maxRememberedTurns) this.turns.delete(this.turns.keys().next().value as string);
  }

  async turnCompleted(turnId: string): Promise<void> {
    this.activeTurns.delete(turnId);
    const record = this.turns.get(turnId);
    if (!record) return;
    const after = await this.capture().catch(() => undefined);
    if (after) {
      record.after = after;
      record.changed = (await changedPathsBetween(this.cwd, record.before, after).catch(() => [])).some(undoable);
    }
    if (!this.completed.includes(turnId)) this.completed.push(turnId);
    while (this.completed.length > maxRememberedTurns) this.completed.shift();
  }

  /** Whether a turn is running. */
  get running(): boolean { return this.activeTurns.size > 0; }

  /**
   * The diff `read` gives, with the version of each file it shows. Those are taken first: a file that changes while the
   * diff is read then can't be accepted from it, rather than be staged with lines the diff doesn't show.
   */
  async withVersions(read: () => Promise<WorkspaceDiff>): Promise<WorkspaceDiff> {
    const tree = await this.capture().catch(() => undefined);
    const diff = await read();
    if (!tree || !diff.files?.length) return diff;
    const versions = await this.versions(tree, diff.files.map((file) => file.path)).catch(() => undefined);
    return versions ? { ...diff, files: diff.files.map((file) => ({ ...file, version: versions.get(file.path) as string })) } : diff;
  }

  /** What accepting each file would stage, from the workspace as `tree`: its mode and content after the clean filters. */
  private async versions(tree: string, files: string[]): Promise<Map<string, string>> {
    const entries = await treeEntries(this.cwd, tree, files.map(rawName));
    return new Map(files.map((file) => [file, entries.get(rawName(file)) ?? "deleted"]));
  }

  async apply(action: WorkspaceAction, actorName: string): Promise<WorkspaceActionAppliedEvent> {
    return this.lock(async () => {
      if (action.action === "undo-turn") return this.undo(action.turnId, actorName);
      if (action.action === "rewind") return this.rewind(action.turnId, actorName, action.conversation === true);
      const file = assertRepositoryPath(action.path);
      if (action.action === "accept-file" && action.turnId !== undefined && this.latestTurn !== undefined && action.turnId !== this.latestTurn) {
        throw new Error(`Not accepting ${file}: the agent has gone on working since that diff. Look at the latest changes first.`);
      }
      this.policy ??= AgentPolicy.create({ workspace: this.cwd });
      const resolved = await resolveRoomTarget(await this.policy, this.cwd, file, "workspace-action");
      if ("refused" in resolved) throw new Error(`Not changing ${file}: ${resolved.refused}. Change it on the host directly.`);
      if (action.action === "accept-file" && action.version !== undefined && (await this.versions(await this.capture(), [file])).get(file) !== action.version) throw new FileChangedError(file);
      if (action.action === "revert-hunk") {
        await discardFileHunk(this.cwd, file, action.hunk);
        // Reported as a revert with `hunk`: older clients read an action they don't know as an accept.
        return { type: "workspace.action.applied", action: "revert-file", hunk: true, actorName, paths: [file], skipped: [] };
      }
      if (action.action === "revert-file") await discardFileChanges(this.cwd, file);
      else await stageFile(this.cwd, file);
      return { type: "workspace.action.applied", action: action.action, actorName, paths: [file], skipped: [] };
    });
  }

  private async undo(turnId: string, actorName: string): Promise<WorkspaceActionAppliedEvent> {
    if (this.activeTurns.size) throw new Error("Wait for the current turn to finish before undoing.");
    const record = this.turns.get(turnId);
    if (!record?.after) throw new Error("This turn can't be undone: the host has no snapshot of it.");
    if (record.undone) throw new Error("This turn was already undone.");
    if (turnId !== this.undoTarget()?.turnId) throw new Error("Undo turns in order, newest first.");
    const { restored, skipped, withheld } = await this.revertTurn(record);
    if (!restored.length && !skipped.length && !withheld.length) throw new Error("This turn didn't change any files.");
    return { type: "workspace.action.applied", action: "undo-turn", actorName, turnId, paths: restored, skipped, ...(withheld.length ? { withheld: withheld.length } : {}) };
  }

  /**
   * Restore the files to before `turnId`: undo every turn from the newest back to it that changed files and is not yet
   * undone, newest first, as that many undos would. Reported as an undo with `turnIds`, which older clients read as one.
   * With `conversation` the agent's conversation goes back too (the caller's part), so a rewind that finds no file to
   * restore is not refused.
   */
  private async rewind(turnId: string, actorName: string, conversation = false): Promise<WorkspaceActionAppliedEvent> {
    if (this.activeTurns.size) throw new Error("Wait for the current turn to finish before rewinding.");
    const start = this.completed.indexOf(turnId);
    const record = this.turns.get(turnId);
    if (start < 0 || !record?.after) throw new Error("The host can't rewind to this turn: it keeps snapshots of the last 20 turns only.");
    if (record.undone && !conversation) throw new Error("This turn was already undone.");
    const pending = this.completed.slice(start).reverse().filter((id) => {
      const turn = this.turns.get(id);
      return turn && !turn.undone && turn.changed;
    });
    if (!pending.length && conversation) return { type: "workspace.action.applied", action: "undo-turn", actorName, turnId, turnIds: [], paths: [], skipped: [] };
    if (!pending.length) throw new Error("No file changes to rewind from this turn on.");
    if (pending.some((id) => !this.turns.get(id)?.after)) throw new Error("The host can't rewind past a turn it has no snapshot of.");
    const restored = new Set<string>();
    const skipped = new Set<string>();
    const withheld = new Set<string>();
    const done: string[] = [];
    const event = (): WorkspaceActionAppliedEvent => {
      // A file an earlier undo skipped may be restored by an older turn's undo: it counts as restored.
      for (const file of restored) skipped.delete(file);
      return { type: "workspace.action.applied", action: "undo-turn", actorName, turnId: done.at(-1) as string, turnIds: [...done], paths: [...restored], skipped: [...skipped], ...(withheld.size ? { withheld: withheld.size } : {}) };
    };
    for (const id of pending) {
      let result: Awaited<ReturnType<TurnHistory["revertTurn"]>>;
      try {
        result = await this.revertTurn(this.turns.get(id) as TurnRecord);
      } catch (error) {
        if (done.length) throw new PartialRewindError(event(), error);
        throw error;
      }
      done.push(id);
      for (const file of result.restored) restored.add(file);
      for (const file of result.skipped) skipped.add(file);
      for (const file of result.withheld) withheld.add(file);
    }
    return { ...event(), turnId };
  }

  /** `turnId` and every later completed turn the host remembers, oldest first. */
  turnsFrom(turnId: string): string[] {
    const start = this.completed.indexOf(turnId);
    return start < 0 ? [] : this.completed.slice(start);
  }

  /** Put back the files `record`'s turn changed, except those changed since and those that aren't `undoable`, and mark it undone. */
  private async revertTurn(record: TurnRecord): Promise<{ restored: string[]; skipped: string[]; withheld: string[] }> {
    const files = await changedPathsBetween(this.cwd, record.before, record.after as string);
    const changed = files.filter(undoable), withheld = files.filter((file) => !undoable(file)).map(utf8Name);
    if (!changed.length) { record.undone ||= withheld.length > 0; return { restored: [], skipped: [], withheld }; }
    // Leave alone any file someone edited after the turn ended.
    const current = await this.capture();
    const [afterEntries, currentEntries] = await Promise.all([treeEntries(this.cwd, record.after as string, changed), treeEntries(this.cwd, current, changed)]);
    const restored = changed.filter((file) => afterEntries.get(file) === currentEntries.get(file));
    const skipped = changed.filter((file) => afterEntries.get(file) !== currentEntries.get(file));
    await restoreWorkspacePaths(this.cwd, record.before, restored);
    record.undone = true;
    return { restored: restored.map(utf8Name), skipped: skipped.map(utf8Name), withheld };
  }
}

const maxMentionedFiles = 8;
const maxMentionBytes = 100 * 1024;
const maxTotalMentionBytes = 400 * 1024;
/** How far into a file a line range is looked for, so a mention of a huge log doesn't hold up the room. */
const maxMentionScanBytes = 64 * 1024 * 1024;
const mentionChunkBytes = 64 * 1024;

/** Up to `limit` bytes from the start of the file, however large it has grown since its size was read. */
async function readStart(handle: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await handle.read(buffer, length, limit - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

/** Lines `from` to `to` (or the last one) of the file, read a chunk at a time and never past them; or why they can't be attached. */
async function readLines(handle: FileHandle, from: number, to: number): Promise<{ contents: Buffer; from: number; to: number } | { refused: string }> {
  const tooLarge = { refused: `larger than ${maxMentionBytes / 1024} KB; mention a shorter line range` };
  const chunk = Buffer.alloc(mentionChunkBytes);
  const kept: Buffer[] = [];
  let line = 1, keptBytes = 0, position = 0, last: number | undefined;
  while (line <= to) {
    if (position >= maxMentionScanBytes) return { refused: `past the first ${maxMentionScanBytes / 1024 / 1024} MB of the file` };
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (!bytesRead) break;
    const bytes = chunk.subarray(0, bytesRead);
    if (bytes.includes(0)) return { refused: "not a text file" };
    for (let start = 0; start < bytes.length && line <= to;) {
      const newline = bytes.indexOf(0x0a, start), end = newline < 0 ? bytes.length : newline + 1;
      if (line >= from) {
        keptBytes += end - start;
        // The last line's own newline is not attached.
        if (keptBytes > maxMentionBytes + 1) return tooLarge;
        kept.push(Buffer.from(bytes.subarray(start, end)));
      }
      if (newline >= 0) line += 1;
      start = end;
    }
    last = bytes[bytes.length - 1];
    position += bytesRead;
  }
  if (line <= to) {
    // The file ended first. A newline at the end closes its last line rather than starting another.
    const lines = position && last === 0x0a ? line - 1 : line;
    if (lines < from) return { refused: `the file has ${lines === 1 ? "1 line" : `${lines} lines`}` };
    to = lines;
  }
  const contents = Buffer.concat(kept);
  return { contents: contents.at(-1) === 0x0a ? contents.subarray(0, -1) : contents, from, to };
}

/**
 * Attach the contents of files mentioned as `@path` so the agent sees exactly
 * what the person was looking at. `@path#L10-20` (or `#L10`) attaches only
 * those lines, as in Claude Code. A path with spaces or other characters is
 * quoted: `@"My Notes.md"#L3-5`. Mentions that are not readable text files
 * inside the workspace are left as plain text.
 */
export async function expandFileMentions(cwd: string, text: string, policy?: AgentPolicy): Promise<string> {
  return (await expandFileMentionsWithReport(cwd, text, policy)).text;
}

/** One `@` mention: a quoted path, or a bare one that can't end in a full stop (the end of a sentence). */
const mentionPattern = /(?:^|\s)@(?:"([^"\n]+)"|([\p{L}\p{N}_.\-/]*[\p{L}\p{N}_\-/]))(?:#L(\d+)(?:-L?(\d+))?)?/gu;

/**
 * `expandFileMentions`, also saying which mentions were left out and why
 * (`skipped`, such as `@big.log (larger than 100 KB…)`), so the room learns
 * the agent didn't get them. A bare word that names no file (`@grace`, a
 * person) is not reported: only one that looks like a path is.
 */
export async function expandFileMentionsWithReport(cwd: string, text: string, policy?: AgentPolicy): Promise<{ text: string; skipped: string[] }> {
  const seen = new Set<string>();
  const mentions: Array<{ file: string; label: string; pathLike: boolean; from?: number; to?: number }> = [];
  for (const match of text.matchAll(mentionPattern)) {
    const quoted = match[1];
    const file = (quoted ?? match[2]) as string;
    const from = match[3] ? Number(match[3]) : undefined;
    const to = match[4] ? Number(match[4]) : from;
    const key = `${file}#${from ?? ""}-${to ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const range = from !== undefined && to !== undefined ? { from: Math.min(from, to), to: Math.max(from, to) } : {};
    const label = `@${quoted !== undefined ? `"${file}"` : file}${from !== undefined ? `#L${range.from}${range.to !== range.from ? `-${range.to}` : ""}` : ""}`;
    mentions.push({ file, label, pathLike: quoted !== undefined || /[./]/.test(file), ...range });
  }
  if (!mentions.length) return { text, skipped: [] };
  const access = policy ?? await AgentPolicy.create({ workspace: cwd }).catch(() => undefined);
  if (!access) return { text, skipped: [] };
  const attachments: string[] = [];
  const skipped: string[] = [];
  const skip = (mention: { label: string }, reason: string) => { skipped.push(`${mention.label} (${reason})`); };
  let total = 0;
  for (const mention of mentions.slice(0, maxMentionedFiles)) {
    try {
      const file = assertRepositoryPath(mention.file);
      const resolved = await resolveRoomTarget(access, cwd, file, "mention");
      if ("refused" in resolved) { skip(mention, resolved.refused); continue; }
      // The resolved path, opened without following a link swapped in since, and without waiting for a writer:
      // a FIFO the agent made would otherwise hold the prompt, and one of the host's file-system threads, until
      // something writes to it. The check below then turns down anything but a regular file.
      const handle = await open(resolved.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let contents: Buffer;
      let lines = "";
      try {
        if (!await openedTarget(handle, resolved.target)) { skip(mention, "it changed while it was being read"); continue; }
        const info = await handle.stat();
        if (!info.isFile()) { if (mention.pathLike) skip(mention, info.isDirectory() ? "a folder, not a file" : "not a regular file"); continue; }
        if (mention.from === undefined && info.size > maxMentionBytes) { skip(mention, `larger than ${maxMentionBytes / 1024} KB; mention a line range, such as #L1-200`); continue; }
        if (mention.from === undefined || mention.to === undefined) contents = await readStart(handle, maxMentionBytes + 1);
        else {
          const read = await readLines(handle, Math.max(1, mention.from), mention.to);
          if ("refused" in read) { skip(mention, read.refused); continue; }
          contents = read.contents;
          lines = ` lines="${read.from}-${read.to}"`;
        }
      } finally {
        await handle.close();
      }
      if (contents.includes(0)) { skip(mention, "not a text file"); continue; }
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(contents);
      const bytes = Buffer.byteLength(decoded);
      if (bytes > maxMentionBytes) { skip(mention, `larger than ${maxMentionBytes / 1024} KB; mention a shorter line range`); continue; }
      if (total + bytes > maxTotalMentionBytes) { skip(mention, `attachments are limited to ${maxTotalMentionBytes / 1024} KB a prompt`); continue; }
      total += bytes;
      attachments.push(`<file path="${file}"${lines}>\n${decoded}${decoded.endsWith("\n") ? "" : "\n"}</file>`);
    } catch (error) {
      // Not a readable workspace text file; keep the mention as written.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (error instanceof TypeError) skip(mention, "not UTF-8 text");
      else if (code === "ELOOP") skip(mention, "a link, which mentions don't follow");
      else if (mention.pathLike) skip(mention, code === "ENOENT" || code === "ENOTDIR" ? "no such file in the workspace" : code ? "could not be read" : "not a path inside the workspace");
    }
  }
  for (const mention of mentions.slice(maxMentionedFiles)) skip(mention, `only the first ${maxMentionedFiles} mentioned files are attached`);
  if (!attachments.length) return { text, skipped };
  return { text: `${text}\n\nFiles mentioned with @ (current contents from the host workspace):\n${attachments.join("\n")}`, skipped };
}

/** Fill in the next turn to undo when a request from the host's own CLI or terminal names none. */
export function withLastTurn(action: unknown, lastTurnId: string | undefined): unknown {
  if (!action || typeof action !== "object" || (action as { action?: unknown }).action !== "undo-turn" || (action as { turnId?: unknown }).turnId) return action;
  if (!lastTurnId) throw new Error("There is no turn left to undo.");
  return { ...action, turnId: lastTurnId };
}
