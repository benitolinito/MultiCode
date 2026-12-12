# Follow-up: remove createPortableWorkspaceCheckpoint

## Confirmation (done)
- grep over all .ts/.tsx/.js/.mjs (excluding node_modules/dist): the only callers are tests
  (packages/workspace index.test.ts, mirror-receiver.test.ts; apps/vscode collaboration.test.ts)
  plus its export in packages/workspace/src/index.ts. packages/e2e (harness, compat capture) does not use it.
- Production producer is packages/cli/src/room/mirror-publisher.ts: createMirrorCommit, update-ref
  refs/multicode/mirrors/<sanitized room>, createMirrorBundle (full, or thin against `have`). Older
  clients (0.4.18 floor) send no `have` and get the full createMirrorBundle, which is byte-for-byte what
  the wrapper produced (it was exactly createMirrorCommit + update-ref + full createMirrorBundle).
  No wire or saved-state change.

## Steps
- [x] migrate index.test.ts to a test-local helper that mirrors mirror-publisher's calls
- [x] migrate mirror-receiver.test.ts
- [x] migrate apps/vscode collaboration.test.ts
- [x] delete function + export
- [x] build, vitest, oxlint
- edits done (index.test.ts: test-local mirrorCheckpoint helper; mirror-receiver.test.ts inline; vscode: fullMirrorBundle helper). Running build/tests next.
- Results: build-locked.sh exit 0; npm run typecheck exit 0; vitest index.test.ts + mirror-receiver.test.ts +
  apps/vscode collaboration.test.ts 70/70 passed; cli mirror-publisher.test.ts + mirror-sync.test.ts 21/21 passed;
  oxlint --type-aware --deny-warnings on the 5 touched files: clean.
- Net non-test lines removed: 35 (checkpoints.ts -35; index.ts export list edited in place).
- DONE. Not edited (not owned): gate-wave-25.md still lists follow-up (b) as open.

## Independent review
- Verified: no references left in code (only plan docs as history); @multicode/workspace is private, so no external API break.
- mirror-publisher.ts (ref = refs/multicode/mirrors/<sanitizeRoomId>, createMirrorCommit, update-ref, createMirrorBundle full or thin on `have`) matches the test helpers; old clients send no `have` and get the full bundle, same bytes as the deleted wrapper.
- Test helpers: index.test.ts mirrorCheckpoint uses cwd as root (all call sites pass a repo root; direct-host test asserts workspacePath === realpath(repo)); mirror-receiver roomId is already sanitized; legacyPortableCheckpoint frozen copy untouched and the interleaved legacy/current test still runs.
- Re-ran: vitest index.test.ts, mirror-receiver.test.ts, vscode collaboration.test.ts, cli mirror-publisher.test.ts: 81/81 passed. oxlint on 5 files: clean. npm run typecheck: only error is packages/agent-adapters/src/codex.binary.test.ts (a parallel agent's in-progress plan-approval edit), not this task.
- Verdict: approved, no changes made.
