/**
 * Keeps the golden wire fixtures (compat-fixtures/wire) current:
 *
 * - Everything this tree puts on the wire, as the in-process scenario shows
 *   it (every AgentEvent variant and every client message), must already be
 *   in a committed capture. A new message, event or field fails here until
 *   `npm run compat:capture -- --in-process` records it.
 * - The release being built must have a capture of its own.
 * - Captures stay small. Below the floor, a capture is kept only as proof
 *   that the host refuses it (`expect: "refused-outdated"`).
 */
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { captureBytes, captureInProcess, captureSizeBudgetBytes, isSameAs, readCapture, readManifest, shapeSet, wireFixturesRoot, type CaptureEntry } from "./capture-wire.js";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");
const appVersion = (JSON.parse(readFileSync(path.join(repositoryRoot, "apps/vscode/package.json"), "utf8")) as { version: string }).version;

function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split(/[.-]/).map((part) => Number(part) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

describe("golden wire fixtures", async () => {
  const manifest = await readManifest();
  const captures = manifest.captures.filter((entry): entry is CaptureEntry => !isSameAs(entry));

  it("cover everything this tree puts on the wire", async () => {
    const committed = new Set<string>();
    for (const entry of captures) for (const shape of shapeSet((await readCapture(entry.label)).frames)) committed.add(shape);
    const current = shapeSet((await captureInProcess()).frames);
    const missing = [...current].filter((shape) => !committed.has(shape)).sort();
    expect(missing, `New wire shapes without a capture. Record them with \`npm run compat:capture -- --in-process\` (after a build) and commit compat-fixtures/wire:\n${missing.join("\n")}`).toEqual([]);
  });

  it("tell a new field from free-form data", () => {
    const shapes = shapeSet([{ dir: "h2c", plaintext: { type: "agent.event", event: { type: "approval.requested", requestId: 1, approvalKind: "command", details: { anything: 1 }, request: { kind: "command" } } } }]);
    expect(shapes).toContain("h2c:agent.event/approval.requested:event.request.kind");
    expect(shapes).toContain("h2c:agent.event/approval.requested:event.details");
    expect([...shapes].filter((shape) => shape.includes("anything"))).toEqual([]);
  });

  it("include a capture of this release", () => {
    expect(manifest.captures.map((entry) => entry.appVersion), `No capture has appVersion ${appVersion}; a release bump needs one (see compat-fixtures/README.md)`).toContain(appVersion);
  });

  it(`keep every capture under ${captureSizeBudgetBytes / 1024} KB`, async () => {
    for (const entry of captures) expect(await captureBytes(entry.label), entry.label).toBeLessThanOrEqual(captureSizeBudgetBytes);
  });

  it("are complete, and sameAs entries point at a capture with files", () => {
    for (const entry of captures) {
      const directory = path.join(wireFixturesRoot, entry.label);
      for (const file of ["room.json", "frames.jsonl", "relay.jsonl"]) expect(existsSync(path.join(directory, file)), `${entry.label}/${file}`).toBe(true);
      expect(existsSync(path.join(directory, "digests.json")), `${entry.label}/digests.json exactly when it has the digest feature`).toBe(entry.features.includes("digest"));
      expect(["process", "in-process"]).toContain(entry.mode);
      expect(["accepted", "refused-outdated"]).toContain(entry.expect);
    }
    for (const entry of manifest.captures.filter(isSameAs)) {
      expect(captures.map((capture) => capture.label), `${entry.label} is sameAs ${entry.sameAs}`).toContain(entry.sameAs);
    }
  });

  it("keep nothing below the floor but proof of the refusal, and no directory the manifest doesn't list", async () => {
    for (const entry of captures) {
      const below = compareVersions(entry.appVersion, manifest.floor) < 0;
      expect(entry.expect, `${entry.label} (${entry.appVersion}) against the floor ${manifest.floor}`).toBe(below ? "refused-outdated" : "accepted");
    }
    // Only the newest version below the floor is kept, as proof of the refusal; older ones are deleted.
    const below = captures.filter((entry) => compareVersions(entry.appVersion, manifest.floor) < 0);
    const newestBelow = below.reduce<string | undefined>((newest, entry) => !newest || compareVersions(entry.appVersion, newest) > 0 ? entry.appVersion : newest, undefined);
    for (const entry of below) expect(entry.appVersion, `${entry.label} is older than the newest capture below the floor; delete it`).toBe(newestBelow);
    for (const entry of manifest.captures.filter(isSameAs)) expect(compareVersions(entry.appVersion, manifest.floor), `${entry.label} is below the floor; delete it`).toBeGreaterThanOrEqual(0);
    const directories = (await readdir(wireFixturesRoot, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name).sort();
    expect(directories).toEqual(captures.map((entry) => entry.label).sort());
  });
});
