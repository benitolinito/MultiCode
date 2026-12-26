import { diffHeaderPath, diffHunks, spellOutHidden, spellOutHiddenInText } from "@multicode/protocol";
type TokenKind = "comment" | "constant" | "function" | "keyword" | "number" | "operator" | "property" | "string" | "type";

const commonKeywords = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "export", "extends", "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "of", "package", "private", "protected", "public", "return", "set", "static", "super", "switch", "throw", "try", "type", "typeof", "var", "void", "while", "with", "yield",
]);
/** A Map, as anyone in the room can name a language: `constructor` finds nothing in it. */
const languageKeywords = new Map<string, Set<string>>([
  ["python", new Set(["and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield"])],
  ["shell", new Set(["case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in", "local", "readonly", "select", "then", "until", "while"])],
  ["css", new Set(["and", "not", "only", "or"])],
]);
const constants = new Set(["false", "null", "none", "true", "undefined", "False", "None", "True"]);
const commentLanguages = new Set(["python", "shell", "yaml", "toml", "ruby"]);

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] as string);
}

function languageName(language = ""): string {
  const normalized = language.toLowerCase().replace(/^language-/, "");
  if (["js", "jsx", "javascript", "mjs", "cjs"].includes(normalized)) return "javascript";
  if (["ts", "tsx", "typescript", "mts", "cts"].includes(normalized)) return "typescript";
  if (["py", "python"].includes(normalized)) return "python";
  if (["sh", "bash", "zsh", "shell"].includes(normalized)) return "shell";
  if (["yml", "yaml"].includes(normalized)) return "yaml";
  if (["html", "htm", "svg", "xml"].includes(normalized)) return "html";
  if (["c++", "cc", "cpp", "cxx", "h", "hpp"].includes(normalized)) return "cpp";
  return normalized;
}

export function languageForPath(file: string): string {
  const name = file.toLowerCase();
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (["js", "jsx", "mjs", "cjs"].includes(extension)) return "javascript";
  if (["ts", "tsx", "mts", "cts"].includes(extension)) return "typescript";
  if (["py"].includes(extension)) return "python";
  if (["sh", "bash", "zsh"].includes(extension)) return "shell";
  if (["yml", "yaml"].includes(extension)) return "yaml";
  if (["html", "htm", "svg", "xml"].includes(extension)) return "html";
  if (["css", "scss", "less"].includes(extension)) return "css";
  if (["json", "jsonc"].includes(extension)) return "json";
  if (["md", "mdx"].includes(extension)) return "markdown";
  if (["c", "h", "cc", "cpp", "cxx", "hpp"].includes(extension)) return "cpp";
  if (["rs", "go", "java", "rb", "php", "swift", "kt", "kts", "toml", "sql"].includes(extension)) return extension;
  if (["dockerfile", "makefile"].includes(name.split("/").pop() ?? "")) return "shell";
  return "text";
}

/** The first index at or after `index` that is not whitespace (`\s`), or `source.length`. */
function skipSpaceForward(source: string, index: number): number {
  while (index < source.length && /\s/.test(source[index] as string)) index += 1;
  return index;
}

/** The last index before `index` that is not whitespace (`\s`), or -1. */
function skipSpaceBackward(source: string, index: number): number {
  index -= 1;
  while (index >= 0 && /\s/.test(source[index] as string)) index -= 1;
  return index;
}

function tokenClass(token: string, language: string, source: string, start: number): TokenKind | undefined {
  if (token.startsWith("//") || token.startsWith("/*") || token.startsWith("<!--") || (token.startsWith("#") && commentLanguages.has(language))) return "comment";
  if (/^["'`]/.test(token)) return "string";
  if (/^(?:0x[\da-f]+|\d+(?:\.\d+)?)$/i.test(token)) return "number";
  if (/^[=!<>+\-*/%&|?:~^]+$/.test(token)) return "operator";
  if (!/^[A-Za-z_$][\w$-]*$/.test(token)) return undefined;
  if ((languageKeywords.get(language) ?? commonKeywords).has(token) || commonKeywords.has(token)) return "keyword";
  if (constants.has(token)) return "constant";
  if (/^[A-Z][A-Za-z0-9_$]*$/.test(token)) return "type";
  const next = source[skipSpaceForward(source, start + token.length)];
  if (next === "(") return "function";
  if (source[skipSpaceBackward(source, start)] === "." || (language === "css" && next === ":")) return "property";
  return undefined;
}

/** Tokens other than comments and strings, tried in this order at one position. */
const plainToken = /0x[\da-f]+|\d+(?:\.\d+)?|[A-Za-z_$][\w$-]*|[=!<>+\-*/%&|?:~^]+|[\s\S]/iy;
const lineTerminator = /[\n\r\u2028\u2029]/;

/**
 * Splits source into highlight tokens in one pass. A comment or string that never closes is not a token: its opener
 * falls through to the plain tokens. Each such failure is remembered, so a later opener that must fail the same way is
 * not scanned again (an opener of the same kind before where the failed scan stopped meets the same end).
 */
function* tokens(source: string, hashComment: boolean): Generator<[start: number, end: number]> {
  /** By closing delimiter: openers before this index cannot close. */
  const unclosedBefore = new Map<string, number>();
  const delimitedEnd = (start: number, open: string, close: string): number => {
    if (start < (unclosedBefore.get(close) ?? -1)) return -1;
    const found = source.indexOf(close, start + open.length);
    if (found < 0) { unclosedBefore.set(close, Infinity); return -1; }
    return found + close.length;
  };
  // A backslash escapes any one character but a line terminator; an unescaped quote closes.
  const quotedEnd = (start: number, quote: string): number => {
    if (start < (unclosedBefore.get(quote) ?? -1)) return -1;
    for (let index = start + 1; index < source.length; index += 1) {
      const character = source[index] as string;
      if (character === quote) return index + 1;
      if (character !== "\\") continue;
      if (index + 1 >= source.length || lineTerminator.test(source[index + 1] as string)) { unclosedBefore.set(quote, index); return -1; }
      index += 1;
    }
    unclosedBefore.set(quote, source.length);
    return -1;
  };
  const lineEnd = (start: number): number => {
    const newline = source.indexOf("\n", start);
    return newline < 0 ? source.length : newline;
  };
  let start = 0;
  while (start < source.length) {
    const character = source[start] as string;
    let end = -1;
    if (source.startsWith("<!--", start)) end = delimitedEnd(start, "<!--", "-->");
    else if (source.startsWith("/*", start)) end = delimitedEnd(start, "/*", "*/");
    else if (source.startsWith("//", start) || (hashComment && character === "#")) end = lineEnd(start);
    else if (character === "`" || character === '"' || character === "'") end = quotedEnd(start, character);
    if (end < 0) {
      plainToken.lastIndex = start;
      end = start + (plainToken.exec(source)?.[0].length ?? 1);
    }
    yield [start, end];
    start = end;
  }
}

/** Return escaped, theme-tokenized HTML suitable for a code element. Linear in the source's length. */
export function highlightCode(source: string, requestedLanguage = ""): string {
  const language = languageName(requestedLanguage);
  let html = "";
  for (const [start, end] of tokens(source, commentLanguages.has(language))) {
    const token = source.slice(start, end);
    const kind = tokenClass(token, language, source, start);
    const escaped = escapeHtml(token);
    html += kind ? `<span class="tok-${kind}">${escaped}</span>` : escaped;
  }
  return html;
}

interface DiffLine {
  kind: "add" | "context" | "delete" | "meta";
  /** On a hunk's header row: its `diffHunkId`, which a "discard this change" request names. */
  hunk?: string;
  /** MultiCode's own words about the file, not a line of it. */
  note?: true;
  oldLine?: number;
  newLine?: number;
  text: string;
}

interface DiffFile {
  path: string;
  lines: DiffLine[];
}

const fileKinds = new Map([["100755", "executable file"], ["120000", "symbolic link"], ["160000", "submodule"]]);

/** What a file's extended header says of its mode or kind, which its lines don't show; undefined when that is ordinary. */
function modeNote(line: string, oldMode: string | undefined): string | undefined {
  const [, change, mode = ""] = /^(new file mode|deleted file mode|new mode) (\d{6})$/.exec(line) ?? /^(index) \S+ (120000)$/.exec(line) ?? [];
  if (change === "new mode") return mode === "100755" ? "Made executable" : oldMode === "100755" ? "No longer executable" : `Mode changed from ${oldMode ?? "?"} to ${mode}`;
  const kind = fileKinds.get(mode);
  if (!change || !kind) return undefined;
  if (change === "index") return "Symbolic link: this is where it points";
  return change === "new file mode" ? `New ${kind}` : `Deleted ${kind}`;
}

function parseWorkspaceDiff(source: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let oldLine = 0;
  let newLine = 0;
  // Inside a hunk, `--- ` and `+++ ` are a removed `-- ` line and an added `++ ` line, not file headers.
  let inHunk = false;
  let oldMode: string | undefined;
  // Keyed by line index: diffHunks splits on "\n" and drops a trailing "\r", so its lines are these lines.
  const hunkIds = new Map(diffHunks(source).map((hunk) => [hunk.start, hunk.id]));
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const filePath = diffHeaderPath(line);
    if (filePath !== undefined) {
      current = { path: filePath, lines: [] };
      files.push(current);
      inHunk = false;
      oldMode = undefined;
      continue;
    }
    if (!current) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      const id = hunkIds.get(index);
      current.lines.push({ kind: "meta", text: (hunk[3] as string).trim() || line, ...(id ? { hunk: id } : {}) });
      continue;
    }
    if (!inHunk) {
      oldMode = /^old mode (\d{6})$/.exec(line)?.[1] ?? oldMode;
      const note = modeNote(line, oldMode);
      if (note) { current.lines.push({ kind: "meta", note: true, text: note }); continue; }
    }
    if (!inHunk && /^(?:index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |rename (?:from|to) )/.test(line)) continue;
    if (line.startsWith("+")) current.lines.push({ kind: "add", newLine: newLine++, text: line.slice(1) });
    else if (line.startsWith("-")) current.lines.push({ kind: "delete", oldLine: oldLine++, text: line.slice(1) });
    else if (line.startsWith(" ")) current.lines.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
    else if (line === "\\ No newline at end of file") current.lines.push({ kind: "meta", text: line });
  }
  return files.filter((file) => file.lines.length > 0);
}

/** Render a bounded, escaped unified-diff preview for the webview. */
export function renderWorkspaceDiff(source: string, maxLines = 800): string {
  const files = parseWorkspaceDiff(source);
  if (!files.length) return "";
  let remaining = maxLines;
  let truncated = false;
  const sections: string[] = [];
  for (const file of files) {
    if (remaining <= 0) { truncated = true; break; }
    const language = languageForPath(file.path);
    // Characters that draw nothing or reorder the ones around them would show another line than the file holds.
    const code = (text: string) => highlightCode(spellOutHiddenInText(text), language);
    const visible = file.lines.slice(0, remaining);
    remaining -= visible.length;
    if (visible.length < file.lines.length) truncated = true;
    const rows = visible.map((line) => {
      if (line.kind === "meta") return `<div class="diff-line diff-meta"${line.hunk ? ` data-hunk="${line.hunk}"` : ""}><span class="diff-gutter"></span><span class="diff-gutter"></span><code>${line.note ? escapeHtml(line.text) : code(line.text)}</code></div>`;
      const marker = line.kind === "add" ? "+" : line.kind === "delete" ? "−" : "";
      return `<div class="diff-line diff-${line.kind}"><span class="diff-marker">${marker}</span><span class="diff-gutter">${line.oldLine ?? ""}</span><span class="diff-gutter">${line.newLine ?? ""}</span><code>${code(line.text)}</code></div>`;
    }).join("");
    sections.push(`<section class="diff-file-preview" data-path="${escapeHtml(file.path)}"><div class="diff-file-heading">${escapeHtml(spellOutHidden(file.path))}</div><div class="diff-lines">${rows}</div></section>`);
  }
  if (truncated) sections.push('<div class="diff-preview-truncated">Preview truncated. Open Source Control to review the complete diff.</div>');
  return sections.join("");
}
