#!/usr/bin/env node
// Vendors the Codex app-server protocol types MultiCode uses as type-only .ts
// files under src/generated/codex.
//
// Usage (from packages/agent-adapters, or `npm run codex:types -w @multicode/agent-adapters -- <flags>`):
//   node scripts/codex-types.mjs [--codex <cmd> | --from <dir>] [--check] [--probe <version>] [--out <dir>]
//
//   --codex <cmd>    The Codex CLI to run (default: `codex` on PATH). Runs
//                    `<cmd> app-server generate-ts --experimental --out <tmp>`.
//   --from <dir>     Use an existing generate-ts output directory instead of
//                    running Codex. The version comes from --codex-version, or
//                    <dir>/VERSION, or "unknown".
//   --check          Regenerate into a temp directory and diff it against the
//                    committed copy. Prints added and removed ServerRequest and
//                    ServerNotification methods and the changed files; exits 1 on drift.
//   --probe <v>      Run `npx -y @openai/codex@<v> app-server generate-ts` and report
//                    whether the methods and fields MultiCode sends are present.
//                    Exits 1 when any is missing. Writes nothing.
//   --out <dir>      Where the vendored copy lives (default: src/generated/codex).
//
// Only the import closure of ROOTS is vendored (the full output is ~3.6 MB).
// Rewrites: extensionless relative specifiers become `./X.js` (NodeNext), and
// `bigint` becomes `number` (JSON numbers arrive as numbers). Files stay .ts,
// not .d.ts, so tsc checks them strictly (skipLibCheck would hide a broken
// import that silently turns every type into `any`) and emits them into dist.
// codex.ts imports them with `import type` only, so no bundle ever includes them.
//
// Plain Node ESM, no dependencies.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const ROOTS = [
  "ServerRequest",
  "ServerNotification",
  "InitializeParams",
  "InitializeResponse",
  "v2/ThreadStartParams",
  "v2/ThreadStartResponse",
  "v2/ThreadResumeParams",
  "v2/ThreadResumeResponse",
  "v2/TurnStartParams",
  "v2/TurnStartResponse",
  "v2/TurnSteerParams",
  "v2/TurnSteerResponse",
  "v2/TurnInterruptParams",
  "v2/ThreadCompactStartParams",
  "v2/ThreadRevertParams",
  "v2/ThreadRevertResponse",
  "v2/ModelListResponse",
  "v2/CommandExecutionRequestApprovalResponse",
  "v2/FileChangeRequestApprovalResponse",
  "v2/PermissionsRequestApprovalResponse",
  "v2/ToolRequestUserInputResponse",
  "v2/ServerRequestResolvedNotification",
];

const GENERATED_HEADER = "// GENERATED CODE! DO NOT MODIFY BY HAND!";

function usage(message) {
  if (message) console.error(message);
  console.error("Usage: codex-types.mjs [--codex <cmd> | --from <dir>] [--codex-version <v>] [--check] [--probe <version>] [--out <dir>]");
  process.exit(2);
}

function parseArgs(argv) {
  const options = { codex: "codex", from: undefined, codexVersion: undefined, check: false, probe: undefined, out: path.join(packageDirectory, "src/generated/codex") };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) usage(`${flag} needs a value`);
      return next;
    };
    if (flag === "--codex") options.codex = value();
    else if (flag === "--from") options.from = path.resolve(value());
    else if (flag === "--codex-version") options.codexVersion = value();
    else if (flag === "--check") options.check = true;
    else if (flag === "--probe") options.probe = value();
    else if (flag === "--out") options.out = path.resolve(value());
    else if (flag === "--help" || flag === "-h") usage();
    else usage(`Unknown option ${flag}`);
  }
  return options;
}

/** Runs a command split on whitespace, so `--codex "npx -y @openai/codex@0.157.0"` works. */
function run(command, args, options = {}) {
  const [file, ...prefix] = command.trim().split(/\s+/);
  return execFileSync(file, [...prefix, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

function codexVersion(command) {
  const output = run(command, ["--version"]).trim();
  const match = /(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(output);
  if (!match) throw new Error(`Could not read a version from \`${command} --version\`: ${output}`);
  return match[1];
}

/** Runs generate-ts into a fresh temp directory; falls back to no --experimental for old CLIs. */
function generate(command) {
  const directory = mkdtempSync(path.join(tmpdir(), "codex-ts-"));
  try {
    run(command, ["app-server", "generate-ts", "--experimental", "--out", directory]);
  } catch {
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory);
    run(command, ["app-server", "generate-ts", "--out", directory]);
  }
  return directory;
}

const specifierPattern = /(from\s+")(\.{1,2}\/[^"]+)(")/g;

/** Every file reachable from ROOTS through relative imports, as paths without extension relative to `source`. */
export function importClosure(source, roots = ROOTS) {
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const file = path.join(source, `${name}.ts`);
    if (!existsSync(file)) throw new Error(`Generated output has no ${name}.ts`);
    seen.add(name);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(specifierPattern)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), match[2].replace(/\.js$/, "")));
      if (!seen.has(target)) queue.push(target);
    }
  }
  return [...seen].sort();
}

/** Rewrites one generated file for NodeNext and JSON numbers, and stamps the version. */
export function rewrite(text, version) {
  let body = text.replace(specifierPattern, (_whole, before, specifier, after) => `${before}${specifier.endsWith(".js") ? specifier : `${specifier}.js`}${after}`);
  body = body.replace(/\bbigint\b/g, "number");
  const stamp = `// codex-cli ${version}; regenerate with npm run codex:types -w @multicode/agent-adapters`;
  const lines = body.split("\n");
  if (lines[0] === GENERATED_HEADER) lines.splice(1, 0, stamp);
  else lines.unshift(GENERATED_HEADER, stamp);
  return lines.join("\n");
}

function indexFile(version) {
  const lines = [
    GENERATED_HEADER,
    `// codex-cli ${version}; regenerate with npm run codex:types -w @multicode/agent-adapters`,
    "// The Codex app-server types MultiCode uses. Import them with `import type` only.",
    "",
  ];
  for (const root of ROOTS) lines.push(`export type { ${path.posix.basename(root)} } from "./${root}.js";`);
  return `${lines.join("\n")}\n`;
}

/** Writes the vendored copy of `source` into `out`, replacing whatever was there. */
function writeVendored(source, out, version) {
  rmSync(out, { recursive: true, force: true });
  const files = importClosure(source);
  for (const name of files) {
    const target = path.join(out, `${name}.ts`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, rewrite(readFileSync(path.join(source, `${name}.ts`), "utf8"), version));
  }
  writeFileSync(path.join(out, "index.ts"), indexFile(version));
  writeFileSync(path.join(out, "VERSION"), `${version}\n`);
  return files.length;
}

function listFiles(directory, prefix = "") {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(path.join(directory, entry.name), relative) : [relative];
  }).sort();
}

/** The method names of a ts-rs tagged union such as ServerRequest. */
export function unionMethods(directory, name) {
  const file = path.join(directory, `${name}.ts`);
  if (!existsSync(file)) return [];
  return [...readFileSync(file, "utf8").matchAll(/"method":\s*"([^"]+)"/g)].map((match) => match[1]);
}

function diffList(label, before, after) {
  const added = after.filter((name) => !before.includes(name));
  const removed = before.filter((name) => !after.includes(name));
  for (const name of added) console.log(`  + ${label} ${name}`);
  for (const name of removed) console.log(`  - ${label} ${name}`);
  return added.length + removed.length;
}

/** A vendored file without its codex-cli version stamp, so a version bump alone does not mark every file changed. */
function unstamped(file) {
  return readFileSync(file, "utf8").replace(/^\/\/ codex-cli .*; regenerate with npm run codex:types.*$/m, "");
}

function check(source, out, version) {
  const fresh = mkdtempSync(path.join(tmpdir(), "codex-ts-check-"));
  try {
    writeVendored(source, fresh, version);
    const committed = listFiles(out);
    const generated = listFiles(fresh);
    const added = generated.filter((file) => !committed.includes(file));
    const removed = committed.filter((file) => !generated.includes(file));
    const changed = generated.filter((file) => file !== "VERSION" && committed.includes(file) && unstamped(path.join(fresh, file)) !== unstamped(path.join(out, file)));
    const committedVersion = existsSync(path.join(out, "VERSION")) ? readFileSync(path.join(out, "VERSION"), "utf8").trim() : "none";
    const restamped = committedVersion !== version;
    if (!added.length && !removed.length && !changed.length && !restamped) {
      console.log(`Vendored Codex types match codex-cli ${version} (${generated.length} files).`);
      return 0;
    }
    console.log(`Vendored Codex types differ from codex-cli ${version}:`);
    if (restamped) console.log(`  VERSION ${committedVersion} -> ${version}`);
    diffList("ServerRequest", unionMethods(out, "ServerRequest"), unionMethods(fresh, "ServerRequest"));
    diffList("ServerNotification", unionMethods(out, "ServerNotification"), unionMethods(fresh, "ServerNotification"));
    for (const file of added) console.log(`  added   ${file}`);
    for (const file of removed) console.log(`  removed ${file}`);
    for (const file of changed) console.log(`  changed ${file}`);
    console.log("Regenerate with: npm run codex:types -w @multicode/agent-adapters");
    return 1;
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}

/** What MultiCode sends that older Codex versions may lack. */
const probes = [
  ["turn/steer request", (dir) => readOrEmpty(dir, "ClientRequest").includes('"turn/steer"')],
  ["thread/compact/start request", (dir) => readOrEmpty(dir, "ClientRequest").includes('"thread/compact/start"')],
  ["model/list request", (dir) => readOrEmpty(dir, "ClientRequest").includes('"model/list"')],
  ["ThreadResumeParams.excludeTurns", (dir) => /\bexcludeTurns\??:/.test(readOrEmpty(dir, "v2/ThreadResumeParams"))],
  ["ThreadStartParams.approvalsReviewer", (dir) => /\bapprovalsReviewer\??:/.test(readOrEmpty(dir, "v2/ThreadStartParams"))],
  ["item/permissions/requestApproval request", (dir) => unionMethods(dir, "ServerRequest").includes("item/permissions/requestApproval")],
];

function readOrEmpty(directory, name) {
  const file = path.join(directory, `${name}.ts`);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** Which of the probes `directory` (a generate-ts output) passes. */
export function probeDirectory(directory) {
  return probes.map(([label, present]) => ({ label, present: present(directory) }));
}

function probe(version) {
  const command = `npx -y @openai/codex@${version}`;
  const directory = generate(command);
  try {
    const results = probeDirectory(directory);
    console.log(`codex-cli ${version}:`);
    for (const { label, present } of results) console.log(`  ${present ? "present" : "MISSING"}  ${label}`);
    return results.every(({ present }) => present) ? 0 : 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.probe) {
    process.exitCode = probe(options.probe);
    return;
  }

  let source = options.from;
  let version = options.codexVersion;
  let temporary;
  if (source) {
    const versionFile = path.join(source, "VERSION");
    version ??= existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : "unknown";
  } else {
    version ??= codexVersion(options.codex);
    temporary = generate(options.codex);
    source = temporary;
  }
  try {
    if (options.check) {
      process.exitCode = check(source, options.out, version);
      return;
    }
    const count = writeVendored(source, options.out, version);
    console.log(`Vendored ${count} Codex type files from codex-cli ${version} into ${path.relative(process.cwd(), options.out) || "."}.`);
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
