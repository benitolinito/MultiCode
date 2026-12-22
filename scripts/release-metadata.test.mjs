import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { changelogSection } from "./changelog.mjs";
import { npmManifest, productVersionOf } from "./pack-cli.mjs";

// One product version: the extension's package.json is the release number, and
// everything that reports a version must agree with it. `npm run
// release:prepare -- <x.y.z>` keeps these in step.
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const extensionVersion = JSON.parse(read("apps/vscode/package.json")).version;

describe("release metadata", () => {
  it("has productVersion equal to the extension version", () => {
    const match = /export const productVersion = "([^"]*)";/.exec(read("packages/protocol/src/version.ts"));
    expect(match?.[1]).toBe(extensionVersion);
  });

  it("publishes the npm CLI (@benitolinito/multicode) at the extension version", () => {
    expect(npmManifest(productVersionOf(root)).version).toBe(extensionVersion);
  });

  it("has a non-empty CHANGELOG section for the extension version", () => {
    expect(changelogSection(read("apps/vscode/CHANGELOG.md"), extensionVersion)).not.toBeNull();
  });

  it("covers this minor version on the website's changelog page", () => {
    // Patch releases may skip the page; a feature release may not, or the site reads as abandoned.
    const minor = extensionVersion.split(".").slice(0, 2).join(".");
    const versions = [...read("website/pages/changelog.html").matchAll(/<h2>(\d+\.\d+)\.\d+<\/h2>/g)].map((match) => match[1]);
    expect(versions[0]).toBe(minor);
  });

  it("keeps every internal package private and unpublishable", () => {
    const manifests = readdirSync(join(root, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `packages/${entry.name}/package.json`)
      .filter((file) => { try { read(file); return true; } catch { return false; } });
    expect(manifests.length).toBeGreaterThan(0);
    for (const file of manifests) {
      const manifest = JSON.parse(read(file));
      expect({ file, private: manifest.private, publishConfig: manifest.publishConfig }).toEqual({ file, private: true, publishConfig: undefined });
    }
  });
});
