# Follow-up gate

Gate for ipc-socket-successor, remove-portable-checkpoint, plan-approval-contract (uncommitted in working tree).

- [ ] build-locked.sh
- [ ] npm run typecheck
- [ ] npm run lint
- [ ] npx vitest run --reporter=dot
- [ ] reviewer leftovers
- [ ] commits (one per task)

## Log
- build-locked.sh: exit 0. typecheck: clean (the codex.binary.test.ts error the checkpoint reviewer saw is gone). lint: clean.
- Full vitest run 1: 1 failed | 2281 passed. Failure: apps/vscode/src/collaboration.test.ts "warns once per checkpoint when a trusted mirror's settings change" saw a 4th workspace.ack (duplicate seq 2). File alone: 17/17 passed x3. Investigating whether it is load flake.
- Cause: test race, not product. MirrorReceiver sends workspace.ack before onApplied pushes to `synchronized`, but the ack reaches the test host over a WebSocket, so the synchronous `expect(acks())` at collaboration.test.ts:500 (added in wave 26, pre-existing) can run before the 3rd ack lands. Fix: wrap it in waitFor. File: 17/17; oxlint clean.
- Full vitest run 2 (before fix): 119 files passed, 2282 passed | 1 expected fail | 57 skipped | 1 todo.
- Reviewer leftover: ticked follow-up (b) in progress/gate-wave-25.md. Others are not fixable here (pre-fix hosts still unlink on close; POSIX check-then-unlink race) or non-defects (synthetic Codex player checks methods only; Claude decline continuation is model behaviour).
- Full vitest run 3 (after fix): 119 passed | 6 skipped files; 2282 passed | 1 expected fail | 57 skipped | 1 todo. typecheck clean.
- Not staged: plans/hardening/ci/ci-linux.log, ci-windows.log (untracked, not from these tasks). No build output, .vsix or secrets in the change set.
- Commits: one per task key (ipc-socket-successor, remove-portable-checkpoint, plan-approval-contract); this log goes with the last one.
