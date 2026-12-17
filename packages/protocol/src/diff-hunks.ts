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

/** Git's C-style quoting of a path (`"caf\303\251"`, used for non-ASCII and special characters), undone. */
function unquoteGitPath(quoted: string): string | undefined {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) return undefined;
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const input = new TextEncoder().encode(quoted.slice(1, -1));
  const bytes: number[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const byte = input[index] as number;
    if (byte === 34) return undefined;
    if (byte !== 92) { bytes.push(byte); continue; }
    const next = String.fromCharCode(input[index + 1] ?? 0);
    if (/[0-3]/.test(next)) {
      const octal = String.fromCharCode(...input.subarray(index + 1, index + 4));
      if (!/^[0-3][0-7]{2}$/.test(octal)) return undefined;
      bytes.push(Number.parseInt(octal, 8));
      index += 3;
    } else if (escapes[next] !== undefined) {
      bytes.push(escapes[next]);
      index += 1;
    } else return undefined;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * The new path in a `diff --git a/<old> b/<new>` header: the last ` b/` that leaves a path after it, found without a
 * backtracking regex (quadratic in a long line). Git quotes a path with non-ASCII or special characters
 * (`"b/caf\303\251"`); that one is unquoted.
 */
export function diffHeaderPath(line: string): string | undefined {
  if (!line.startsWith("diff --git ") || /[\r\n\u2028\u2029]/.test(line)) return undefined;
  if (line.endsWith('"')) {
    // Inside a quoted path a quote is escaped, so the last ` "b/` starts the new path.
    const separator = line.lastIndexOf(' "b/');
    const path = separator > 10 ? unquoteGitPath(line.slice(separator + 1)) : undefined;
    return path?.startsWith("b/") && path.length > 2 ? path.slice(2) : undefined;
  }
  const prefix = /^diff --git (?:a\/|"a\/)/.exec(line)?.[0];
  if (!prefix) return undefined;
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
  /** A rename or copy: one hunk of it can't be undone alone (reversing the patch would rename the file back too). */
  let moved = false;
  let open: { header: string; start: number } | undefined;
  const close = (end: number) => {
    if (!open || path === undefined || fileHeaderEnd === undefined || moved) { open = undefined; return; }
    hunks.push({ path, header: open.header, id: diffHunkId(path, lines.slice(open.start, end)), start: open.start, end, fileHeader: { start: fileStart, end: fileHeaderEnd } });
    open = undefined;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] as string).replace(/\r$/, "");
    const filePath = diffHeaderPath(line);
    if (filePath !== undefined) {
      close(index);
      path = filePath; fileStart = index; fileHeaderEnd = undefined; moved = false;
      continue;
    }
    if (path === undefined) continue;
    if (fileHeaderEnd === undefined && /^(?:rename|copy) from /.test(line)) moved = true;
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
