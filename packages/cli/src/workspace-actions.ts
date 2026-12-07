import { readFile, stat } from "node:fs/promises";
import {
  assertRepositoryPath,
  captureWorkspaceTree,
  changedPathsBetween,
  discardFileChanges,
  restoreWorkspacePaths,
  stageFile,
  treeEntries,
} from "@multicode/workspace";
import { isSensitiveWorkspacePath, workspaceActionSchema, type WorkspaceAction, type WorkspaceActionAppliedEvent } from "@multicode/protocol";
import { openTransport, sealTransport } from "./transport.js";
import { safeRoomFile } from "./room-workspace.js";

type WorkspaceLock = <T>(operation: () => Promise<T>) => Promise<T>;

interface TurnRecord {
  before: string;
  after?: string;
  undone?: boolean;
}

const maxRememberedTurns = 20;

/**
 * Remembers the workspace before and after each agent turn so a turn can be
 * undone, and applies room members' per-file revert and accept requests.
 */
export class TurnHistory {
  private pendingBefore: string | undefined;
  private readonly turns = new Map<string, TurnRecord>();
  private readonly activeTurns = new Set<string>();
  private lastCompletedTurnId: string | undefined;

  constructor(private readonly cwd: string, private readonly lock: WorkspaceLock = (operation) => operation()) {}

  /** Call right before a prompt is handed to the agent. */
  async beforePrompt(): Promise<void> {
    this.pendingBefore = await captureWorkspaceTree(this.cwd).catch(() => undefined);
  }

  /** The turn an undo would revert, if any. */
  get lastTurnId(): string | undefined { return this.lastCompletedTurnId; }

  turnStarted(turnId: string): void {
    this.activeTurns.add(turnId);
    if (this.turns.has(turnId) || !this.pendingBefore) return;
    this.turns.set(turnId, { before: this.pendingBefore });
    this.pendingBefore = undefined;
    while (this.turns.size > maxRememberedTurns) this.turns.delete(this.turns.keys().next().value as string);
  }

  async turnCompleted(turnId: string): Promise<void> {
    this.activeTurns.delete(turnId);
    const record = this.turns.get(turnId);
    if (!record) return;
    const after = await captureWorkspaceTree(this.cwd).catch(() => undefined);
    if (after) record.after = after;
    this.lastCompletedTurnId = turnId;
  }

  async apply(action: WorkspaceAction, actorName: string): Promise<WorkspaceActionAppliedEvent> {
    return this.lock(async () => {
      if (action.action === "undo-turn") return this.undo(action.turnId, actorName);
      const file = assertRepositoryPath(action.path);
      safeRoomFile(this.cwd, file);
      if (isSensitiveWorkspacePath(file)) throw new Error(`${file} is a sensitive file; change it on the host directly.`);
      if (action.action === "revert-file") await discardFileChanges(this.cwd, file);
      else await stageFile(this.cwd, file);
      return { type: "workspace.action.applied", action: action.action, actorName, paths: [file], skipped: [] };
    });
  }

  private async undo(turnId: string, actorName: string): Promise<WorkspaceActionAppliedEvent> {
    if (this.activeTurns.size) throw new Error("Wait for the current turn to finish before undoing.");
    const record = this.turns.get(turnId);
    if (!record?.after) throw new Error("This turn can't be undone: the host has no snapshot of it.");
    if (turnId !== this.lastCompletedTurnId) throw new Error("Only the most recent turn can be undone.");
    if (record.undone) throw new Error("This turn was already undone.");
    const changed = await changedPathsBetween(this.cwd, record.before, record.after);
    if (!changed.length) throw new Error("This turn didn't change any files.");
    // Leave alone any file someone edited after the turn ended.
    const current = await captureWorkspaceTree(this.cwd);
    const [afterEntries, currentEntries] = await Promise.all([treeEntries(this.cwd, record.after, changed), treeEntries(this.cwd, current, changed)]);
    const restorable = changed.filter((file) => afterEntries.get(file) === currentEntries.get(file));
    const skipped = changed.filter((file) => afterEntries.get(file) !== currentEntries.get(file));
    await restoreWorkspacePaths(this.cwd, record.before, restorable);
    record.undone = true;
    return { type: "workspace.action.applied", action: "undo-turn", actorName, turnId, paths: restorable, skipped };
  }
}

/** Open a participant's sealed workspace action. */
export function openWorkspaceAction(key: Buffer, actionId: string, payload: string): WorkspaceAction {
  const decoded = JSON.parse(new TextDecoder().decode(openTransport(key, payload, `workspace-action:${actionId}`))) as unknown;
  return workspaceActionSchema.parse(decoded);
}

export function sealWorkspaceAction(key: Buffer, actionId: string, action: WorkspaceAction): string {
  return sealTransport(key, new TextEncoder().encode(JSON.stringify(action)), `workspace-action:${actionId}`);
}

const maxMentionedFiles = 8;
const maxMentionBytes = 100 * 1024;
const maxTotalMentionBytes = 400 * 1024;

/**
 * Attach the contents of files mentioned as `@path` so the agent sees exactly
 * what the person was looking at. Mentions that are not readable text files
 * inside the workspace are left as plain text.
 */
export async function expandFileMentions(cwd: string, text: string): Promise<string> {
  const mentions = [...new Set([...text.matchAll(/(?:^|\s)@([\w.\-/]+[\w\-/])/g)].map((match) => match[1] as string))].slice(0, maxMentionedFiles);
  const attachments: string[] = [];
  let total = 0;
  for (const mention of mentions) {
    try {
      const file = assertRepositoryPath(mention);
      if (isSensitiveWorkspacePath(file)) continue;
      const { target } = safeRoomFile(cwd, file);
      const info = await stat(target);
      if (!info.isFile() || info.size > maxMentionBytes || total + info.size > maxTotalMentionBytes) continue;
      const contents = await readFile(target);
      if (contents.includes(0)) continue;
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(contents);
      total += info.size;
      attachments.push(`<file path="${file}">\n${decoded}${decoded.endsWith("\n") ? "" : "\n"}</file>`);
    } catch {
      // Not a readable workspace text file; keep the mention as written.
    }
  }
  if (!attachments.length) return text;
  return `${text}\n\nFiles mentioned with @ (current contents from the host workspace):\n${attachments.join("\n")}`;
}

/** Fill in the most recent turn when an undo request from the host's own CLI or terminal names none. */
export function withLastTurn(action: unknown, lastTurnId: string | undefined): unknown {
  if (!action || typeof action !== "object" || (action as { action?: unknown }).action !== "undo-turn" || (action as { turnId?: unknown }).turnId) return action;
  if (!lastTurnId) throw new Error("There is no completed turn to undo yet.");
  return { ...action, turnId: lastTurnId };
}
