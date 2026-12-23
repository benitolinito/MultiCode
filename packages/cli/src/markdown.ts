import chalk from "chalk";
import MarkdownIt, { type Token } from "markdown-it";
import { sanitizeTerminalText as safe } from "./terminal-text.js";
import { accent } from "./tui/theme.js";

/** A paragraph, code block, list or quote as the lines it prints; what holds it (a list item, a quote) indents them. */
interface Block { kind: "text" | "code" | "list" | "quote"; lines: string[] }

const parser = new MarkdownIt({ html: false, linkify: true, typographer: false }).disable("table");
const railed = (line: string): string => `${chalk.dim("│")} ${line}`;

/** Render untrusted chat Markdown as readable, ANSI-styled terminal text. */
export function renderTerminalMarkdown(source: string): string {
  const tokens = parser.parse(source, {});
  return join(renderBlocks(tokens, { index: 0 }), () => true).join("\n").trimEnd();
}

/** The blocks from `at.index` to the end of the container they are in; leaves `at.index` after its closing token. */
function renderBlocks(tokens: Token[], at: { index: number }): Block[] {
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
        blocks.push({ kind: "code", lines: safe(token.content.replace(/\n$/, "")).split("\n").map(railed) });
        break;
      case "hr":
        blocks.push({ kind: "text", lines: [chalk.dim("─".repeat(36))] });
        break;
      case "blockquote_open":
        blocks.push({ kind: "quote", lines: join(renderBlocks(tokens, at), () => true).map(railed) });
        break;
      case "bullet_list_open":
      case "ordered_list_open":
        blocks.push({ kind: "list", lines: renderList(tokens, at, token.type === "ordered_list_open" ? Number(token.attrGet("start") ?? 1) : undefined) });
        break;
      default:
        if (token.nesting < 0) return blocks;
    }
  }
  return blocks;
}

function renderList(tokens: Token[], at: { index: number }, start?: number): string[] {
  const lines: string[] = [];
  for (let number = start; tokens[at.index]?.type === "list_item_open"; number = number === undefined ? undefined : number + 1) {
    at.index += 1;
    const marker = number === undefined ? "•" : `${number}.`;
    // An item's code and nested list belong to the line above them; a further paragraph stands apart.
    const item = join(renderBlocks(tokens, at), (block) => block.kind === "text");
    lines.push(`${chalk.cyan(marker)} ${item[0] ?? ""}`, ...item.slice(1).map((line) => line && " ".repeat(marker.length + 1) + line));
  }
  at.index += 1;
  return lines;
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
