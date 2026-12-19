import type { ParticipantUsage } from "@multicode/protocol";

export interface GitAuthor { name: string; email: string }

/** A prompt that ran in the room, for the pull request description and co-author credit. */
export interface PromptRecord { name: string; text: string; author?: GitAuthor }

const maxPromptRecords = 500;
/** Turns whose owner is remembered, so late usage reports are still charged to the right person. */
const maxTurnOwners = 1_000;

/** The usage part of a room's saved state (`RoomHostSnapshot`). */
export interface RoomUsageSnapshot {
  usage: ParticipantUsage[];
  promptRecords: PromptRecord[];
  promptLimit: number | null;
}

/**
 * Who has used the room's agent, and how much: prompts and tokens per person (by name, ignoring case), the prompts
 * that ran, and the per-person prompt limit. Part of RoomHost; it says nothing to the room itself.
 */
export class RoomUsage {
  private readonly usage = new Map<string, ParticipantUsage>();
  private readonly turnOwners = new Map<string, string>();
  private lastPromptOwner: string | undefined;
  private limit: number | null;
  private readonly records: PromptRecord[] = [];

  constructor(promptLimit: number | null | undefined, restore?: RoomUsageSnapshot) {
    this.limit = normalizeLimit(restore ? restore.promptLimit : promptLimit);
    if (!restore) return;
    for (const entry of restore.usage) this.usage.set(entry.name.toLocaleLowerCase(), { ...entry });
    this.records.push(...restore.promptRecords.slice(-maxPromptRecords));
  }

  get promptLimit(): number | null { return this.limit; }

  setPromptLimit(limit: number | null): void { this.limit = normalizeLimit(limit); }

  /** Usage per person, most active first. */
  report(): { usage: ParticipantUsage[]; promptLimit: number | null } {
    return { usage: [...this.usage.values()].map((entry) => ({ ...entry })).sort((a, b) => b.prompts - a.prompts || b.tokens - a.tokens), promptLimit: this.limit };
  }

  /** Every prompt that has run here, oldest first. */
  history(): PromptRecord[] {
    return this.records.map((record) => ({ ...record, ...(record.author ? { author: { ...record.author } } : {}) }));
  }

  snapshot(): RoomUsageSnapshot {
    return { usage: [...this.usage.values()].map((entry) => ({ ...entry })), promptRecords: this.history(), promptLimit: this.limit };
  }

  /** Prompts `name` has run, which count against the prompt limit. */
  promptsRun(name: string): number {
    return this.usage.get(name.toLocaleLowerCase())?.prompts ?? 0;
  }

  /** A turn started: its usage goes to `activeOwner` (whose prompt is running), else whoever prompted last. */
  turnStarted(turnId: string, activeOwner: string | undefined): void {
    const owner = activeOwner ?? this.lastPromptOwner;
    if (!owner) return;
    this.turnOwners.set(turnId, owner);
    if (this.turnOwners.size > maxTurnOwners) this.turnOwners.delete(this.turnOwners.keys().next().value as string);
  }

  /** Charges a turn's usage to its owner; one the room never saw start goes to `activeOwner`, the last prompter, or `fallback`. */
  chargeTurn(usage: { turnId: string; tokens: number; costUsd?: number }, activeOwner: string | undefined, fallback: string): void {
    const entry = this.entryFor(this.turnOwners.get(usage.turnId) ?? activeOwner ?? this.lastPromptOwner ?? fallback);
    entry.tokens += Math.max(0, usage.tokens);
    if (usage.costUsd !== undefined) entry.costUsd = (entry.costUsd ?? 0) + Math.max(0, usage.costUsd);
  }

  /** Counts a prompt that started (or steered the active turn) against its author; `author` is their git identity for credit. */
  recordPrompt(prompt: { participantName: string; text: string }, author: GitAuthor | undefined): void {
    this.lastPromptOwner = prompt.participantName;
    this.entryFor(prompt.participantName).prompts += 1;
    this.records.push({ name: prompt.participantName, text: prompt.text, ...(author ? { author: { ...author } } : {}) });
    if (this.records.length > maxPromptRecords) this.records.shift();
  }

  private entryFor(name: string): ParticipantUsage {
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
