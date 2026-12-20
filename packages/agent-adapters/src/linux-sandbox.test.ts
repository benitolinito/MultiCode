import { describe, expect, it } from "vitest";
import { type LinuxSandboxProbe, linuxHostsDocs, linuxSandboxBlocks, linuxSandboxFix, linuxSandboxProblem, linuxSandboxRoomWarning } from "./linux-sandbox.js";

/** A probe with the given answers, recording whether the trial ran. */
function probe(bwrap: string | undefined, apparmor: boolean, trial: string | undefined) {
  const ran: string[] = [];
  const value: LinuxSandboxProbe = {
    findBubblewrap: async () => bwrap,
    apparmorRestricted: async () => apparmor,
    trial: async (path) => { ran.push(path); return trial; },
  };
  return { value, ran };
}

describe("linuxSandboxProblem", () => {
  it("checks nothing off Linux", async () => {
    const { value, ran } = probe(undefined, true, "blocked");
    await expect(linuxSandboxProblem("darwin", value)).resolves.toBeUndefined();
    await expect(linuxSandboxProblem("win32", value)).resolves.toBeUndefined();
    expect(ran).toEqual([]);
  });

  it("finds bubblewrap missing, blocked by AppArmor, blocked otherwise, or working", async () => {
    await expect(linuxSandboxProblem("linux", probe(undefined, true, undefined).value)).resolves.toEqual({ kind: "missing", apparmor: true });
    const blocked = probe("/usr/bin/bwrap", true, "bwrap: setting up uid map: Permission denied");
    await expect(linuxSandboxProblem("linux", blocked.value)).resolves.toEqual({ kind: "blocked", apparmor: true, detail: "bwrap: setting up uid map: Permission denied" });
    expect(blocked.ran).toEqual(["/usr/bin/bwrap"]);
    await expect(linuxSandboxProblem("linux", probe("/usr/bin/bwrap", false, "bwrap: No permissions to create new namespace").value)).resolves.toEqual({ kind: "blocked", apparmor: false, detail: "bwrap: No permissions to create new namespace" });
    // With an AppArmor profile for bubblewrap the restriction is on but the trial works.
    await expect(linuxSandboxProblem("linux", probe("/usr/bin/bwrap", true, undefined).value)).resolves.toBeUndefined();
  });
});

describe("what the host and the room are told", () => {
  const apparmor = { kind: "blocked", apparmor: true, detail: "bwrap: setting up uid map: Permission denied" } as const;

  it("tells the host the fix for each case", () => {
    const claude = linuxSandboxFix(apparmor, "claude");
    expect(claude).toContain("Claude Code needs bubblewrap to run shell commands");
    expect(claude).toContain("AppArmor");
    expect(claude).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(claude).toContain(linuxHostsDocs);
    expect(claude).toContain(apparmor.detail);
    expect(linuxSandboxFix({ kind: "missing", apparmor: false }, "claude")).toMatch(/isn't installed: install it with `sudo apt-get install bubblewrap socat`.*Then start the room again\.$/);
    expect(linuxSandboxFix({ kind: "missing", apparmor: true }, "claude")).toMatch(/install it .*, then add an AppArmor profile/);
    // Codex's own copy is blocked too, and the profile covers only /usr/bin/bwrap: install the system's, then add the profile.
    expect(linuxSandboxFix({ kind: "missing", apparmor: true }, "codex")).toMatch(/The copy Codex brings can't create user namespaces.*install it.*then add an AppArmor profile/);
    expect(linuxSandboxFix({ kind: "blocked", apparmor: false, detail: "x" }, "codex")).toMatch(/doesn't let it create user namespaces \("x"\), as in some containers/);
  });

  it("counts a missing bubblewrap against Codex only when its own copy would be blocked too", () => {
    expect(linuxSandboxBlocks(undefined, "claude")).toBe(false);
    expect(linuxSandboxBlocks({ kind: "missing", apparmor: false }, "claude")).toBe(true);
    expect(linuxSandboxBlocks({ kind: "missing", apparmor: false }, "codex")).toBe(false);
    expect(linuxSandboxBlocks({ kind: "missing", apparmor: true }, "codex")).toBe(true);
    expect(linuxSandboxBlocks(apparmor, "codex")).toBe(true);
  });

  it("tells the room what to expect without the host's details", () => {
    for (const agent of ["claude", "codex"] as const) {
      const text = linuxSandboxRoomWarning(agent);
      expect(text).not.toMatch(/bwrap|AppArmor|sysctl|uid map/);
      expect(text).toContain("multicode doctor");
    }
  });
});
