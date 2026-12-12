import { describe, expect, it } from "vitest";
import { agentCommand, findWindowsExecutable } from "./agent-exec.js";

/** A Windows file system holding `files`, compared as Windows does: without case, either slash. */
const windowsFiles = (...files: string[]) => {
  const key = (file: string) => file.toLowerCase().replaceAll("/", "\\");
  const present = new Set(files.map(key));
  return async (file: string) => present.has(key(file));
};

const npm = "C:\\Users\\Ada\\AppData\\Roaming\\npm";
const system = "C:\\Windows\\System32";
// What a copied process.env looks like on Windows: `Path`, not `PATH`.
const environment = { Path: `${system};"${npm}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

describe("findWindowsExecutable", () => {
  it("looks a bare name up through PATH and PATHEXT, never taking npm's extensionless shell script", async () => {
    const isFile = windowsFiles(`${npm}\\claude`, `${npm}\\claude.cmd`, `${npm}\\claude.ps1`);
    expect(await findWindowsExecutable("claude", { environment, isFile })).toBe(`${npm}\\claude.CMD`);
    expect(await findWindowsExecutable("codex", { environment, isFile })).toBeUndefined();
  });

  it("never looks in the current directory, the workspace, through a relative PATH entry", async () => {
    const isFile = windowsFiles("claude.cmd", ".\\claude.cmd", "bin\\claude.cmd");
    expect(await findWindowsExecutable("claude", { environment: { PATH: ".;bin" }, isFile })).toBeUndefined();
  });

  it("prefers an earlier PATHEXT extension and an earlier PATH entry", async () => {
    const isFile = windowsFiles(`${npm}\\codex.cmd`, `${npm}\\codex.exe`, `${system}\\codex.bat`);
    expect(await findWindowsExecutable("codex", { environment, isFile })).toBe(`${system}\\codex.BAT`);
    expect(await findWindowsExecutable("codex", { environment: { PATH: npm }, isFile })).toBe(`${npm}\\codex.EXE`);
    // A runner's PATHEXT lists .JS too, before which npm's .cmd shim must win, and which nothing here can start.
    expect(await findWindowsExecutable("codex", { environment: { PATH: npm, PATHEXT: ".JS;.CMD" }, isFile: windowsFiles(`${npm}\\codex.js`, `${npm}\\codex.cmd`) })).toBe(`${npm}\\codex.CMD`);
  });

  it("takes a name or path with an extension as given, and adds PATHEXT's to a path without one", async () => {
    const isFile = windowsFiles(`${npm}\\claude.cmd`, "D:\\tools\\claude.exe");
    expect(await findWindowsExecutable("D:\\tools\\claude.exe", { environment, isFile })).toBe("D:\\tools\\claude.exe");
    expect(await findWindowsExecutable("D:\\tools\\claude", { environment, isFile })).toBe("D:\\tools\\claude.EXE");
    expect(await findWindowsExecutable(`${npm}/claude`, { environment, isFile })).toBe(`${npm}/claude.CMD`);
    expect(await findWindowsExecutable("claude.cmd", { environment, isFile })).toBe(`${npm}\\claude.cmd`);
  });
});

describe("agentCommand", () => {
  it("runs the command as given outside Windows", async () => {
    expect(await agentCommand("claude", ["auth", "status", "--json"], { platform: "linux", isFile: async () => false })).toEqual({ file: "claude", args: ["auth", "status", "--json"] });
    expect(await agentCommand("/opt/My Tools/claude", ["--version"], { platform: "darwin" })).toEqual({ file: "/opt/My Tools/claude", args: ["--version"] });
  });

  it("runs an .exe found on Windows directly, and a missing command as given so it fails with ENOENT", async () => {
    const isFile = windowsFiles(`${npm}\\codex.exe`);
    expect(await agentCommand("codex", ["login", "status"], { platform: "win32", environment, isFile })).toEqual({ file: `${npm}\\codex.EXE`, args: ["login", "status"] });
    expect(await agentCommand("claude", ["--version"], { platform: "win32", environment, isFile })).toEqual({ file: "claude", args: ["--version"] });
  });

  it("runs an npm .cmd shim through cmd.exe, quoted as Node's shell option quotes a command", async () => {
    const shim = "C:\\Program Files\\nodejs\\claude.cmd";
    const command = await agentCommand("C:\\Program Files\\nodejs\\claude", ["auth", "status", "--json"], { platform: "win32", environment, isFile: windowsFiles(shim), comspec: `${system}\\cmd.exe` });
    expect(command).toEqual({
      file: `${system}\\cmd.exe`,
      args: ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\claude.CMD" auth status --json"'],
      windowsVerbatimArguments: true,
    });
  });

  it("refuses to pass cmd.exe a path it would expand or an argument it would interpret", async () => {
    const isFile = windowsFiles("C:\\%USERPROFILE%\\claude.cmd", `${npm}\\claude.cmd`);
    await expect(agentCommand("C:\\%USERPROFILE%\\claude", ["--version"], { platform: "win32", environment, isFile })).rejects.toMatchObject({ code: "EINVAL" });
    await expect(agentCommand("claude", ["a&b"], { platform: "win32", environment, isFile })).rejects.toThrow(/through cmd\.exe safely/);
  });
});
