import { z } from "zod";
import type { ParticipantUsage } from "./index.js";

/** What a host's `usage` and `limit` commands reply, and what `room.usage` carries. */
export interface UsageReport {
  usage: ParticipantUsage[];
  promptLimit: number | null;
}

export const usageReportSchema = z.object({
  usage: z.array(z.object({ name: z.string(), prompts: z.number(), tokens: z.number(), costUsd: z.number().exactOptional() })),
  promptLimit: z.number().nullable(),
});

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

/** "4 prompts · 120k tokens · ≈$0.31" */
export function describeUsage(entry: Pick<ParticipantUsage, "prompts" | "tokens" | "costUsd">, promptLimit?: number | null): string {
  const prompts = promptLimit ? `${entry.prompts}/${promptLimit} prompts` : promptCount(entry.prompts);
  return [prompts, entry.tokens ? `${formatTokens(entry.tokens)} tokens` : undefined, entry.costUsd !== undefined ? formatCost(entry.costUsd) : undefined].filter(Boolean).join(" · ");
}

export function usageTotals(usage: ParticipantUsage[]): { prompts: number; tokens: number; costUsd?: number } {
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

/** Reads a prompt limit: a positive whole number, or off/none/0 for no limit. */
export function parsePromptLimit(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  if (!text || ["off", "none", "no", "0", "unlimited"].includes(text)) return null;
  const limit = Number(text);
  if (!Number.isInteger(limit) || limit < 0 || limit > 100_000) throw new Error(`Prompt limit must be a whole number or "off", not ${String(value)}`);
  return limit || null;
}
