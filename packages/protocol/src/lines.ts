/** The part of a Node readable stream readLines needs, so this module works without Node's types. */
interface LineSource {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  once(event: "end" | "close" | "error", listener: () => void): unknown;
  off(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  pause(): unknown;
}

/**
 * Calls `onLine` with each line of `source`, and `onEnd` once the stream has ended (after a last line without a
 * newline). A line ends at a newline byte only, as JSON lines, JSON-RPC and MCP over stdio are framed: Node's
 * readline also ends one at U+2028, U+2029 and a lone carriage return, which JSON lets a string carry, and so cuts a
 * message in two. A carriage return before the newline is dropped. Returns a function that stops reading.
 */
export function readLines(source: LineSource, onLine: (line: string) => void, onEnd: () => void = () => undefined): () => void {
  // A character can be split across two chunks; the decoder holds its first bytes.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  /** The line so far, in pieces: joined once, so a long line isn't copied again for every chunk. */
  let pieces: string[] = [];
  let ended = false;
  const line = (last: string) => {
    const text = pieces.length ? pieces.join("") + last : last;
    pieces = [];
    onLine(text.endsWith("\r") ? text.slice(0, -1) : text);
  };
  const data = (chunk: Uint8Array | string) => {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n"); end >= 0 && !ended; end = text.indexOf("\n", start)) {
      line(text.slice(start, end));
      start = end + 1;
    }
    if (start < text.length) pieces.push(start ? text.slice(start) : text);
  };
  const finish = () => {
    if (ended) return;
    const rest = decoder.decode();
    if (rest) pieces.push(rest);
    if (pieces.length) line("");
    ended = true;
    onEnd();
  };
  source.on("data", data);
  source.once("end", finish);
  // A stream destroyed early closes without ending, and a read error is the end of what can be read.
  source.once("close", finish);
  source.once("error", finish);
  return () => {
    ended = true;
    source.off("data", data);
    source.pause();
  };
}
