import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeVersionCheck } from "../apps/vscode/scripts/bundle.mjs";
import { binPath, buildPackage, checkPackage, npmManifest, packPackage, productVersionOf, removeOldTarballs, repositoryUrl } from "./pack-cli.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFileSync(join(root, file), "utf8");
const productVersion = /export const productVersion = "([^"]*)";/.exec(read("packages/protocol/src/version.ts"))?.[1];

describe("npmManifest", () => {
  const manifest = npmManifest("1.2.3");

  it("publishes the multicode command as @benitolinito/multicode", () => {
    expect(manifest).toMatchObject({
      name: "@benitolinito/multicode",
      version: "1.2.3",
      type: "module",
      bin: { multicode: "bin/multicode.mjs" },
      files: ["bin/multicode.mjs"],
      engines: { node: ">=22.5" },
      license: "MIT",
      homepage: "https://multicode.party/",
      bugs: { url: "https://github.com/benitolinito/MultiCode/issues" },
      publishConfig: { access: "public", provenance: true },
    });
    expect(manifest.description).toBeTruthy();
    expect(manifest.keywords.length).toBeGreaterThan(0);
  });

  // npm Trusted Publishing and provenance compare repository.url with the
  // repository the workflow runs in.
  it("names this GitHub repository and the CLI's folder in it", () => {
    expect(manifest.repository).toEqual({ type: "git", url: "git+https://github.com/benitolinito/MultiCode.git", directory: "packages/cli" });
    const extension = JSON.parse(read("apps/vscode/package.json"));
    expect(manifest.repository.url.replace(/^git\+/, "")).toBe(extension.repository.url);
  });

  it("has no dependencies, scripts or private flag", () => {
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies", "scripts", "private", "workspaces"]) {
      expect(manifest).not.toHaveProperty(field);
    }
  });
});

describe("productVersionOf", () => {
  let fake;
  const writeFake = (productVersion, extensionVersion) => {
    fake = mkdtempSync(join(tmpdir(), "multicode-pack-cli-"));
    mkdirSync(join(fake, "packages/protocol/src"), { recursive: true });
    mkdirSync(join(fake, "apps/vscode"), { recursive: true });
    writeFileSync(join(fake, "packages/protocol/src/version.ts"), `export const productVersion = "${productVersion}";\n`);
    writeFileSync(join(fake, "apps/vscode/package.json"), JSON.stringify({ version: extensionVersion }));
    return fake;
  };
  afterAll(() => { if (fake) rmSync(fake, { recursive: true, force: true }); });

  it("is this tree's productVersion", () => {
    expect(productVersionOf(root)).toBe(productVersion);
  });

  it("refuses a productVersion that differs from the extension's", () => {
    expect(() => productVersionOf(writeFake("1.0.0", "1.0.1"))).toThrow(/does not match/);
  });
});

describe("checkPackage", () => {
  let dir;
  const bundle = "#!/usr/bin/env node\nimport { createRequire } from 'node:module';\nconsole.log('1.2.3');\n";
  const write = ({ manifest = npmManifest("1.2.3"), bin = bundle, readme = "# MultiCode\n\nSee https://github.com/benitolinito/MultiCode.\n" } = {}) => {
    dir = mkdtempSync(join(tmpdir(), "multicode-pack-cli-check-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    if (bin !== null) writeFileSync(join(dir, binPath), bin);
    writeFileSync(join(dir, "README.md"), readme);
    writeFileSync(join(dir, "LICENSE"), "MIT\n");
    return dir;
  };
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("accepts a complete package", () => {
    expect(checkPackage(write(), "1.2.3")).toEqual([]);
  });

  it("reports a version that is not the product version", () => {
    expect(checkPackage(write(), "1.2.4")).toEqual([expect.stringMatching(/version is "1.2.3", not the product version 1.2.4/)]);
  });

  it("reports runtime dependencies and scripts", () => {
    const manifest = { ...npmManifest("1.2.3"), dependencies: { "@multicode/protocol": "0.1.0" }, scripts: { postinstall: "node x.js" } };
    expect(checkPackage(write({ manifest }), "1.2.3")).toEqual([
      expect.stringMatching(/dependencies must be empty.*@multicode\/protocol/),
      expect.stringMatching(/no scripts/),
    ]);
  });

  it("reports a bin without a node shebang", () => {
    expect(checkPackage(write({ bin: bundle.replace("#!/usr/bin/env node\n", "") }), "1.2.3")).toEqual([expect.stringMatching(/#!\/usr\/bin\/env node/)]);
  });

  it("reports a bundle that still imports a workspace package", () => {
    expect(checkPackage(write({ bin: `${bundle}import { productVersion } from "@multicode/protocol";\n` }), "1.2.3"))
      .toEqual([expect.stringMatching(/private workspace package @multicode\/protocol/)]);
  });

  it("reports a missing bin, a wrong repository and a relative README link", () => {
    const manifest = { ...npmManifest("1.2.3"), repository: { type: "git", url: "https://github.com/someone/else.git" } };
    expect(checkPackage(write({ manifest, bin: null, readme: "See [docs](docs/setup.md).\n" }), "1.2.3")).toEqual([
      expect.stringMatching(new RegExp(`repository.url is .*, not ${repositoryUrl.replace(/[.+]/g, "\\$&")}`)),
      `${binPath} is missing`,
      expect.stringMatching(/relative link docs\/setup.md/),
    ]);
  });
});

describe("removeOldTarballs", () => {
  it("deletes earlier versions' tarballs and leaves everything else", () => {
    const out = mkdtempSync(join(tmpdir(), "pack-cli-out-"));
    try {
      for (const name of ["benitolinito-multicode-0.5.1.tgz", "benitolinito-multicode-0.5.2.tgz", "other-1.0.0.tgz", "notes.txt"]) writeFileSync(join(out, name), "");
      mkdirSync(join(out, "package"));
      expect(removeOldTarballs(out).sort()).toEqual(["benitolinito-multicode-0.5.1.tgz", "benitolinito-multicode-0.5.2.tgz"]);
      expect(readdirSync(out).sort()).toEqual(["notes.txt", "other-1.0.0.tgz", "package"]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("does nothing when the folder does not exist yet", () => {
    expect(removeOldTarballs(join(tmpdir(), "pack-cli-missing-folder-that-is-not-there"))).toEqual([]);
  });
});

describe("the Node.js version check at the top of the bin", () => {
  /** What the check does on `version`: what it prints, and whether it stops. */
  function check(version, isTTY = true) {
    const printed = [];
    let exit;
    runInNewContext(nodeVersionCheck, { process: { versions: { node: version }, stderr: { isTTY }, exit: (code) => { exit = code; } }, console: { error: (line) => printed.push(line) } });
    return { printed, exit };
  }

  it("stops on a Node.js that can't load the CLI, saying which one it needs", () => {
    for (const version of ["16.20.2", "18.20.8"]) {
      expect(check(version, false)).toEqual({ printed: [`✗ Error MultiCode needs Node.js 22.5 or newer, and this is ${version}. Install it from https://nodejs.org/, then run this again.`], exit: 1 });
    }
  });

  it("only warns, and only at a terminal, on one that loads it but is too old", () => {
    for (const version of ["20.19.0", "22.4.1"]) {
      expect(check(version)).toEqual({ printed: [expect.stringContaining(`needs Node.js 22.5 or newer, and this is ${version}, so parts of it may not work`)], exit: undefined });
      expect(check(version, false)).toEqual({ printed: [], exit: undefined });
    }
  });

  it("says nothing on a supported one", () => {
    for (const version of ["22.5.0", "24.12.0", "25.0.0"]) expect(check(version)).toEqual({ printed: [], exit: undefined });
  });
});

// Builds the real package (an esbuild bundle of the tsc output, which the test
// run's build has just written) and runs its bin.
describe("buildPackage", () => {
  let work;
  let dir;
  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "multicode-pack-cli-build-"));
    ({ dir } = await buildPackage({ dir: join(work, "package"), tsc: false, logLevel: "error" }));
  }, 60_000);
  afterAll(() => { if (work) rmSync(work, { recursive: true, force: true }); });

  it("writes a package that passes checkPackage at the product version", () => {
    expect(checkPackage(dir, productVersion)).toEqual([]);
    // Ahead of the CLI's own code, which an old Node.js fails on.
    const at = readFileSync(join(dir, binPath), "utf8").indexOf(nodeVersionCheck);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(300);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))).toEqual(npmManifest(productVersion));
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe(read("packages/cli/README.md"));
    expect(readFileSync(join(dir, "LICENSE"), "utf8")).toBe(read("packages/cli/LICENSE"));
  });

  it("runs on its own and reports the product version and the npm build", () => {
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    expect(execFileSync(process.execPath, [join(dir, binPath), "--version"], { encoding: "utf8", env }).trim()).toBe(productVersion);
    let doctor;
    try {
      doctor = execFileSync(process.execPath, [join(dir, binPath), "doctor", "--agent-executable", join(work, "no-such-agent")], { encoding: "utf8", env, cwd: work });
    } catch (error) {
      // doctor exits 1 when a check fails, and this agent does not exist.
      doctor = error.stdout;
    }
    expect(doctor.split("\n")[0]).toBe(`MultiCode ${productVersion} (npm @benitolinito/multicode)`);
  }, 30_000);

  // `multicode` with no arguments on a terminal opens the TUI, which the CLI loads with a dynamic import.
  // In the bundle that import becomes esbuild's async module initialisers (Ink's yoga has a top-level
  // await), and an import cycle among the TUI's modules then never settles: the bin exits 0 without
  // drawing anything, while the tsc output, which every other test runs, works. So this runs the bin
  // on a pseudo-terminal from `script`, which Windows lacks; the bundle is the same on every platform.
  it.skipIf(process.platform === "win32")("opens the interactive UI on a terminal", async () => {
    const command = [process.execPath, join(dir, binPath)];
    const args = process.platform === "darwin"
      ? ["-q", "/dev/null", ...command]
      : ["-qec", command.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" "), "/dev/null"];
    // Without CI and CONTINUOUS_INTEGRATION: Ink (is-in-ci) draws nothing until it exits when they are set.
    const { CI: _ci, CONTINUOUS_INTEGRATION: _ciAlso, ...outside } = process.env;
    const env = { ...outside, HOME: work, TERM: "xterm-256color", NO_COLOR: "1" };
    // stdin is /dev/null: macOS `script` refuses the socket Node would give it for a pipe.
    const child = spawn("script", args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const drawn = new Promise((resolve, reject) => {
      const onData = (chunk) => {
        output += chunk;
        if (stripVTControlCharacters(output).includes("What would you like to do?")) resolve();
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("error", reject);
      child.on("close", (code, signal) => reject(new Error(`the bin exited (${code ?? signal}) before drawing the launcher: ${JSON.stringify(stripVTControlCharacters(output))}`)));
    });
    const closed = new Promise((resolve) => child.on("close", resolve));
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no launcher after 20 s: ${JSON.stringify(stripVTControlCharacters(output))}`)), 20_000);
    });
    try {
      await Promise.race([drawn, late]);
    } finally {
      clearTimeout(timer);
      child.kill();
      await closed;
    }
  }, 30_000);

  it("packs only the bin, README, LICENSE and package.json", () => {
    const { files } = packPackage(dir, work, { dryRun: true });
    expect(files).toEqual(["LICENSE", "README.md", binPath, "package.json"]);
  }, 60_000);
});
