#!/usr/bin/env node
// Prepares a release in the working tree; it never commits, tags or pushes.
//
//   npm run release:prepare -- <x.y.z>
//
// Sets the version in apps/vscode/package.json and package-lock.json (through
// `npm version`), packages/protocol/src/version.ts (the CLI's and adapters'
// productVersion), and renames the CHANGELOG's `## Unreleased` heading to
// `## <x.y.z>`. No new empty Unreleased heading is added, because the
// CHANGELOG ships to the Marketplace as is.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { changelogSection } from "./changelog.mjs";

const packageFile = "apps/vscode/package.json";
const changelogFile = "apps/vscode/CHANGELOG.md";
const versionFile = "packages/protocol/src/version.ts";
const versionPattern = /(export const productVersion = ")([^"]*)(";)/;
const unreleasedPattern = /^## Unreleased[ \t]*(?=\r?$)/m;

/**
 * Returns why `next` cannot follow `current`, or null when it can. Only strict
 * x.y.z numbers are accepted, so no pre-release tags reach the Marketplace.
 *
 * @param {string} current
 * @param {string} next
 * @returns {string | null}
 */
export function bumpCheck(current, next) {
  const parse = (value) => (/^(\d+)\.(\d+)\.(\d+)$/.exec(value) ?? []).slice(1).map(Number);
  const to = parse(next);
  if (to.length !== 3) return `"${next}" is not a plain x.y.z version`;
  const from = parse(current);
  if (from.length !== 3) return `the current version "${current}" is not a plain x.y.z version`;
  for (let i = 0; i < 3; i++) {
    if (to[i] > from[i]) return null;
    if (to[i] < from[i]) break;
  }
  return `${next} is not greater than the current version ${current}`;
}

/**
 * Renames the `## Unreleased` heading to `## <version>`.
 *
 * @param {string} markdown
 * @param {string} version
 * @returns {{ markdown: string } | { error: string }}
 */
export function renameUnreleased(markdown, version) {
  if (!unreleasedPattern.test(markdown)) return { error: "CHANGELOG.md has no `## Unreleased` section" };
  if (changelogSection(markdown, "Unreleased") === null) return { error: "CHANGELOG.md's `## Unreleased` section is empty" };
  if (markdown.split(/\r?\n/).some((line) => line.trim() === `## ${version}`)) {
    return { error: `CHANGELOG.md already has a \`## ${version}\` section` };
  }
  return { markdown: markdown.replace(unreleasedPattern, `## ${version}`) };
}

/** Runs npm without a shell: through npm's own CLI script when npm started us. */
function runNpm(args, cwd) {
  const npmCli = process.env.npm_execpath;
  const result = npmCli && /npm-cli\.[cm]?js$/.test(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd, stdio: "inherit" })
    : spawnSync("npm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  return result.status ?? 1;
}

/**
 * @param {string[]} argv arguments after the script path
 * @returns {number} exit code
 */
export function main(argv, { root = fileURLToPath(new URL("..", import.meta.url)), npm = runNpm, out = process.stdout, err = process.stderr } = {}) {
  const [next] = argv;
  if (!next || argv.length !== 1) {
    err.write("Usage: npm run release:prepare -- <x.y.z>\n");
    return 2;
  }
  const current = JSON.parse(readFileSync(join(root, packageFile), "utf8")).version;
  const bumpError = bumpCheck(current, next);
  if (bumpError) {
    err.write(`${bumpError}\n`);
    return 1;
  }
  const renamed = renameUnreleased(readFileSync(join(root, changelogFile), "utf8"), next);
  if ("error" in renamed) {
    err.write(`${renamed.error}\n`);
    return 1;
  }
  const versionSource = readFileSync(join(root, versionFile), "utf8");
  if (!versionPattern.test(versionSource)) {
    err.write(`${versionFile} has no \`export const productVersion = "..."\` line\n`);
    return 1;
  }

  if (npm(["version", next, "--workspace", "multicode", "--no-git-tag-version"], root) !== 0) {
    err.write("npm version failed; nothing else was changed\n");
    return 1;
  }
  writeFileSync(join(root, versionFile), versionSource.replace(versionPattern, `$1${next}$3`));
  writeFileSync(join(root, changelogFile), renamed.markdown);

  out.write([
    `Prepared ${next} (was ${current}). Changed:`,
    `  ${packageFile}`,
    "  package-lock.json",
    `  ${versionFile}`,
    `  ${changelogFile}`,
    "Add the wire capture (RELEASING.md), review the diff, then stage everything, including the new capture directory:",
    `  git add -A && git commit -m "release: v${next}"`,
    "",
  ].join("\n"));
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
  process.exitCode = main(process.argv.slice(2));
}
