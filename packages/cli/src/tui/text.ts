import chalk from "chalk";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
import wrapAnsi from "wrap-ansi";
import { extractInvite, type RoomAlert } from "@multicode/protocol";
import { sanitizeTerminalText } from "../terminal-text.js";

/** Name colours. Red, yellow and green are left out: elsewhere they mean failed, warning and done. */
export const personColors = ["cyan", "magenta", "blueBright", "magentaBright", "cyanBright"] as const;
export const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Wraps text to `columns` before Ink sees it. Ink wraps without trimming, so
 * when a word ends exactly at the edge the space after it starts the next line;
 * here that space is dropped. Lines the text already breaks keep their indent,
 * and a line's continuations hang under its text: a code block's or quote's
 * `│` rail repeats, and a list item's text lines up after its bullet.
 */
export function wrapText(text: string, columns: number): string {
  if (columns < 1) return text;
  return text.split("\n").map((line) => wrapHanging(line, columns)).join("\n");
}

/** Leading spaces, then a code or quote rail (`│ `, nested ones repeated) or a list marker. */
const hangingPrefix = /^( *)(?:((?:│ )+)|((?:[•◦▪]|\d+\.) ))?/;

function wrapHanging(line: string, columns: number): string {
  const [prefix = "", indent = "", rail] = hangingPrefix.exec(stripAnsi(line)) ?? [];
  const width = stringWidth(prefix);
  // A prefix that leaves too little room would stack one word per line: wrap the whole line as it is instead.
  if (!width || width > columns / 2) return wrapPlain(line, columns);
  const split = rawIndexAfter(line, prefix.length);
  // The rail always ends in a space; only its bars are dimmed, as the Markdown renderer draws them.
  const continuation = rail ? `${indent}${chalk.dim(rail.trimEnd())} ` : " ".repeat(width);
  return wrapPlain(line.slice(split), columns - width).split("\n").map((part, index) => (index ? continuation : line.slice(0, split)) + part).join("\n");
}

function wrapPlain(line: string, columns: number): string {
  return wrapAnsi(line, columns, { trim: false, hard: true })
    .split("\n")
    .map((part, index) => index ? part.replace(/^((?:\u001B\[[0-9;]*m)*) /, "$1") : part)
    .join("\n");
}

/** Where, in `line` with its ANSI codes, the first `visible` printed characters end. */
function rawIndexAfter(line: string, visible: number): number {
  let seen = 0, index = 0;
  while (index < line.length && seen < visible) {
    const escape = /^\u001B\[[0-9;]*m/.exec(line.slice(index));
    if (escape) { index += escape[0].length; continue; }
    index += 1; seen += 1;
  }
  return index;
}

/**
 * Rings the terminal bell, or posts a desktop notification in terminals that
 * support OSC 9 (iTerm2, WezTerm, Ghostty). MULTICODE_NOTIFY=off silences it.
 */
export function terminalAlert(alert: RoomAlert, output: NodeJS.WriteStream = process.stdout, environment: NodeJS.ProcessEnv = process.env): void {
  if (/^(0|off|false|no)$/i.test(environment.MULTICODE_NOTIFY?.trim() ?? "") || !output.isTTY) return;
  const osc9 = /^(iTerm\.app|WezTerm|ghostty)$/i.test(environment.TERM_PROGRAM ?? "");
  const text = `MultiCode: ${alert.text}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);
  output.write(osc9 ? `\u001B]9;${text}\u0007` : "\u0007");
}

export function sanitizeTerminalOutput(value: string): string {
  return sanitizeTerminalText(stripAnsi(value));
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** The cursor position one character to the left, keeping surrogate pairs (emoji) whole. */
export function previousCursor(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  return cursor >= 2 && isLowSurrogate(text.charCodeAt(cursor - 1)) && isHighSurrogate(text.charCodeAt(cursor - 2)) ? cursor - 2 : cursor - 1;
}

/** The cursor position one character to the right, keeping surrogate pairs (emoji) whole. */
export function nextCursor(text: string, cursor: number): number {
  if (cursor >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(cursor)) && isLowSurrogate(text.charCodeAt(cursor + 1)) ? cursor + 2 : cursor + 1;
}

/** What the join screen shows of pasted text: the invite in it, masked, or else the text without whitespace, masked. */
export function maskPastedInvite(value: string): string {
  let invite: string;
  try { invite = extractInvite(value); } catch { invite = value.replace(/\s+/g, ""); }
  return maskRoomToken(invite);
}

export function maskRoomToken(value: string): string {
  const [code, secret] = value.split(".", 2);
  if (!secret) return value ? "•".repeat(Math.min(value.length, 48)) : "";
  return `${code}.${"•".repeat(Math.min(secret.length, 24))}`;
}

export function colorFor(name: string): (typeof personColors)[number] {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return personColors[hash % personColors.length] as (typeof personColors)[number];
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}…` : value;
}

/** A path cut to `max` in its folders, not its file name: `src/a…/session.test.ts`, never `src/auth/session.te…`. */
export function truncatePath(path: string, max: number): string {
  const slash = path.lastIndexOf("/"), name = path.slice(slash + 1);
  if (path.length <= max || slash < 0 || name.length + 2 > max) return truncate(path, max);
  return `${path.slice(0, max - name.length - 2)}…/${name}`;
}

/** A name with the id that tells it from another's (`participantLabel`), cut to `max` columns before the id, never in it. */
export function truncateName(name: string, max: number): string {
  const id = / \([0-9a-f]{8}\)$/.exec(name)?.[0] ?? "", own = Array.from(name.slice(0, name.length - id.length));
  if (stringWidth(name) <= max) return name;
  while (own.length && stringWidth(own.join("")) + 1 + id.length > max) own.pop();
  return `${own.join("").trimEnd()}…${id}`;
}

/** The first or last few lines of tool output, with a count of what was left out. */
export function outputPreview(output: string, fromEnd: boolean, limit = 3): { lines: string[]; hidden: number } {
  const lines = sanitizeTerminalOutput(output).trimEnd().split("\n").filter((line, index, all) => line.trim() || (index > 0 && index < all.length - 1));
  if (!lines.length || (lines.length === 1 && !lines[0]?.trim())) return { lines: [], hidden: 0 };
  const shown = fromEnd ? lines.slice(-limit) : lines.slice(0, limit);
  return { lines: shown, hidden: lines.length - shown.length };
}
