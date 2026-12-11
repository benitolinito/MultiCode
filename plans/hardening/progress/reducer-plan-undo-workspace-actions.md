# reducer-plan-undo-workspace-actions progress

Baseline: HEAD 3abad93. Consolidation task: non-test src lines in owned files must drop.

- [ ] 1. Read reducer (types/reduce/selectors/copy), workspace-text, clients
- [ ] 2. Reducer: plan/undoTarget/undoneTurnIds/acceptedFiles state + facts (workspaceAction, diff, turnEnded.plan)
- [ ] 3. Selectors planView/livePlan/undoableTurnId/undoAuthor; copy workspaceActionText; filesFromPatch -> workspace-text.ts
- [ ] 4. reduce.test.ts additions
- [ ] 5. VS Code chat-model: drop local state, use selectors/facts; tests
- [ ] 6. CLI session-model: requires field, /undo reviewer, runCommand; tests
- [ ] 7. join.ts participantCommand + view; join.test.ts
- [ ] 8. host.ts /undo [id]; test
- [ ] 9. output.ts / ui.tsx adopt shared copy; delete dupes
- [ ] 10. build-locked + focused tests + line count check

## Log
- step1 done. No selectors.ts/copy.ts/workspace-text.ts exist; per DECISIONS rule (a) selectors+copy+filesFromPatch go in reduce.ts.
- step2+3 done: types.ts (undoTarget turnId nullable, facts workspaceAction/diff, turnEnded.plan), reduce.ts cases + selectors planView/livePlan/undoableTurnId/undoAuthor, workspaceActionSummary/Text, filesFromPatch; index.ts exports.
- step4 reduce.test.ts family 4 tests pass (45).
- step5 chat-model.ts done (uses planView/undoableTurnId/undoAuthor/diff+workspaceAction facts, diffTurnId for welcome latestDiff).
- step6 session-model: requires field, can('host'), undoRequest(); plan via fact.plan/livePlan; diff/workspaceAction facts; filesFromPatch removed. app.tsx /undo + livePlan.
- step7 join.ts participantCommand + view. step8 host.ts hostSlashCommand (needs-followup: fold into host-commands.ts parseSlashCommand, not owned).
- step9 output.ts re-exports shared workspaceActionSummary (index.ts not owned).
- NEXT: tests (session-model, ui, join, host), build-locked, focused tests, line count.
- tests added: reduce.test (family 4), session-model (reviewer /undo, diff from patch), ui.test (reviewer /undo TUI), join.test (participantCommand; approveCommand folded in), host.test (hostSlashCommand + withLastTurn id).
- consolidation: removed TurnHistory.lastTurnId getter, approveCommand, CLI filesFromPatch/workspaceActionSummary copies, VS Code undo/plan/accepted state. Net non-test lines -5.
- NEXT: rebuild + focused tests + lint, then StructuredOutput.
- DONE: build-locked ok; focused tests 47 files / 1024 pass; oxlint clean on changed files.
- needs-followup: host-commands.ts parseSlashCommand should take `/undo <id>` (then drop host.ts hostSlashCommand wrapper); index.ts could import workspaceActionSummary from room-reducer directly (then drop output.ts re-export).

## Review (independent reviewer)
- Spec items checked against the diff: reducer cases plan.updated / workspace.undoable / workspace.action.applied / workspace.diff; state (plan, undoTarget with nullable turnId, undoneTurnIds capped 200, acceptedFiles cleared on turn.started); facts workspaceAction, diff {turnId via diffTurnId, files fallback filesFromPatch}, turnEnded.plan; selectors planView, livePlan, undoableTurnId, undoAuthor; shared workspaceActionSummary/Text. All present.
- VS Code: local undoTarget/undoneTurnIds/acceptedFiles/plan and private planView/undoableTurnId removed; selectors and facts used; undoableTurnId semantics identical to the old code (host target wins, else lastCompletedTurnId unless undone, none while running). Welcome keeps these fields across reconnects as VS Code did before.
- CLI: `requires` replaces hostOnly (host-only behaviour unchanged via can(..,'host')); /undo offered to reviewers; undoRequest resolves from the reducer. Host TUI still gets workspace.undoable: RoomHost.broadcast calls onRoomEvent -> printRoomMessage -> UI event, and a resumed room republishes the target at start, so the host TUI /undo keeps working after resume. Host stdin `/undo <id>` keeps the id; the host's TurnHistory still refuses a non-current target.
- join.ts participantCommand: /approve always needs an id; /stop, /interrupt, /answer, `/undo [id]` as specified. structuredAnswerCommand returns exactly {requestId, answers}, so the spread sends the same message as before.
- Old copies gone: CLI filesFromPatch and workspaceActionSummary bodies, approveCommand, TurnHistory.lastTurnId, VS Code state. Remaining re-export in output.ts (for index.ts, not owned) and the host.ts hostSlashCommand wrapper (host-commands.ts not owned) are named NEEDS-FOLLOWUP items, acceptable.
- Rule (c): git diff --numstat HEAD on owned non-test files: +160 / -165, net -5. Confirmed.
- Not done (not in owned files): spec item (4) doc wording about viewers' stdin loop.
- Verification: build-locked.sh ok; vitest on room-reducer, chat-model, session-model, ui, join, host, workspace-actions, hosted-room: 8 files / 170 tests pass; oxlint clean. No fixes were needed.
