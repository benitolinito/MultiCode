import type { ParticipantUsage, QueuedPrompt } from "@multicode/protocol";

export interface GitAuthor { name: string; email: string }

/** A prompt that ran in the room, for the pull request description and co-author credit. */
export interface PromptRecord { name: string; text: string; author?: GitAuthor }

/** What the ledger keeps across a host restart; part of `RoomHostSnapshot`. */
export interface UsageSnapshot { usage: ParticipantUsage[]; promptRecords: PromptRecord[]; promptLimit: number | null }

const maxPromptRecords = 500;
/** Turns whose owner is remembered, for usage that arrives after the next turn started. */
const maxTurnOwners = 1_000;

/**
 * Who has spent what in the room: prompts and tokens per person (by name, as
 * people see it, case-insensitively), the room's prompt limit, and the record
 * of every prompt that ran. Everyone's prompts run on the host's account.
 */
export class UsageLedger {
  private readonly usage = new Map<string, ParticipantUsage>();
  private readonly turnOwners = new Map<string, string>();
  private readonly records: PromptRecord[] = [];
  private lastPromptOwner: string | undefined;
  private promptLimit: number | null;

  /** `restore` replaces `promptLimit` with the saved room's. */
  constructor(options: { promptLimit?: number | null | undefined; restore?: UsageSnapshot | undefined } = {}) {
    const { restore } = options;
    this.promptLimit = normalizeLimit(restore ? restore.promptLimit : options.promptLimit);
    if (!restore) return;
    for (const entry of restore.usage) this.usage.set(entry.name.toLocaleLowerCase(), { ...entry });
    this.records.push(...restore.promptRecords.slice(-maxPromptRecords));
  }

  get limit(): number | null {
    return this.promptLimit;
  }

  setLimit(limit: number | null): void {
    this.promptLimit = normalizeLimit(limit);
  }

  /** Usage per person, most active first. */
  report(): { usage: ParticipantUsage[]; promptLimit: number | null } {
    return { usage: [...this.usage.values()].map((entry) => ({ ...entry })).sort((a, b) => b.prompts - a.prompts || b.tokens - a.tokens), promptLimit: this.promptLimit };
  }

  /** Every prompt that has run here, oldest first. */
  history(): PromptRecord[] {
    return this.records.map((record) => ({ ...record, ...(record.author ? { author: { ...record.author } } : {}) }));
  }

  snapshot(): UsageSnapshot {
    return { usage: [...this.usage.values()].map((entry) => ({ ...entry })), promptRecords: this.history(), promptLimit: this.promptLimit };
  }

  /**
   * Why `name` may not queue another prompt under the room's limit, or
   * undefined when they may. `waiting` counts their prompts not yet in usage
   * (queued, or starting); it is only asked when there is a limit.
   */
  limitRefusal(name: string, waiting: () => number): string | undefined {
    const limit = this.promptLimit;
    if (limit === null) return undefined;
    const used = (this.usage.get(name.toLocaleLowerCase())?.prompts ?? 0) + waiting();
    return used >= limit ? `You've reached this room's limit of ${limit === 1 ? "1 prompt" : `${limit} prompts`} per participant. Ask the host to raise it.` : undefined;
  }

  /** Counts a prompt that started (or steered the active turn) against its author; `author` is the git identity to credit. */
  record(prompt: QueuedPrompt, author?: GitAuthor): void {
    this.lastPromptOwner = prompt.participantName;
    this.entry(prompt.participantName).prompts += 1;
    this.records.push({ name: prompt.participantName, text: prompt.text, ...(author ? { author: { ...author } } : {}) });
    if (this.records.length > maxPromptRecords) this.records.shift();
  }

  /** A turn started: its usage goes to `owner` (the active prompt's author), or else to whoever last prompted. */
  turnStarted(turnId: string, owner: string | undefined): void {
    const name = owner ?? this.lastPromptOwner;
    if (name) this.turnOwners.set(turnId, name);
    if (this.turnOwners.size > maxTurnOwners) this.turnOwners.delete(this.turnOwners.keys().next().value as string);
  }

  /**
   * A turn's tokens and cost, charged to whoever owned the turn; for a turn
   * not seen starting, to `fallback` (the active prompt's author), the last
   * to prompt, or else `hostName`.
   */
  turnUsage(usage: { turnId: string; tokens: number; costUsd?: number }, fallback: string | undefined, hostName: string): void {
    const entry = this.entry(this.turnOwners.get(usage.turnId) ?? fallback ?? this.lastPromptOwner ?? hostName);
    entry.tokens += Math.max(0, usage.tokens);
    if (usage.costUsd !== undefined) entry.costUsd = (entry.costUsd ?? 0) + Math.max(0, usage.costUsd);
  }

  private entry(name: string): ParticipantUsage {
    const key = name.toLocaleLowerCase();
    let entry = this.usage.get(key);
    if (!entry) { entry = { name, prompts: 0, tokens: 0 }; this.usage.set(key, entry); }
    return entry;
  }
}

function normalizeLimit(limit: number | null | undefined): number | null {
  if (limit === null || limit === undefined || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.floor(limit);
}
