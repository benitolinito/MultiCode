import MarkdownIt from "markdown-it";
import { isNetworkPath, isSchemeLikeFilePath } from "./file-link.js";
import { highlightCode } from "./syntax-highlight.js";

const parser = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: false,
  highlight: (source, language) => highlightCode(source, language),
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
