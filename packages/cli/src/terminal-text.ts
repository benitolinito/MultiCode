import { stripVTControlCharacters } from "node:util";

/**
 * Make untrusted text safe to print: drops escape sequences and every C0/C1
 * control character except newline and tab, and turns carriage returns into
 * newlines so text cannot overwrite what is already on the line.
 */
export function sanitizeTerminalText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** Sanitize every string inside a parsed JSON value (object keys are left as they are). */
export function sanitizeTerminalValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeTerminalText(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeTerminalValue(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeTerminalValue(item)])) as T;
  }
  return value;
}
