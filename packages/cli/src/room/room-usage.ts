import type { ParticipantUsage, UsageReport } from "@multicode/protocol";

export interface GitAuthor { name: string; email: string }

/** A prompt that ran in the room, for the pull request description and co-author credit. `editors`: others who changed it while it waited. */
// `byHost`: the host's own words and nobody else's, which a pull request leaves as they are.
export interface PromptRecord { name: string; text: string; byHost?: boolean; author?: GitAuthor; editors?: Array<{ name: string; author?: GitAuthor }> }

/** Someone in the room: who they are, and the name they chose. */
export interface Person { id: string; name: string }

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

/** One person's use. `id` is missing for what a room saved before it counted by person: only the name is known. */
interface PersonUsage { id?: string; name: string; prompts: number; tokens: number; costUsd?: number }

/** The key of use known by name only; a participant ID never holds a NUL. */
const nameKey = (name: string) => `\0${name.toLocaleLowerCase()}`;

/**
 * Who has used the room's agent, and how much: prompts and tokens per person (by participant ID, since names are only
 * labels), the prompts that ran, the per-person prompt limit and the room's spending cap. Part of RoomHost; it says
 * nothing to the room itself.
 */
export class RoomUsage {
  private readonly people = new Map<string, PersonUsage>();
  private readonly turnOwners = new Map<string, Person>();
  private lastPromptOwner: Person | undefined;
  private limit: number | null;
  private spendLimit: number | null;
  private readonly records: PromptRecord[] = [];

  constructor(promptLimit: number | null | undefined, restore?: RoomUsageSnapshot, spendLimitUsd?: number | null) {
    this.limit = normalizeLimit(restore ? restore.promptLimit : promptLimit);
    this.spendLimit = normalizeSpendLimit(restore?.spendLimitUsd !== undefined ? restore.spendLimitUsd : spendLimitUsd);
    if (!restore) return;
    for (const entry of restore.usage) this.restoreEntry(entry);
    this.records.push(...restore.promptRecords.slice(-maxPromptRecords));
  }

  get promptLimit(): number | null { return this.limit; }

  setPromptLimit(limit: number | null): void { this.limit = normalizeLimit(limit); }

  get spendLimitUsd(): number | null { return this.spendLimit; }

  setSpendLimit(limitUsd: number | null): void { this.spendLimit = normalizeSpendLimit(limitUsd); }

  /** What the agent estimates the room has cost so far, everyone's turns together. */
  spentUsd(): number {
    let total = 0;
    for (const entry of this.people.values()) total += entry.costUsd ?? 0;
    return total;
  }

  /** Whether the room has spent its cap; never without one. */
  overSpendLimit(): boolean {
    return this.spendLimit !== null && this.spentUsd() >= this.spendLimit;
  }

  /**
   * Usage per name (ignoring case), most active first, with the people behind each name. `spendLimitUsd` only when
   * there is a cap, so rooms without one send what they always did.
   */
  report(): UsageReport {
    const names = new Map<string, ParticipantUsage>();
    for (const { id, name, prompts, tokens, costUsd } of this.people.values()) {
      const key = nameKey(name), entry = names.get(key) ?? { name, prompts: 0, tokens: 0, participants: [] };
      names.set(key, entry);
      entry.prompts += prompts;
      entry.tokens += tokens;
      if (costUsd !== undefined) entry.costUsd = (entry.costUsd ?? 0) + costUsd;
      if (id !== undefined) entry.participants?.push({ id, prompts, tokens, ...(costUsd !== undefined ? { costUsd } : {}) });
    }
    return {
      usage: [...names.values()].sort((a, b) => b.prompts - a.prompts || b.tokens - a.tokens),
      promptLimit: this.limit,
      ...(this.spendLimit !== null ? { spendLimitUsd: this.spendLimit } : {}),
    };
  }

  /** Every prompt that has run here, oldest first. */
  history(): PromptRecord[] {
    return structuredClone(this.records);
  }

  snapshot(): RoomUsageSnapshot {
    return { usage: this.report().usage, promptRecords: this.history(), promptLimit: this.limit, spendLimitUsd: this.spendLimit };
  }

  /** Prompts a person has run, which count against the prompt limit. */
  promptsRun(id: string): number {
    return this.people.get(id)?.prompts ?? 0;
  }

  /**
   * Someone the room recognises is here under `name`: use that was saved by name only becomes theirs. Never call it
   * for a newcomer, who may have picked the name.
   */
  recognised({ id, name }: Person): void {
    const saved = this.people.get(nameKey(name));
    if (!saved || this.people.has(id)) return;
    this.people.delete(nameKey(name));
    this.people.set(id, { ...saved, id });
  }

  /** People who have run prompts, for telling the host who a newcomer may be. */
  prompters(): Array<Partial<Pick<Person, "id">> & { name: string; prompts: number }> {
    return [...this.people.values()].filter((entry) => entry.prompts > 0).map(({ id, name, prompts }) => ({ ...(id !== undefined ? { id } : {}), name, prompts }));
  }

  /** A turn started: its usage goes to `activeOwner` (whose prompt is running), else whoever prompted last. */
  turnStarted(turnId: string, activeOwner: Person | undefined): void {
    const owner = activeOwner ?? this.lastPromptOwner;
    if (!owner) return;
    this.turnOwners.set(turnId, owner);
    if (this.turnOwners.size > maxTurnOwners) this.turnOwners.delete(this.turnOwners.keys().next().value as string);
  }

  /** Charges a turn's usage to its owner; one the room never saw start goes to `activeOwner`, the last prompter, or `fallback`. */
  chargeTurn(usage: { turnId: string; tokens: number; costUsd?: number }, activeOwner: Person | undefined, fallback: Person): void {
    const entry = this.entryFor(this.turnOwners.get(usage.turnId) ?? activeOwner ?? this.lastPromptOwner ?? fallback);
    entry.tokens += Math.max(0, usage.tokens);
    if (usage.costUsd !== undefined) entry.costUsd = (entry.costUsd ?? 0) + Math.max(0, usage.costUsd);
  }

  /** Counts a prompt that started (or steered the active turn) against `owner`; `record` is what a pull request says of it. */
  recordPrompt(owner: Person, record: PromptRecord): void {
    this.lastPromptOwner = owner;
    const entry = this.entryFor(owner);
    entry.prompts += 1;
    // They may have come back under another name.
    entry.name = owner.name;
    this.records.push(structuredClone(record));
    if (this.records.length > maxPromptRecords) this.records.shift();
  }

  private entryFor({ id, name }: Person): PersonUsage {
    let entry = this.people.get(id);
    if (!entry) { entry = { id, name, prompts: 0, tokens: 0 }; this.people.set(id, entry); }
    return entry;
  }

  /** A saved name's use: each person's, and what is left over (all of it, from an older host) under the name. */
  private restoreEntry(entry: ParticipantUsage): void {
    const rest: PersonUsage = { name: entry.name, prompts: entry.prompts, tokens: entry.tokens, ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}) };
    for (const person of entry.participants ?? []) {
      this.people.set(person.id, { name: entry.name, ...person });
      rest.prompts -= person.prompts;
      rest.tokens -= person.tokens;
      if (rest.costUsd !== undefined) rest.costUsd = Math.max(0, rest.costUsd - (person.costUsd ?? 0));
    }
    // Sums of cents drift: a leftover smaller than any cost is none.
    if (rest.prompts > 0 || rest.tokens > 0 || (rest.costUsd ?? 0) > 1e-6) this.people.set(nameKey(entry.name), { ...rest, prompts: Math.max(0, rest.prompts), tokens: Math.max(0, rest.tokens) });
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
