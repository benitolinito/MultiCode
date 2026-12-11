# recorder-and-fixture-hygiene (W05)

Items: adapter-tests:recorder, adapter-tests:first-recordings (code part; synthetic fixtures only, per DECISIONS).

- [x] 1. read timeline/players/scenarios/fakes/synthetic APIs
- [x] 2. scrub.ts (scrubEntry, scrubberVersion)
- [x] 3. recorders.ts (teeCodexSpawn, teeClaudeQueryFactory)
- [x] 4. record.ts CLI + package.json fixtures:record script
- [x] 5. fixtures/ synthetic codex/<v>/ + claude/<v>/ + README
- [x] 6. replay.test.ts (+ .events.json snapshots)
- [x] 7. fixtures.test.ts (hygiene)
- [x] 8. testing.test.ts scrubber + recorder-tee tests
- [x] 9. build-locked + focused vitest + lint

## Log
- 1: read APIs. Plan: fixtures = synthetic builders (src/testing/synthetic) passed through the tees + scrubber (codex/0.157.0, claude/2.1.341), meta.synthetic=true; versions.ts not landed (wave 8) so the version-range check skips unless ./versions.js exists.
- 2: scrub.ts written (createScrubContext, scrubEntry, scrubTimeline, findLeaks). Not yet compiled.
- 3: recorders.ts written; also src/testing/synthetic/scenario-fixtures.ts (new, synthetic timelines per scenario, imported by record.ts --synthetic). Next: record.ts.
- 4: record.ts (recordScenario, agentVersionOf, fixturesRoot, live CLI, --synthetic) + package.json script. Next: build, generate fixtures with --synthetic.
- 5-7: fixtures generated via 'node dist/testing/record.js --synthetic --force' (11 jsonl + events.json), README; replay.test.ts + fixtures.test.ts pass (also CI=1). Unordered Claude calls now recorded at settle. Next: testing.test.ts scrubber/recorder tests, lint.
- 8: testing.test.ts: scrubber (5) + recorder (tees, record->replay elsewhere, Edit placeholder round trip) tests pass. Next: build-locked, lint, rerun focused.
- 9: build-locked (agent-adapters compiles; build stopped later on packages/cli/src/room-workspace.test.ts, another task's file), `tsc -p packages/agent-adapters --noEmit` ok, oxlint ok; focused vitest: testing/replay/fixtures all pass (CI=1 too). DONE.

## needs-followup
- timeline.ts TimelineMeta has no `synthetic?: boolean`; record.ts --synthetic writes it as an extra meta field (parseTimeline keeps it).
- claude-player marks an unordered call (getContextUsage) played only after a nextTurn; replay.test.ts waits one setImmediate before assertConsumed.
- contract.test.ts "approval-cancelled-by-interrupt" known-gap markers now fail (it.fails passes) because of the concurrent adapter-self-cancel changes in claude.ts/codex.ts; whoever owns that task removes the markers.
- Codex synthetic regen churns turn/start params.clientUserMessageId (random promptId from runScenario); harmless, players do not compare params.

## Review (independent reviewer)
- Checked against adapter-tests.md#recorder and #first-recordings plus DECISIONS.md. Every Design item is present: the tees, the placeholder scrubber with its literal, regex and structural rules, the fixtures:record CLI with all of its flags, the replay runner with `.events.json` file snapshots, and the hygiene test. No real model output is committed; the fixtures are synthetic (`synthetic: true`, labelled in the README), and the package `files` field excludes dist/testing. Size rules: no new non-test file is under 50 lines.
- Fixed in record.ts:
  - `codexHome` now removes its temp CODEX_HOME when any setup step fails. Before, a failed `codex login --with-api-key` left the directory behind, because the caller only removes a home it was returned.
  - recordLive gives the scrubber the workspace as mkdtemp returned it (the non-realpath form), so `/var/...` and `/private/var/...` both become `{{workspace}}` and neither falls through to `{{tmp}}/...`.
  - The duplicate `isObject` is removed; record.ts imports it from scrub.ts. timeline.ts still has its own copy, which is not an owned file.
- Verified:
  - `tsc -p packages/agent-adapters --noEmit` and oxlint `--deny-warnings` both pass.
  - `build-locked.sh` completed with exit 0.
  - testing/replay/fixtures: 101 passed, 1 skipped (the version-range check, until versions.ts lands). Under CI=1 these also pass.
  - Regenerating with `--synthetic --force` changes only the random clientUserMessageId lines.
- Left as notes, not fixed:
  - A literal path is replaced without a boundary check, so a home of `/Users/al` would also rewrite `/Users/alice` to `{{home}}ice`. This is very unlikely in practice.
  - Claude `rate_limit_event` frames (which appear when recording on a personal plan) are not neutralized. The spec does not ask for it, and DECISIONS recommends API-key auth.
