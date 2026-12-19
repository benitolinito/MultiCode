import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The release job holds the Marketplace and npm OIDC token and OVSX_PAT, so the
// tools it runs must come from a committed lockfile that Dependabot's cooldown
// covers. `npx --yes <tool>@<version>` pins only the top-level package and
// resolves the rest from the registry on the day of the release.
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const toolsDir = ".github/release-tools";

/** The lines of one top-level job in a workflow, from its key to the next job's. */
const jobBlock = (workflow, job) => {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${job}:`);
  expect(start).toBeGreaterThan(-1);
  const end = lines.findIndex((line, index) => index > start && /^ {2}[\w-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
};

/** The non-comment lines of a YAML block, so a comment that names a tool doesn't count. */
const code = (block) => block.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

describe("release tools", () => {
  const manifest = JSON.parse(read(`${toolsDir}/package.json`));
  const lock = JSON.parse(read(`${toolsDir}/package-lock.json`));

  it("pins vsce, ovsx and npm to exact versions that the lockfile installs", () => {
    const pinned = { ...manifest.dependencies, ...manifest.devDependencies };
    expect(Object.keys(pinned).sort()).toEqual(["@vscode/vsce", "npm", "ovsx"]);
    for (const [name, version] of Object.entries(pinned)) {
      expect({ name, version }).toEqual({ name, version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
      expect({ name, locked: lock.packages[`node_modules/${name}`]?.version }).toEqual({ name, locked: version });
    }
    // npm ci refuses a lockfile whose root entry disagrees with package.json.
    expect(lock.packages[""].devDependencies).toEqual(manifest.devDependencies);
    expect(manifest.private).toBe(true);
  });

  it("locks every package to a registry tarball with an integrity hash", () => {
    // npm ships its dependencies inside its own tarball, which its integrity hash covers.
    const entries = Object.entries(lock.packages).filter(([path, entry]) => path !== "" && !entry.inBundle);
    expect(Object.entries(lock.packages).filter(([, entry]) => entry.inBundle).every(([path]) => path.startsWith("node_modules/npm/node_modules/"))).toBe(true);
    expect(entries.length).toBeGreaterThan(2);
    for (const [path, entry] of entries) {
      expect({ path, resolved: entry.resolved, integrity: entry.integrity }).toEqual({
        path,
        resolved: expect.stringMatching(/^https:\/\/registry\.npmjs\.org\//),
        integrity: expect.stringMatching(/^sha512-/),
      });
    }
  });

  it("is installed from the lockfile, without install scripts, before the release job publishes", () => {
    const release = jobBlock(read(".github/workflows/build-vscode-extension.yml"), "release");
    expect(release).toMatch(/sparse-checkout: \.github\/release-tools\n/);
    expect(release).toMatch(/working-directory: \.github\/release-tools\n\s+run: npm ci --ignore-scripts\n/);
    // Every vsce or ovsx the job names must be the locked binary. Fetching
    // either another way (npx, npm exec, pnpm dlx, npm install -g) would
    // name it as a package spec or a bare command instead.
    const binDir = `${toolsDir}/node_modules/.bin/`;
    const runs = [...code(release).matchAll(/(\S*?)\b(vsce|ovsx)(?![\w-])/g)];
    expect(runs.length).toBeGreaterThanOrEqual(2);
    for (const [run, prefix] of runs) {
      expect({ run, locked: prefix.endsWith(binDir) }).toEqual({ run, locked: true });
    }
    // npm publishes with the OIDC token too: only the locked one may, and nothing runs an npm through npx.
    const npmPublishes = [...code(release).matchAll(/(\S*)\bnpm(?:@\S+)? publish\b/g)];
    expect(npmPublishes.length).toBe(1);
    for (const [run, prefix] of npmPublishes) expect({ run, locked: prefix.endsWith(binDir) }).toEqual({ run, locked: true });
    expect(code(release)).not.toMatch(/\bnpx\b|npm exec|pnpm dlx/);
    const install = release.indexOf("npm ci --ignore-scripts");
    for (const tool of ["vsce", "ovsx", "npm"]) {
      const publish = release.indexOf(`${toolsDir}/node_modules/.bin/${tool} publish`);
      expect({ tool, publish: publish > install }).toEqual({ tool, publish: true });
    }
  });

  it("gets Dependabot updates with the same cooldown as the root lockfile", () => {
    const entries = read(".github/dependabot.yml").split(/\n(?= {2}- package-ecosystem:)/);
    const tools = entries.find((entry) => entry.includes(`directory: "/${toolsDir}"`));
    expect(tools).toMatch(/package-ecosystem: npm\n/);
    const rootNpm = entries.find((entry) => /package-ecosystem: npm\n\s+directory: "\/"\n/.test(entry));
    const cooldown = (entry) => /cooldown:\n\s+default-days: (\d+)\n/.exec(entry ?? "")?.[1];
    expect(cooldown(rootNpm)).toBe("7");
    expect(cooldown(tools)).toBe(cooldown(rootNpm));
  });
});
