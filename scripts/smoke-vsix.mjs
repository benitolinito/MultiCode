#!/usr/bin/env node
// Smoke-tests the shipped extension: the files that would be (or were) packed
// into the VSIX, run on this machine's Node.
//
// Usage: node scripts/smoke-vsix.mjs <extensionRoot>
//   <extensionRoot> is either the `extension/` folder of an unzipped VSIX, or
//   apps/vscode itself (`npm run package` runs it as `.` before `vsce package`).
//   In a source tree only the paths the package.json `files` allowlist ships
//   (plus package.json and README.md, which vsce always adds) are checked.
//
// Steps, each with a 20 s timeout; the first failure exits 1:
//   a. required files exist and no denied file (sourcemap, TypeScript, .env, ...) ships
//   b. dist/extension.js loads with a stubbed `vscode` module and exports activate/deactivate
//   c. `multicode-cli.mjs --version` prints the package.json version
//   d. `--help` and `doctor --help` succeed
//   e. `relay serve --port 0` answers /health and stops on SIGTERM
//   f. `room create --dry-run` accepts a fresh git repository
//   g. dist/webview/chat.js compiles
//   h. (unpacked VSIX only) the README's repository links were rewritten
//      against apps/vscode, not the repository root
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const stepTimeoutMs = 20_000;
const relayStopTimeoutMs = 5_000;
const cliPath = "dist/multicode-cli.mjs";
const webviewPath = "dist/webview/chat.js";
const webviewIconPath = "media/multicode-square.svg";
/** vsce adds these whatever `files` says. */
const alwaysPacked = ["package.json", "README.md"];
/** Never shipped. Paths are relative to the extension root, with `/` separators. */
const denyPatterns = [
  { label: "sourcemap", test: (path) => path.endsWith(".map") },
  { label: "TypeScript source", test: (path) => /\.[cm]?ts$/.test(path) },
  { label: "tsc build info", test: (path) => path.endsWith(".tsbuildinfo") },
  { label: "environment file", test: (path) => basename(path).startsWith(".env") },
  { label: "tsc output (out/)", test: (path) => path.startsWith("out/") },
  { label: "build script (scripts/)", test: (path) => path.startsWith("scripts/") },
  { label: "e2e test (e2e/)", test: (path) => path.startsWith("e2e/") },
  { label: "release notes", test: (path) => path === "release-notes.md" },
];
const childEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };

export class SmokeFailure extends Error {}

function fail(message) {
  throw new SmokeFailure(message);
}

function basename(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Every file under `dir`, relative and `/`-separated; node_modules and .git are skipped. */
export function listFiles(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return files.sort();
}

/** A `files` glob as a RegExp: `**` spans directories, `*` and `?` do not; a bare directory matches its contents. */
export function globToRegExp(glob) {
  const pattern = glob.replace(/^\.\//, "").replace(/\/$/, "");
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
      if (pattern[index + 1] === "/") index += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}(?:/.*)?$`);
}

/** The files the VSIX contains (extracted) or would contain (source tree, through the `files` allowlist). */
export function shippedFiles(root, manifest, extracted) {
  const all = listFiles(root);
  if (extracted) return all;
  if (!Array.isArray(manifest.files)) fail(`${join(root, "package.json")} has no "files" allowlist; vsce would pack the whole folder`);
  const allow = [...manifest.files, ...alwaysPacked].map(globToRegExp);
  return all.filter((path) => allow.some((regExp) => regExp.test(path)));
}

/** Step a's verdict as a list of problems; empty when the file set is fine. */
export function checkShippedFiles(manifest, files) {
  const problems = [];
  const shipped = new Set(files);
  const required = [manifest.main, manifest.icon, cliPath, webviewPath, webviewIconPath]
    .filter((path) => typeof path === "string")
    .map((path) => path.replace(/^\.\//, ""));
  if (typeof manifest.main !== "string") problems.push('package.json has no "main"');
  if (typeof manifest.icon !== "string") problems.push('package.json has no "icon"');
  for (const path of required) if (!shipped.has(path)) problems.push(`missing ${path}`);
  for (const path of files) {
    const denied = denyPatterns.find((pattern) => pattern.test(path));
    if (denied) problems.push(`${path} must not ship (${denied.label})`);
  }
  return problems;
}

/**
 * Step h's verdict as a list of problems. vsce rewrites the README's relative
 * links against the repository URL, and unless the package script passes
 * --baseContentUrl/--baseImagesUrl it uses the repository root, not
 * apps/vscode. A rewritten link whose path is itself a shipped file
 * (media/..., SUPPORT.md) then points at a file the repository root does not
 * have, and the Marketplace and Open VSX pages show it broken. README.md,
 * LICENSE and package.json are skipped: the repository root has its own, so a
 * link to those may be deliberate.
 */
export function checkPackagedReadme(text, files) {
  const alsoAtRoot = new Set(["readme.md", "license", "package.json"]);
  const shipped = new Set(files.map((path) => path.toLowerCase()).filter((path) => !alsoAtRoot.has(path)));
  const problems = [];
  for (const match of text.matchAll(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:blob|raw)\/[^/\s]+\/([^\s)"'<>#?]+)/g)) {
    if (shipped.has(match[1].toLowerCase())) problems.push(`${match[0]} points at the repository root, not apps/vscode`);
  }
  for (const match of text.matchAll(/(?:\]\(|\bsrc=["'])(?!https?:|#|mailto:)([^)"'\s]+)/g)) {
    problems.push(`relative link ${match[1]} was not rewritten`);
  }
  return problems;
}

/** An unzipped VSIX has extension.vsixmanifest next to (or, once installed, inside) the extension folder. */
function isExtractedVsix(root) {
  return existsSync(join(root, "..", "extension.vsixmanifest")) || existsSync(join(root, ".vsixmanifest"));
}

/** Runs a command to completion, or fails it once the step timeout passes. */
export function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env: childEnv, stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new SmokeFailure(`${[command, ...args].join(" ")} did not finish within ${stepTimeoutMs / 1000} s`));
    }, stepTimeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new SmokeFailure(`could not start ${command}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

export function describeExit(result) {
  const output = `${result.stderr}${result.stdout}`.trim().split("\n").slice(-20).join("\n");
  return `${result.signal ? `signal ${result.signal}` : `exit ${result.code}`}${output ? `\n${output}` : ""}`;
}

async function runCli(cli, args, options) {
  const result = await run(process.execPath, [cli, ...args], options);
  if (result.code !== 0) fail(`multicode ${args.join(" ")} failed: ${describeExit(result)}`);
  return result;
}

/**
 * Child-process half of step b: injects a stub `vscode` module, requires the
 * extension bundle and checks its exports. The stub is a deep Proxy that can
 * be called, constructed, extended and read at any depth.
 */
function loadExtensionWithStubbedVscode(bundlePath) {
  const stubCache = new Map();
  const stub = (path) => {
    if (stubCache.has(path)) return stubCache.get(path);
    const children = new Map();
    const proxy = new Proxy(function vscodeStub() {}, {
      get(target, property) {
        if (property === "then" || property === "__esModule") return undefined;
        if (property === Symbol.toPrimitive) return () => path;
        if (property === Symbol.iterator) return function* empty() {};
        if (typeof property === "symbol") return Reflect.get(target, property);
        if (!children.has(property)) children.set(property, stub(`${path}.${property}`));
        return children.get(property);
      },
      apply: () => stub(`${path}()`),
      construct: () => stub(`new ${path}`),
    });
    stubCache.set(path, proxy);
    return proxy;
  };
  const vscode = stub("vscode");
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function resolveWithVscode(request, ...rest) {
    return request === "vscode" ? "vscode" : resolveFilename.call(this, request, ...rest);
  };
  const require = createRequire(import.meta.url);
  require.cache.vscode = { id: "vscode", filename: "vscode", loaded: true, exports: vscode };
  const extension = require(resolve(bundlePath));
  for (const name of ["activate", "deactivate"]) {
    if (typeof extension[name] !== "function") throw new Error(`${bundlePath} does not export ${name}() (got ${typeof extension[name]})`);
  }
  console.log("extension loaded: activate and deactivate are functions");
}

async function stepLoadExtension(root, manifest) {
  const bundle = join(root, manifest.main);
  const result = await run(process.execPath, [fileURLToPath(import.meta.url), "--load-extension", bundle]);
  if (result.code !== 0) fail(`${manifest.main} did not load with a stubbed vscode module: ${describeExit(result)}`);
}

async function stepVersion(cli, manifest) {
  const { stdout } = await runCli(cli, ["--version"]);
  if (stdout.trim() !== manifest.version) {
    fail(`multicode --version printed ${JSON.stringify(stdout.trim())}, expected the package.json version ${manifest.version}`);
  }
}

async function stepHelp(cli) {
  for (const args of [["--help"], ["doctor", "--help"]]) {
    const { stdout } = await runCli(cli, args);
    if (!stdout.trim()) fail(`multicode ${args.join(" ")} printed nothing`);
  }
}

/** Exercises the ws dependency and the createRequire banner in the CLI bundle. */
export async function stepRelay(cli) {
  const child = spawn(process.execPath, [cli, "relay", "serve", "--host", "127.0.0.1", "--port", "0"], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exited = new Promise((resolvePromise) => child.on("close", (code, signal) => resolvePromise({ code, signal })));
  try {
    const port = await new Promise((resolvePromise, reject) => {
      let buffered = "";
      const timer = setTimeout(() => reject(new SmokeFailure(`relay did not log relay.listening within ${stepTimeoutMs / 1000} s:\n${output.trim()}`)), stepTimeoutMs);
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.stdout.on("data", (chunk) => {
        output += chunk;
        buffered += chunk;
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (entry?.event === "relay.listening" && Number.isInteger(entry.port)) {
            clearTimeout(timer);
            resolvePromise(entry.port);
          }
        }
      });
      child.on("error", (error) => { clearTimeout(timer); reject(new SmokeFailure(`could not start the relay: ${error.message}`)); });
      void exited.then((exit) => { clearTimeout(timer); reject(new SmokeFailure(`relay exited before listening: ${describeExit({ ...exit, stdout: output, stderr: "" })}`)); });
    });
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(stepTimeoutMs) });
    const body = await response.json().catch(() => undefined);
    if (!response.ok || body?.ok !== true) fail(`relay /health answered ${response.status} ${JSON.stringify(body)}`);
    child.kill("SIGTERM");
    let stopTimer;
    const stopped = await Promise.race([exited, new Promise((resolvePromise) => { stopTimer = setTimeout(resolvePromise, relayStopTimeoutMs, undefined); })]);
    clearTimeout(stopTimer);
    if (!stopped) fail(`relay did not exit within ${relayStopTimeoutMs / 1000} s of SIGTERM`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

export async function stepDryRun(cli) {
  const repo = mkdtempSync(join(tmpdir(), "multicode-smoke-repo-"));
  const home = mkdtempSync(join(tmpdir(), "multicode-smoke-home-"));
  try {
    const git = (args) => spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: stepTimeoutMs, env: childEnv });
    for (const args of [
      ["init", "-q"],
      ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init"],
    ]) {
      const result = git(args);
      if (result.status !== 0) fail(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
    }
    await runCli(cli, ["room", "create", "--dry-run"], { cwd: repo, env: { ...childEnv, HOME: home, USERPROFILE: home } });
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

function stepWebview(root) {
  const path = join(root, webviewPath);
  try {
    new vm.Script(readFileSync(path, "utf8"), { filename: path });
  } catch (error) {
    fail(`${webviewPath} does not compile: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function stepReadme(root) {
  const files = listFiles(root);
  const readme = files.find((path) => path.toLowerCase() === "readme.md");
  if (!readme) fail("the VSIX has no readme.md");
  const problems = checkPackagedReadme(readFileSync(join(root, readme), "utf8"), files);
  if (problems.length) fail(`${readme} has broken links (see the package script's --baseContentUrl/--baseImagesUrl):\n  ${problems.join("\n  ")}`);
}

export async function smoke(rootArg) {
  const root = resolve(rootArg);
  const manifestPath = join(root, "package.json");
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) fail(`${manifestPath} not found; pass the extension folder (vsix/extension or apps/vscode)`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const extracted = isExtractedVsix(root);
  const cli = join(root, cliPath);
  const steps = [
    ["a. shipped files", () => {
      const problems = checkShippedFiles(manifest, shippedFiles(root, manifest, extracted));
      if (problems.length) fail(`the ${extracted ? "VSIX" : "files allowlist"} is wrong:\n  ${problems.join("\n  ")}`);
    }],
    ["b. extension loads", () => stepLoadExtension(root, manifest)],
    ["c. --version", () => stepVersion(cli, manifest)],
    ["d. --help, doctor --help", () => stepHelp(cli)],
    ["e. relay serve", () => stepRelay(cli)],
    ["f. room create --dry-run", () => stepDryRun(cli)],
    ["g. webview compiles", () => stepWebview(root)],
  ];
  if (extracted) steps.push(["h. README links", () => stepReadme(root)]);
  console.log(`Smoke-testing ${extracted ? "the unpacked VSIX" : "the files allowlist"} at ${root} (version ${manifest.version}, Node ${process.version})`);
  for (const [name, step] of steps) {
    const started = Date.now();
    await step();
    console.log(`ok ${name} (${Date.now() - started} ms)`);
  }
  console.log("VSIX smoke test passed");
}

/** Whether this file is the entry point. Node resolves symlinks for the main module, so argv[1] is compared as a real path; a mismatch would skip every step and exit 0. */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const [first, second] = process.argv.slice(2);
  if (first === "--load-extension") {
    loadExtensionWithStubbedVscode(second);
    // The bundle may start timers at load time; the check is done.
    process.exit(0);
  }
  if (!first || process.argv.length > 3) {
    console.error("Usage: node scripts/smoke-vsix.mjs <extensionRoot>");
    process.exit(2);
  }
  smoke(first).catch((error) => {
    console.error(`smoke-vsix: ${error instanceof SmokeFailure ? error.message : error?.stack ?? String(error)}`);
    process.exit(1);
  });
}
