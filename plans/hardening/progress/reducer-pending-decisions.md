# reducer-pending-decisions progress

- [x] 1 read spec, prior logs (client-settle-backstop, reducer-queue-turn-lifecycle), measure baseline lines
- [x] 2 reducer: types (PendingApproval/PendingQuestion, expiredDecisionKeys), facts, transitions
- [x] 3 reduce.test.ts tests for family 3
- [x] 4 CLI session-model + ui.tsx + tui: drop SessionState.approvals/questions, use room.*; remove backstop code
- [x] 5 VS Code chat-model: drive from facts; remove backstop code; webview label
- [x] 6 client tests (chat-model, session-model, ui)
- [x] 7 build-locked, focused vitest, typecheck; line-count check (rule c)

## notes
- Baseline HEAD c47654e, owned files clean at start.
- Decisions: keep backstop's visible expired lines/state (task says port backstop; spec's "decisionsExpired appends nothing" predates it). decisionsExpired.reason gains 'turn-stopped' (backstop distinguishes). Resolution facts carry `event` (for approvalOutcome/actorName). CLI moves turn.completed/agent.exited output settling onto turnEnded/agentExited facts so line order is unchanged. TUI decisions.tsx takes ApprovalView (heading instead of title).
- 2-3 done: reduce.ts openDecision/closeDecision/expireDecisions + decisionExpiryNotice; 40 reducer tests pass. Next: CLI.
- 4 done: session-model drives decisions + turnEnded/agentExited settling from facts; TUI decisions.tsx takes ApprovalView; app.tsx reads room.approvals[0].view/room.questions[0]; finish() clears room.*. CLI tests (session-model, tui, ui) 69 pass.
- needs-followup: packages/cli/src/session-model.compat.test.ts lines 52-53 -> state.room.approvals / state.room.questions (not owned; breaks tsc -b). host.ts tsc errors belong to hosted-room task.
- Next: VS Code chat-model.
- 5-6 done: chat-model facts-driven (expireOpenDecisions/decisionTransition removed), webview fileVerbs -> shared fileLine (room-reducer re-export); tests added; numstat net -3. Next: lint, webview tsc, wider focused tests.
- 7 done: webview fileLine reuse reverted (webview-bundle test forbids imports outside src/webview). build-locked: only unowned errors (commands.ts/extension.ts from other tasks; session-model.compat.test.ts needs-followup above, verified passing with the 2 renames via temp copy). 14 focused test files, 376 pass. oxlint --type-aware clean; webview tsc clean. Non-test numstat on owned files +140/-142 (net -2). TASK COMPLETE.

## Review
- Checked the change against room-reducer.md#pending-decisions (Design, Compatibility, Tests), the task's backstop-port instruction, and DECISIONS.md. Everything is implemented:
  - PendingApproval{view,turnId only when one turn runs}, the expired-key FIFO (200), and all six facts, with decisionsExpired emitted before turnEnded/agentExited and only when something is pending.
  - afterExpiry is flagged on late resolutions, and resolutions for unseen keys get afterExpiry false.
  - A re-request makes the decision live again.
  - CLI: SessionState.approvals/questions and its own Pending* types are gone, the TUI reads room.*, finish() clears room.*, and afterExpiry lines are suppressed.
  - VS Code: items are fact-driven, decisionsExpired expires pending/resolving items, and a late resolution upserts the real status.
  - The old copies (expireOpenDecisions in both clients, the agent-event decision handlers) are deleted.
- Accepted deviations: expired lines stay in the CLI (the backstop the task ports overrides the spec's older "appends nothing"), plus 'turn-stopped', and `event` on resolution facts. None of these touch the wire or persistence.
- Fix: the reducer hard-coded its own open/close/closeAll event list, but the spec says "Transitions come from decisionTransition", the rule the host's digest map follows. agentEvent now classifies through decisionTransition: decide() receives its key, and closeAll expires before the switch. Expired keys are built with decisionKey, not literal `a:`/`i:`. Same behaviour, one rule.
- Fix: moved decide()'s doc comment off the DecisionEvent type alias and back onto the function.
- Verified:
  - build-locked: the only errors are in packages/cli/src/session-model.compat.test.ts:52-53 (not owned).
  - I confirmed that the implementer's needs-followup (rename to state.room.approvals / state.room.questions) makes that suite pass: 13 passed, using a temp copy that I then deleted.
  - Focused vitest: room-reducer, approval-view, session-model, tui/, room-host, chat-* (model, compat, validation, view, webview DOM), ui and webview all pass.
  - oxlint --type-aware --deny-warnings is clean on the owned sources.
- Rule (c): non-test numstat on owned files is +141 / -142 (net -1), a decrease.
- needs-followup (unchanged): packages/cli/src/session-model.compat.test.ts lines 52-53 -> state.room.approvals / state.room.questions.
