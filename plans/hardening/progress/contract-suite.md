# contract-suite progress

- [x] 1. Read replay-core testing infra (timeline, players, scenarios, invariants) and adapters
- [x] 2. synthetic/codex.ts builders
- [x] 3. synthetic/claude.ts builders
- [x] 4. testing/contract.ts describeAdapterContract
- [x] 5. contract.test.ts with codex + claude harnesses (known gaps as it.fails)
- [x] 6. build-locked + vitest + lint pass

needs-followup: (none yet)

Design notes: cases use contract scenarios in contract.ts; instrument() wrapper captures start/sendPrompt/steer returns and runs in-step checks (2nd sendPrompt rejects, 2nd resolveApproval rejects, steer-before-stop rejects). Extra harness timeline `twoReplies` (case 3 success-after-completion). Gaps: approval-cancelled-by-interrupt (both), exit-mid-turn (codex).
  - NEXT: run vitest on contract.test.ts, fix; then build-locked + lint
  - done: vitest 21 pass + 3 expected-fail; gaps verified failing on the gap assertions. NEXT: build-locked, lint
  - done: fixed SDK typing (fallback_credit shape, readonly permission_denials); build-locked ok; oxlint clean on owned files; contract.test.ts + testing.test.ts 55 pass + 3 expected-fail. COMPLETE.

## Review

Verdict: good (minor fixes applied by the reviewer).

Checked against adapter-tests.md#contract-suite and DECISIONS.md:
- All spec builders exist and `satisfies` the vendored Codex types / SDK SDKMessage types; handshake model list is never empty; paths use `{{workspace}}`.
- `describeAdapterContract` implements all 11 cases; every case round-trips its timeline through writeTimeline/readTimeline, runs runScenario, `assertConsumed` and `assertEventInvariants`. Capability-gated cases (steer, question, compact) assert the adapter does not claim the capability when the harness has no timeline (stronger than skipping).
- Known gaps run as `it.fails`: approval-cancelled-by-interrupt (both), exit-mid-turn (codex). I temporarily removed the markers: each fails on the gap assertion itself ("approval 0 should be resolved", "the open turn should complete"), not on a timeline mismatch. Markers restored.
- Test-only, no adapter edits, no wire/state effect. Suite runs in ~0.2 s.

Reviewer fixes (owned files only):
- contract.ts: moved the cleanup `afterEach` inside the per-provider `describe`, so each harness's hook is scoped to its own cases instead of being registered at file level once per harness.
- contract.ts: capability-gated cases with no timeline now carry a title saying what they check ("does not claim structuredQuestions, having no question timeline") instead of a title claiming the behaviour passed.

Verified: `sh plans/hardening/build-locked.sh` exit 0; oxlint clean on owned files; `npx vitest run packages/agent-adapters/src/contract.test.ts packages/agent-adapters/src/testing/testing.test.ts` 55 passed + 3 expected fail.

Notes / follow-ups (outside owned files):
- packages/agent-adapters/package.json `files` excludes `dist/test-support/**` but not `dist/testing/**`; `dist/testing/contract.js` imports vitest at runtime. Suggest adding `"!dist/testing/**"` there (and keep it out of the VSIX allowlist, ci-release).
- The Codex player matches the adapter's own requests by method only, so the typed `params` of 'in' entries (handshake, turn/start) document intent but are not asserted; only server-request answers are deep-compared. Fine for the spec; worth knowing when the version-contract task changes clientInfo.version (no fixture update needed).
