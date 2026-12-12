import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { quoteWindowsArgument, resolveWindowsCommand, windowsEnvironmentValue, windowsLaunch } from "./windows-spawn.js";

/** How the Microsoft C runtime splits a command line into argv (CommandLineToArgvW's rules). */
function parseWindowsCommandLine(line: string): string[] {
  const args: string[] = [];
  let current = "", inQuotes = false, started = false, index = 0;
  while (index < line.length) {
    const character = line[index];
    if (character === "\\") {
      let count = 0;
      while (line[index] === "\\") { count += 1; index += 1; }
      if (line[index] === "\"") {
        current += "\\".repeat(count >> 1);
        if (count & 1) { current += "\""; index += 1; }
      } else current += "\\".repeat(count);
      started = true;
      continue;
    }
    if (character === "\"") { inQuotes = !inQuotes; started = true; index += 1; continue; }
    if ((character === " " || character === "\t") && !inQuotes) {
      if (started) { args.push(current); current = ""; started = false; }
      index += 1;
      continue;
    }
    current += character;
    started = true;
    index += 1;
  }
  if (started) args.push(current);
  return args;
}

/** What cmd.exe acts on outside a quoted run: a quote would start one, where `^` no longer escapes. */
const cmdSpecial = "\"&|<>()^%!";

/** One cmd.exe parse of a line whose specials are all caret-escaped: no quoted runs, so each `^x` is `x`. */
function cmdParse(line: string): string {
  const bare = line.replace(/\^./g, "");
  for (const character of bare) expect(cmdSpecial.includes(character), `unescaped ${character} in ${line}`).toBe(false);
  return line.replace(/\^(.)/g, "$1");
}

const awkward = [
  "app-server",
  "-c",
  "default_permissions=\"multicode-room\"",
  "permissions.multicode-room.filesystem={ \"C:\\\\Users\\\\Bob (Work)\\\\.multicode\" = \"none\", \":project_roots\" = { \"**/.env\" = \"none\" } }",
  "C:\\path with spaces\\",
  "trailing\\\\",
  "a\\\"b",
  "100% & | < > ^ ! ` ; , ? * [x]",
  "%PATH%",
  "",
  "café",
  "--stdio",
];

describe("resolveWindowsCommand", () => {
  const files = (...names: string[]) => (candidate: string) => names.includes(candidate);

  it("finds npm's codex.cmd shim from the bare name, as spawn alone would not", () => {
    const environment = { Path: "C:\\Windows\\System32;C:\\Users\\Bob\\AppData\\Roaming\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS" };
    expect(resolveWindowsCommand("codex", environment, files("C:\\Users\\Bob\\AppData\\Roaming\\npm\\codex.cmd", "C:\\Users\\Bob\\AppData\\Roaming\\npm\\codex"))).toBe("C:\\Users\\Bob\\AppData\\Roaming\\npm\\codex.cmd");
  });

  it("takes the first PATH directory, and PATHEXT's order within one", () => {
    const environment = { PATH: "C:\\a;\"C:\\b\"", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(resolveWindowsCommand("codex", environment, files("C:\\b\\codex.exe", "C:\\a\\codex.cmd"))).toBe("C:\\a\\codex.cmd");
    expect(resolveWindowsCommand("codex", environment, files("C:\\b\\codex.cmd", "C:\\b\\codex.exe"))).toBe("C:\\b\\codex.exe");
    // A .js or .vbs in PATHEXT is not something this launcher runs.
    expect(resolveWindowsCommand("codex", { PATH: "C:\\a", PATHEXT: ".JS;.CMD" }, files("C:\\a\\codex.js", "C:\\a\\codex.cmd"))).toBe("C:\\a\\codex.cmd");
  });

  it("completes a configured path, keeps one with an extension, and never looks in the workspace", () => {
    expect(resolveWindowsCommand("C:\\tools\\codex", {}, files("C:\\tools\\codex.cmd"))).toBe("C:\\tools\\codex.cmd");
    expect(resolveWindowsCommand("C:\\tools\\codex.exe", {}, files("C:\\tools\\codex.exe"))).toBe("C:\\tools\\codex.exe");
    expect(resolveWindowsCommand("codex", { PATH: ".;bin" }, () => true)).toBeUndefined();
    expect(resolveWindowsCommand("codex", { PATH: "C:\\a" }, () => false)).toBeUndefined();
  });

  it("reads environment variables whatever their case", () => {
    expect(windowsEnvironmentValue({ Path: "x" }, "PATH")).toBe("x");
    expect(windowsEnvironmentValue({ COMSPEC: "y" }, "ComSpec")).toBe("y");
  });
});

describe("windowsLaunch", () => {
  it("runs an .exe directly, and a missing command as given so spawn reports it", () => {
    expect(windowsLaunch("codex", ["app-server"], { PATH: "C:\\bin" }, (candidate) => candidate === "C:\\bin\\codex.exe")).toEqual({ file: "C:\\bin\\codex.exe", args: ["app-server"], windowsVerbatimArguments: false });
    expect(windowsLaunch("codex", ["app-server"], { PATH: "C:\\bin" }, () => false)).toEqual({ file: "codex", args: ["app-server"], windowsVerbatimArguments: false });
  });

  it("runs a .cmd shim through cmd.exe, so every argument reaches Codex unchanged after cmd and the shim's %* parse it", () => {
    const shim = "C:\\Users\\Bob (Work)\\npm\\codex.cmd";
    const launch = windowsLaunch("codex", awkward, { PATH: "C:\\Users\\Bob (Work)\\npm", ComSpec: "C:\\Windows\\system32\\cmd.exe" }, (candidate) => candidate === shim);
    expect(launch.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(launch.windowsVerbatimArguments).toBe(true);
    const [d, s, c, quoted] = launch.args;
    expect([d, s, c]).toEqual(["/d", "/s", "/c"]);
    // /s drops the outer quotes; cmd parses the line once, then the shim's line again after expanding %*.
    const line = cmdParse((quoted ?? "").slice(1, -1));
    expect(line.startsWith(`${shim} `)).toBe(true);
    const percentStar = line.slice(shim.length + 1);
    expect(parseWindowsCommandLine(cmdParse(percentStar))).toEqual(awkward);
  });

  it("quotes each argument for the C runtime", () => {
    for (const argument of awkward) expect(parseWindowsCommandLine(quoteWindowsArgument(argument))).toEqual([argument]);
    expect(quoteWindowsArgument("a b\\")).toBe("\"a b\\\\\"");
    expect(quoteWindowsArgument("a\\\"b")).toBe("\"a\\\\\\\"b\"");
  });

  // Only Windows has cmd.exe and batch files: this is the real round trip the simulation above stands in for.
  it.runIf(process.platform === "win32")("passes awkward arguments through a real npm-style shim unchanged", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-windows-spawn-"));
    await writeFile(path.join(directory, "echo-args.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    await writeFile(path.join(directory, "echo-args.cmd"), `@"${process.execPath}" "%~dp0echo-args.js" %*\r\n`);
    const launch = windowsLaunch("echo-args", awkward, { ...process.env, PATH: `${directory};${process.env.PATH ?? ""}` });
    const output = await new Promise<string>((resolve, reject) => {
      execFile(launch.file, launch.args, { windowsVerbatimArguments: launch.windowsVerbatimArguments, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    expect(JSON.parse(output)).toEqual(awkward);
  });
});
