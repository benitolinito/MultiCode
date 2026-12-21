import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type KillableProcess, WindowsCommandLineTooLong, killProcessTree, npmShimTarget, quoteWindowsArgument, resolveWindowsCommand, windowsEnvironmentValue, windowsLaunch } from "./windows-spawn.js";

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
  it("runs an .exe directly, and fails a missing command as spawn would rather than let Windows look in the workspace", () => {
    expect(windowsLaunch("codex", ["app-server"], { PATH: "C:\\bin" }, { exists: (candidate) => candidate === "C:\\bin\\codex.exe" })).toEqual({ file: "C:\\bin\\codex.exe", args: ["app-server"], windowsVerbatimArguments: false });
    // A codex.exe in the working directory is not on PATH, so the bare name must not reach spawn.
    expect(() => windowsLaunch("codex", ["app-server"], { PATH: "C:\\bin" }, { exists: (candidate) => !candidate.startsWith("C:\\bin\\") })).toThrow(expect.objectContaining({ code: "ENOENT", syscall: "spawn codex", message: "spawn codex ENOENT" }));
    // A path is never looked up in the working directory, so a missing one still goes to spawn to report.
    expect(windowsLaunch("C:\\tools\\codex", ["app-server"], {}, { exists: () => false })).toEqual({ file: "C:\\tools\\codex", args: ["app-server"], windowsVerbatimArguments: false });
  });

  it("runs a batch file that is not an npm shim through cmd.exe, so every argument reaches Codex unchanged after cmd and the shim's %* parse it", () => {
    const shim = "C:\\Users\\Bob (Work)\\npm\\codex.cmd";
    const launch = windowsLaunch("codex", awkward, { PATH: "C:\\Users\\Bob (Work)\\npm", ComSpec: "C:\\Windows\\system32\\cmd.exe" }, { exists: (candidate) => candidate === shim, readText: () => "@echo off\r\ncall \"%~dp0real-codex.bat\" %*\r\n" });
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

  // Only Windows has cmd.exe and batch files: these are the real round trips the simulations above stand in for.
  it.runIf(process.platform === "win32")("passes awkward arguments unchanged through a real npm-style shim, started without cmd.exe, and through cmd.exe", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-windows-spawn-"));
    const echo = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
    await writeFile(path.join(directory, "echo-args.js"), echo);
    await writeFile(path.join(directory, "echo-args.cmd"), `@"${process.execPath}" "%~dp0echo-args.js" %*\r\n`);
    // Not a shape npmShimTarget knows (node runs a .txt as CommonJS), so it goes through cmd.exe.
    await writeFile(path.join(directory, "echo-other.txt"), echo);
    await writeFile(path.join(directory, "echo-other.cmd"), `@"${process.execPath}" "%~dp0echo-other.txt" %*\r\n`);
    const environment = { ...process.env, PATH: `${directory};${process.env.PATH ?? ""}` };
    const run = (launch: ReturnType<typeof windowsLaunch>) => new Promise<string>((resolve, reject) => {
      execFile(launch.file, launch.args, { windowsVerbatimArguments: launch.windowsVerbatimArguments, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    const npmStyle = windowsLaunch("echo-args", awkward, environment);
    expect(npmStyle).toMatchObject({ file: process.execPath, windowsVerbatimArguments: false });
    expect(JSON.parse(await run(npmStyle))).toEqual(awkward);
    const other = windowsLaunch("echo-other", awkward, environment);
    expect(other.windowsVerbatimArguments).toBe(true);
    expect(JSON.parse(await run(other))).toEqual(awkward);
  });

  it("refuses a command line Windows would refuse, saying which limit and why", () => {
    const npm = "C:\\npm";
    const files = (...names: string[]) => (candidate: string) => names.includes(candidate);
    const long = ["app-server", ...Array.from({ length: 40 }, (_unused, index) => `-c=permissions.multicode-room.filesystem."C:\\work\\pkg${index}\\.git" = "read" ${"x".repeat(200)}`), "--stdio"];
    // Through cmd.exe (not an npm shim): about 10 k characters with the double escaping, over cmd.exe's 8191.
    const cmd = () => windowsLaunch("codex", long, { PATH: npm }, { exists: files(`${npm}\\codex.cmd`), readText: () => "@call other.bat %*" });
    expect(cmd).toThrow(WindowsCommandLineTooLong);
    expect(cmd).toThrow(/through cmd\.exe is \d+ characters, and cmd\.exe allows 8191\. MultiCode starts npm's shims without cmd\.exe/);
    // The same arguments started directly fit easily.
    const node = "C:\\Program Files\\nodejs\\node.exe";
    const script = `${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    const direct = windowsLaunch("codex", long, { PATH: `${npm};C:\\Program Files\\nodejs` }, { exists: files(`${npm}\\codex.cmd`, node, script), readText: () => npmShim });
    expect(direct).toEqual({ file: node, args: [script, ...long], windowsVerbatimArguments: false });
    // Past CreateProcess's 32766 even without cmd.exe.
    const huge = [...long, ...long, ...long, ...long];
    expect(() => windowsLaunch("C:\\bin\\codex.exe", huge, {}, { exists: files("C:\\bin\\codex.exe") })).toThrow(/^The command line to start C:\\bin\\codex\.exe is \d+ characters, and Windows allows 32766$/);
  });
});

// What npm 7+ (cmd-shim 4+) writes for a package whose bin is a Node script.
const npmShim = [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  "IF EXIST \"%dp0%\\node.exe\" (", "  SET \"_prog=%dp0%\\node.exe\"", ") ELSE (", "  SET \"_prog=node\"", "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*", "",
].join("\r\n");

describe("npmShimTarget", () => {
  const npm = "C:\\Users\\Ada\\AppData\\Roaming\\npm";
  const shim = `${npm}\\codex.cmd`;
  const script = `${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`;
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const environment = { Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs" };
  const files = (...names: string[]) => (candidate: string) => names.includes(candidate);

  it("starts the script of npm's current shim with node from PATH, or the node.exe beside the shim", () => {
    expect(npmShimTarget(shim, environment, { exists: files(script, node), readText: () => npmShim })).toEqual({ file: node, args: [script] });
    expect(npmShimTarget(shim, environment, { exists: files(script, node, `${npm}\\node.exe`), readText: () => npmShim })).toEqual({ file: `${npm}\\node.exe`, args: [script] });
  });

  it("reads npm 6's and pnpm's shims, and an explicit node", () => {
    const npm6 = "@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n) ELSE (\r\n  @SETLOCAL\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  \"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n)";
    expect(npmShimTarget(shim, environment, { exists: files(script, node), readText: () => npm6 })).toEqual({ file: node, args: [script] });
    const pnpmScript = "C:\\pnpm\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js";
    const pnpm = "@SETLOCAL\r\n@IF NOT DEFINED NODE_PATH (\r\n  @SET \"NODE_PATH=C:\\pnpm\\node_modules\"\r\n)\r\n@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n) ELSE (\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  \"%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n)";
    expect(npmShimTarget("C:\\pnpm\\codex.CMD", environment, { exists: files(pnpmScript, node), readText: () => pnpm })).toEqual({ file: node, args: [pnpmScript] });
    // The test suites' own fakes name node.exe outright.
    const fake = "C:\\tmp\\fake\\codex.js";
    expect(npmShimTarget("C:\\tmp\\fake\\codex.cmd", environment, { exists: files(fake, "D:\\node\\node.exe"), readText: () => "@\"D:\\node\\node.exe\" \"%~dp0codex.js\" %*\r\n" })).toEqual({ file: "D:\\node\\node.exe", args: [fake] });
  });

  it("starts the program of a shim for a native bin", () => {
    const exe = `${npm}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const native = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n";
    expect(npmShimTarget(`${npm}\\claude.cmd`, environment, { exists: files(exe), readText: () => native })).toEqual({ file: exe, args: [] });
  });

  it("leaves anything else to cmd.exe: another batch file, a missing script or node, an unknown variable", () => {
    expect(npmShimTarget(shim, environment, { exists: () => true, readText: () => "@call \"%~dp0other.bat\" %*" })).toBeUndefined();
    expect(npmShimTarget(shim, environment, { exists: files(node), readText: () => npmShim })).toBeUndefined();
    expect(npmShimTarget(shim, { Path: "C:\\Windows\\System32" }, { exists: files(script), readText: () => npmShim })).toBeUndefined();
    expect(npmShimTarget(shim, environment, { exists: () => true, readText: () => "@node \"%APPDATA%\\codex.js\" %*" })).toBeUndefined();
    // A shim passing node flags (from a `#!/usr/bin/env node --flag` bin): cmd.exe runs it, so the flags are kept.
    expect(npmShimTarget(shim, environment, { exists: files(script, node), readText: () => npmShim.replace("\"%_prog%\"  ", "\"%_prog%\" --max-old-space-size=4096 ") })).toBeUndefined();
    expect(npmShimTarget(shim, environment, { exists: () => true, readText: () => undefined })).toBeUndefined();
  });
});

describe("killProcessTree", () => {
  const child = (pid: number | undefined, exitCode: number | null = null) => {
    const kills: Array<NodeJS.Signals | undefined> = [];
    const process: KillableProcess = { pid, exitCode, signalCode: null, kill: (signal) => { kills.push(signal); return true; } };
    return { process, kills };
  };
  const taskkill = () => {
    const calls: Array<{ file: string; args: string[]; cwd: string }> = [];
    const emitter = new EventEmitter();
    return { calls, emitter, spawnTaskkill: (file: string, args: string[], cwd: string) => { calls.push({ file, args, cwd }); return emitter; } };
  };

  it("runs taskkill /T /F on the child's pid on Windows, and kills the child alone only if taskkill fails", () => {
    const { process, kills } = child(42);
    const fake = taskkill();
    killProcessTree(process, "SIGTERM", { platform: "win32", environment: { SystemRoot: "C:\\Windows" }, spawnTaskkill: fake.spawnTaskkill });
    // In System32, not the workspace: taskkill may run on after the host exits, and would keep the checkout busy.
    expect(fake.calls).toEqual([{ file: "C:\\Windows\\System32\\taskkill.exe", args: ["/pid", "42", "/T", "/F"], cwd: "C:\\Windows\\System32" }]);
    fake.emitter.emit("exit", 0);
    expect(kills).toEqual([]);
    fake.emitter.emit("exit", 128);
    expect(kills).toEqual(["SIGTERM"]);
    fake.emitter.emit("error", new Error("spawn taskkill.exe ENOENT"));
    expect(kills).toEqual(["SIGTERM", "SIGTERM"]);
  });

  it("kills the child directly elsewhere, and once it has exited or never started", () => {
    for (const [platform, pid, exitCode] of [["linux", 42, null], ["darwin", 42, null], ["win32", undefined, null], ["win32", 42, 0]] as const) {
      const { process, kills } = child(pid, exitCode);
      const fake = taskkill();
      killProcessTree(process, "SIGKILL", { platform, spawnTaskkill: fake.spawnTaskkill });
      expect(fake.calls).toEqual([]);
      expect(kills).toEqual(["SIGKILL"]);
    }
  });
});
