import type { ParticipantUsage } from "./index.js";
import { participantLabel, type People } from "./names.js";

/** What a host's `usage` and `limit` commands reply, and what `room.usage` carries. */
export interface UsageReport {
  usage: ParticipantUsage[];
  promptLimit: number | null;
  /** The room's spending cap in US dollars; the queue pauses once the agent's cost estimate reaches it. Hosts before it omit it. */
  spendLimitUsd?: number | null;
}

/** "1 prompt", "3 prompts" */
export function promptCount(count: number): string {
  return `${count} ${count === 1 ? "prompt" : "prompts"}`;
}

/** "950", "1.5k", "120k", "12.5M". A value that rounds up to the next unit takes it: 999,999 is "1M", not "1000k". */
export function formatTokens(tokens: number): string {
  const whole = Math.round(tokens);
  if (whole < 1_000) return String(whole);
  const thousands = Number((tokens / 1_000).toFixed(tokens < 10_000 ? 1 : 0));
  if (thousands < 1_000) return `${thousands}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Cost is an estimate (and API-equivalent on a plan), hence the ≈. */
export function formatCost(costUsd: number): string {
  return costUsd > 0 && costUsd < 0.01 ? "<$0.01" : `≈$${costUsd.toFixed(2)}`;
}

/** "4 prompts · 120k tokens · ≈$0.31". A name several people used shows no limit, which counts each on their own. */
export function describeUsage(entry: Pick<ParticipantUsage, "prompts" | "tokens" | "costUsd" | "participants">, promptLimit?: number | null): string {
  const prompts = promptLimit && (entry.participants?.length ?? 0) <= 1 ? `${entry.prompts}/${promptLimit} prompts` : promptCount(entry.prompts);
  return [prompts, entry.tokens ? `${formatTokens(entry.tokens)} tokens` : undefined, entry.costUsd !== undefined ? formatCost(entry.costUsd) : undefined].filter(Boolean).join(" · ");
}

/**
 * `usage` with one entry per person instead of per name, each named as `participantLabel` does, among the people here and
 * everyone else who used the agent: anyone can take anyone's name. The host and the window they host from are one person,
 * and what was used before the room kept ids stays by name, marked as earlier.
 */
export function usageByPerson(usage: readonly ParticipantUsage[], { participants = [], selfId }: Partial<People> = {}): ParticipantUsage[] {
  const hosts = new Set(["host", ...participants.filter((person) => person.host || person.hostWindow).map((person) => person.id)]);
  const rows = usage.flatMap((entry): Array<{ id?: string; entry: ParticipantUsage }> => {
    const people = entry.participants ?? [];
    if (!people.length) return [{ entry }];
    const byHost = people.filter((person) => hosts.has(person.id));
    const own = [...(byHost.length ? [byHost] : []), ...people.filter((person) => !hosts.has(person.id)).map((person) => [person])]
      .map((used) => ({ id: used[0]!.id, entry: { name: entry.name, ...usageTotals(used), participants: used } }));
    const known = usageTotals(people), cost = (entry.costUsd ?? 0) - (known.costUsd ?? 0);
    const rest = { ...entry, name: `${entry.name} (earlier)`, prompts: entry.prompts - known.prompts, tokens: entry.tokens - known.tokens };
    if (rest.prompts <= 0 && rest.tokens <= 0) return own;
    if (cost > 0) rest.costUsd = cost; else delete rest.costUsd;
    return [...own, { entry: rest }];
  });
  const everyone = [...participants];
  for (const { id, entry } of rows) if (id !== undefined && !everyone.some((person) => person.id === id)) everyone.push({ id, name: entry.name, host: id === "host" });
  return rows.map(({ id, entry }) => id === undefined ? entry : { ...entry, name: participantLabel({ participants: everyone, selfId }, { id, name: entry.name }) });
}

export function usageTotals(usage: ReadonlyArray<Omit<ParticipantUsage, "name"> & { name?: string }>): { prompts: number; tokens: number; costUsd?: number } {
  let prompts = 0;
  let tokens = 0;
  let cost: number | undefined;
  for (const entry of usage) {
    prompts += entry.prompts;
    tokens += entry.tokens;
    if (entry.costUsd !== undefined) cost = (cost ?? 0) + entry.costUsd;
  }
  return { prompts, tokens, ...(cost !== undefined ? { costUsd: cost } : {}) };
}

/** "$5.00" */
export function formatSpendLimit(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** What the room has spent against its cap: "≈$1.20 of $5.00". */
export function describeSpend(spentUsd: number, limitUsd: number): string {
  return `${formatCost(spentUsd)} of ${formatSpendLimit(limitUsd)}`;
}

/** Reads a spending cap in US dollars: 5, "$5", "2.50", or off/none/0 for no cap. */
export function parseSpendLimit(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const typed = String(value).trim().toLowerCase();
  if (!typed) return null;
  const text = typed.replace(/^\$\s*/, "");
  if (["off", "none", "no", "0", "unlimited"].includes(text)) return null;
  const usd = Number(text);
  if (!/^\d+(\.\d{1,2})?$/.test(text) || usd > 100_000) throw new Error(`Spending cap must be an amount in dollars, such as 5 or 2.50, or "off", not ${String(value)}`);
  return usd || null;
}

/** Reads a prompt limit: a positive whole number, or off/none/0 for no limit. */
export function parsePromptLimit(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  if (!text || ["off", "none", "no", "0", "unlimited"].includes(text)) return null;
  const limit = Number(text);
  if (!Number.isInteger(limit) || limit < 0 || limit > 100_000) throw new Error(`Prompt limit must be a whole number or "off", not ${String(value)}`);
  return limit || null;
}
