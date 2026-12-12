# byte-fit-and-truncated-approvals (W14)

## Checklist
- [x] 1 protocol fit.ts + fit.test.ts (tests 1-8), export from index.ts; truncated/omittedBytes on approval.requested; acknowledgeTruncated on approval.resolve
- [x] 2 room-host: fitAgentEvent, openDecisions, accept gate w/ acknowledgeTruncated, broadcast/sendTo room.error notices (rate-limited); tests
- [x] 3 transcript: fit synthesized events; test 13
- [x] 4 room-workspace: 96 KiB byte cap; test 14
- [x] 5 alerts.ts suffix + test
- [x] 6 join.ts --partial + test
- [x] 7 session-model PendingApproval truncated; ui.tsx/tui ApprovalPrompt wrap + two-step; ui tests
- [x] 8 vscode: webview-protocol, webview renderApproval two-step, styles, chat-view forward, extension.resolveApproval, collaboration.resolveApproval; tests
- [x] 9 build-locked + focused tests + lint

## Log
- step1 done: fit.ts (fitAgentEvent, truncateUtf8, consts), fit.test.ts passes (9); index.ts exports fit, approval.requested truncated/omittedBytes, approval.resolve acknowledgeTruncated.
- needs-followup: approval-view.ts reads details.truncated, spec says event.truncated (not owned) -> consumers I own OR event.truncated.
- step2-4 code done (room-host fitAgentEvent/openDecisions/gate incl. acknowledgeTruncated/droppedNotice; transcript fits synthesized; room-workspace byte cap) + tests written; need build-locked then run room-host/transcript/room-workspace tests.
- steps 1-4 tests pass (fit, room-host, transcript, room-workspace). next: alerts
- step5 alerts done+test; step6 join approveCommand --partial + test; step7 session-model truncated, tui decisions approvalDisplay/two-step in app.tsx, ui.test tests written (not yet run)
- step7 tests pass (ui, session-model, join, decisions). next: vscode step 8
- step8 vscode code+tests written (webview-protocol, chat-view, extension, collaboration, chat-model, webview/decisions allowUnseen, styles). running build+tests
- step8 tests pass (chat-view, collaboration, chat-model, dom). webview two-click verified with a temporary DOM test (reverted; needs-followup: permanent DOM test in chat-webview.dom.test.ts, unowned). next: build+lint
- step9 done: build-locked ok, webview tsc ok, oxlint clean on owned files, 40 focused test files pass. COMPLETE.

## needs-followup (outside owned files)
- packages/protocol/src/approval-view.ts: approvalView reads details.truncated; spec says event.truncated (+ omittedBytes on ApprovalView). Consumers I own OR in event.truncated meanwhile (alerts, session-model, chat-model via Object.assign).
- apps/vscode/src/chat-webview.dom.test.ts: add a permanent DOM test for the two-click "Allow without seeing all…" (verified with a temporary test, reverted).
- packages/cli/src/output.ts: plain `multicode join` approval hint should mention `/approve <id> accept --partial` for truncated approvals.

## Review (independent reviewer, W14)
- Verified against approvals.md#byte-fit-events and #truncated-approval-integrity plus DECISIONS.md: both items implemented. fit.ts follows the spec algorithm (text/output cap unchanged, preview budget, water-fill with marker, array cap, stub with request/details keys, truncated/omittedBytes); same reference when nothing is cut, so existing digests are unchanged. Wire changes are additive (optional event fields; `acknowledgeTruncated: z.literal(true).optional()` is stripped by old hosts' z.object). Old fitEvent and maxEventText deleted (no parallel path). openDecisions replaces decisionDigests on every delete path; gate refuses only remote accept without the acknowledgement; decline/cancel never gated; host IPC/stdin untouched (host.ts regex has no --partial and the host TUI never sends it).
- Drop notices: broadcast and sendTo both notify, rate-limited per type (per connection for sendTo), never about room.error.
- TUI: input handler and ApprovalPrompt compute `partial` from the same width (Math.max(40, columns)), so the label and the two-press rule agree. --partial only for participants and only when the wire truncated.
- Fixes made in review:
  - room-host.ts: removed the stale duplicate doc comment left above `openDecisions`, and corrected the `droppedNotices` key description ("<conn>:<type>", not "*" + conn).
  - join.ts: plain `multicode join` (no UI events) now prints a hint under a truncated approval: `/approve <id> accept --partial`. This closes follow-up 3 inside owned files (output.ts no longer needs a change for it).
- Checks: build-locked OK; webview tsc --noEmit OK; oxlint clean on changed files; focused tests pass (fit, alerts, room-host, transcript, room-workspace, join, session-model, ui, chat-model, chat-view, collaboration, chat-webview.dom).
- Remaining follow-ups (unowned files / minor):
  - approval-view.ts should read `event.truncated`/`event.omittedBytes` (then drop the OR checks in alerts.ts, session-model.ts and the Object.assign in chat-model.ts).
  - chat-webview.dom.test.ts: permanent test for the two-click "Allow without seeing all…".
  - No automated test that extension.ts host mode drops the acknowledgement (spec test lists it under chat-view/collaboration; the host branch visibly ignores `options`).
