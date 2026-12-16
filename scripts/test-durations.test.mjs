import { describe, expect, it } from "vitest";
import { fileDurations } from "./test-durations.mjs";

describe("fileDurations", () => {
  it("reads each file's time from a vitest log as GitHub serves it, colour codes and all", () => {
    const log = [
      "Unit tests (windows-latest, 1/3)\tRun tests\t2026-12-16T06:28:19.0451556Z  ^[[32m✓^[[39m ^[[30m^[[42m unit ^[[49m^[[39m packages/agent-adapters/src/claude.test.ts ^[[2m(^[[22m^[[2m130 tests^[[22m^[[2m)^[[22m^[[33m 6725^[[2mms^[[22m^[[39m",
      "Unit tests (windows-latest, 1/3)\tRun tests\t2026-12-16T06:28:26.3057127Z  \x1b[32m✓\x1b[39m \x1b[30m\x1b[42m unit \x1b[49m\x1b[39m packages/workspace/src/index.test.ts \x1b[2m(\x1b[22m\x1b[2m45 tests\x1b[22m\x1b[2m | \x1b[22m\x1b[33m2 skipped\x1b[39m\x1b[2m)\x1b[22m\x1b[33m 202196\x1b[2mms\x1b[22m\x1b[39m",
      "Unit tests (windows-latest, 1/3)\tRun tests\t2026-12-16T06:28:27.0000000Z  ✓  e2e  packages/e2e/src/host.test.ts (1 test) 912ms",
      "Unit tests (windows-latest, 1/3)\tRun tests\t2026-12-16T06:28:28.0000000Z  ❯  unit  scripts/pack-cli.test.mjs (4 tests | 1 failed) 3010ms",
      // A slow test inside a file, and a file skipped whole: neither is a file's time.
      "Unit tests (windows-latest, 1/3)\tRun tests\t2026-12-16T06:28:29.0000000Z      ✓ keeps leading whitespace in the first changed path 915ms",
      "Unit tests (windows-latest, 1/3)\tRun tests\t2026-12-16T06:28:30.0000000Z  ↓  unit  packages/e2e/src/pause.test.ts (3 tests | 3 skipped)",
    ].join("\n");
    expect(fileDurations(log)).toEqual({
      "packages/agent-adapters/src/claude.test.ts": 6725,
      "packages/workspace/src/index.test.ts": 202196,
      "packages/e2e/src/host.test.ts": 912,
      "scripts/pack-cli.test.mjs": 3010,
    });
  });
});
