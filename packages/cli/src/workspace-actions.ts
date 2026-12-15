import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { AgentPolicy, resolveRealTarget } from "@multicode/agent-adapters";
import {
  assertRepositoryPath,
  captureWorkspaceTree,
  changedPathsBetween,
  discardFileChanges,
  restoreWorkspacePaths,
  stageFile,
  treeEntries,
} from "@multicode/workspace";
import { mayLeaveHost, type EgressConsent, type EgressPoint, type WorkspaceAction, type WorkspaceActionAppliedEvent } from "@multicode/protocol";
import { err } from "./output.js";
import { safeRoomFile } from "./room-workspace.js";

const noConsent: EgressConsent = { sharedSensitive: new Set() };

/**
 * Resolve a workspace-relative path for a room member's request through the
 * agent policy, so a symlink cannot lead the host outside the workspace or into
 * MultiCode's own data. Returns the real path, or why the path is refused.
 */
async function resolveRoomTarget(policy: AgentPolicy, cwd: string, file: string, point: EgressPoint): Promise<{ target: string } | { refused: string }> {
  const { target: requested } = safeRoomFile(cwd, file);
  const verdict = await policy.evaluate({ operation: "read", path: file });
  if (verdict.decision === "deny") return { refused: verdict.message ?? "path escapes the room workspace" };
  const target = await resolveRealTarget(requested);
  const real = path.relative(policy.workspace, target).split(path.sep).join("/");
  // Both the name used and the file it leads to must be allowed out: a link named notes.txt may point at .env.
  if (verdict.decision === "ask" || !mayLeaveHost(point, file, noConsent) || !mayLeaveHost(point, real, noConsent)) return { refused: "it is a sensitive file or git data" };
  return { target };
}

type WorkspaceLock = <T>(operation: () => Promise<T>) => Promise<T>;

export interface TurnRecord {
  before: string;
  after?: string;
  /** Whether the turn changed any files; only those can be undone. */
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
      record.changed = (await changedPathsBetween(this.cwd, record.before, after).catch(() => [])).length > 0;
    }
    if (!this.completed.includes(turnId)) this.completed.push(turnId);
    while (this.completed.length > maxRememberedTurns) this.completed.shift();
  }

  async apply(action: WorkspaceAction, actorName: string): Promise<WorkspaceActionAppliedEvent> {
    return this.lock(async () => {
      if (action.action === "undo-turn") return this.undo(action.turnId, actorName);
      const file = assertRepositoryPath(action.path);
      this.policy ??= AgentPolicy.create({ workspace: this.cwd });
      const resolved = await resolveRoomTarget(await this.policy, this.cwd, file, "workspace-action");
      if ("refused" in resolved) throw new Error(`Not changing ${file}: ${resolved.refused}. Change it on the host directly.`);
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
    const changed = await changedPathsBetween(this.cwd, record.before, record.after);
    if (!changed.length) throw new Error("This turn didn't change any files.");
    // Leave alone any file someone edited after the turn ended.
    const current = await this.capture();
    const [afterEntries, currentEntries] = await Promise.all([treeEntries(this.cwd, record.after, changed), treeEntries(this.cwd, current, changed)]);
    const restorable = changed.filter((file) => afterEntries.get(file) === currentEntries.get(file));
    const skipped = changed.filter((file) => afterEntries.get(file) !== currentEntries.get(file));
    await restoreWorkspacePaths(this.cwd, record.before, restorable);
    record.undone = true;
    return { type: "workspace.action.applied", action: "undo-turn", actorName, turnId, paths: restorable, skipped };
  }
}

const maxMentionedFiles = 8;
const maxMentionBytes = 100 * 1024;
const maxTotalMentionBytes = 400 * 1024;

/**
 * Attach the contents of files mentioned as `@path` so the agent sees exactly
 * what the person was looking at. `@path#L10-20` (or `#L10`) attaches only
 * those lines, as in Claude Code. Mentions that are not readable text files
 * inside the workspace are left as plain text.
 */
export async function expandFileMentions(cwd: string, text: string, policy?: AgentPolicy): Promise<string> {
  const pattern = /(?:^|\s)@([\w.\-/]+[\w\-/])(?:#L(\d+)(?:-L?(\d+))?)?/g;
  const seen = new Set<string>();
  const mentions: Array<{ file: string; from?: number; to?: number }> = [];
  for (const match of text.matchAll(pattern)) {
    const from = match[2] ? Number(match[2]) : undefined;
    const to = match[3] ? Number(match[3]) : from;
    const key = `${match[1]}#${from ?? ""}-${to ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push({ file: match[1] as string, ...(from !== undefined && to !== undefined ? { from: Math.min(from, to), to: Math.max(from, to) } : {}) });
  }
  if (!mentions.length) return text;
  const access = policy ?? await AgentPolicy.create({ workspace: cwd }).catch(() => undefined);
  if (!access) return text;
  const attachments: string[] = [];
  let total = 0;
  for (const mention of mentions.slice(0, maxMentionedFiles)) {
    try {
      const file = assertRepositoryPath(mention.file);
      const resolved = await resolveRoomTarget(access, cwd, file, "mention");
      if ("refused" in resolved) {
        console.error(err.info("@", `Not attaching @${file}: ${resolved.refused}.`));
        continue;
      }
      // The resolved path, opened without following a link swapped in since, and without waiting for a writer:
      // a FIFO the agent made would otherwise hold the prompt, and one of the host's file-system threads, until
      // something writes to it. The check below then turns down anything but a regular file.
      const handle = await open(resolved.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let contents: Buffer;
      try {
        const info = await handle.stat();
        if (!info.isFile() || (mention.from === undefined && info.size > maxMentionBytes)) continue;
        contents = await handle.readFile();
      } finally {
        await handle.close();
      }
      if (contents.includes(0)) continue;
      let decoded = new TextDecoder("utf-8", { fatal: true }).decode(contents);
      let lines = "";
      if (mention.from !== undefined && mention.to !== undefined) {
        const all = (decoded.endsWith("\n") ? decoded.slice(0, -1) : decoded).split("\n");
        const from = Math.max(1, mention.from);
        const to = Math.min(all.length, mention.to);
        if (from > to) continue;
        decoded = all.slice(from - 1, to).join("\n");
        lines = ` lines="${from}-${to}"`;
      }
      const bytes = Buffer.byteLength(decoded);
      if (bytes > maxMentionBytes || total + bytes > maxTotalMentionBytes) continue;
      total += bytes;
      attachments.push(`<file path="${file}"${lines}>\n${decoded}${decoded.endsWith("\n") ? "" : "\n"}</file>`);
    } catch {
      // Not a readable workspace text file; keep the mention as written.
    }
  }
  if (!attachments.length) return text;
  return `${text}\n\nFiles mentioned with @ (current contents from the host workspace):\n${attachments.join("\n")}`;
}

/** Fill in the next turn to undo when a request from the host's own CLI or terminal names none. */
export function withLastTurn(action: unknown, lastTurnId: string | undefined): unknown {
  if (!action || typeof action !== "object" || (action as { action?: unknown }).action !== "undo-turn" || (action as { turnId?: unknown }).turnId) return action;
  if (!lastTurnId) throw new Error("There is no turn left to undo.");
  return { ...action, turnId: lastTurnId };
}
