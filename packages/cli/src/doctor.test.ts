import { describe, expect, it } from "vitest";
import { gitVersionCheck } from "./doctor.js";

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
