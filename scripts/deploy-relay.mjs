#!/usr/bin/env node
// Deploys the Cloudflare relay (apps/relay-worker) only when it is safe to:
//
//   npm run relay:deploy [-- --dry-run] [--allow-unmerged] [--skip-tests]
//                        [--allow-protocol-change] [--relay-url <url>]
//
// 1. The relay's inputs (apps/relay-worker, packages/protocol, package.json,
//    package-lock.json) have no uncommitted or untracked changes.
// 2. HEAD is on main's upstream (read from git, never hard-coded), so only
//    reviewed commits go live. --allow-unmerged downgrades this to a warning.
// 3. packages/protocol and packages/relay build, and the relay conformance
//    tests pass (--skip-tests skips them).
// 4. The live relay's /health is read (read-only): every pipe protocol it
//    accepts must still be accepted, or clients in the field are locked out
//    (--allow-protocol-change overrides; see RELEASING.md). Deploying a commit
//    older than the live `build` is a rollback and gets a warning.
// 5. wrangler deploys with the commit in the version message and tag, and in
//    RELAY_BUILD, which /health reports as `build`.
//
// --dry-run runs every check and `wrangler deploy --dry-run`, uploading nothing.
// A raw `npx wrangler deploy` remains the unguarded escape hatch; it leaves
// `build` off /health.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** Paths whose changes would reach the deployed Worker. */
export const guardedPaths = ["apps/relay-worker", "packages/protocol", "package.json", "package-lock.json"];

const usage = "Usage: npm run relay:deploy -- [--dry-run] [--allow-unmerged] [--skip-tests] [--allow-protocol-change] [--relay-url <wss|https URL>]";

/**
 * @typedef {object} DeployFlags
 * @property {boolean} [dryRun]
 * @property {boolean} [allowUnmerged]
 * @property {boolean} [skipTests]
 * @property {boolean} [allowProtocolChange]
 * @property {string} [relayUrl]
 *
 * @typedef {object} DeployFacts
 * @property {string[]} dirty `git status --porcelain` lines under guardedPaths
 * @property {string[]} dirtyElsewhere the other `git status --porcelain` lines
 * @property {string | null} upstream main's upstream, e.g. `origin/main`, or null when main has none
 * @property {string | null} [fetchError] why `git fetch` failed (the local upstream ref is used)
 * @property {boolean} merged whether HEAD is an ancestor of the upstream
 * @property {number[]} [localAccepted] pipe protocols this checkout's relay accepts
 * @property {string} [liveUrl] the /health URL compared against
 * @property {{ accepted: number[], build?: string } | null} [live] what /health reported
 * @property {string | null} [liveError] why /health could not be read
 * @property {boolean} [rollback] HEAD is a strict ancestor of the live build
 */

/**
 * Pure: decides from the gathered facts whether the deploy may go ahead.
 * Protocol facts are optional, so the git checks can run before the build.
 *
 * @param {DeployFacts} facts
 * @param {DeployFlags} flags
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkDeploy(facts, flags = {}) {
  const errors = [];
  const warnings = [];

  if (facts.dirty.length > 0) {
    errors.push(`The relay's inputs have uncommitted changes; commit or stash them first:\n${facts.dirty.map((line) => `    ${line}`).join("\n")}`);
  }
  if (facts.dirtyElsewhere.length > 0) {
    warnings.push(`${facts.dirtyElsewhere.length} uncommitted change(s) outside the relay's inputs (not deployed).`);
  }

  if (facts.fetchError) warnings.push(`Could not fetch ${facts.upstream ?? "main's upstream"} (${facts.fetchError}); comparing against the local ref ${facts.upstream ?? "(none)"}.`);
  const unmerged = facts.upstream === null
    ? "main has no upstream branch, so it cannot be checked that HEAD is merged."
    : facts.merged ? null : `HEAD is not on ${facts.upstream}. Deploy only commits merged to main.`;
  if (unmerged) {
    if (flags.allowUnmerged) warnings.push(`--allow-unmerged: ${unmerged} Deploying anyway.`);
    else errors.push(`${unmerged} Pass --allow-unmerged to deploy anyway (for example from a fork's branch).`);
  }

  if (facts.localAccepted && facts.liveUrl) {
    const where = `${facts.liveUrl} (choose another relay with --relay-url or MULTICODE_RELAY_URL)`;
    if (facts.live) {
      const dropped = facts.live.accepted.filter((version) => !facts.localAccepted.includes(version));
      if (dropped.length > 0) {
        const message = `The live relay at ${where} accepts pipe protocol ${dropped.map((v) => `v${v}`).join(", ")}, which this build no longer accepts; clients on it would be locked out. Follow the expand, migrate, contract order in RELEASING.md.`;
        if (flags.allowProtocolChange) warnings.push(`--allow-protocol-change: ${message}`);
        else errors.push(`${message} Pass --allow-protocol-change once the support window has passed.`);
      }
      if (facts.rollback) {
        warnings.push(`This is a rollback: HEAD is older than the live build ${facts.live.build}. For an emergency, \`npx wrangler rollback\` (in apps/relay-worker) restores a previous version faster.`);
      }
    } else {
      warnings.push(`Could not read ${where}${facts.liveError ? `: ${facts.liveError}` : ""}. The protocol and rollback checks were skipped.`);
    }
  }

  return { errors, warnings };
}

/** ws(s)://host/path → http(s)://host/health. */
export function healthUrl(relayUrl) {
  const url = new URL(relayUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  else if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${relayUrl} is not a ws, wss, http or https URL`);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/health`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** The protocols a /health body says the relay accepts, or null when it says none. */
export function liveAccepted(body) {
  if (Array.isArray(body?.protocols) && body.protocols.every(Number.isInteger)) return body.protocols;
  return Number.isInteger(body?.protocol) ? [body.protocol] : null;
}

/** @param {string[]} argv */
export function parseFlags(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      "dry-run": { type: "boolean" },
      "allow-unmerged": { type: "boolean" },
      "skip-tests": { type: "boolean" },
      "allow-protocol-change": { type: "boolean" },
      "relay-url": { type: "string" },
    },
  });
  return {
    dryRun: values["dry-run"] === true,
    allowUnmerged: values["allow-unmerged"] === true,
    skipTests: values["skip-tests"] === true,
    allowProtocolChange: values["allow-protocol-change"] === true,
    relayUrl: values["relay-url"],
  };
}

function runProcess(command, args, { cwd, inherit = false } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: inherit ? "inherit" : "pipe" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error ? String(result.error) : "") };
}

async function fetchHealth(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const lines = (text) => text.split(/\r?\n/).filter((line) => line.length > 0);

/**
 * @param {string[]} argv arguments after the script path
 * @returns {Promise<number>} exit code
 */
export async function main(argv, {
  root = fileURLToPath(new URL("..", import.meta.url)),
  run = runProcess,
  getHealth = fetchHealth,
  importPipe = () => import(pathToFileURL(join(root, "packages/protocol/dist/pipe.js")).href),
  env = process.env,
  exists = existsSync,
  out = process.stdout,
  err = process.stderr,
} = {}) {
  /** @type {DeployFlags} */
  let flags;
  let liveUrl;
  try {
    flags = parseFlags(argv);
    liveUrl = flags.relayUrl ?? env.MULTICODE_RELAY_URL;
    if (liveUrl) liveUrl = healthUrl(liveUrl);
  } catch (error) {
    err.write(`${error instanceof Error ? error.message : error}\n${usage}\n`);
    return 2;
  }
  const git = (...args) => run("git", args, { cwd: root });
  const node = (script, args, cwd = root) => run(process.execPath, [script, ...args], { cwd, inherit: true }).status;
  const shown = new Set();
  const report = ({ errors, warnings }) => {
    for (const warning of warnings.filter((w) => !shown.has(w))) {
      shown.add(warning);
      err.write(`warning: ${warning}\n`);
    }
    for (const error of errors) err.write(`error: ${error}\n`);
    if (errors.length > 0) err.write("Relay not deployed.\n");
    return errors.length === 0;
  };

  // a. Clean inputs.
  const status = (...pathspec) => {
    const result = git("status", "--porcelain", "--untracked-files=all", ...(pathspec.length ? ["--", ...pathspec] : []));
    if (result.status !== 0) throw new Error(`git status failed: ${result.stderr.trim()}`);
    return lines(result.stdout);
  };
  /** @type {DeployFacts} */
  const facts = { dirty: [], dirtyElsewhere: [], upstream: null, merged: false };
  let head;
  try {
    facts.dirty = status(...guardedPaths);
    facts.dirtyElsewhere = status().filter((line) => !facts.dirty.includes(line));
    head = git("rev-parse", "HEAD").stdout.trim();
    if (!head) throw new Error("git rev-parse HEAD failed");
  } catch (error) {
    err.write(`${error instanceof Error ? error.message : error}\n`);
    return 1;
  }

  // b. HEAD on main's upstream.
  const [upstream = "", remote = "", remoteRef = ""] = git("for-each-ref", "--format=%(upstream:short)%09%(upstream:remotename)%09%(upstream:remoteref)", "refs/heads/main").stdout.trim().split("\t");
  if (upstream) {
    facts.upstream = upstream;
    if (remote && remote !== ".") {
      const fetched = git("fetch", remote, remoteRef || "main", "--quiet");
      if (fetched.status !== 0) facts.fetchError = fetched.stderr.trim().split(/\r?\n/).pop() || "git fetch failed";
    }
    facts.merged = git("merge-base", "--is-ancestor", "HEAD", upstream).status === 0;
  }
  if (!report(checkDeploy(facts, flags))) return 1;

  // c. Build what the Worker and the tests import.
  out.write("Building packages/protocol and packages/relay...\n");
  if (node(join(root, "node_modules/typescript/bin/tsc"), ["-b", "packages/protocol", "packages/relay"]) !== 0) {
    err.write("error: the build failed. Relay not deployed.\n");
    return 1;
  }

  // d. Conformance tests: the Worker and the Node relay pass the same suite.
  if (flags.skipTests) {
    err.write("warning: --skip-tests: the relay conformance tests were not run.\n");
  } else if (node(join(root, "node_modules/vitest/vitest.mjs"), ["run", "apps/relay-worker", "packages/relay"]) !== 0) {
    err.write("error: the relay tests failed. Relay not deployed.\n");
    return 1;
  }

  // e. Protocol acceptance and rollback against the live relay.
  const pipe = await importPipe();
  const pipeVersion = pipe.pipeProtocolVersion;
  facts.localAccepted = Array.isArray(pipe.acceptedPipeProtocolVersions) ? [...pipe.acceptedPipeProtocolVersions] : [pipeVersion];
  facts.liveUrl = liveUrl ?? healthUrl(pipe.publicRelayUrl);
  facts.live = null;
  try {
    const body = await getHealth(facts.liveUrl);
    const accepted = liveAccepted(body);
    if (body?.ok !== true || !accepted) throw new Error("its /health did not report a pipe protocol");
    facts.live = { accepted, ...(typeof body.build === "string" && body.build ? { build: body.build } : {}) };
  } catch (error) {
    facts.liveError = error instanceof Error ? (error.name === "TimeoutError" ? "timed out after 5 s" : error.message) : String(error);
  }
  out.write(`Compared the pipe protocol with ${facts.liveUrl}${facts.live ? ` (accepts ${facts.live.accepted.map((v) => `v${v}`).join(", ")}${facts.live.build ? `, build ${facts.live.build}` : ""})` : ""}.\n`);
  if (facts.live?.build && /^[0-9a-f]{4,40}$/i.test(facts.live.build)) {
    const liveSha = git("rev-parse", "--verify", "--quiet", `${facts.live.build}^{commit}`).stdout.trim();
    facts.rollback = liveSha !== "" && liveSha !== head && git("merge-base", "--is-ancestor", "HEAD", liveSha).status === 0;
  }
  if (!report(checkDeploy(facts, flags))) return 1;

  // f. Deploy, recording the commit.
  const sha = git("rev-parse", "--short=12", "HEAD").stdout.trim();
  const workerDir = join(root, "apps/relay-worker");
  const wrangler = [join(workerDir, "node_modules/wrangler/bin/wrangler.js"), join(root, "node_modules/wrangler/bin/wrangler.js")].find((path) => exists(path));
  if (!wrangler) {
    err.write("error: wrangler is not installed; run `npm install`. Relay not deployed.\n");
    return 1;
  }
  const outdir = flags.dryRun ? mkdtempSync(join(tmpdir(), "multicode-relay-")) : null;
  const args = outdir
    ? ["deploy", "--dry-run", "--outdir", outdir]
    : ["deploy", "--message", `${sha} pipe v${pipeVersion}`, "--tag", sha, "--var", `RELAY_BUILD:${sha}`];
  out.write(`${flags.dryRun ? "Dry run (nothing is uploaded)" : `Deploying ${sha} (pipe v${pipeVersion})`}: wrangler ${args.join(" ")}\n`);
  let deployed;
  try {
    deployed = node(wrangler, args, workerDir) === 0;
  } finally {
    if (outdir) rmSync(outdir, { recursive: true, force: true });
  }
  if (!deployed) {
    err.write("error: wrangler deploy failed.\n");
    return 1;
  }
  out.write(flags.dryRun
    ? `Dry run passed. A real deploy would record ${sha} as \`build\` on /health.\n`
    : `Deployed ${sha}. Check that ${facts.liveUrl} reports "build": "${sha}".\n`);
  return 0;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2));
}
