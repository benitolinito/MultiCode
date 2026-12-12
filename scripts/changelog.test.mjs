import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { changelogSection } from "./changelog.mjs";

const script = fileURLToPath(new URL("./changelog.mjs", import.meta.url));

const sample = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "- Pending change.",
  "",
  "## 0.4.18",
  "",
  "- Eighteen, first.",
  "- Eighteen, second.",
  "",
  "## 0.4.17",
  "",
  "- Seventeen.",
  "",
  "## 0.4.2",
  "",
  "## 0.4.1",
  "",
  "- One.",
  "  More of one.",
  "",
].join("\n");

describe("changelogSection", () => {
  it("returns the section for a version, up to the next heading", () => {
    expect(changelogSection(sample, "0.4.18")).toBe("- Eighteen, first.\n- Eighteen, second.");
    expect(changelogSection(sample, "0.4.17")).toBe("- Seventeen.");
  });

  it("returns the last section, which has no following heading", () => {
    expect(changelogSection(sample, "0.4.1")).toBe("- One.\n  More of one.");
  });

  it("returns null for a missing version", () => {
    expect(changelogSection(sample, "0.5.0")).toBeNull();
  });

  it("matches the heading exactly, so 0.4.1 never matches 0.4.18", () => {
    const onlyLonger = "# Changelog\n\n## 0.4.18\n\n- Eighteen.\n";
    expect(changelogSection(onlyLonger, "0.4.1")).toBeNull();
    expect(changelogSection(sample, "0.4.1")).not.toContain("Eighteen");
  });

  it("handles CRLF line endings", () => {
    const crlf = sample.replace(/\n/g, "\r\n");
    expect(changelogSection(crlf, "0.4.18")).toBe("- Eighteen, first.\n- Eighteen, second.");
  });

  it("returns null for a heading with an empty body", () => {
    expect(changelogSection(sample, "0.4.2")).toBeNull();
  });

  it("finds the packaged version in the real extension changelog", () => {
    // Same check as CI's 'Extract release notes' step: the version in
    // apps/vscode/package.json must have a section, or the build fails.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { version } = JSON.parse(readFileSync(join(root, "apps/vscode/package.json"), "utf8"));
    const out = execFileSync(process.execPath, [script, "section", version], { cwd: root, encoding: "utf8" });
    expect(out.trim().length).toBeGreaterThan(0);
  });
});

describe("changelog.mjs CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "changelog-test-"));
  const file = join(dir, "CHANGELOG.md");
  writeFileSync(file, sample);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("prints the section and exits 0", () => {
    const result = spawnSync(process.execPath, [script, "section", "0.4.17", file], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("- Seventeen.\n");
  });

  it("exits 1 with a clear message when the section is missing", () => {
    const result = spawnSync(process.execPath, [script, "section", "9.9.9", file], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("CHANGELOG.md has no section for 9.9.9");
  });

  it.skipIf(process.platform === "win32")("runs when invoked through a symlinked path", () => {
    // Symlinks need extra privileges on Windows runners.
    const link = join(dir, "changelog-link.mjs");
    symlinkSync(script, link);
    const result = spawnSync(process.execPath, [link, "section", "9.9.9", file], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("CHANGELOG.md has no section for 9.9.9");
  });

  it("exits non-zero on bad usage", () => {
    const result = spawnSync(process.execPath, [script, "section"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Usage:");
  });
});
