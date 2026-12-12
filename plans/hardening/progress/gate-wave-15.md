# Gate wave 15: Typed approval requests and attribution

- [x] build + typecheck: clean on first run
- [x] full vitest: the first run failed only on the 4 expected replay snapshots
- [x] follow-up: regenerated replay snapshots (claude/2.1.341, codex/0.157.0 command-approved/declined); the diff only adds `request` blocks
- [x] follow-up: compat fixture packages/protocol/src/fixtures/approval-with-request.json plus a compat.test.ts block. Each request's `previous` view was checked against c50fdad's approvalView (N-1) from details alone; it also checks the guard keeps request/actorName and that the typed view uses request.
- [x] fix: ui.test "shows a typed request's files..." flaked under the full suite. Cause: tui/app.tsx reset approvalChoice/confirmingApproval in an effect keyed on requestId, so an enter press before the effect ran was undone (the race the question-state comment already describes). The reset now happens during render, when the shown approval changes.
- [x] full suite green twice: Tests 1671 passed | 1 expected fail | 49 skipped | 1 todo (1722)
- [x] net source lines: +394/-71
- [x] git status checked: no build output, .vsix or secrets
- [x] commit
