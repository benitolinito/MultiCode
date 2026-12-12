# adapter-self-cancel progress

- [x] protocol: withdrawn?: true on approval.resolved / input.cancelled (+ doc)
- [x] claude.ts: emit guard, withdrawReason, cancelPending emits, pre-aborted signal, abort emits, exit order
- [x] claude.test.ts: tests 1-6, update concurrent approvals test
- [x] codex.ts: withdrawApprovals, serverRequest/resolved, turn/completed backstop, exit, fail
- [x] codex.test.ts: tests 7-10
- [x] output.ts: print withdrawn
- [x] room-host.self-cancel.test.ts (12), transcript.self-cancel.test.ts (11)
- [x] build-locked + vitest focused + lint (build ok, oxlint ok; claude/codex/self-cancel/transcript tests pass; contract.test.ts known-gap cases now pass -> see needs-followup)

needs-followup:
- packages/agent-adapters/src/contract.test.ts (not owned): remove "approval-cancelled-by-interrupt" from knownGaps of BOTH codexHarness (~l.136-139) and claudeHarness (~l.265-268), with their comments; the gap is now fixed so vitest reports "Expect test to fail".

DONE.

## Review

Independent review of the diff against approvals.md#adapter-self-cancel and DECISIONS.md.

- Design checked item by item. Protocol: additive `withdrawn?: true` / `reason?` fields, with the doc comment. Claude: guarded `emit`; `withdrawReason` set before the SDK interrupt is awaited and cleared on turn completion and exit; `cancelPending` emits; a request whose signal is already aborted gets a deny with no events; abort handlers emit after the map-delete guard, so each request is delivered once; on exit, withdrawals come before `turn.completed{process-exited}` and `agent.exited`. Codex: `withdrawApprovals` writes no JSON-RPC reply; `serverRequest/resolved` matches the raw id and is listed in `handledNotifications` (the generated-types test passes); the `turn/completed` backstop filters by turnId; on exit, withdrawals come before `agent.exited`; `fail()` withdraws. output.ts prints the withdrawn state. All of it matches the spec.
- Compatibility: the wire change is additive only. The clients (session-model.ts, vscode chat-model.ts, alerts.ts, RoomHost and transcript trackDecision) already settle `approval.resolved{cancel}` and `input.cancelled`, so nothing they call needs a change. There is no protocol event validator to update, and saved state is unaffected.
- Tests: spec cases 1-12 are all there and assert the order and the exact payloads. Codex cases use the scripted transport, not casts. Tests run after `build-locked.sh`: claude, codex, generated-types, claude/codex binary, testing, transcript, room-host, and both self-cancel files all pass.
- File-size and duplication rules: no new non-test source files; this is not a consolidation task.
- Still open, outside the owned files: `packages/agent-adapters/src/contract.test.ts` must drop `"approval-cancelled-by-interrupt"` from `knownGaps` for both codexHarness and claudeHarness. Those 2 cases now pass, so vitest reports "Expect test to fail". The gate's test run fails until this is done.
- I found nothing that needed fixing in the owned files.
