import { configDefaults, defineConfig } from "vitest/config";

/**
 * Two projects: the unit tests, and the process-level e2e tests in
 * packages/e2e. The e2e files spawn real host processes, so they run one file
 * at a time, after the unit tests (CI runners have two cores); they are
 * skipped on Windows, where the host can't be paused with a signal.
 */
export default defineConfig({
  test: {
    coverage: { reporter: ["text", "json"] },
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
