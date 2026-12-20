import { describe, expect, it } from "vitest";
import { gitVersionCheck, linuxSandboxCheck } from "./doctor.js";

describe("gitVersionCheck", () => {
  it("fails when git is missing", () => {
    expect(gitVersionCheck(null)).toEqual({ name: "Git", ok: false, detail: "not found" });
  });

  it("passes a current git without a warning", () => {
    expect(gitVersionCheck("git version 2.47.1")).toEqual({ name: "Git", ok: true, detail: "git version 2.47.1" });
    expect(gitVersionCheck("git version 3.0.0")).toEqual({ name: "Git", ok: true, detail: "git version 3.0.0" });
  });

  it("warns once per missing safety feature", () => {
    const at = (version: string) => gitVersionCheck(`git version ${version}`);
    expect(at("2.43.0").warn).toBeUndefined();
    expect(at("2.42.9")).toMatchObject({ ok: true, warn: true });
    expect(at("2.42.9").detail).toMatch(/attr\.tree needs 2\.43\)$/);
    expect(at("2.42.9").detail).not.toMatch(/need 2\.31/);
    expect(at("2.30.9")).toMatchObject({ ok: true, warn: true });
    expect(at("2.30.9").detail).toMatch(/need 2\.31.*needs 2\.43/);
    expect(at("2.30.9").detail).not.toMatch(/needs 2\.26/);
    expect(at("2.25.0").detail).toMatch(/needs 2\.26.*need 2\.31/);
    expect(at("2.25.0").detail).not.toMatch(/needs 2\.9\)/);
    expect(at("2.8.0").detail).toMatch(/needs 2\.9\).*needs 2\.26.*need 2\.31/);
    expect(at("1.9.5")).toMatchObject({ ok: true, warn: true });
  });
});

describe("linuxSandboxCheck", () => {
  it("fails when bubblewrap can't run for the agent, with the fix on the next line, and says nothing when it can", () => {
    expect(linuxSandboxCheck("claude", undefined)).toBeUndefined();
    const blocked = linuxSandboxCheck("claude", { kind: "blocked", apparmor: true, detail: "bwrap: setting up uid map: Permission denied" });
    expect(blocked).toMatchObject({ name: "Linux sandbox", ok: false, detail: "bubblewrap blocked by Ubuntu's AppArmor setting: Claude can't run shell commands" });
    expect(blocked?.hint).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(linuxSandboxCheck("claude", { kind: "missing", apparmor: false })).toMatchObject({ ok: false, detail: "bubblewrap not installed: Claude can't run shell commands" });
    // Codex brings its own bubblewrap, which runs where nothing blocks it.
    expect(linuxSandboxCheck("codex", { kind: "missing", apparmor: false })).toBeUndefined();
    expect(linuxSandboxCheck("codex", { kind: "missing", apparmor: true })).toMatchObject({ ok: false, detail: "bubblewrap not installed: commands Codex runs in its sandbox fail" });
  });

  it("warns, without failing, when bubblewrap can't nest: only Claude's shell sandbox needs that", () => {
    const nested = { kind: "nested", ubuntuProfile: true, detail: "bwrap: No permissions to create a new namespace" } as const;
    const check = linuxSandboxCheck("claude", nested);
    expect(check).toMatchObject({ name: "Linux sandbox", ok: true, warn: true, detail: expect.stringContaining("Claude's shell sandbox can't run commands") });
    expect(check?.hint).toContain("bwrap-userns-restrict");
    expect(linuxSandboxCheck("codex", nested)).toBeUndefined();
  });
});
