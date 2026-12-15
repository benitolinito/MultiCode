import { describe, expect, it } from "vitest";
import { programNotFound, programPath, skipCurrentDirectoryForPrograms } from "./windows-command.js";

const files = (...names: string[]) => (candidate: string) => names.includes(candidate);

describe("skipCurrentDirectoryForPrograms", () => {
  it("tells Windows to leave the current directory out of program lookup", () => {
    const environment: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
    skipCurrentDirectoryForPrograms("win32", environment);
    expect(environment).toEqual({ PATH: "C:\\Windows", NoDefaultCurrentDirectoryInExePath: "1" });
  });

  it("leaves the environment alone elsewhere", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const environment: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      skipCurrentDirectoryForPrograms(platform, environment);
      expect(environment).toEqual({ PATH: "/usr/bin" });
    }
  });
});

describe("programPath", () => {
  it("returns the name unchanged outside Windows", () => {
    expect(programPath("git", { platform: "darwin", environment: { PATH: "/usr/bin" }, exists: () => true })).toBe("git");
    expect(programPath("node", { platform: "linux", environment: {}, exists: () => false })).toBe("node");
  });

  it("finds the .exe on PATH on Windows, never one in the working directory", () => {
    const environment = { Path: ".;C:\\Program Files\\Git\\cmd;C:\\Program Files\\nodejs", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    // A relative PATH entry is the working directory, where a mirror or cloned repository can put git.exe.
    expect(programPath("git", { platform: "win32", environment, exists: files("git.exe", ".\\git.exe", "C:\\Program Files\\Git\\cmd\\git.exe") })).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
    expect(programPath("node", { platform: "win32", environment, exists: files("C:\\Program Files\\nodejs\\node.exe") })).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("skips a .cmd or .bat, which spawn cannot run without a shell, as spawn by name would", () => {
    const environment = { PATH: "C:\\shims;C:\\tools", PATHEXT: ".BAT;.CMD;.COM;.EXE" };
    expect(programPath("gh", { platform: "win32", environment, exists: files("C:\\shims\\gh.cmd", "C:\\shims\\gh.bat", "C:\\tools\\gh.exe") })).toBe("C:\\tools\\gh.exe");
  });

  it("fails as spawn does for a missing program, instead of handing Windows the bare name", () => {
    let error: unknown;
    try { programPath("gh", { platform: "win32", environment: { PATH: "C:\\Windows" }, exists: files("C:\\Windows\\gh.cmd") }); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "ENOENT", syscall: "spawn gh", path: "gh", message: "spawn gh ENOENT" });
  });
});

describe("programNotFound", () => {
  it("matches the error spawn gives", () => {
    expect(programNotFound("codex", ["app-server"])).toMatchObject({ code: "ENOENT", errno: -4058, syscall: "spawn codex", path: "codex", spawnargs: ["app-server"], message: "spawn codex ENOENT" });
  });
});
