import { readFileSync } from "node:fs";
import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Small files that spend most of their time waiting on a local Cloudflare
 * Worker (its startup, close handshakes, a stalled reader, a hibernation idle,
 * a room outliving its network claim) rather than on the CPU. CI has no
 * results cache, so vitest orders files by size, largest first, and would
 * start these last, after every CPU-bound file, where they add their whole
 * duration to the run. Started first, they overlap with the rest.
 */
const waitBoundFiles = ["apps/relay-worker/test/worker.test.ts", "apps/relay-worker/test/hibernation.test.ts", "apps/relay-worker/test/network.test.ts"];

/**
 * How long each test file took on each CI platform, in ms (scripts/test-durations.json, written by
 * scripts/test-durations.mjs from a CI run). Only `--shard` reads it; a stale entry only unbalances the shards.
 */
const durations = (JSON.parse(readFileSync(new URL("./scripts/test-durations.json", import.meta.url), "utf8")) as Record<string, Record<string, number> | undefined>)[process.platform] ?? {};

/**
 * vitest's own order (group, project, then failed and slower or larger files first), with the wait-bound files first in their project.
 * Shards are balanced by recorded duration rather than vitest's file-hash split, which ignores how long files take.
 */
class WaitBoundFirst extends BaseSequencer {
  /** Longest file first, each to the shard with the least work so far. Every shard computes the same split from the same file list. */
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard, root } = this.ctx.config;
    if (!shard) return files;
    const known = Object.values(durations).sort((a, b) => a - b);
    // A file the table doesn't know yet (a new one) counts as a typical file.
    const fallback = known[Math.floor(known.length / 2)] ?? 1;
    const relative = (from: string, spec: TestSpecification) => path.relative(from, spec.moduleId).replaceAll("\\", "/");
    // A project that runs one file at a time (packages/e2e) holds up every worker for as long as each file takes.
    const workers = this.ctx.config.maxWorkers;
    const weighed = files.map((spec) => {
      // The table's keys are the paths vitest prints: relative to the file's project, so packages/e2e files are src/….
      const recorded = durations[relative(spec.project.config.root, spec)] ?? fallback;
      return { spec, file: relative(root, spec), duration: spec.project.config.fileParallelism === false ? recorded * workers : recorded };
    }).sort((a, b) => b.duration - a.duration || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    const loads = Array.from({ length: shard.count }, () => 0);
    const mine: TestSpecification[] = [];
    for (const { spec, duration } of weighed) {
      const lightest = loads.indexOf(Math.min(...loads));
      loads[lightest] = (loads[lightest] as number) + duration;
      if (lightest === shard.index - 1) mine.push(spec);
    }
    return mine;
  }


  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const projects = [...new Set(sorted.map((spec) => spec.project))];
    const waitBound = (spec: TestSpecification) => waitBoundFiles.some((file) => spec.moduleId.replaceAll("\\", "/").endsWith(`/${file}`));
    const key = (spec: TestSpecification) => [projects.indexOf(spec.project), waitBound(spec) ? 0 : 1, sorted.indexOf(spec)] as const;
    return [...sorted].sort((a, b) => {
      const [ka, kb] = [key(a), key(b)];
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
    });
  }
}

/**
 * Two projects: the unit tests, and the process-level e2e tests in
 * packages/e2e. The e2e files spawn real host processes, so they run one file
 * at a time, after the unit tests (CI runners have 3 or 4 cores); they are
 * skipped on Windows, where the host can't be paused with a signal.
 */
export default defineConfig({
  test: {
    sequence: { sequencer: WaitBoundFirst },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          // Many unit tests drive real git processes, which take several seconds once the machine
          // or a CI runner is busy. The 5 s default made them flaky there; a real hang still fails.
          testTimeout: 20_000,
          include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "scripts/**/*.test.mjs"],
          exclude: [...configDefaults.exclude, "packages/e2e/**"],
        },
      },
      ...(process.platform === "win32" ? [] : ["packages/e2e/vitest.config.ts"]),
    ],
  },
});
