import { readlinkSync } from "node:fs";
import path from "node:path";

interface WorkspaceFileReference {
  file: string;
  line?: number;
  column?: number;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Schemes VS Code dispatches itself, so `command:12` is never read as a file named `command`. */
const dispatchedSchemes = /^(?:command|vscode(?:-[a-z]+)?)$/i;

/**
 * Whether a link target that starts like a URL scheme (`x:`) names a file instead: a Windows
 * drive path (`C:/repo/a.ts`, its backslash possibly URL-encoded) or a file at the root with a
 * line and column suffix (`README.md:12`, `Makefile:3`). Nothing may follow the line, so no
 * scheme's query or fragment gets through.
 */
export function isSchemeLikeFilePath(href: string): boolean {
  if (/^[A-Za-z]:(?:[\\/]|%5C)/i.test(href)) return true;
  const name = /^([^/\\:?#]+):\d+(?::\d+)?$/.exec(href)?.[1];
  return name !== undefined && !dispatchedSchemes.test(name);
}

/**
 * Whether a link target names a network location: two leading slashes or backslashes in any mix,
 * possibly URL-encoded (`//host/share`, `%5C%5Chost%5Cshare`). On Windows that is a UNC path, and
 * merely resolving one connects to the host and sends it the user's credentials.
 */
export function isNetworkPath(href: string): boolean {
  let target = href.trim();
  try { target = decodeURIComponent(target); } catch { /* A malformed escape cannot decode to a separator. */ }
  return /^[\\/]{2}/.test(target);
}

/** File types an agent's answer names; a list, so `console.log` or `process.env` isn't taken for a file. */
const fileTypes = new Set(("astro bash bat c cc cfg cjs clj cmake conf cpp cs css csv cts cxx dart diff ex exs fs go gql gradle graphql h hbs hpp hs htm html ini "
  + "ipynb java jl js json json5 jsonc jsx kt kts less lock lua m md mdx mjs ml mm mts patch php pl prisma proto ps1 py pyi r rb rs rst sass scala scss sh sol "
  + "sql svelte svg swift tex tf toml ts tsv tsx txt vb vue xml yaml yml zig zsh").split(" "));
/** Libraries named like a file. */
const libraryNames = /^(?:node|next|nuxt|vue|react|express|three|d3|chart|discord|moment|p5|ember|backbone|alpine|ext|socket\.io)\.js$/i;
const lineSuffix = String.raw`:(\d{1,7})(?:([:-])(\d{1,7}))?`;
const codeReference = new RegExp(String.raw`^((?:[A-Za-z]:[\\/]|[\\/])?(?:[\w@.+$()[\]-]+[\\/])*[\w@.+$()[\]-]+)(?:${lineSuffix})?$`);
const textReference = new RegExp(String.raw`(?<![\w@.+$\\/:-])((?:[A-Za-z]:[\\/]|[\\/])?(?:[\w@.+$-]+[\\/])*[\w@.+$-]+)${lineSuffix}(?![\w:/\\-])`, "g");

function referenceHref(file: string, line: string | undefined, separator: string | undefined, second: string | undefined): string | undefined {
  const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  const type = /[^.]\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  if (!type || !fileTypes.has(type) || (!line && libraryNames.test(file))) return undefined;
  const path = file.replaceAll("\\", "/").split("/").map((part, index) => index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join("/");
  return path + (line ? `#L${line}${second ? (separator === ":" ? "C" : "-") + second : ""}` : "");
}

/** The link for inline code that is a file's name or path, with or without a line (`src/app.ts:42`), as agents write them. */
export function fileReferenceHref(code: string): string | undefined {
  if (code.length > 300) return undefined;
  const match = codeReference.exec(code);
  return match ? referenceHref(match[1] as string, match[2], match[3], match[4]) : undefined;
}

/** The `path:line` references in plain text. A name without a line stays text. */
export function textFileReferences(text: string): Array<{ index: number; reference: string; href: string }> {
  return [...text.matchAll(textReference)].flatMap((match) => {
    const href = referenceHref(match[1] as string, match[2], match[3], match[4]);
    return href ? [{ index: match.index, reference: match[0], href }] : [];
  });
}

/** The workspace files a short name such as `session.ts` or `auth/session.ts` can mean, shortest path first. */
export function filesNamed(files: readonly string[], name: string): string[] {
  const wanted = name.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return files.filter((file) => file === wanted || file.endsWith(`/${wanted}`)).sort((a, b) => a.length - b.length);
}

/** Parse a Markdown link target that may point at a workspace file and location. */
export function parseWorkspaceFileReference(href: string): WorkspaceFileReference | undefined {
  const input = href.trim();
  if (!input || input.startsWith("#") || /[\u0000-\u001f]/.test(input)) return undefined;

  let file = input;
  let fragment = "";
  const scheme = /^([A-Za-z][A-Za-z\d+.-]*):/.exec(input)?.[1]?.toLowerCase();
  if (scheme === "file") {
    try {
      const url = new URL(input);
      if (url.hostname && url.hostname !== "localhost") return undefined;
      file = decodeURIComponent(url.pathname);
      fragment = url.hash.slice(1);
      if (/^\/[A-Za-z]:\//.test(file)) file = file.slice(1);
    } catch {
      return undefined;
    }
  } else {
    if (scheme && !isSchemeLikeFilePath(input)) return undefined;
    const hashIndex = file.indexOf("#");
    if (hashIndex >= 0) {
      fragment = file.slice(hashIndex + 1);
      file = file.slice(0, hashIndex);
    }
    const queryIndex = file.indexOf("?");
    if (queryIndex >= 0) file = file.slice(0, queryIndex);
    try { file = decodeURIComponent(file); } catch { return undefined; }
  }

  let line: number | undefined;
  let column: number | undefined;
  const fragmentLocation = /^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/.exec(fragment);
  if (fragmentLocation) {
    line = positiveInteger(fragmentLocation[1]);
    column = positiveInteger(fragmentLocation[2]);
  } else {
    const suffixLocation = /^(.*):(\d+):(\d+)$/.exec(file) ?? /^(.*):(\d+)$/.exec(file);
    if (suffixLocation?.[1]) {
      file = suffixLocation[1];
      line = positiveInteger(suffixLocation[2]);
      column = positiveInteger(suffixLocation[3]);
    }
  }

  if (!file || file.endsWith("/") || file.endsWith("\\") || isNetworkPath(file)) return undefined;
  return { file, ...(line ? { line } : {}), ...(column ? { column } : {}) };
}

function isStrictlyInside(base: string, target: string, paths: typeof path): boolean {
  const relative = paths.relative(base, target);
  return !!relative && relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
}

/**
 * `target` relative to the room root, with `/` separators, when it lies strictly inside the root as written (no
 * symlinks resolved); undefined otherwise. A name that only starts with `..` (`..env`) is inside.
 */
export function roomRelativePath(root: string, target: string, paths: typeof path = path): string | undefined {
  const resolved = paths.resolve(root, target);
  return isStrictlyInside(root, resolved, paths) ? paths.relative(root, resolved).split(paths.sep).join("/") : undefined;
}

/** How many matches the composer's @ picker shows. */
const maxFileMatches = 12;

/**
 * The files the composer's @ picker offers for `query`, best first: an exact file name, then a name that starts
 * with it, a name that contains it, a path that contains it, and last a path that has its characters in order.
 * Shorter paths win ties. With no query, the shallowest files come first.
 */
export function rankFileMatches(files: readonly string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  const score = (file: string): number => {
    if (!needle) return file.split("/").length;
    const lower = file.toLowerCase();
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    if (name === needle) return 0;
    if (name.startsWith(needle)) return 1;
    if (name.includes(needle)) return 2;
    if (lower.includes(needle)) return 3;
    let position = 0;
    for (const character of needle) { position = lower.indexOf(character, position); if (position < 0) return Infinity; position += 1; }
    return 4;
  };
  const ranked = files.map((file) => ({ file, rank: score(file) })).filter((entry) => Number.isFinite(entry.rank));
  return ranked.sort((a, b) => a.rank - b.rank || a.file.length - b.file.length).slice(0, maxFileMatches).map((entry) => entry.file);
}

/** Where the symlink at `target` leads, as `readlink` gives it; undefined for anything that isn't a link. */
export type LinkTarget = (target: string) => string | undefined;

/** LinkTarget on disk. */
export const linkOnDisk: LinkTarget = (target) => { try { return readlinkSync(target); } catch { return undefined; } };

/** A chain of more links than this is a loop, as on most systems. */
const maxLinks = 40;

/**
 * `target` with the symlinks below the room root followed one at a time, or undefined when it or one of them leaves the
 * root. Nothing outside is touched on the way, since on Windows looking at a link to a network share already connects
 * to it. What isn't there stays as written.
 */
export function followLinksInside(root: string, target: string, realpath: (target: string) => string, linkTarget: LinkTarget, paths: typeof path = path): string | undefined {
  const rootOf = (file: string) => {
    const holds = (folder: string) => paths.relative(folder, file) === "" || isStrictlyInside(folder, file, paths);
    if (holds(root)) return root;
    const realRoot = realpath(root);
    return holds(realRoot) ? realRoot : undefined;
  };
  const windows = paths.sep === "\\";
  const names = (file: string) => file.split(windows ? /[\\/]/ : "/").filter((name) => name && name !== ".");
  let base = rootOf(target);
  if (base === undefined) return undefined;
  let at = base, links = 0;
  const rest = names(paths.relative(base, target));
  while (rest.length) {
    const name = rest.shift() as string;
    if (name === "..") {
      if (paths.relative(base, at) === "") return undefined;
      at = paths.dirname(at);
      continue;
    }
    const next = paths.join(at, name), link = linkTarget(next);
    if (link === undefined) { at = next; continue; }
    const steps = names(link);
    // `..` after a name that is a link leads out of the link's target, as walked here, but Windows takes the name back.
    if (++links > maxLinks || (windows && rest.includes(".."))) return undefined;
    if (paths.isAbsolute(link)) {
      // What comes before a `..` says which root this is; from there on it is walked as written.
      const up = steps.indexOf("..");
      if (up >= 0 && windows) return undefined;
      const absolute = up < 0 ? paths.resolve(link) : `/${steps.slice(0, up).join("/")}`;
      base = rootOf(absolute);
      if (base === undefined) return undefined;
      at = base;
      rest.unshift(...names(paths.relative(base, absolute)), ...(up < 0 ? [] : steps.slice(up)));
    } else rest.unshift(...steps);
  }
  return at;
}

/**
 * The real path of a linked file inside the room workspace, or undefined when it lies outside.
 * The target must be inside the workspace as written before it is touched, and so must every link on the way to it, so
 * one that leaves it (a UNC share on Windows) is never resolved on disk. The real path is then checked again.
 * Throws when the file does not exist.
 */
export function resolveWorkspaceFile(root: string, file: string, realpath: (target: string) => string, linkTarget: LinkTarget, paths: typeof path = path): string | undefined {
  const target = paths.resolve(root, file);
  if (followLinksInside(root, target, realpath, linkTarget, paths) === undefined) return undefined;
  const realTarget = realpath(target);
  return isStrictlyInside(realpath(root), realTarget, paths) ? realTarget : undefined;
}

/**
 * A changed file the room names, as a path to open, or undefined when it lies outside the room workspace:
 * as written and, when something is there, once symlinks are resolved. A deleted file has nothing to resolve.
 * `exists` must not follow links, so a dangling link reaches `realpath` and throws.
 */
export function resolveChangedFile(root: string, file: string, realpath: (target: string) => string, linkTarget: LinkTarget, exists: (target: string) => boolean, paths: typeof path = path): string | undefined {
  const target = paths.resolve(root, file);
  if (!isStrictlyInside(root, target, paths) || followLinksInside(root, target, realpath, linkTarget, paths) === undefined) return undefined;
  if (!exists(target)) return target;
  return resolveWorkspaceFile(root, file, realpath, linkTarget, paths) ? target : undefined;
}

/**
 * The `L10-20` fragment for an editor selection (1-based lines), or undefined
 * when nothing is selected. A selection that ends at the start of a line, as
 * a whole-line selection does, does not include that line.
 */
export function selectionLines(selection: { isEmpty: boolean; start: { line: number }; end: { line: number; character: number } }): string | undefined {
  if (selection.isEmpty) return undefined;
  const first = selection.start.line + 1;
  const last = Math.max(first, selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1);
  return first === last ? `L${first}` : `L${first}-${last}`;
}
