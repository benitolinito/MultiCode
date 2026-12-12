# superseded-host progress
- [x] 1. Read transports.ts / hosted-room.ts / host.ts / lease code
- [x] 2. transports.ts: RoomSuperseded + 4000 handling in adopt close (+ superseded field drops writes; closeAndWait helper dedups close waits)
- [x] 3. hosted-room: shutdown(mode ended|paused|superseded) settles done; onLost RoomSuperseded -> warn+status+shutdown('superseded'); room-saver: close(last) + saveNow no-op after close
- [x] 4. Consolidation: waitForExit compacted (resume.ts), createRoom double adapter.stop removed (host.ts), closeAndWait helper; net ~-1 so far
- [x] 5. Tests written: room-host.superseded.test.ts (transport), hosted-room.test.ts (g)(h) via supersede() helper, room-saver.test.ts updated
- [x] 6. build-locked OK; vitest superseded/hosted-room/room-saver/resume/transports/room-host/host all pass (95 tests); oxlint clean. Non-test net -4 lines.
DONE.
needs-followup: (none)

## Review
Reviewed by an independent reviewer against the plan.json task, protocol-evolution.md#superseded-host and DECISIONS.md.

- Design is fully implemented.
  - transports.ts: on a 4000 close of the adopted socket, it sets `superseded`, calls the lost handlers once with `RoomSuperseded`, and does not resume. Both relays (packages/relay/src/server.ts:122 and apps/relay-worker/src/index.ts:284) send 4000 only when another connection resumes the room.
  - HostedRoom: shutdown has a "superseded" mode. It logs the spec's message and emits status resume-failed "another host took over". It stops the agent, the watchers, IPC and the authority. It skips forget(), the final save, room.close() and the relay pause/close.
  - The lease is released only when the nonce matches: releaseDirectCheckoutLease and closeDirectHostedWorkspace check it. Verified, and tested by (g) and (h).
- Compatibility: only the host changes; nothing changes on the wire or in saved state. v1 room-state still resumes; the existing resume tests pass.
- Size and duplication rules: rule (a) holds, because no new non-test source file was added. Rule (b) holds: the two copies of the close-and-wait code became `closeAndWait`, and the double adapter.stop in createRoom is gone. Rule (c): the owned non-test files are a net -2 lines after this review's changes (56 added, 58 removed). Part of the decrease comes from putting code on fewer lines (waitForExit, eventTask), but it is still correct and readable.
- Fixes made in this review:
  1. hosted-room.ts start(): if the room stops while the agent is starting (a takeover right after reopen, or an IPC end), start() now stops the adapter again and returns. Before, it set state back to "running" after "closed" and printed the invite, and a Codex agent spawned after release's stop could be orphaned.
  2. hosted-room.test.ts (g)/(h): the byte-identical check now also covers the checkout's room pointer file (`~/.multicode/rooms/<sha>.json`). Every save stamps that file with aliveAt, so a stray save is now caught even when the snapshot is identical. Mutation check: switching the superseded stop to make a final save makes both (g) and (h) fail.
- Verified: build-locked OK, oxlint clean. Focused vitest passed (61 tests): superseded, hosted-room, room-saver, room-host. An earlier run also passed resume, transports and host.
- Remaining (needs-followup, optional, already reported): if the new host runs in the same checkout, closing this host's IPC server may unlink the new host's control socket. Fixing it belongs in session-core's LocalIpcServer, which this task does not own.
