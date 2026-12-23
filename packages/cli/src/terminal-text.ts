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

/** Every control character but newline and tab; a carriage return only when no newline follows it. */
const terminalControls = /\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * An approval request made safe to print by spelling its control characters out (`<U+001B>`) instead of dropping them: a
 * terminal's escape sequence can enclose a command the shell still runs, and dropping the sequence would hide it from the
 * person allowing it. `hiddenCharacters` tells approvalView there were some.
 */
function revealTerminalValue(value: unknown, found: () => void): unknown {
  if (typeof value === "string") {
    return value.replace(terminalControls, (character) => {
      found();
      return `<U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`;
    }).replace(/\r\n/g, "\n");
  }
  if (Array.isArray(value)) return value.map((item) => revealTerminalValue(item, found));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, revealTerminalValue(item, found)]));
  return value;
}

/**
 * Sanitize every string inside a parsed JSON value (object keys are left as they are). An approval request keeps its
 * control characters, spelled out; everything else loses them.
 */
export function sanitizeTerminalValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeTerminalText(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeTerminalValue(item)) as T;
  if (value && typeof value === "object") {
    if ((value as { type?: unknown }).type === "approval.requested") {
      let hidden = false;
      const revealed = revealTerminalValue(value, () => { hidden = true; }) as object;
      return (hidden ? { ...revealed, hiddenCharacters: true } : revealed) as T;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeTerminalValue(item)])) as T;
  }
  return value;
}
