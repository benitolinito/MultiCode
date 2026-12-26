import chalk from "chalk";
import MarkdownIt, { type Token } from "markdown-it";
import stringWidth from "string-width";
import stripAnsi from "strip-ansi";
import wrapAnsi from "wrap-ansi";
import { showsEveryWord } from "@multicode/protocol";
import { sanitizeTerminalText as safe } from "./terminal-text.js";
import { accent } from "./tui/theme.js";

/** A paragraph, code block, table, list or quote as the lines it prints; what holds it (a list item, a quote) indents them. */
interface Block { kind: "text" | "code" | "table" | "list" | "quote"; lines: string[] }

const parser = new MarkdownIt({ html: false, linkify: true, typographer: false });
/** For a plan someone approves: a link reference stays the text it was written as, instead of leaving no trace. */
const planParser = new MarkdownIt({ html: false, linkify: true, typographer: false }).disable("reference");
/** The longest plan drawn as Markdown, in characters; a longer one is shown as it was written. */
const maxPlanMarkdown = 60_000;
/** The widest a table is drawn, and the longest column name a row's list repeats: a cell's length and the number of rows must not multiply. */
const maxTableWidth = 500, maxRepeatedHeader = 60;
const railed = (line: string): string => `${chalk.dim("│")} ${line}`;

/**
 * Render untrusted chat Markdown as readable, ANSI-styled terminal text. Tables are laid out for `columns`; the caller
 * wraps everything else.
 */
export function renderTerminalMarkdown(source: string, columns = Number.POSITIVE_INFINITY): string {
  const tokens = parser.parse(source, {});
  return join(renderBlocks(tokens, { index: 0 }, columns), () => true).join("\n").trimEnd();
}

/**
 * A plan as the person who approves it reads it: Markdown, with what follows a code block's fence too, or the plan as it
 * was written when Markdown would leave a word of it out, or `columns` leave a table no room (a row as a list drops the
 * first header and repeats the others).
 */
export function renderPlanMarkdown(plan: string, columns = Number.POSITIVE_INFINITY): string {
  if (plan.length > maxPlanMarkdown) return safe(plan);
  const tokens = planParser.parse(plan, {});
  const render = (at: Cursor, width: number): string => join(renderBlocks(tokens, at, width), () => true).join("\n").trimEnd();
  const at: Cursor = { index: 0, fences: true }, rendered = render(at, columns);
  return !at.listed && showsEveryWord(plan, stripAnsi(render({ index: 0, fences: true, words: true }, columns))) ? rendered : safe(plan);
}

/**
 * Where the rendering is in the tokens. For a plan, `fences`: a code block shows what its fence says after the marks, and
 * `words`: only the words count, so a table's cells are each whole and in their order, not laid out. `listed`: a table was
 * too narrow, and is a list.
 */
interface Cursor { index: number; fences?: true; words?: true; listed?: true }

/** The blocks from `at.index` to the end of the container they are in; leaves `at.index` after its closing token. */
function renderBlocks(tokens: Token[], at: Cursor, columns: number): Block[] {
  const blocks: Block[] = [];
  while (at.index < tokens.length) {
    const token = tokens[at.index++] as Token;
    switch (token.type) {
      case "heading_open":
        blocks.push({ kind: "text", lines: renderInline(tokens[at.index], (text) => chalk.bold.cyan(text)).split("\n") });
        at.index += 2;
        break;
      case "paragraph_open":
        blocks.push({ kind: "text", lines: renderInline(tokens[at.index]).split("\n") });
        at.index += 2;
        break;
      case "fence":
      case "code_block":
        // The │ rail marks the block; no language tag, as in Claude Code. The code keeps the terminal's own text colour:
        // "bright black" is close to the background in many themes.
        blocks.push({ kind: "code", lines: [...(at.fences && token.info.trim() ? [chalk.dim(safe(token.info.trim()))] : []), ...safe(token.content.replace(/\n$/, "")).split("\n")].map(railed) });
        break;
      case "hr":
        blocks.push({ kind: "text", lines: [chalk.dim("─".repeat(36))] });
        break;
      case "blockquote_open":
        blocks.push({ kind: "quote", lines: join(renderBlocks(tokens, at, columns - 2), () => true).map(railed) });
        break;
      case "bullet_list_open":
      case "ordered_list_open":
        blocks.push({ kind: "list", lines: renderList(tokens, at, columns, token.type === "ordered_list_open" ? Number(token.attrGet("start") ?? 1) : undefined) });
        break;
      case "table_open":
        blocks.push({ kind: "table", lines: renderTable(tokens, at, columns) });
        break;
      default:
        if (token.nesting < 0) return blocks;
    }
  }
  return blocks;
}

function renderList(tokens: Token[], at: Cursor, columns: number, start?: number): string[] {
  const lines: string[] = [];
  for (let number = start; tokens[at.index]?.type === "list_item_open"; number = number === undefined ? undefined : number + 1) {
    at.index += 1;
    const marker = number === undefined ? "•" : `${number}.`;
    // An item's code and nested list belong to the line above them; a further paragraph stands apart.
    const item = join(renderBlocks(tokens, at, columns - marker.length - 1), (block) => block.kind === "text");
    lines.push(`${chalk.cyan(marker)} ${item[0] ?? ""}`, ...item.slice(1).map((line) => line && " ".repeat(marker.length + 1) + line));
  }
  at.index += 1;
  return lines;
}

/** Leaves `at.index` after the table's closing token. */
function renderTable(tokens: Token[], at: Cursor, columns: number): string[] {
  const rows: string[][] = [];
  const aligned: string[] = [];
  for (; tokens[at.index]?.type !== "table_close"; at.index += 1) {
    const token = tokens[at.index] as Token;
    if (token.type === "tr_open") rows.push([]);
    if (token.type === "th_open") aligned.push(/right|center/.exec(String(token.attrGet("style") ?? ""))?.[0] ?? "left");
    if (token.type === "inline") rows.at(-1)?.push(renderInline(token, rows.length === 1 ? (text) => chalk.bold(text) : undefined));
  }
  at.index += 1;
  const [header = [], ...body] = rows;
  if (at.words) return rows.map((row) => header.map((_, column) => row[column] ?? "").join(" "));
  const widest = (measure: (cell: string) => number) => header.map((_, column) => Math.max(1, ...rows.map((row) => measure(row[column] ?? ""))));
  const natural = widest(stringWidth);
  const words = widest((cell) => Math.max(...stripAnsi(cell).split(" ").map((word) => stringWidth(word))));
  const sum = (widths: number[]) => widths.reduce((total, width) => total + width, 0);
  const room = Math.min(columns, maxTableWidth) - 3 * (header.length - 1);
  // Too narrow for whole words side by side: each row as a list of its own.
  if (sum(words) > room) {
    at.listed = true;
    // The plan is shown as it was written instead.
    if (at.fences) return [];
    const names = header.map((name) => name && stringWidth(name) > maxRepeatedHeader ? `${Array.from(stripAnsi(name)).slice(0, maxRepeatedHeader).join("")}…` : name);
    return body.flatMap(([first = "", ...rest]) => [`${chalk.cyan("•")} ${first}`, ...rest.flatMap((cell, index) => (cell ? [`  ${names[index + 1] || "–"}: ${cell}`] : []))]);
  }
  // The widest columns give way first, none below its longest word.
  const limited = (cap: number) => words.map((width, column) => Math.max(width, Math.min(natural[column] ?? 0, cap)));
  let cap = Math.min(room, Math.max(...natural));
  while (sum(limited(cap)) > room) cap -= 1;
  const limits = limited(cap);
  const wrapped = rows.map((row) => limits.map((width, column) => wrapAnsi(row[column] ?? "", width).split("\n")));
  // Broken between words, a column may need less than it was given.
  const widths = limits.map((_, column) => Math.max(1, ...wrapped.flatMap((row) => (row[column] ?? []).map((line) => stringWidth(line)))));
  const pad = (text: string, column: number): string => {
    const free = (widths[column] ?? 0) - stringWidth(text);
    const before = aligned[column] === "right" ? free : aligned[column] === "center" ? Math.floor(free / 2) : 0;
    return " ".repeat(before) + text + " ".repeat(free - before);
  };
  const [head = [], ...printed] = wrapped.map((cells) => Array.from({ length: Math.max(...cells.map((cell) => cell.length)) },
    (_, line) => cells.map((cell, column) => pad(cell[line] ?? "", column)).join(chalk.dim(" │ ")).trimEnd()));
  const rule = chalk.dim(widths.map((width) => "─".repeat(width)).join("─┼─"));
  // Once a cell takes more than one line, a rule tells the rows apart.
  const apart = printed.some((row) => row.length > 1);
  return [...head, rule, ...printed.flatMap((row, index) => (index && apart ? [rule, ...row] : row))];
}

/** The blocks' lines, with a blank line before each block `apart` says stands apart from the one above it. */
function join(blocks: Block[], apart: (block: Block) => boolean): string[] {
  return blocks.flatMap((block, index) => (index && apart(block) ? ["", ...block.lines] : block.lines));
}

function renderInline(inline: Token | undefined, base = (text: string): string => text): string {
  let output = "";
  let strong = 0;
  let emphasis = 0;
  let struck = 0;
  const links: { href: string; text: string }[] = [];
  const print = (value: string): void => {
    let text = safe(value);
    for (const link of links) link.text += text;
    if (strong) text = chalk.bold(text);
    if (emphasis) text = chalk.italic(text);
    if (struck) text = chalk.strikethrough(text);
    output += base(text);
  };
  for (const token of inline?.children ?? []) {
    switch (token.type) {
      case "strong_open": strong += 1; break;
      case "strong_close": strong -= 1; break;
      case "em_open": emphasis += 1; break;
      case "em_close": emphasis -= 1; break;
      case "s_open": struck += 1; break;
      case "s_close": struck -= 1; break;
      case "softbreak":
      case "hardbreak": output += "\n"; break;
      case "code_inline": {
        const code = safe(token.content);
        for (const link of links) link.text += code;
        // Coloured, as Claude Code shows inline code; an inverse block was the loudest thing on screen.
        output += chalk.hex(accent)(code);
        break;
      }
      case "link_open": links.push({ href: safe(String(token.attrGet("href") ?? "")), text: "" }); break;
      case "link_close": {
        const link = links.pop();
        // An address written out needs no second copy; any other text shows where its link really goes.
        if (link?.href && !["", "http://", "https://", "mailto:"].some((scheme) => scheme + link.text === link.href)) output += chalk.dim(` <${link.href}>`);
        break;
      }
      case "image": print(token.content || "Image"); output += chalk.dim(` <${safe(String(token.attrGet("src") ?? ""))}>`); break;
      default: print(token.content);
    }
  }
  return output;
}
