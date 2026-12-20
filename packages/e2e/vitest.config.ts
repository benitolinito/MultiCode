import { defineProject } from "vitest/config";

/**
 * Process-level e2e tests: each file spawns real CLI hosts and a relay, so
 * files run one at a time, and after the unit tests when run from the root.
 *
 * On Windows only the files that never signal a host run: there a signal is
 * TerminateProcess, so a host can't be paused with one. The VS Code handoff
 * runs there on purpose: Windows is where a process left writing to a
 * checkout shows, as EBUSY when the folder is removed.
 */
const windowsFiles = ["src/vscode-handoff.test.ts"];

export default defineProject({
  test: {
    name: "e2e",
    include: process.platform === "win32" ? windowsFiles : ["src/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    sequence: { groupOrder: 1 },
  },
});
