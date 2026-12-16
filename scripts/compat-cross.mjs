#!/usr/bin/env node
/**
 * Runs the cross-version e2e test (packages/e2e/src/compat/cross-version.test.ts)
 * against an earlier release, in both directions.
 *
 *   npm run compat:cross              # the previous release
 *   npm run compat:cross -- v0.4.18   # any ref
 *   npm run compat:cross -- --keep    # keep the old build and print its path
 *
 * The old ref is the argument, else MULTICODE_COMPAT_OLD_REF, else the newest
 * v* tag that is an ancestor of HEAD and is not HEAD itself. Releases are cut
 * when the version changes, so that tag is what VSIX users last installed.
 *
 * The ref is extracted with `git archive` into a temporary directory (this
 * checkout, its index and branches are never touched) and built with only
 * what the test imports: `npm ci` and `npx tsc -b packages/cli packages/room-client`,
 * not the webview or the VSIX. This tree must be built first
 * (`npm run build`, or `npx tsc -b packages/e2e` in CI). MULTICODE_COMPAT_OLD_ROOT
 * set to a built checkout skips the extraction.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isEntryPoint } from "./is-entry-point.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const testFile = "packages/e2e/src/compat/cross-version.test.ts";

const git = (...args) => execFileSync("git", ["-C", repositoryRoot, ...args], { encoding: "utf8" }).trim();

/** The newest v* tag reachable from HEAD that does not point at HEAD. */
function previousReleaseRef() {
  const head = git("rev-parse", "HEAD");
  const tags = git("tag", "--merged", "HEAD", "--sort=-v:refname", "--list", "v*").split("\n").filter(Boolean);
  const tag = tags.find((candidate) => git("rev-parse", `${candidate}^{commit}`) !== head);
  if (!tag) throw new Error("No earlier v* tag is an ancestor of HEAD; fetch tags (fetch-depth: 0) or pass a ref.");
  return tag;
}

function run(command, args, cwd, env = {}) {
  console.error(`$ ${command} ${args.join(" ")}${cwd === repositoryRoot ? "" : `  (in ${cwd})`}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with ${result.status ?? result.signal}`);
}

/** Extract `ref` into a temporary directory and build the CLI and RoomClient there. */
function buildOld(ref) {
  const sha = git("rev-parse", `${ref}^{commit}`);
  const root = mkdtempSync(path.join(tmpdir(), `multicode-compat-${ref.replace(/[^A-Za-z0-9.]/g, "-")}-`));
  console.error(`Building ${ref} (${sha.slice(0, 12)}) in ${root}`);
  execFileSync("sh", ["-c", 'git -C "$1" archive "$2" | tar -x -C "$3"', "sh", repositoryRoot, sha, root], { stdio: "inherit" });
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], root);
  run("npx", ["tsc", "-b", "packages/cli", "packages/room-client"], root);
  return root;
}

function main(argv) {
  const keep = argv.includes("--keep");
  const refArgument = argv.find((value) => !value.startsWith("--"));
  const prebuilt = process.env.MULTICODE_COMPAT_OLD_ROOT?.trim() || undefined;
  const build = refArgument !== undefined || prebuilt === undefined;
  const oldRoot = build ? buildOld(refArgument ?? (process.env.MULTICODE_COMPAT_OLD_REF?.trim() || previousReleaseRef())) : path.resolve(prebuilt);
  try {
    run("npx", ["vitest", "run", testFile], repositoryRoot, { MULTICODE_COMPAT_OLD_ROOT: oldRoot });
  } finally {
    if (build && keep) console.error(`Kept the old build: MULTICODE_COMPAT_OLD_ROOT=${oldRoot}`);
    else if (build) rmSync(oldRoot, { recursive: true, force: true });
  }
}

if (isEntryPoint(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
