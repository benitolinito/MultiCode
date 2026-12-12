# room-state-schema progress
- [x] 1 read spec + code
- [x] 2 add zod to packages/cli/package.json + lock
- [x] 3 room-state-schema.ts (envelope, critical, recoverable, migrations, type guards)
- [x] 4 room-state.ts load result union, save writer, prune sweep
- [x] 5 host.ts callers (hostRoom, endRoom, endPausedRoom, restore wrap)
- [x] 6 export Remembered (room-host.ts), TurnRecord (workspace-actions.ts)
- [ ] 7 room-state.test.ts tests
- [x] 8 e2e scenario 9 host-resume.test.ts
- [x] 9 build-locked + focused tests + lint

notes: schema file written + typechecks (`npx tsc -p packages/cli/tsconfig.json --noEmit`, fast). load() returns LoadedRoom union; unreadable carries roomId. hostName accepts any string (writer allows --name ""). Next: host.ts callers.
host.ts done: envelopeOf, newerRoomReason, exported endPausedRoom(store, envelope, isAlive), restoringPausedRoom wraps RoomHost ctor + turns.restore. host.test.ts updated+extended. Next: room-state.test.ts.
- [x] 7 room-state.test.ts (+host.test.ts) pass; type guard verified to fire. Next: e2e scenario 9 (needs build-locked).
- e2e 9a/9b/9c written; typecheck+lint clean. Build blocked by other agents' agent-adapters errors at first try; retrying.
DONE: build-locked (tsc -b reports unrelated agent-adapters errors from other tasks, but emits cli dist); focused vitest: room-state, host, room-host, workspace-actions, e2e host-resume all pass; oxlint clean. 9d covered by restoringPausedRoom unit tests.
needs-followup: none.

## Review (independent reviewer)
Verdict: good. No code changes needed.

What I checked:
- Spec coverage (compat-harness.md#room-state-schema, Design, Compatibility and Tests): all present. That covers the frozen envelope (pid is never 0, writer is optional), the critical and recoverable fields, tolerantArray warnings, the agent.event check on transcript messages, hex turn and parent IDs, the migration registry, the classified load results, save writing the writer field, the prune sweep of orphaned state files, the host.ts callers (hostRoom, endRoom, endPausedRoom through the envelope, the restoringPausedRoom wrap), the exported Remembered and TurnRecord, zod in the cli package.json and lock file, and e2e scenarios 9a, 9b and 9c.
- Checks are no stricter than the writer:
  - secret (roomSecret, 43 chars base64url), epoch (12 bytes base64url), code (canonical from the relay and from localInviteCode) and promptLimit (normalizeLimit gives null or a positive int) all fit their schemas.
  - Turn trees come from git write-tree, and a local port is set only once the room is bound.
  - The relay has always sent resumeToken (since 35bce4a).
- The compile-time Equals guard really fires. A copy of the schema against `SavedRoom & { extra?: string }` fails with TS2322, and the unmodified copy compiles cleanly.
- Old builds and other entry points:
  - Older v1 readers cast the file and ignore `writer`, and new files keep `pid`.
  - Old builds have the 60 s heartbeat, so the pointer of a running room stays fresh and the new sweep never removes the state file of a live room.
  - `TurnHistory.turnCompleted` catches git errors, so the restore wrap cannot end a room on a passing git failure.
  - There are no other callers of `RoomStateStore.load`.
- Deviations accepted:
  - Under plain `--resume`, a newer state throws after emitting resume-failed. That exits with a clear upgrade message and still never ends or overwrites the room.
  - The `roomId` in the unreadable result, and `none` when the room IDs don't match, are both safe.
- Verification:
  - build-locked.sh is clean.
  - A fresh `tsc -p packages/cli --noEmit` (with its own tsbuildinfo) is clean.
  - oxlint `--type-aware --deny-warnings` is clean on the changed files.
  - `npx vitest run` on the room-state, host, room-host, workspace-actions and e2e host-resume tests: 81 passed, 1 todo (scenario 10, owned by approvals).
- Minor, not changed: newer state under plain `--resume` (as opposed to `--resume-room-only`) has no e2e case. Its logic is the room-only branch plus a throw.
