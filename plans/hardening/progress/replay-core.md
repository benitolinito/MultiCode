# replay-core progress

- [x] timeline.ts (format, parse/serialize/read/write, placeholders, normalizeEvents, ReplayPlayer, replayDirectories)
- [x] codex-player.ts
- [x] claude-player.ts
- [x] invariants.ts
- [x] scenarios.ts (Scenario/Step, runScenario, 9 scenario definitions)
- [x] testing.test.ts self-tests (34 tests)
- [x] build-locked OK; vitest testing/codex/claude tests pass (87); oxlint on src/testing clean

DONE.

## Additive format extensions (beyond spec)
- Claude `{k:'end', error?}` entry: stream end / SDK throw (needed by contract-suite exitMidTurn).
- Claude `call` entries may carry `error` (call rejects).
- Step may carry `only: provider`; Scenario may carry `resumesFrom`.
- Codex `exit` with a signal waits for the adapter's kill().

## needs-followup
(none)

## Review

Independent review against adapter-tests.md#replay-core and DECISIONS.md (no replay-core-specific decision; first-recordings/live-ci decisions do not touch this task).

- Every Design item is present: the JSONL format with the meta line and all Codex/Claude entry kinds; parse/serialize/read/write; `{{workspace}}`/`{{home}}`/`{{tmp}}` expansion; normalizeEvents; playCodex (ordered 'out' entries via setImmediate, method match for requests/notifications, id plus deep-equal match for server-request replies, recorded-to-live id mapping, kill() exits, "Timeline mismatch at entry N" with the 5 preceding entries); playClaude (ordered and unordered calls, prompt content plus origin, canUseTool and hooks called with a fresh AbortController and checked on behavior/interrupt or decision, abort); a realpath'd `<root>/workspace` via replayDirectories; Scenario/Step/runScenario with step, cursor and last-10-events reporting; all 9 scenarios; and assertEventInvariants with every rule, including the temporary stderr allowance.
- The deviations the implementer listed are additive and test-only, and they are documented. runScenario needs `cwd` because the player has to know the workspace first. The contract-suite task should pass it.
- Compatibility: nothing outside src/testing imports these modules, so index.ts and the VSIX bundle are unaffected. Players use setImmediate only; the one real timer is runScenario's per-step timeout.
- The tests are meaningful. Each spec test fails for the right reason: an entry-index mismatch, a wrong approval answer for both providers, getContextUsage answered out of order, and a `{{workspace}}` Edit that passes the real guard while a literal `/workspace` is denied. There is also one failing stream per invariant rule.
- Fixed in claude-player.ts: (1) a rejection from the adapter's prompt stream was left unhandled; it now fails the player. (2) Hook matchers were tested only against `tool_name`. Non-tool hooks such as PreCompact and SessionStart match on `trigger`/`source` in the SDK, so the player now uses whichever of those is present. The adapter registers only an unmatched PreToolUse hook today, so behaviour does not change.
- Verified: build-locked.sh OK; `tsc --noEmit -p packages/agent-adapters` clean; oxlint type-aware clean on src/testing; testing.test.ts, codex.test.ts and claude.test.ts all pass (87 tests, 3 runs).
