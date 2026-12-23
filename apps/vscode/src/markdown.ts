import MarkdownIt, { type Token } from "markdown-it";
import { fileReferenceHref, isNetworkPath, isSchemeLikeFilePath, textFileReferences } from "./file-link.js";
import { highlightCode } from "./syntax-highlight.js";

const parser = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: false,
  highlight: (source, language) => highlightCode(source, language),
});

// markdown-it aligns table columns with a style attribute, which the chat page's CSP (no 'unsafe-inline') refuses:
// write it as a class instead (align-left, align-center or align-right; chat.css styles the last two, left is the default).
parser.core.ruler.push("align_classes", (state) => {
  for (const token of state.tokens) {
    if (token.type !== "th_open" && token.type !== "td_open") continue;
    const align = /^text-align:(left|center|right)$/.exec(String(token.attrGet("style") ?? ""))?.[1];
    if (!token.attrs) continue;
    token.attrs = token.attrs.filter(([name]) => name !== "style");
    if (align) token.attrJoin("class", `align-${align}`);
  }
});

const linkSchemes = new Set(["http", "https", "mailto"]);
const defaultValidateLink = parser.validateLink.bind(parser);
// On top of markdown-it's own check (javascript:, vbscript:, file:, data:), remote text must not produce
// links VS Code would dispatch (vscode:, command:, ...). Only web and mail links and workspace file
// references, which the extension opens as files, stay live; a scheme-less `//host/share` names a
// network share, not a workspace file.
parser.validateLink = (url) => {
  if (!defaultValidateLink(url)) return false;
  const href = url.trim();
  const scheme = /^([A-Za-z][A-Za-z\d+.-]*):/.exec(href)?.[1]?.toLowerCase();
  if (!scheme) return !isNetworkPath(href);
  return linkSchemes.has(scheme) || isSchemeLikeFilePath(href);
};

// Agents name files as `src/app.ts:42`, which their own apps make clickable: link the ones written as code, and
// `path:line` in plain text, to the file. The href goes through validateLink like any other.
parser.core.ruler.push("file_references", (state) => {
  const linked = (href: string, content: Token): Token[] => {
    const open = new state.Token("link_open", "a", 1);
    open.attrSet("href", href);
    return [open, content, new state.Token("link_close", "a", -1)];
  };
  const text = (content: string): Token => { const token = new state.Token("text", "", 0); token.content = content; return token; };
  for (const block of state.tokens) {
    if (block.type !== "inline" || !block.children) continue;
    let links = 0;
    block.children = block.children.flatMap((token) => {
      links += token.type === "link_open" ? 1 : token.type === "link_close" ? -1 : 0;
      if (links > 0) return [token];
      if (token.type === "code_inline") {
        const href = fileReferenceHref(token.content);
        return href && parser.validateLink(href) ? linked(href, token) : [token];
      }
      if (token.type !== "text") return [token];
      const parts: Token[] = [];
      let end = 0;
      for (const { index, reference, href } of textFileReferences(token.content)) {
        if (!parser.validateLink(href)) continue;
        if (index > end) parts.push(text(token.content.slice(end, index)));
        parts.push(...linked(href, text(reference)));
        end = index + reference.length;
      }
      if (!end) return [token];
      if (end < token.content.length) parts.push(text(token.content.slice(end)));
      return parts;
    });
  }
});

/** Render untrusted chat Markdown. Raw HTML and unsafe link schemes stay inert. */
export function renderChatMarkdown(source: string): string {
  return parser.render(source);
}
