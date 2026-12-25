/**
 * The one way out to the terminal. Everything the CLI prints goes through `terminalSafe`: `console` once `guardConsole`
 * has run (index.ts, first thing), and direct writes through `writeTerminal`. So a file name, an error from git or gh, or
 * anything else that came from a repository, an agent or another person can't act on the terminal the host approves
 * commands in, whoever prints it. Not for Ink and readline, which draw with the escape sequences this drops, nor for the
 * JSON lines a program reads.
 */
import { format } from "node:util";
import { Chalk, type ChalkInstance } from "chalk";
import { sanitizeTerminalText } from "./terminal-text.js";
import { accent } from "./tui/theme.js";

/** Every style MultiCode prints with; one added elsewhere is dropped from the output until it is here too. */
const styles: Array<(chalk: ChalkInstance) => ChalkInstance> = [
  (chalk) => chalk.bold, (chalk) => chalk.dim, (chalk) => chalk.italic, (chalk) => chalk.strikethrough,
  (chalk) => chalk.green, (chalk) => chalk.cyan, (chalk) => chalk.yellow, (chalk) => chalk.red, (chalk) => chalk.hex(accent),
];

/** The sequences that turn those styles on, each with the one that turns it off, at every colour depth a terminal may have. */
const closing = new Map(([1, 2, 3] as const).flatMap((level) => styles.map((style): [string, string] => {
  const [open = "", close = ""] = style(new Chalk({ level }))("|").split("|");
  return [open, close];
})));
const closings = new Set(closing.values());
const styleSequence = /(\u001B\[[0-9;]*m)/;

/** `text` with MultiCode's own colours but no other control sequence or character, and no style left on after it. */
export function terminalSafe(text: string): string {
  const on = new Set<string>();
  let safe = "";
  for (const part of text.split(styleSequence)) {
    const close = closing.get(part);
    if (close !== undefined) on.add(close);
    else if (closings.has(part)) on.delete(part);
    else { safe += sanitizeTerminalText(part); continue; }
    safe += part;
  }
  return safe + [...on].join("");
}

/** Writes to standard output as it is, without a newline. */
export function writeTerminal(text: string): void {
  process.stdout.write(terminalSafe(text));
}

/** From here on, whatever prints through `console` prints safely. */
export function guardConsole(target: Console = console): void {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const print = target[method].bind(target);
    target[method] = (...values: unknown[]) => { print(terminalSafe(format(...values))); };
  }
}
