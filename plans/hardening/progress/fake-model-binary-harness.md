# fake-model-binary-harness progress
- [x] read spec + decisions (DECISIONS.md has nothing on this item)
- [x] test-support: fake-models.ts (servers+SSE), binary-agents.ts (launchers, gating, event recorder), fake-models.test.ts (10 pass)
- [x] claude.binary.test.ts smoke (main/floor/latest pass opt-in; added /api/hello handler)
- [x] codex.binary.test.ts smoke (passes opt-in). Codex 0.157 default model sends tools in input additional_tools, not `tools`: OpenAI main turns keyed on x-codex-turn-metadata request_kind; added offeredToolNames; offline [features]/analytics/feedback off (stopped plugin clone from GitHub)
- [x] build-locked ok; oxlint + tsc clean on owned files; focused vitest: 16 pass opt-in, 12 pass + 4 skip without

DONE. Files: test-support/fake-models.ts, fake-models.test.ts, binary-agents.ts; claude.binary.test.ts; codex.binary.test.ts.
needs-followup:
- packages/agent-adapters/package.json "files" ships dist/test-support/*.js (not reachable from index); add "!dist/test-support/**" if the package is ever published.
- Later Codex tasks wanting shell/apply_patch function calls: default Codex 0.157 model uses code-mode `exec` in input additional_tools; pass `model`/`features` to codexAdapterAgainst and inspect offeredToolNames().

## Review
- Checked against the spec (codex-parity-status.md#fake-model-binary-harness); DECISIONS.md has nothing on this item. Both fakes are loopback-only; launchers set the specified env and replace process.env, so no developer credentials reach the binaries. Codex feature names in offlineCodexFeatures all exist in codex 0.157 (`codex features list`). Self-tests cover SSE round-trips for both APIs, unknown-path logging, side-request canned text, held turns and errors. Scenario tests named in the spec (permission modes, steering spike, origin) are left to the later tasks that extend these files, per plan.json.
- Fixed: Codex's adapter stop() only sends SIGTERM, so Codex wrote models_cache.json into the temp CODEX_HOME after cleanup removed it, leaving one temp dir per run. launched() cleanup now waits (up to 5s) for agent.exited / stream end before removing the home. Verified: three opt-in runs leave no new multicode-* temp dirs.
- Added: the Claude smoke test now asserts turn.completed status "completed", matching the Codex test.
- Verified: build-locked.sh (only error is packages/agent-adapters/src/testing/testing.test.ts, another task's unowned file); oxlint and tsc clean on owned files; focused vitest 16/16 pass with MULTICODE_BINARY_TESTS=1, 12 pass + 4 skip without.
- Follow-up stands: package.json `files` should exclude dist/test-support/** (package has publishConfig public; `exports` keeps it unreachable from imports).
