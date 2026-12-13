#!/usr/bin/env node
// Smoke-tests the CLI's npm package the way a user gets it: installs the
// tarball globally into a temporary prefix (`npm i -g <tgz> --prefix <tmp>`)
// and runs the `multicode` command npm made for it, which on Windows is the
// multicode.cmd shim. Nothing is fetched from the registry: the package has no
// dependencies.
//
// Usage: node scripts/smoke-npm.mjs <tarball | folder with one .tgz> [expected-version]
//   expected-version defaults to the installed package.json's version.
//
// Steps, the first failure exits 1:
//   a. the install succeeds, installs no dependencies, and puts `multicode` in the prefix's bin
//   b. `multicode --version` prints the expected version
//   c. `multicode --help` succeeds
//   d. `multicode doctor` runs to the end and names the npm build; it exits 0, or 1
//      when a prerequisite such as the agent CLI is missing, which is how it reports that
//   e. `relay serve --port 0` answers /health and stops on SIGTERM
//   f. `room create --dry-run` accepts a fresh git repository
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SmokeFailure, describeExit, run, stepDryRun, stepRelay } from "./smoke-vsix.mjs";

const packageName = "@benitolinito/multicode";
const installTimeoutMs = 180_000;
const windows = process.platform === "win32";

function fail(message) {
  throw new SmokeFailure(message);
}

/** The tarball itself, or the only .tgz in a folder (CI downloads the artifact into one). */
export function findTarball(path) {
  const target = resolve(path);
  if (!existsSync(target)) fail(`${target} does not exist`);
  if (statSync(target).isFile()) return target;
  const tarballs = readdirSync(target).filter((name) => name.endsWith(".tgz"));
  if (tarballs.length !== 1) fail(`expected one .tgz in ${target}, found ${tarballs.length ? tarballs.join(", ") : "none"}`);
  return join(target, tarballs[0]);
}

/** Where `npm i -g --prefix <prefix>` puts the package and the command, per npm's global layout. */
export function globalLayout(prefix, platform = process.platform) {
  return platform === "win32"
    ? { packageDir: join(prefix, "node_modules", ...packageName.split("/")), command: join(prefix, "multicode.cmd") }
    : { packageDir: join(prefix, "lib", "node_modules", ...packageName.split("/")), command: join(prefix, "bin", "multicode") };
}

/** Quotes one argument for cmd.exe when it needs it (spaces, shell characters). */
function cmdQuote(arg) {
  return /^[\w\-.:\\/=@]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/** npm of the Node running this script: its npm-cli.js when the install has one, else `npm` from PATH. */
function npm(args, options) {
  const nodeDir = dirname(process.execPath);
  const cli = [join(nodeDir, "node_modules/npm/bin/npm-cli.js"), join(nodeDir, "../lib/node_modules/npm/bin/npm-cli.js")].find((path) => existsSync(path));
  return cli
    ? spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: installTimeoutMs, ...options })
    : windows
      ? spawnSync(`npm ${args.map(cmdQuote).join(" ")}`, [], { encoding: "utf8", timeout: installTimeoutMs, shell: true, ...options })
      : spawnSync("npm", args, { encoding: "utf8", timeout: installTimeoutMs, ...options });
}

/** Runs the installed `multicode` command; .cmd shims need a shell on Windows. */
function multicode(command, args, options) {
  return windows
    ? run(`"${command}" ${args.map(cmdQuote).join(" ")}`, [], { ...options, shell: true })
    : run(command, args, options);
}

export async function smokeNpm(tarballArg, expectedArg) {
  const tarball = findTarball(tarballArg);
  const work = mkdtempSync(join(tmpdir(), "multicode-smoke-npm-"));
  const prefix = join(work, "prefix");
  const home = join(work, "home");
  // The shebang (`#!/usr/bin/env node`) and npm's shims run `node` from PATH: make it this Node.
  const env = {
    ...process.env,
    PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    HOME: home,
    USERPROFILE: home,
  };
  try {
    console.log(`Smoke-testing ${tarball} (Node ${process.version})`);
    const { packageDir, command } = globalLayout(prefix);
    let expected = expectedArg;
    const steps = [
      ["a. npm i -g", () => {
        const result = npm(["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tarball], { env: { ...env, npm_config_cache: join(work, "npm-cache") } });
        if (result.error) fail(`could not run npm: ${result.error.message}`);
        if (result.status !== 0) fail(`npm i -g ${tarball} failed: ${describeExit({ code: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr })}`);
        if (!existsSync(command)) fail(`npm did not create ${command}`);
        const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
        if (existsSync(join(packageDir, "node_modules"))) fail(`installing ${packageName} also installed dependencies: ${readdirSync(join(packageDir, "node_modules")).join(", ")}`);
        expected ??= manifest.version;
        if (manifest.version !== expected) fail(`the tarball is ${packageName}@${manifest.version}, expected ${expected}`);
      }],
      ["b. multicode --version", async () => {
        const result = await multicode(command, ["--version"], { env, cwd: work });
        if (result.code !== 0) fail(`multicode --version failed: ${describeExit(result)}`);
        if (result.stdout.trim() !== expected) fail(`multicode --version printed ${JSON.stringify(result.stdout.trim())}, expected ${expected}`);
      }],
      ["c. multicode --help", async () => {
        const result = await multicode(command, ["--help"], { env, cwd: work });
        if (result.code !== 0 || !result.stdout.includes("Usage: multicode")) fail(`multicode --help failed: ${describeExit(result)}`);
      }],
      ["d. multicode doctor", async () => {
        const result = await multicode(command, ["doctor"], { env, cwd: work });
        const lines = result.stdout.trim().split(/\r?\n/);
        if (result.code !== 0 && result.code !== 1) fail(`multicode doctor crashed: ${describeExit(result)}`);
        if (lines[0] !== `MultiCode ${expected} (npm ${packageName})`) fail(`multicode doctor's first line is ${JSON.stringify(lines[0])}: ${describeExit(result)}`);
        if (!lines.some((line) => line.startsWith("Agent log"))) fail(`multicode doctor stopped early: ${describeExit(result)}`);
        console.log(lines.map((line) => `  ${line}`).join("\n"));
      }],
      ["e. relay serve", () => stepRelay(join(packageDir, "bin/multicode.mjs"))],
      ["f. room create --dry-run", () => stepDryRun(join(packageDir, "bin/multicode.mjs"))],
    ];
    for (const [name, step] of steps) {
      const started = Date.now();
      await step();
      console.log(`ok ${name} (${Date.now() - started} ms)`);
    }
    console.log("npm package smoke test passed");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2) {
    console.error("Usage: node scripts/smoke-npm.mjs <tarball | folder with one .tgz> [expected-version]");
    process.exit(2);
  }
  smokeNpm(args[0], args[1] || undefined).catch((error) => {
    console.error(`smoke-npm: ${error instanceof SmokeFailure ? error.message : error?.stack ?? String(error)}`);
    process.exit(1);
  });
}
