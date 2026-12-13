# sandbox-resume: keep the Claude sandbox when a paused room is resumed

## Plan
- SavedRoom.agent.claudeSandbox?: { allowedDomains: string[] } (Claude only); schema fails closed on damage, codex ignores it.
- currentRoomStateVersion 2 (v1->v2 migration only advances); store.save writes v2 only for sandboxed rooms, v1 otherwise.
- launchOptions: saved sandbox kept unless --claude-sandbox (replace) or --no-claude-sandbox (off, warn).
- hostOptions moved to host-options.ts so commander parsing is unit-testable; --no-claude-sandbox added.
- resolveAgentMode: --no-claude-sandbox + --claude-sandbox-allow-domain is an error.
- Compat fixtures: capture dir follows the written version; maximal scenario sandboxed -> v2 fixture.
- README, vscode comment.

## Progress
- [x] schema/state (room-state-schema.ts, room-state.ts, hosted-room.ts snapshot)
- [x] resume/launchOptions (resume.ts) + tests in resume.test.ts, agent.test.ts (policy statement)
- [x] CLI options: host-options.ts (moved out of index.ts) + host-options.test.ts
- [x] e2e host-resume 9b uses version 3 for "newer"; capture script writes into v<written version>
- [x] build + captured compat-fixtures/room-state/v2/056f1e8a91e5-maximal (sandboxed, v2); compat test green
- [x] index.test.ts --no-claude-sandbox help/err checks (dist)
- [x] hosted-room.test.ts (sandbox): pause writes v2 with domains, resume without flag keeps it
- [x] README bullet, CHANGELOG sentence, compat-fixtures README, vscode room-process.ts comment
- [x] oxlint clean on changed files

## Tests run (all green)
npx vitest run packages/cli/src/room/room-state.test.ts packages/cli/src/room/resume.test.ts packages/cli/src/agent.test.ts
  packages/cli/src/host-options.test.ts packages/cli/src/room/hosted-room.test.ts packages/cli/src/room/room-state.compat.test.ts
  packages/cli/src/index.test.ts packages/cli/src/room/room-saver.test.ts
npx tsc -b packages/cli packages/e2e
Not run: packages/e2e/src/host-resume.test.ts (9b now edits the file to version 3, since v2 is readable).

## Notes
- migratedFrom is now 1 for v1 files (they migrate to v2); compat test expects it for older-version fixtures.
- Damaged sandbox domains include ones parseSandboxDomains would now refuse or normalise: fail closed to no domains.
