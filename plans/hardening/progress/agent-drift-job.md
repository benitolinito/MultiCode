# agent-drift-job progress
- [x] read spec adapter-tests.md#drift-job + DECISIONS
- [x] inspect repo: vendored codex types, agent sdk dep, existing workflows, scripts
- [x] write .github/workflows/agent-drift.yml
- [x] actionlint passes (shellcheck download denied; CI workflow-lint runs it)
- [x] dry-run: versions, codex-schema (real npx codex 0.177.1, drift detected), tripwire, clis, report simulated OK; codex-tests/claude-sdk not run locally (would mutate shared tree)
- notes: codex --check needs --codex-version (generate-ts writes no VERSION); vitest CLI --exclude is ignored with projects; pass explicit file list from git ls-files instead
- DONE. needs-followup: none. Owner: run via workflow_dispatch once before relying on cron.

## Review
- Checked against adapter-tests.md#drift-job and DECISIONS: weekly cron plus workflow_dispatch, no secrets, `contents: read` and `issues: write`, Node 22, `npm ci`, 20-minute timeout, Codex generate-ts and `--check`, in-place regeneration then typecheck and tests then restore, SDK `--no-save` install then typecheck and tests, the tripwire in its own step, CLI and testedThrough comparison, step-summary table, idempotent label, one rolling issue, `GH_TOKEN`, no commit or push. Live recording is left out (deferred). Every spec item is there.
- Verified locally (read-only): the tripwire node snippet prints `0.3.239 2.1.239`; dist/versions.js exports `agentVersionContracts` and `compareVersions`; `git ls-files` lists 14 adapter test files without versions.test.ts, all in the `unit` project; the SDK pin is exact (`0.3.239`). All `${{ }}` values reach run scripts through env, so nothing is injected.
- Fixed: (1) An uncaught error in codex-types.mjs, such as a ROOT type missing from the new output, also exits 1, so the step reported it as drift. Exit 1 now counts as drift only when the log has the "Vendored Codex types differ" header; otherwise it is broken. (2) Log excerpts in the issue body had no length cap, and long tsc or vitest lines could push the body past GitHub's 65536-character limit and fail `gh issue create`. Each excerpt line is now clipped to 200 characters (3 x 80 lines stays under about 50 KB).
- Re-verified: actionlint 1.7.12 passes on all workflows, `bash -n` passes on the edited run blocks, and the drift-or-broken classification gives the right answer on sample logs.
- Nits left as is: a new Codex release with an unchanged schema still reports schema "drift" because VERSION is restamped. That is the behaviour of codex-types.mjs, and the follow-up type-check-and-test step makes it useful. Shellcheck was not run locally; CI's workflow-lint runs it.
- Verdict: corrected.
