/** A JSON object as an agent sends it: every value unknown until narrowed. */
export type JsonObject = Record<string, unknown>;

/** `value` when it is an object (not null, not an array); undefined otherwise. */
export function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
export function number(value: unknown): number | undefined { return typeof value === "number" ? value : undefined; }
