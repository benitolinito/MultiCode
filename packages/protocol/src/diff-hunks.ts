import { createHash } from "node:crypto";

/**
 * The hunks of a unified diff, each with an ID that names it by content. The extension tags each hunk it shows with
 * its ID; a reviewer's "discard this change" sends the ID back, and the host reverts only a hunk of its own current
 * diff with that ID. So a request can only ever undo a change that is really there: never write text of its own.
 */
export interface DiffHunk {
  /** The file's path after the change, from the `diff --git a/<old> b/<new>` header. */
  path: string;
  /** The `@@ -a,b +c,d @@` line. */
  header: string;
  /** 22 base64url characters; see `diffHunkId`. */
  id: string;
  /** The hunk's lines in `text.split("\n")`, header included, end exclusive. */
  start: number;
  end: number;
  /** Lines from the file's `diff --git` header up to its first hunk: the patch header a single-hunk patch needs. */
  fileHeader: { start: number; end: number };
}

/**
 * The new path in a `diff --git a/<old> b/<new>` header: the last ` b/` that leaves a path after it, found without a
 * backtracking regex (quadratic in a long line).
 */
export function diffHeaderPath(line: string): string | undefined {
  const prefix = "diff --git a/";
  if (!line.startsWith(prefix) || /[\r\n\u2028\u2029]/.test(line)) return undefined;
  const separator = line.lastIndexOf(" b/", line.length - 4);
  return separator > prefix.length ? line.slice(separator + 3) : undefined;
}

/**
 * A hunk's ID: a hash of its path and lines. Trailing whitespace and trailing blank lines don't count, so a diff whose
 * end was trimmed for display names the same hunk as the host's untrimmed one.
 */
export function diffHunkId(path: string, lines: readonly string[]): string {
  const normalized = lines.map((line) => line.trimEnd());
  while (normalized.length && !normalized.at(-1)) normalized.pop();
  return createHash("sha256").update(`${path}\n${normalized.join("\n")}`, "utf8").digest("base64url").slice(0, 22);
}

/** Every hunk in `text`, in order. Hunks before any `diff --git` header are skipped, as the preview skips them. */
export function diffHunks(text: string): DiffHunk[] {
  const lines = text.split("\n");
  const hunks: DiffHunk[] = [];
  let path: string | undefined;
  let fileStart = 0;
  let fileHeaderEnd: number | undefined;
  let open: { header: string; start: number } | undefined;
  const close = (end: number) => {
    if (!open || path === undefined || fileHeaderEnd === undefined) return;
    hunks.push({ path, header: open.header, id: diffHunkId(path, lines.slice(open.start, end)), start: open.start, end, fileHeader: { start: fileStart, end: fileHeaderEnd } });
    open = undefined;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] as string).replace(/\r$/, "");
    const filePath = diffHeaderPath(line);
    if (filePath !== undefined) {
      close(index);
      path = filePath; fileStart = index; fileHeaderEnd = undefined;
      continue;
    }
    if (path === undefined) continue;
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      close(index);
      fileHeaderEnd ??= index;
      open = { header: line, start: index };
      continue;
    }
    // Inside a hunk only these lines belong to it; anything else (a blank line between sections) ends it.
    if (open && !/^[ +\-\\]/.test(line) && line !== "") close(index);
  }
  close(lines.length);
  return hunks;
}
