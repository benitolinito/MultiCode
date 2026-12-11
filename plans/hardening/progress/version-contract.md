# version-contract progress
- [x] 1 agent-adapters versions.ts + index export + versions.test.ts (tripwire, VERSION==testedThrough)
- [x] 2 codex minimum (probe or evidence)
- [x] 3 cli: shared versionOf (5s timeout) + agentVersionCheck in agent.ts
- [x] 4 doctor levels ok/warn/fail + version line
- [x] 5 protocol session-status 'agent-version' + test
- [x] 6 host.ts parallel check + warn/emit; host helper test
- [x] 7 vscode extension toast once per provider+version
- [x] 8 build-locked + focused vitest + lint
- 1 done: versions.ts + index exports + versions.test.ts (11 pass)
- 2: probe via npx DENIED by auto-mode classifier; codex.minimum = 0.157.0 (vendored schema version, only evidence). needs-followup below.
- 3/4/5 done: agent.ts versionOf(5s)/resolveExecutable/agentVersionCheck/startAgentVersionWarning; doctor agentCliCheck+hint; session-status kind + test. next: host.ts wiring + tests, vscode
- 6/7 done: host.ts start before preflight, `void reportAgentVersion()` after invite; agent.test.ts helper tests (pass); index.test.ts doctor test (needs dist); extension warnAgentVersion + doctor(provider). next: build-locked, tests, lint
- 8 done: build-locked clean; vitest 8 files/60 tests pass (versions, generated-types, protocol session-status, cli agent/index/doctor/host/session-status); oxlint --type-aware clean. Codex clientInfo.version already = productVersion (single-product-version), no change needed.
DONE
## needs-followup
- owner: run `node packages/agent-adapters/scripts/codex-types.mjs --probe <v>` on older Codex releases; lower agentVersionContracts.codex.minimum if they pass.
- doctor.test.ts (not owned) asserts {ok, warn} DoctorCheck shape, so doctor keeps ok/warn (= ok/warn/fail levels) instead of renaming to `level`.

## Review
- Checked the spec Design, Compatibility and Tests against the diff. Done: versions.ts (contract, comment, parse, compare, check, ChatGPT-extension message naming the resolved path); `versionOf` moved to agent.ts with a 5 s timeout and the doctor.ts copy deleted (no other callers); the host check starts before preflight and is reported after the invite with a 1.5 s cap and is not awaited, so adapter.start never waits; it warns only on 'older' (one stderr line, one status event); doctor shows older (yellow, with hint) and newer (muted) and sets no exitCode; the session-status kind is additive and older extensions drop it; the VS Code toast shows once per provider and version, kept in globalState, and its button runs doctor for that provider. Codex clientInfo.version already falls back to productVersion.
- Accepted deviations: the Codex minimum is the vendored 0.157.0 because the npx probe is blocked (follow-up stays open); doctor keeps `ok`/`warn` instead of `level` (doctor.test.ts asserts that shape); the doctor test is in index.test.ts and only implicitly asserts exit 0, since execFile rejects on a non-zero exit.
- Rules: versions.ts is about 85 lines, so rule (a) is met; no parallel old path is left; no wire, relay or room-state change.
- Re-ran build-locked (clean), then focused vitest on versions, session-status, cli agent/index/doctor/host (6 files, 44 tests pass). oxlint --type-aware is clean on the changed files. I found no defects and made no code changes.
