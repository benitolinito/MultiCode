#!/usr/bin/env node
// Writes scripts/test-durations.json: how long each test file took on each CI
// platform, read from the unit test jobs of "Build VS Code extension" runs.
// vitest.config.ts splits `--shard` runs by it, so each shard gets about the
// same amount of work. Refresh it when the shards of a CI run finish far apart,
// or after adding or splitting a slow test file.
//
//   node scripts/test-durations.mjs [run-id...]
//
// A file's time varies by a quarter or so from run to run, so given several
// runs it records each file's mean. Without a run id, reads the newest
// successful run on main. Needs the gh CLI, signed in. A platform the runs have
// no unit test job for keeps its entries.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const output = fileURLToPath(new URL("./test-durations.json", import.meta.url));

/** The word in a job's name that says which runner it ran on, and the matching `process.platform`. */
const platforms = [
  ["windows", "win32"],
  ["macos", "darwin"],
  ["ubuntu", "linux"],
];

/**
 * Per-file durations from a vitest default-reporter log: its
 * `✓ <project> <file> (<n> tests…) <ms>ms` lines. Colour codes, raw or as
 * GitHub's log download spells them (`^[[`), are ignored.
 *
 * @param {string} log
 * @returns {Record<string, number>}
 */
export function fileDurations(log) {
  const plain = log.replace(/(?:\x1b|\^\[)\[[0-9;]*m/g, "");
  /** @type {Record<string, number>} */
  const durations = {};
  for (const match of plain.matchAll(/[✓×❯]\s+(?:\S+\s+)?(\S+\.test\.m?[jt]s) \(\d+ tests?[^)]*\) (\d+)ms\s*$/gm)) {
    durations[match[1]] = Number(match[2]);
  }
  return durations;
}

/** @param {string[]} args */
function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** @param {Record<string, number>} durations */
function sorted(durations) {
  return Object.fromEntries(Object.entries(durations).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** @param {string[]} args */
export function main(args, io = { out: process.stdout, err: process.stderr }) {
  const runs = args.length > 0 ? args : [gh(["run", "list", "--workflow", "build-vscode-extension.yml", "--branch", "main", "--status", "success", "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId"]).trim()];
  if (runs.some((run) => !/^\d+$/.test(run))) {
    io.err.write("usage: node scripts/test-durations.mjs [run-id...]\n");
    return 2;
  }
  /** @type {Record<string, Record<string, number>>} */
  const table = JSON.parse(readFileSync(output, "utf8"));
  /** Every time read for each platform's files, one per run that ran them. @type {Record<string, Record<string, number[]>>} */
  const read = {};
  for (const run of runs) {
    /** @type {{ jobs: Array<{ name: string; databaseId: number }> }} */
    const { jobs } = JSON.parse(gh(["run", "view", run, "--json", "jobs"]));
    for (const job of jobs.filter(({ name }) => name.startsWith("Unit tests"))) {
      const platform = platforms.find(([word]) => job.name.includes(word))?.[1];
      if (!platform) continue;
      for (const [file, duration] of Object.entries(fileDurations(gh(["run", "view", "--job", String(job.databaseId), "--log"])))) {
        ((read[platform] ??= {})[file] ??= []).push(duration);
      }
    }
  }
  if (Object.keys(read).length === 0) {
    io.err.write(`No unit test job logs to read in run ${runs.join(", ")}\n`);
    return 1;
  }
  for (const [platform, times] of Object.entries(read)) {
    const durations = Object.fromEntries(Object.entries(times).map(([file, each]) => [file, Math.round(each.reduce((sum, time) => sum + time, 0) / each.length)]));
    table[platform] = sorted(durations);
    const total = Object.values(durations).reduce((sum, duration) => sum + duration, 0);
    io.out.write(`${platform}: ${Object.keys(durations).length} files, ${Math.round(total / 1000)}s in all\n`);
  }
  writeFileSync(output, `${JSON.stringify(Object.fromEntries(Object.entries(table).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`);
  return 0;
}

// Compare real paths: Node resolves symlinks for the ESM entry's
// import.meta.url but not for argv[1], so a plain comparison would make the
// CLI silently do nothing when run through a symlinked path.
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
