import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Small files that spend most of their time waiting on a local Cloudflare
 * Worker (its startup, close handshakes, a stalled reader, a hibernation idle)
 * rather than on the CPU. CI has no results cache, so vitest orders files by
 * size, largest first, and would start these last, after every CPU-bound file,
 * where they add their whole duration to the run. Started first, they overlap
 * with the rest.
 */
const waitBoundFiles = ["apps/relay-worker/test/worker.test.ts", "apps/relay-worker/test/hibernation.test.ts"];

/** vitest's own order (group, project, then failed and slower or larger files first), with the wait-bound files first in their project. */
class WaitBoundFirst extends BaseSequencer {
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
 * at a time, after the unit tests (CI runners have two cores); they are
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
          // or a 2-core CI runner is busy. The 5 s default made them flaky there; a real hang still fails.
          testTimeout: 20_000,
          include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "scripts/**/*.test.mjs"],
          exclude: [...configDefaults.exclude, "packages/e2e/**"],
        },
      },
      ...(process.platform === "win32" ? [] : ["packages/e2e/vitest.config.ts"]),
    ],
  },
});
