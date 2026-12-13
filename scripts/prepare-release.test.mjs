import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bumpCheck, main, renameUnreleased } from "./prepare-release.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));

describe("bumpCheck", () => {
  it("accepts a greater x.y.z", () => {
    expect(bumpCheck("0.4.18", "0.4.19")).toBeNull();
    expect(bumpCheck("0.4.18", "0.5.0")).toBeNull();
    expect(bumpCheck("0.4.18", "1.0.0")).toBeNull();
    expect(bumpCheck("0.4.9", "0.4.10")).toBeNull();
  });

  it("refuses a version that is not greater", () => {
    expect(bumpCheck("0.4.18", "0.4.18")).toMatch(/not greater/);
    expect(bumpCheck("0.4.18", "0.4.2")).toMatch(/not greater/);
    expect(bumpCheck("0.4.18", "0.3.99")).toMatch(/not greater/);
  });

  it("refuses anything but strict x.y.z", () => {
    for (const bad of ["v0.4.19", "0.4", "0.4.19-beta.1", "0.4.19 ", "", "latest"]) {
      expect(bumpCheck("0.4.18", bad)).toMatch(/not a plain x\.y\.z/);
    }
  });
});

describe("renameUnreleased", () => {
  const changelog = "# Changelog\n\n## Unreleased\n\n- New thing.\n\n## 0.4.18\n\n- Old thing.\n";

  it("renames the heading without adding a new Unreleased one", () => {
    expect(renameUnreleased(changelog, "0.4.19")).toEqual({ markdown: "# Changelog\n\n## 0.4.19\n\n- New thing.\n\n## 0.4.18\n\n- Old thing.\n" });
  });

  it("keeps CRLF line endings", () => {
    const crlf = changelog.replace(/\n/g, "\r\n");
    expect(renameUnreleased(crlf, "0.4.19")).toEqual({ markdown: crlf.replace("## Unreleased", "## 0.4.19") });
  });

  it("refuses a missing or empty Unreleased section", () => {
    expect(renameUnreleased("# Changelog\n\n## 0.4.18\n\n- Old.\n", "0.4.19")).toEqual({ error: expect.stringMatching(/no `## Unreleased`/) });
    expect(renameUnreleased("# Changelog\n\n## Unreleased\n\n## 0.4.18\n\n- Old.\n", "0.4.19")).toEqual({ error: expect.stringMatching(/is empty/) });
  });

  it("refuses a version that already has a section", () => {
    expect(renameUnreleased(`${changelog}\n## 0.4.19\n`, "0.4.19")).toEqual({ error: expect.stringMatching(/already has/) });
  });
});

describe("release:prepare end to end", () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A temporary workspace with copies of the three release files. */
  function fixture(changelog = readFileSync(join(repo, "apps/vscode/CHANGELOG.md"), "utf8")) {
    const root = mkdtempSync(join(tmpdir(), "prepare-release-"));
    dirs.push(root);
    mkdirSync(join(root, "apps/vscode"), { recursive: true });
    mkdirSync(join(root, "packages/protocol/src"), { recursive: true });
    const { version } = JSON.parse(readFileSync(join(repo, "apps/vscode/package.json"), "utf8"));
    // Only name and version: the real manifest's dependencies would make npm install.
    writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "release-fixture", private: true, workspaces: ["apps/*"] }, null, 2)}\n`);
    writeFileSync(join(root, "apps/vscode/package.json"), `${JSON.stringify({ name: "multicode", version }, null, 2)}\n`);
    writeFileSync(join(root, "apps/vscode/CHANGELOG.md"), changelog);
    writeFileSync(join(root, "packages/protocol/src/version.ts"), readFileSync(join(repo, "packages/protocol/src/version.ts"), "utf8"));
    return { root, version };
  }

  function run(root, argv) {
    let out = "";
    let err = "";
    const code = main(argv, { root, out: { write: (text) => { out += text; } }, err: { write: (text) => { err += text; } } });
    return { code, out, err };
  }

  const read = (root, file) => readFileSync(join(root, file), "utf8");
  const nextPatch = (version) => version.replace(/\d+$/, (patch) => String(Number(patch) + 1));

  it("bumps the manifest, lockfile, version.ts and CHANGELOG", () => {
    const { root, version } = fixture("# Changelog\n\n## Unreleased\n\n- New thing.\n\n## 0.4.18\n\n- Old thing.\n");
    const next = nextPatch(version);
    const result = run(root, [next]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(JSON.parse(read(root, "apps/vscode/package.json")).version).toBe(next);
    expect(JSON.parse(read(root, "package-lock.json")).packages["apps/vscode"].version).toBe(next);
    expect(read(root, "packages/protocol/src/version.ts")).toContain(`export const productVersion = "${next}";`);
    expect(read(root, "apps/vscode/CHANGELOG.md")).toBe(`# Changelog\n\n## ${next}\n\n- New thing.\n\n## 0.4.18\n\n- Old thing.\n`);
    expect(result.out).toContain(`git add -A && git commit -m "release: v${next}"`);
  }, 60_000);

  it.each([
    ["a missing Unreleased section", "# Changelog\n\n## 0.4.18\n\n- Old.\n", (version) => nextPatch(version), /no `## Unreleased`/],
    ["an empty Unreleased section", "# Changelog\n\n## Unreleased\n\n## 0.4.18\n\n- Old.\n", (version) => nextPatch(version), /is empty/],
    ["a version that is not greater", "# Changelog\n\n## Unreleased\n\n- New.\n", (version) => version, /not greater/],
  ])("changes nothing for %s", (_name, changelog, target, message) => {
    const { root, version } = fixture(changelog);
    const before = ["apps/vscode/package.json", "apps/vscode/CHANGELOG.md", "packages/protocol/src/version.ts"].map((file) => read(root, file));
    const result = run(root, [target(version)]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(message);
    expect(["apps/vscode/package.json", "apps/vscode/CHANGELOG.md", "packages/protocol/src/version.ts"].map((file) => read(root, file))).toEqual(before);
    expect(() => read(root, "package-lock.json")).toThrow();
  });

  it("prints usage without exactly one version", () => {
    const { root } = fixture();
    expect(run(root, []).code).toBe(2);
    expect(run(root, ["0.9.0", "0.9.1"]).code).toBe(2);
  });
});
