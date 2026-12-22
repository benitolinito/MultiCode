import MarkdownIt from "markdown-it";
import { isNetworkPath, isSchemeLikeFilePath } from "./file-link.js";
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

/** Render untrusted chat Markdown. Raw HTML and unsafe link schemes stay inert. */
export function renderChatMarkdown(source: string): string {
  return parser.render(source);
}
