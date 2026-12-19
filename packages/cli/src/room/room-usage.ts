import type { ParticipantUsage, UsageReport } from "@multicode/protocol";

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
  /** Absent from rooms saved before spending caps. */
  spendLimitUsd?: number | null;
}

/**
 * Who has used the room's agent, and how much: prompts and tokens per person (by name, ignoring case), the prompts
 * that ran, the per-person prompt limit and the room's spending cap. Part of RoomHost; it says nothing to the room itself.
 */
export class RoomUsage {
  private readonly usage = new Map<string, ParticipantUsage>();
  private readonly turnOwners = new Map<string, string>();
  private lastPromptOwner: string | undefined;
  private limit: number | null;
  private spendLimit: number | null;
  private readonly records: PromptRecord[] = [];

  constructor(promptLimit: number | null | undefined, restore?: RoomUsageSnapshot, spendLimitUsd?: number | null) {
    this.limit = normalizeLimit(restore ? restore.promptLimit : promptLimit);
    this.spendLimit = normalizeSpendLimit(restore?.spendLimitUsd !== undefined ? restore.spendLimitUsd : spendLimitUsd);
    if (!restore) return;
    for (const entry of restore.usage) this.usage.set(entry.name.toLocaleLowerCase(), { ...entry });
    this.records.push(...restore.promptRecords.slice(-maxPromptRecords));
  }

  get promptLimit(): number | null { return this.limit; }

  setPromptLimit(limit: number | null): void { this.limit = normalizeLimit(limit); }

  get spendLimitUsd(): number | null { return this.spendLimit; }

  setSpendLimit(limitUsd: number | null): void { this.spendLimit = normalizeSpendLimit(limitUsd); }

  /** What the agent estimates the room has cost so far, everyone's turns together. */
  spentUsd(): number {
    let total = 0;
    for (const entry of this.usage.values()) total += entry.costUsd ?? 0;
    return total;
  }

  /** Whether the room has spent its cap; never without one. */
  overSpendLimit(): boolean {
    return this.spendLimit !== null && this.spentUsd() >= this.spendLimit;
  }

  /** Usage per person, most active first. `spendLimitUsd` only when there is a cap, so rooms without one send what they always did. */
  report(): UsageReport {
    return {
      usage: [...this.usage.values()].map((entry) => ({ ...entry })).sort((a, b) => b.prompts - a.prompts || b.tokens - a.tokens),
      promptLimit: this.limit,
      ...(this.spendLimit !== null ? { spendLimitUsd: this.spendLimit } : {}),
    };
  }

  /** Every prompt that has run here, oldest first. */
  history(): PromptRecord[] {
    return this.records.map((record) => ({ ...record, ...(record.author ? { author: { ...record.author } } : {}) }));
  }

  snapshot(): RoomUsageSnapshot {
    return { usage: [...this.usage.values()].map((entry) => ({ ...entry })), promptRecords: this.history(), promptLimit: this.limit, spendLimitUsd: this.spendLimit };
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

/** A cap of at least a cent, in whole cents; anything else is no cap. */
function normalizeSpendLimit(limitUsd: number | null | undefined): number | null {
  if (limitUsd === null || limitUsd === undefined || !Number.isFinite(limitUsd) || limitUsd < 0.01) return null;
  return Math.round(limitUsd * 100) / 100;
}

function normalizeLimit(limit: number | null | undefined): number | null {
  if (limit === null || limit === undefined || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.floor(limit);
}
