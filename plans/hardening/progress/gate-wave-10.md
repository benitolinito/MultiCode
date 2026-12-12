# Gate, wave 10 (run by the main session)

The workflow stopped before this gate. approval-view-and-decision-lifecycle was marked incomplete because one planned removal needed a file the task did not own. Fixed here:
- Removed `CollaborationEvent.transactionId`, `partIndex` and `partCount` (protocol/src/index.ts) and the matching arguments in packages/e2e/src/compat/scenario.ts. Older hosts that still send these fields keep working, because `server-messages.ts` validates collab events with `looseObject`.
- `chat-snapshot.ts` now types `TimelineItem.approval` as `ApprovalView`. The local type widening in `webview/decisions.ts` is gone.
- Test robustness: the unit test timeout is now 20 s, because the git-heavy tests went over 5 s on a busy machine. collaboration.test.ts and ui.test.ts wait up to 10 s instead of `vi.waitFor`'s 1 s.
- Real bug fixed in `tui/app.tsx`. Question progress was reset in a `useEffect`, so arrow keys pressed before the effect ran were discarded. Progress is now keyed by the question's requestId and resets in the same render.
- Killed stray `wrangler dev` and `workerd` processes left behind by the workflow's test runs.

Result: build, typecheck and lint pass. Full suite: 1478 passed, 1 expected fail, 49 skipped.
