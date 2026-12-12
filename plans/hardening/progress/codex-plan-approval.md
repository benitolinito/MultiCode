# codex-plan-approval progress
- [x] read spec + DECISIONS + codex.ts
- [x] codex.ts: latestPlan/held/continuing/turnAlias; holdForPlan on turn/completed (plan mode + supportsPlanMode + plan item + status completed) emits approval.requested codex-plan:<turnId> (ExitPlanMode details + typed plan request); resolvePlan (accept -> mode ask, approval.resolved, turn/start "Implement the plan." aliased; decline -> completed; cancel -> interrupted); steer while held = decline + aliased plan-policy continuation; interrupt while held = cancel + interrupted; exit/fail -> process-exited before agent.exited; failed turn/start -> agent.error + failed; usage aliased
- [x] codex.test.ts: describe "Codex plan approval" (9 tests) passing
- [x] room-host.codex-plan.test.ts: usage of continuation charged to author, queued prompt waits for final turn.completed; passing
- [x] build-locked ok; focused vitest (codex, contract, replay, fixtures, testing, generated-types, room-host.codex-plan) pass; oxlint + tsc --noEmit clean
needs-followup (not owned):
- contract.test.ts: shared Claude/Codex "plan approval" contract case
- codex.binary.test.ts: binary harness check that collaborationMode plan yields a plan item

## Review
Checked the codex.ts diff and the three owned files against the spec (Design, Compatibility, Tests) and DECISIONS.md. All Design points are implemented: hold on turn/completed, the ExitPlanMode-shaped approval plus typed `request`, accept/decline/cancel, interrupt/steer/fail while held, a failed turn/start on accept, aliasing of normalized events and of codexTokenUsage, and the suppressed continuation turn.started. There is no wire change and no new non-test source file. The size rules don't apply (this is not a consolidation task).

I fixed these in codex.ts:
- **Race on accept.** `held` was cleared before `await setPermissionMode`, but `continuing` was only set inside continueHeld. A stop landing in that gap found neither, did nothing, and the implementation turn then ran unstopped. resolvePlan now marks the continuation before the await, and continueHeld reuses it.
- **Accept overrode the host's mode.** Accept always forced `ask`, even when the host had switched the mode away from plan (for example to sandboxed) while the plan waited. It now switches only out of plan, matching Claude's resolveApproval.
- **Double completion on a failed deferred stop.** The deferred interrupt ran inside continueHeld's try. If that turn/interrupt failed, the catch emitted a `failed` turn.completed, and Codex's own completion of the already-started turn then produced a second one. The interrupt now runs after the try, so its error goes to the caller.

I added two tests to codex.test.ts:
- a stop while the implementation turn is starting interrupts it once Codex names it, and the turn ends `interrupted` exactly once;
- a mode the host chose while the plan waited is kept on accept.

Rebuilt with build-locked.sh. codex.test, room-host.codex-plan.test and contract.test pass (128 plus 1 expected fail), and oxlint is clean.

Two follow-ups are still open, both in files this task doesn't own: the contract-suite case and the binary-harness check (see above). The binary check is opt-in, and the contract case is covered in substance by the codex.test block.
