import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { agentCommand, execAgentFile } from "./agent-exec.js";

const npm = "C:\\Users\\Ada\\AppData\\Roaming\\npm";
const system = "C:\\Windows\\System32";
const nodeDirectory = "C:\\Program Files\\nodejs";
// What a copied process.env looks like on Windows: `Path`, not `PATH`.
const environment = { Path: `${system};"${npm}";${nodeDirectory}`, PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: `${system}\\cmd.exe` };
const files = (...names: string[]) => (candidate: string) => names.includes(candidate);
const claudeScript = `${npm}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const npmShim = `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n)\r\n`;

describe("agentCommand", () => {
  it("runs the command as given outside Windows", () => {
    expect(agentCommand("claude", ["auth", "status", "--json"], {}, { platform: "linux" })).toEqual({ file: "claude", args: ["auth", "status", "--json"], windowsVerbatimArguments: false });
    expect(agentCommand("/opt/My Tools/claude", ["--version"], {}, { platform: "darwin" })).toEqual({ file: "/opt/My Tools/claude", args: ["--version"], windowsVerbatimArguments: false });
  });

  it("runs an .exe found on Windows directly, and fails a missing command with ENOENT without spawning the bare name", () => {
    const exists = files(`${npm}\\codex.exe`);
    expect(agentCommand("codex", ["login", "status"], environment, { platform: "win32", files: { exists } })).toEqual({ file: `${npm}\\codex.exe`, args: ["login", "status"], windowsVerbatimArguments: false });
    expect(() => agentCommand("claude", ["--version"], environment, { platform: "win32", files: { exists } })).toThrow(expect.objectContaining({ code: "ENOENT", message: "spawn claude ENOENT" }));
  });

  it("starts npm's claude.cmd shim's script with node, as the Codex adapter does, without cmd.exe", () => {
    const exists = files(`${npm}\\claude`, `${npm}\\claude.cmd`, claudeScript, `${nodeDirectory}\\node.exe`);
    expect(agentCommand("claude", ["--version"], environment, { platform: "win32", files: { exists, readText: () => npmShim } })).toEqual({
      file: `${nodeDirectory}\\node.exe`,
      args: [claudeScript, "--version"],
      windowsVerbatimArguments: false,
    });
  });

  it("runs any other batch file through cmd.exe, every argument escaped for it", () => {
    const shim = "C:\\Program Files\\tools\\claude.cmd";
    const command = agentCommand("C:\\Program Files\\tools\\claude", ["auth", "a&b"], environment, { platform: "win32", files: { exists: files(shim), readText: () => "@call \"%~dp0real.bat\" %*" } });
    expect(command).toEqual({ file: `${system}\\cmd.exe`, args: ["/d", "/s", "/c", "\"C:\\Program^ Files\\tools\\claude.cmd ^^^\"auth^^^\" ^^^\"a^^^&b^^^\"\""], windowsVerbatimArguments: true });
  });
});

describe("execAgentFile", () => {
  const sleeper = ["-e", "setInterval(() => {}, 1000)"];

  it("stops the whole process tree with taskkill when a probe times out on Windows, and reports it killed", async () => {
    const taskkills: string[][] = [];
    const result = await new Promise<{ killed: boolean | undefined }>((resolve) => {
      // process.execPath has no Windows extension, so the injected win32 launcher runs it as given.
      execAgentFile(process.execPath, sleeper, { encoding: "utf8", timeout: 200 }, (error) => resolve({ killed: error?.killed }), {
        platform: "win32",
        spawnTaskkill: (_file, args) => {
          taskkills.push(args);
          const taskkill = new EventEmitter();
          // What taskkill /T /F does: the child (and its children) end.
          setImmediate(() => { process.kill(Number(args[1]), "SIGKILL"); taskkill.emit("exit", 0); });
          return taskkill;
        },
      });
    });
    expect(result.killed).toBe(true);
    expect(taskkills).toEqual([["/pid", expect.stringMatching(/^\d+$/), "/T", "/F"]]);
  });

  it("kills the child itself elsewhere, and reports it killed", async () => {
    const killed = await new Promise<boolean | undefined>((resolve) => {
      execAgentFile(process.execPath, sleeper, { encoding: "utf8", timeout: 200 }, (error) => resolve(error?.killed), { platform: "linux", spawnTaskkill: () => { throw new Error("no taskkill outside Windows"); } });
    });
    expect(killed).toBe(true);
  });

  it("reports an agent missing from PATH on Windows through the callback, as a failed spawn", async () => {
    const failure = await new Promise<Error & { code?: unknown }>((resolve, reject) => {
      execAgentFile("claude", ["--version"], { encoding: "utf8", env: environment }, (error) => error ? resolve(error) : reject(new Error("ran")), { platform: "win32", files: { exists: files() } });
    });
    expect(failure.code).toBe("ENOENT");
  });

  it("answers a probe that finishes in time with its output", async () => {
    const output = await new Promise<string>((resolve, reject) => {
      execAgentFile(process.execPath, ["-e", "console.log('codex-cli 1.2.3')"], { encoding: "utf8", timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    expect(output.trim()).toBe("codex-cli 1.2.3");
  });

  it("fails through the callback when the command cannot be prepared", async () => {
    const error = await new Promise<(Error & { code?: unknown }) | null>((resolve) => {
      execAgentFile("codex", Array.from({ length: 200 }, () => "x".repeat(200)), { encoding: "utf8", env: environment }, (failure) => resolve(failure), { platform: "win32", files: { exists: files(`${npm}\\codex.exe`) } });
    });
    expect(error).toMatchObject({ code: "E2BIG", message: expect.stringMatching(/Windows allows 32766$/) });
  });
});
