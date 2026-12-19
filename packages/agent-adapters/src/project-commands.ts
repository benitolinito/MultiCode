import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { type ProjectCommand, maxProjectCommands, projectCommandNamePattern, reservedCommandNames } from "@multicode/protocol";

/**
 * The project's own slash commands and skills a Claude room may run. Rooms run none by default: the host names each
 * one (`multicode host --claude-command <name>`), everyone in the room sees the names, and a participant runs one by
 * typing `/name args`.
 *
 * MultiCode expands the command itself, the way Claude Code would, and sends the result as an ordinary room prompt.
 * Claude Code never dispatches it as a slash command: that would need the prompt sent without client_composed, which
 * also turns on Claude Code's own `@path` expansion for it, outside the room's file policy (see the Claude adapter's
 * pushUserMessage). So the command's text gets the room's treatment like any prompt: `@` mentions in it are attached
 * by MultiCode under the file policy, and every tool call it leads to goes through the room's approvals. Frontmatter
 * that would change those (allowed-tools, hooks, model, context: fork) is not applied, and shell lines (!`command`) are
 * not run on their own: Claude is asked to run them with its shell tool, which asks the room.
 *
 * Each file is read once, when the room starts, so what runs is what the host named at that point, whatever the
 * agent writes to `.claude/` later.
 */

/** A project command or skill, read from the workspace when the room started. */
export interface ProjectCommandDefinition {
  name: string;
  kind: "command" | "skill";
  /** The file, relative to the workspace, as the room is told. */
  source: string;
  /** A skill's folder, absolute: what `${CLAUDE_SKILL_DIR}` names. */
  directory?: string;
  description?: string;
  argumentHint?: string;
  /** The `arguments` frontmatter: names for the positional arguments, as `$name`. */
  argumentNames: string[];
  /** The file's text after its frontmatter. */
  body: string;
}

/** The largest command file MultiCode reads, as for CLAUDE.md. */
const maximumCommandBytes = 64 * 1024;

/** Checks one `--claude-command` name; a leading `/` is allowed and dropped. */
export function parseProjectCommandName(value: string): string {
  const name = value.trim().replace(/^\//, "");
  if (!projectCommandNamePattern.test(name)) throw new Error(`"${value}" isn't a command name: use letters, digits, - and _ (at most 64), as in .claude/commands/<name>.md or .claude/skills/<name>/SKILL.md`);
  if (reservedCommandNames.includes(name.toLowerCase())) throw new Error(`/${name} is one of MultiCode's own room commands, so a project command can't use that name in a room`);
  return name;
}

/** The names to allow, checked, without repeats; throws on a bad name or too many. */
export function parseProjectCommandNames(values: readonly string[]): string[] {
  const names = [...new Set(values.map(parseProjectCommandName))];
  if (names.length > maxProjectCommands) throw new Error(`A room can run at most ${maxProjectCommands} project commands`);
  return names;
}

/** The frontmatter fields MultiCode reads, and the text after them. Anything it can't parse is left out. */
export function parseCommandFile(text: string): { fields: Record<string, string | string[]>; body: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match) return { fields: {}, body: normalized };
  const fields: Record<string, string | string[]> = {};
  const lines = (match[1] ?? "").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const field = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(lines[index] ?? "");
    if (!field) continue;
    const key = field[1] as string;
    let value = (field[2] ?? "").trim();
    // The indented lines that follow: a folded or literal block, or a list.
    const nested: string[] = [];
    while (index + 1 < lines.length && /^[ \t]+\S|^-\s/.test(lines[index + 1] ?? "")) nested.push((lines[(index += 1)] ?? "").trim());
    if (!value && nested.length && nested.every((line) => line.startsWith("- "))) { fields[key] = nested.map((line) => unquote(line.slice(2).trim())); continue; }
    if (/^[>|][+-]?$/.test(value)) value = nested.join(" ");
    else if (nested.length) value = [value, ...nested].filter(Boolean).join(" ");
    if (key === "arguments" && /^\[.*\]$/.test(value)) { fields[key] = value.slice(1, -1).split(",").map((item) => unquote(item.trim())).filter(Boolean); continue; }
    fields[key] = unquote(value);
  }
  return { fields, body: normalized.slice(match[0].length) };
}

function unquote(value: string): string {
  return /^(["']).*\1$/.test(value) && value.length >= 2 ? value.slice(1, -1) : value;
}

const field = (fields: Record<string, string | string[]>, key: string): string | undefined => {
  const value = fields[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

/** Claude Code's reading of a frontmatter boolean. */
const isFalse = (value: string | undefined): boolean => value !== undefined && /^(false|no|off|0)$/i.test(value);

/** A command's file as a definition; throws for one people can't run with /name. */
export function projectCommandDefinition(name: string, kind: ProjectCommandDefinition["kind"], source: string, text: string, directory?: string): ProjectCommandDefinition {
  const { fields, body } = parseCommandFile(text);
  if (isFalse(field(fields, "user-invocable"))) throw new Error(`${source} says it isn't run with /${name} (user-invocable: false)`);
  const description = field(fields, "description") ?? body.split("\n").map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  const argumentHint = field(fields, "argument-hint");
  const declared = fields.arguments;
  const argumentNames = (Array.isArray(declared) ? declared : typeof declared === "string" ? declared.split(/[\s,]+/) : []).filter((item) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(item));
  return { name, kind, source, ...(directory ? { directory } : {}), ...(description ? { description } : {}), ...(argumentHint ? { argumentHint } : {}), argumentNames, body };
}

/**
 * Reads a command file the workspace holds itself: a regular file at exactly `file`, with no link anywhere on the way
 * (a link could point at any file the host can read), opened without waiting for a writer, and no larger than the
 * limit. Undefined when there is no such file.
 */
async function readCommandFile(file: string, source: string): Promise<string | undefined> {
  let real: string;
  try {
    real = await realpath(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Error(`MultiCode couldn't read ${source}: ${(error as Error).message}`);
  }
  if (real !== file) {
    // A case-insensitive file system finds `Review.md` for `review`; the name must be written as it is on disk.
    if (real.toLowerCase() === file.toLowerCase()) throw new Error(`${source} is spelled with different capital letters on disk (${path.basename(path.dirname(real))}/${path.basename(real)}); command names are case-sensitive, so allow it spelled as on disk`);
    throw new Error(`${source} is, or is inside, a link; MultiCode runs only a project command's own file`);
  }
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${source} isn't a regular file`);
    if (info.size > maximumCommandBytes) throw new Error(`${source} is larger than ${maximumCommandBytes / 1024} KB`);
    const buffer = Buffer.alloc(maximumCommandBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maximumCommandBytes) throw new Error(`${source} is larger than ${maximumCommandBytes / 1024} KB`);
    const bytes = buffer.subarray(0, length);
    if (bytes.includes(0)) throw new Error(`${source} isn't a text file`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`${source} isn't UTF-8 text`);
    }
  } finally {
    await handle.close();
  }
}

/** The project commands and skills in the workspace, by name, for an error that names what there is. */
export async function listProjectCommands(cwd: string): Promise<string[]> {
  const root = path.join(cwd, ".claude");
  const names = new Set<string>();
  for (const entry of await readdir(path.join(root, "commands"), { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name.endsWith(".md")) names.add(entry.name.slice(0, -3));
  }
  for (const entry of await readdir(path.join(root, "skills"), { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) names.add(entry.name);
  }
  return [...names].filter((name) => projectCommandNamePattern.test(name) && !reservedCommandNames.includes(name.toLowerCase())).sort();
}

/**
 * The named commands from the workspace: `.claude/skills/<name>/SKILL.md`, or else `.claude/commands/<name>.md` (a
 * skill wins over a command of the same name, as in Claude Code). Only the workspace's own `.claude` folder, not the
 * host's user-level commands. Throws, listing what there is, when a name isn't there or can't be used; with `onSkipped`,
 * leaves each such name out and says why there instead.
 */
export async function readProjectCommands(names: readonly string[], cwd: string, options: { onSkipped?: (name: string, why: string) => void } = {}): Promise<ProjectCommandDefinition[]> {
  if (!names.length) return [];
  const root = await realpath(cwd);
  const commands: ProjectCommandDefinition[] = [];
  const missing: string[] = [];
  for (const name of names) {
    try {
      const skillDirectory = path.join(root, ".claude", "skills", name);
      const skillSource = path.posix.join(".claude", "skills", name, "SKILL.md");
      const skill = await readCommandFile(path.join(skillDirectory, "SKILL.md"), skillSource);
      if (skill !== undefined) { commands.push(projectCommandDefinition(name, "skill", skillSource, skill, skillDirectory)); continue; }
      const commandSource = path.posix.join(".claude", "commands", `${name}.md`);
      const command = await readCommandFile(path.join(root, ".claude", "commands", `${name}.md`), commandSource);
      if (command !== undefined) { commands.push(projectCommandDefinition(name, "command", commandSource, command)); continue; }
    } catch (error) {
      if (!options.onSkipped) throw error;
      options.onSkipped(name, (error as Error).message);
      continue;
    }
    missing.push(name);
  }
  if (missing.length && options.onSkipped) {
    for (const name of missing) options.onSkipped(name, `This workspace has no command or skill named /${name}`);
  } else if (missing.length) {
    const listed = await listProjectCommands(root);
    throw new Error(`This workspace has no command or skill named ${missing.map((name) => `/${name}`).join(", ")} (in .claude/commands/<name>.md or .claude/skills/<name>/SKILL.md). ${listed.length ? `It has ${listed.map((name) => `/${name}`).join(", ")}.` : "It has none."}`);
  }
  return commands;
}

/** What the room announces for each command. */
export function projectCommandSummaries(commands: readonly ProjectCommandDefinition[]): ProjectCommand[] {
  return commands.map(({ name, description, argumentHint }) => ({ name, ...(description ? { description } : {}), ...(argumentHint ? { argumentHint } : {}) }));
}

/** Arguments split as a shell would, for `$0`, `$1`…: quotes keep a multi-word value together. */
export function splitCommandArguments(args: string): string[] {
  const parts: string[] = [];
  let current = "", quote: string | undefined, started = false;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index] as string;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === "\"" && index + 1 < args.length) current += args[(index += 1)];
      else current += char;
    } else if (char === "\"" || char === "'") { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) parts.push(current); current = ""; started = false; }
    else if (char === "\\" && index + 1 < args.length) { current += args[(index += 1)]; started = true; }
    else { current += char; started = true; }
  }
  if (started) parts.push(current);
  return parts;
}

/** Shell that Claude Code would run before sending a command's text: !`command` inline, or a ```! block. */
const commandShell = /(?:^|\s)!`[^`\n]+`|^```!/m;

/**
 * The command's text as Claude Code would send it for `/name args`: `$ARGUMENTS`, `$ARGUMENTS[N]` and `$N` (0-based),
 * `$name` for its named arguments, `${CLAUDE_SKILL_DIR}`, `${CLAUDE_SESSION_ID}` and `${CLAUDE_PROJECT_DIR}`
 * substituted in one pass (so an argument's own `$` text stays as typed), `\$` for a literal `$`, and the arguments
 * appended as `ARGUMENTS: …` when nothing took them. Then a header saying what ran, so Claude and the transcript can
 * tell, and, when the text has shell lines, how to run them.
 */
export function expandProjectCommand(command: ProjectCommandDefinition, args: string, context: { sessionId: string; projectDir: string }): string {
  const positional = splitCommandArguments(args);
  let received = false;
  const pattern = /\\\$|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS\b|\$\{(CLAUDE_SKILL_DIR|CLAUDE_SESSION_ID|CLAUDE_PROJECT_DIR)\}|\$(\d+)|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  const body = command.body.replace(pattern, (whole: string, indexed?: string, variable?: string, shorthand?: string, named?: string) => {
    if (whole === "\\$") return "$";
    const index = indexed ?? shorthand;
    if (index !== undefined) {
      const value = positional[Number(index)];
      if (value === undefined) return whole;
      received = true;
      return value;
    }
    if (variable === "CLAUDE_SKILL_DIR") return command.directory ?? whole;
    if (variable === "CLAUDE_SESSION_ID") return context.sessionId;
    if (variable === "CLAUDE_PROJECT_DIR") return context.projectDir;
    if (named !== undefined) {
      const position = command.argumentNames.indexOf(named);
      if (position < 0) return whole;
      received = true;
      return positional[position] ?? "";
    }
    received = true;
    return args;
  });
  const trimmed = args.trim();
  const text = trimmed && !received ? `${body.replace(/\s+$/, "")}\n\nARGUMENTS: ${trimmed}` : body;
  const what = command.kind === "skill" ? "skill" : "command";
  return [
    `MultiCode ran the project's /${command.name} ${what} for this prompt${trimmed ? `, with arguments: ${trimmed}` : "."}`,
    `Its instructions, from ${command.source} in the workspace${command.directory ? ` (base directory for this skill: ${command.directory})` : ""}:`,
    ...(commandShell.test(text) ? ["(It has shell commands written as !`command` or in a ```! block, whose output Claude Code would put in their place. MultiCode doesn't run them on its own: run each one with your shell tool, which asks the room, and use its output there.)"] : []),
    "",
    text.trim(),
  ].join("\n");
}

/** What a prompt asks for: plain text, the room's /compact, one of the project commands, or a command it refuses. */
export type CommandInvocation =
  | { kind: "text" }
  | { kind: "compact" }
  | { kind: "run"; command: ProjectCommandDefinition; args: string }
  | { kind: "refused"; reason: string };

/**
 * Sorts a prompt that starts with `/name`. A path such as `/usr/bin/env …` isn't a command. Anything else after a `/`
 * is: the room's /compact, one of `commands`, or refused, saying what the room can run, so a participant isn't left
 * wondering why `/model` did nothing.
 */
export function commandInvocation(text: string, commands: readonly ProjectCommandDefinition[]): CommandInvocation {
  const match = /^\/([^\s/]+)(?=\s|$)/.exec(text.trimStart());
  if (!match) return { kind: "text" };
  const name = match[1] as string;
  const args = text.trimStart().slice(match[0].length).trim();
  const command = commands.find((candidate) => candidate.name === name);
  if (command) return { kind: "run", command, args };
  if (name === "compact") return args ? { kind: "refused", reason: "/compact takes nothing after it. Send it on its own." } : { kind: "compact" };
  const shown = name.length > 64 ? `${name.slice(0, 63)}…` : name;
  const allowed = commands.map((candidate) => `/${candidate.name}`);
  return {
    kind: "refused",
    reason: `/${shown} isn't a command this room can run. ${allowed.length ? `The host lets it run ${allowed.join(", ")}, and /compact.` : "The host hasn't allowed any of the project's commands; /compact is the only one it runs."} To send text that starts with /, begin the prompt with something else.`,
  };
}
