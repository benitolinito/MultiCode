# client-settle-backstop progress
- [x] chat-model.ts: expire() + expireOpenDecisions on decisionTransition closeAll (turn.completed/agent.exited); approvalOutcome; input.cancelled withdrawn -> expired; approvalSubmitting only from pending
- [x] webview/decisions.ts: 'Expired' label + expiredReason meta/tooltip
- [x] chat-view-styles.ts: .decision-state.expired muted
- [x] session-model.ts: 'expired' outcome, expired lines on turn.completed/agent.exited, withdrawn resolved/cancelled
- [x] tui/transcript.tsx (spec's ui.tsx): 'Expired' label, dim
- [x] tests: chat-model, session-model, ui
- [x] build-locked (only unrelated room-host.ts error from concurrent task), webview tsc, oxlint, focused vitest all pass
needs-followup: add `expiredReason?: string` to TimelineItem in apps/vscode/src/chat-snapshot.ts (not owned); now set via Object.assign in chat-model `expire()` and read in webview/decisions.ts via a local cast. Drop both once typed.

## Review
- Checked every Design/Tests point in approvals.md#client-settle-backstop against the diff: all implemented. ChatModel expires pending/resolving approval and input items on decisionTransition closeAll (turn.completed: "Turn ended"/"Turn stopped"; agent.exited: "Agent exited"); approval.resolved goes through approvalOutcome (withdrawn -> expired with reason, a person's cancel stays 'cancelled'); input.cancelled{withdrawn} -> expired; approvalFailed/inputFailed only revert 'resolving'. Webview label/meta/tooltip and muted style present. session-model: 'expired' outcome, withdrawn lines, expired lines on turn.completed and agent.exited (which now clears both lists). TUI label lives in tui/transcript.tsx (ui.tsx no longer exists).
- Callers: no other code maps decision outcomes or approval statuses; webview gates on status === 'pending', so expired items drop their buttons. Client-only, no wire change.
- Fix: removed the now-redundant `approvals: [], questions: []` from the turn.completed return in session-model.ts (expireOpenDecisions already clears them).
- Accepted the follow-up: `expiredReason` belongs on TimelineItem in apps/vscode/src/chat-snapshot.ts (not owned); the Object.assign and local cast are commented and should go once it is typed.
- Verified: build-locked.sh clean; focused vitest (chat-model, session-model, ui, tui/, chat-webview.dom, chat-view) 124 passed; oxlint clean on changed files.
