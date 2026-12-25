/** The `diff --git` header line. Pure: the room reducer reads patches with it in the browser. */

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

/** `side` of a header as git writes it: a path holding quotes, backslashes or control characters is quoted, so the line stays one line that reads one way. */
const headerPath = (side: string): string => !/["\\\p{Cc}\u2028\u2029]/u.test(side) ? side : `"${side.replace(/["\\\p{Cc}\u2028\u2029]/gu, (character) =>
  character === '"' || character === "\\" ? `\\${character}` : [...new TextEncoder().encode(character)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join(""))}"`;

/** The header of a patch from `oldPath` to `newPath`, which `diffHeaderPath` reads back. */
export const diffHeader = (oldPath: string, newPath: string): string => `diff --git ${headerPath(`a/${oldPath}`)} ${headerPath(`b/${newPath}`)}`;
