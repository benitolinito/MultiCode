# claude-enforcement progress

- [x] 1. Read claude.ts, policy.ts, existing tests, policy-core/codex-permission-profile logs
- [x] 2. claude.ts: AgentPolicy.create in start(); export claudeToolAccesses
- [x] 3. claude.ts: PreToolUse hook evaluates accesses (deny/ask/{})
- [x] 4. claude.ts: requestToolPermission re-evaluates; auto-allow only w/o ask; details.policy
- [x] 5. claude.ts: Grep negated glob / ask on sensitive glob
- [x] 6. claude.test.ts cases (hook + canUseTool)
- [x] 7. claude.live.test.ts (MULTICODE_LIVE_CLAUDE=1, skips otherwise)
- [x] 8. build-locked.sh + focused vitest

needs-followup:
- contract-suite (testing/contract.ts, contract.test.ts; not owned): add the policy cases (Write .git/config ask, Read .env ask, Bash ~/.multicode deny) to describeAdapterContract.
- approvals cluster: refuse accept-for-session when details.policy.sessionGrantable is false; approvalView should surface details.policy.why (adapter also strips Claude suggestions on policy prompts).
- CHANGELOG/README (not allowed here): auto-edit asks before protected edits; Claude asks before reading credential-like files and .git/config; shell commands naming them ask; commands naming MultiCode's data dir are refused.
- Live fact: current Claude Code builds (2.1.239, 2.1.345) offer no Grep tool; search goes through Bash. Grep handling stays for older builds.

notes: policy already created in start() by policy-core. Live test uses fake Messages API (test-support/fake-models) + real binary, gated MULTICODE_LIVE_CLAUDE=1; facts to MULTICODE_LIVE_CLAUDE_FACTS file (fixtures/ dir is hygiene-checked, so not there). Grep negated glob applied unconditionally (conservative; live test records whether Claude honors hook updatedInput).
  - done: claude.ts hook/canUseTool/claudeToolAccesses/grep filter; claude.test.ts 40 pass (mutation-checked). NEXT: live test
  - done: claude.live.test.ts written. NEXT: run it live once, build-locked, vitest, lint
  - live facts (fake Messages API, both 2.1.239 floor and 2.1.345 latest): hookAsk->canUseTool in acceptEdits true; hooks fire for subagent true (floor runs Agent async, test waits); read-only Bash bypasses canUseTool true; Grep tool not offered by either build (search via Bash; `grep -rn` asked); settings.permissions.ask with settingSources [] NOT honored -> no backstop passed.
  - NEXT: build-locked, focused vitest, oxlint
  - done: build-locked: only failure is packages/e2e/src/compat/scenario.ts (RoomTransport.kick signature, another task's concurrent change); agent-adapters tsc --noEmit clean. Focused vitest: adapter claude/contract/policy/replay/fixtures/testing + cli room-host/agent pass; live test passes with MULTICODE_LIVE_CLAUDE=1 on both binaries and skips otherwise; oxlint --type-aware clean. COMPLETE.

## Review (wave 6, independent reviewer)

- Checked against agent-policy.md#claude-enforcement and DECISIONS.md: claudeToolAccesses mapping, hook deny/ask/{} over all accesses, canUseTool re-evaluation with auto-allow only when nothing asks, additive `details.policy` + `reason = why`, all three modes, fail-closed policy errors, Grep exclusion/ask, and the gated live test are all present. No wire or saved-state change. No new small non-test source file; not a consolidation task.
- Fixed: a Grep whose `glob` only excluded files (for example `!*.md`) searched everything else, `.env` included, with no prompt and no exclusion, because grepWithoutSensitiveFiles skipped any Grep that had a filter and grepGlobMayMatchSensitive ignores negated parts. grepWithoutSensitiveFiles now also appends the credential exclusion when the filter has no positive part (hook updatedInput and canUseTool allow). Test added in claude.test.ts.
- Verified: build-locked.sh fails only in packages/e2e/src/compat/scenario.ts (other task's RoomTransport.kick change); agent-adapters `tsc --noEmit` clean; vitest claude/claude.live (skipped)/policy/contract tests pass; oxlint --type-aware clean on the three owned files.
- Notes, not fixed (outside scope or pre-existing): `assertToolPathsWithinWorkspace` is now only used by tests and the package index export (policy-core kept it); removing it needs index.ts, which this task does not own. A Glob whose `pattern` is absolute and has no `path` is not checked (pre-existing; Glob lists names only). Contract-suite cases and approvals-cluster `sessionGrantable` handling remain follow-ups as the implementer listed.
