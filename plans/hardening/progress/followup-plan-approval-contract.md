# followup-plan-approval-contract progress
- [x] read codex.ts / claude.ts plan approval, contract.ts, contract.test.ts, synthetic builders, players, codex.binary.test.ts, codex-plan-approval.md, gate-wave-24.md
- findings: codex.binary.test.ts already has "accepts the plan collaboration mode and produces a plan item", written before wave 24; it waits for turn.completed, which wave 24 now holds behind the plan approval, so it would hang when opted in. Binary tests run against the loopback fake Responses API (no network, no quota), so the new check can run opt-in.
- plan: harness.create takes { permissionMode }; ContractTimelines.plan?(decision) (required when the adapter lists plan); harness.planDeclined = "ends-turn" | "continues-turn"; codexHandshake gets a plan option; new builders planItem/planDelta/collaborationModes (codex), claudeInit permissionMode (claude)
- [x] codex.binary.test.ts: replaced the pre-wave-24 plan test with two opt-in tests (accept implements in same turn, mode ask, 2nd model request "Implement the plan."; decline ends turn in plan, one model request). Ran with MULTICODE_BINARY_TESTS=1 on codex-cli 0.157.0: pass (loopback fake model only)
- [x] synthetic/codex.ts: codexHandshake permissionMode plan, collaborationModeList (shape from real 0.157 output), planItem, planDelta; synthetic/claude.ts: claudeInit permissionMode, setPermissionModeCall
- [x] contract.ts: case plan-approval x accept/decline/cancel, harness.create options.permissionMode, timelines.plan, harness.planDeclined, beforeFirstApproval hook; contract.test.ts: both harnesses' plan timelines. contract.test: 29 pass + 1 expected fail; mutation (codex planDeclined flipped) fails as expected
- [x] build-locked.sh ok; tsc --noEmit (agent-adapters) clean; oxlint clean on the 5 touched files
- [x] focused vitest (contract, testing, replay, fixtures, codex, claude, codex.binary): 305 pass, 1 expected fail, 7 skipped (binary, default); opt-in MULTICODE_BINARY_TESTS=1 codex.binary: 7/7 pass; no codex process left running
- done

## Independent review
- Read the full diff against codex.ts resolvePlan/holdForPlan and claude.ts resolveApproval; synthetic shapes and harness parameterization (planDeclined) are sound; claudeInit/codexHandshake signature changes are backward compatible (scenario-fixtures.ts still builds).
- Mutations (each restored, adapters unchanged afterwards): Claude accept without setPermissionMode -> accept case fails; Claude cancel without interrupt -> cancel case fails; Codex holdForPlan disabled -> all 3 Codex plan cases fail; Codex decline treated like accept -> decline fails; Codex accept without switching to ask -> accept fails.
- Note (not a defect): the Codex player matches requests by method only, so the contract does not check the "Implement the plan." text; the opt-in binary test does.
- Re-ran: vitest packages/agent-adapters 401 pass, 1 expected fail, 45 skipped; MULTICODE_BINARY_TESTS=1 codex.binary 7/7 (loopback fake model, no codex left running); tsc --noEmit clean; oxlint clean on the 5 files; build-locked.sh ok.
- Verdict: approved, no changes.
