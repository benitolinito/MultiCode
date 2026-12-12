# final-cleanup progress
- [x] 0 baseline: small single-importer files since a9913c1 = session-core endpoint/discovery/host-control (barrel-only + circular import of index), redact.ts (owner-named). Others kept: >50 lines, >=2 importers, or a package subpath (protocol version.ts).
- [x] 1 fold: session-core endpoint.ts/discovery.ts/host-control.ts -> index.ts (tests import ./index.js); redact.ts -> diagnostics.ts (redact.test.ts -> diagnostics.test.ts).
- [x] 2 dedupe: role resolution (cli host-commands.ts + session-core legacy fallback) -> protocol roleChange; room-client decision keys -> decisionKey; compat-fixtures randomRoomCode -> generateRoomCode (e2e capture too); room-host endUnfinishedTurns scan -> transcript.unfinishedTurns(); isApprovalDecision (cli agent.ts + vscode chat-view.ts) -> protocol; hostControlPathsVariable (cli agent.ts + vscode cli.ts) -> protocol session-status.ts; plan approval options (claude+codex) -> tools.ts planApprovalOptions. Reducer/approval-view/host-command consumers otherwise clean.
- [x] 3 dead exports: removed output.ts printWorkspaceDiff, room-client isFatalCloseReason. Kept features.ts hostFeature (spec'd registry). No orphan files.
- [x] 4 build-locked ok; oxlint clean on changed files; focused vitest: 43 files pass (new tests: roleChange, isApprovalDecision, transcript.unfinishedTurns).
- [x] 5 lines: vs HEAD non-test -41 (+186/-227). Since a9913c1 non-test hand-written +20793/-6567 = +14226; generated codex types +3932.
needs-followup: none.

## Review
- Checked every fold (session-core endpoint/discovery/host-control -> index.ts, redact.ts -> diagnostics.ts): moved verbatim, no subpath exports or external imports of the deleted files; the session-core legacy `setRole` fallback stays, named `legacy` in a comment, and now uses protocol `roleChange`. host-prompt.ts was already gone from src.
- Checked each dedupe for behaviour: `generateRoomCode` gives the same `XXXXX-XXXXX` form as the deleted `randomRoomCode`; `RoomTranscript.unfinishedTurns()` matches the old scan, because `restore` replays every snapshot entry through the same tracking; `decisionKey` gives the same `a:`/`i:` keys. Removing `isFatalCloseReason` and `printWorkspaceDiff` breaks no callers.
- Fixed: duplicates left in packages/e2e/src/compat/scenario.ts. It had its own room-code alphabet and `newRoomCode` (now `generateRoomCode`) and hand-built `a:`/`i:` decision keys (now `decisionKey`).
- Fixed: `isApprovalDecision` was a second copy of approval-view's pure `decisions` list, and in host-command.ts it went through zod. It now lives in approval-view.ts (zod-free, so the room-reducer bundle can use it), and approval-view's `optionView` uses it too. It is still exported from `@multicode/protocol`, and its test is unchanged.
- Rebuilt with build-locked.sh. oxlint is clean. Focused vitest passed: protocol host-command/compat/room-reducer/pipe, session-core, agent-adapters diagnostics/claude/codex, cli room/*, host-commands, room-client, e2e compat/resume and vscode chat-view (41 files). cross-version is skipped unless MULTICODE_COMPAT_OLD_ROOT is set.
- Rule (c): non-test source vs HEAD (packages/apps/scripts) is +195/-245, net -50.
