import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Chalk } from "chalk";
import { describe, expect, it } from "vitest";
import { guardConsole, terminalSafe } from "./terminal-output.js";
import { accent } from "./tui/theme.js";

const source = fileURLToPath(new URL(".", import.meta.url));

describe("everything the CLI prints", () => {
  it("keeps MultiCode's own colours at every depth, nested ones too", () => {
    for (const level of [0, 1, 2, 3] as const) {
      const chalk = new Chalk({ level });
      for (const text of [
        chalk.bold.cyan(`invite ${chalk.dim("quiet")} on`), `${chalk.green("✓")} ${chalk.yellow("!")} ${chalk.red("✗")}`,
        chalk.dim.strikethrough("done"), chalk.hex(accent)("code"), chalk.italic("one\ntwo\tthree"),
      ]) expect(terminalSafe(text)).toBe(text);
    }
  });

  it("drops every other control sequence and character, and closes a style left on", () => {
    const { bold, dim } = new Chalk({ level: 3 });
    expect(terminalSafe(`${bold("name")} \u001b[2J\u001b[8mhidden\u001b[0m \u001b]52;c;ZXZpbA==\u0007\u001b]0;title\u001b\\\u009b1Aend\u0008\r!`)).toBe(`${bold("name")} hidden end\n!`);
    // A style can't be used to put a sequence back together, nor to leave what follows unreadable.
    expect(terminalSafe("a\u001b\u001b[2m[2J")).toBe("a\u001b[2m[2J\u001b[22m");
    expect(terminalSafe(dim(".env\u001b[2m"))).toMatch(/\u001b\[22m$/);
  });

  it("guards console, formatting what it is given as before", () => {
    const written: unknown[][] = [];
    const print = (...values: unknown[]) => { written.push(values); };
    const target = { log: print, info: print, warn: print, error: print, debug: print } as unknown as Console;
    guardConsole(target);
    target.log("100% of %s", "a\u001b[2Jb");
    target.error(new Error("bad \u001b]0;x\u0007name").message);
    target.warn();
    expect(written).toEqual([["100% of ab"], ["bad name"], [""]]);
  });

  it("goes through the guard: index.ts sets it up, and nothing writes to the terminal around it", async () => {
    expect(await readFile(path.join(source, "index.ts"), "utf8")).toMatch(/^guardConsole\(\);$/m);
    const writers: string[] = [];
    for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (/\bstd(?:out|err)\.write\b/.test(await readFile(file, "utf8"))) writers.push(path.relative(source, file).replaceAll("\\", "/"));
    }
    // JSON lines a program reads (doctor's agent-login, index's receive-handoff). Anything else belongs in writeTerminal.
    expect(writers.sort()).toEqual(["doctor.ts", "index.ts", "terminal-output.ts"]);
  });
});
