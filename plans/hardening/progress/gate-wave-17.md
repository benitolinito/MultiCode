# Gate: wave 17 (Reducer family 1 and executeHostCommand)

- Fixed `packages/cli/src/session-model.compat.test.ts` (needs-followup from both tasks): five renames to `state.room.*` / `bob.room.*`. This unblocked `tsc -b`.
- Follow-up from reducer task: moved `usageReportSchema` from `packages/protocol/src/usage.ts` into `server-messages.ts` (its only user; still exported from the main entry), so `usage.ts` is zod-free and `room-reducer/reduce.ts` imports `promptCount` instead of keeping a copy.
- `npm run build && npm run typecheck`: green.
- `npx vitest run`: Test Files 100 passed | 5 skipped (105); Tests 1753 passed | 1 expected fail | 49 skipped | 1 todo (1804).
- oxlint clean on the files the gate touched.
- Not split: `RoomHost.noteHostInterrupt` (spec asked for its own commit) is in the single wave commit (room-host.ts, room-host.test.ts, engine interrupt line in host.ts).
- Net non-test source lines: +574/-585.
- Committed as "Hardening wave 17: Reducer family 1 and executeHostCommand".
