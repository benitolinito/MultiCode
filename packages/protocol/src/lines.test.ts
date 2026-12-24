import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readLines } from "./lines.js";

async function linesOf(chunks: ReadonlyArray<string | Buffer>): Promise<string[]> {
  const source = new PassThrough();
  const lines: string[] = [];
  const ended = new Promise<void>((resolve) => { readLines(source, (line) => lines.push(line), resolve); });
  for (const chunk of chunks) source.write(chunk);
  source.end();
  await ended;
  return lines;
}

describe("readLines", () => {
  it("ends a line at a newline only, not at the other characters JSON lets a string carry", async () => {
    const messages = ["\u2028", "\u2029", "\u0085", "\u000b", "\r"].map((character) => `{"text":"a${character}b"}`);
    expect(await linesOf([`${messages.join("\n")}\n`])).toEqual(messages);
  });

  it("joins a line and a character split across chunks, drops a carriage return, and gives the last line", async () => {
    const bytes = Buffer.from("one é\u2028 two\r\n\nthree");
    expect(await linesOf([...bytes].map((byte) => Buffer.from([byte])))).toEqual(["one é\u2028 two", "", "three"]);
    expect(await linesOf([])).toEqual([]);
  });

  it("stops when told to, in the middle of a chunk too", async () => {
    const source = new PassThrough();
    const lines: string[] = [];
    let ends = 0;
    const stop = readLines(source, (line) => { lines.push(line); if (line === "two") stop(); }, () => { ends += 1; });
    source.write("one\ntwo\nthree\n");
    source.end("four\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toEqual(["one", "two"]);
    expect(ends).toBe(0);
  });
});
