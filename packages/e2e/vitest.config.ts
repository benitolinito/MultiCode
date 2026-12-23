import { defineProject } from "vitest/config";

/**
 * Process-level e2e tests: each file spawns real CLI hosts and a relay, so
 * files run one at a time, and after the unit tests when run from the root.
 *
 * On Windows a signal ends a host at once, so there "paused" means killed and
 * resumed from its last save, which is what a VS Code window reload does.
 */
export default defineProject({
  test: {
    name: "e2e",
    setupFiles: ["../../scripts/test-temp-setup.mjs"],
    include: ["src/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    sequence: { groupOrder: 1 },
  },
});
