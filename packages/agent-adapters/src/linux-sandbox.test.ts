import { describe, expect, it } from "vitest";
import { type LinuxSandboxProbe, bubblewrapTrialArgs, linuxHostsDocs, linuxSandboxBlocks, linuxSandboxFix, linuxSandboxProblem, linuxSandboxRoomWarning } from "./linux-sandbox.js";

/** A probe with the given answers, recording the trials it ran; `nested` defaults to how the plain trial went. */
function probe(bwrap: string | undefined, apparmor: boolean, trial: string | undefined, { nested = trial, ubuntuProfile = false }: { nested?: string | undefined; ubuntuProfile?: boolean } = {}) {
  const ran: string[] = [];
  const value: LinuxSandboxProbe = {
    findBubblewrap: async () => bwrap,
    apparmorRestricted: async () => apparmor,
    ubuntuProfile: async () => ubuntuProfile,
    trial: async (path, kind) => { ran.push(`${kind} ${path}`); return kind === "plain" ? trial : nested; },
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
    await expect(linuxSandboxProblem("linux", probe(undefined, true, undefined).value)).resolves.toEqual({ kind: "missing", apparmor: true, ubuntuProfile: false });
    const blocked = probe("/usr/bin/bwrap", true, "bwrap: setting up uid map: Permission denied");
    await expect(linuxSandboxProblem("linux", blocked.value)).resolves.toEqual({ kind: "blocked", apparmor: true, ubuntuProfile: false, detail: "bwrap: setting up uid map: Permission denied" });
    expect(blocked.ran).toEqual(["nested /usr/bin/bwrap", "plain /usr/bin/bwrap"]);
    await expect(linuxSandboxProblem("linux", probe("/usr/bin/bwrap", false, "bwrap: No permissions to create new namespace").value)).resolves.toMatchObject({ kind: "blocked", apparmor: false, detail: "bwrap: No permissions to create new namespace" });
    // With an AppArmor profile for bubblewrap the restriction is on but the trials work, and one is enough.
    const working = probe("/usr/bin/bwrap", true, undefined);
    await expect(linuxSandboxProblem("linux", working.value)).resolves.toBeUndefined();
    expect(working.ran).toEqual(["nested /usr/bin/bwrap"]);
  });

  it("finds a bubblewrap that runs but can't nest, as under Ubuntu 26.04's own profile for it", async () => {
    const nested = probe("/usr/bin/bwrap", true, undefined, { nested: "bwrap: No permissions to create a new namespace", ubuntuProfile: true });
    await expect(linuxSandboxProblem("linux", nested.value)).resolves.toEqual({ kind: "nested", ubuntuProfile: true, detail: "bwrap: No permissions to create a new namespace" });
  });

  it("nests the trial bubblewrap inside the first, each with its own /proc", () => {
    expect(bubblewrapTrialArgs("/usr/bin/bwrap", "plain")).toEqual(["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"]);
    const nested = bubblewrapTrialArgs("/usr/bin/bwrap", "nested");
    expect(nested.filter((arg) => arg === "--unshare-user")).toHaveLength(2);
    expect(nested.filter((arg) => arg === "--proc")).toHaveLength(2);
    expect(nested.at(-1)).toBe("true");
    expect(nested).toContain("/usr/bin/bwrap");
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

  it("puts turning off Ubuntu's own bubblewrap profile first where it's in place, since the sysctl alone doesn't lift it", () => {
    const nested = linuxSandboxFix({ kind: "nested", ubuntuProfile: true, detail: "bwrap: No permissions" }, "claude");
    expect(nested).toMatch(/Claude's shell sandbox .*\("bwrap: No permissions"\), so every sandboxed command fails\. To fix it, turn off Ubuntu's bwrap-userns-restrict/);
    expect(nested).not.toContain("sysctl");
    expect(linuxSandboxFix({ kind: "nested", ubuntuProfile: false, detail: "x" }, "claude")).toContain(linuxHostsDocs);
    expect(linuxSandboxFix({ kind: "missing", apparmor: true, ubuntuProfile: true }, "claude")).toMatch(/install it .*, then turn off Ubuntu's bwrap-userns-restrict/);
    expect(linuxSandboxFix({ ...apparmor, ubuntuProfile: true }, "claude")).not.toContain("sysctl");
  });

  it("counts a missing bubblewrap against Codex only when its own copy would be blocked too", () => {
    expect(linuxSandboxBlocks(undefined, "claude")).toBe(false);
    expect(linuxSandboxBlocks({ kind: "missing", apparmor: false }, "claude")).toBe(true);
    expect(linuxSandboxBlocks({ kind: "missing", apparmor: false }, "codex")).toBe(false);
    expect(linuxSandboxBlocks({ kind: "missing", apparmor: true }, "codex")).toBe(true);
    expect(linuxSandboxBlocks(apparmor, "codex")).toBe(true);
    // Only Claude's shell sandbox nests, and the adapter reports that itself.
    for (const agent of ["claude", "codex"] as const) expect(linuxSandboxBlocks({ kind: "nested", ubuntuProfile: true, detail: "x" }, agent)).toBe(false);
  });

  it("tells the room what to expect without the host's details", () => {
    for (const agent of ["claude", "codex"] as const) {
      const text = linuxSandboxRoomWarning(agent);
      expect(text).not.toMatch(/bwrap|AppArmor|sysctl|uid map/);
      expect(text).toContain("multicode doctor");
    }
  });
});
