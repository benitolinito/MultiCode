# hosted-room-phase-b progress
Baseline (HEAD c47654e) non-test lines: host.ts 428, resume 174, room-saver 57, checkpoint-publisher 57, host-reporter 60, room-host 836.
- [x] 0 read code, baseline
- [x] 1 HostReporter (console + UI events) in host-reporter.ts
- [x] 2 RoomHost holdDispatch/startDispatch (resumeQueue alias)
- [x] 3 room/hosted-room.ts HostedRoom class (open/start/pause/end/done/snapshot/execute)
- [x] 4 host.ts hostRoom rewired onto HostedRoom; delete closure code
- [x] 5 hosted-room.test.ts (a)-(f)
- [x] 6 build-locked + focused tests + e2e resume suites + lint
- [x] 7 rule (c) line count
Design notes: HostedRoom deps {store, reporter, createAdapter?}; stopPlan() pure fn for truth table; host.ts keeps SIGINT flag so only IPC/stdin 'ended' exits(0); resumeQueue renamed startDispatch (only tests used it).
- step 2: resumeQueue renamed startDispatch, room-host.test updated + new holdDispatch test. Next: hosted-room.ts
- steps 3-4 done; reporter is single hostReporter object (reportReady kept private) to save lines; tsc --noEmit clean for cli (only other task's session-model.compat.test.ts errors). Next: hosted-room.test.ts
- step 5: hosted-room.test.ts (a)-(f) pass (6); (a) mutation-checked against holdDispatch. Next: build-locked + focused + e2e, then trim lines
- step 6: build-locked OK (only other task's session-model.compat errors); 14 focused files incl e2e host-resume+saved-room-resume: 233 pass, 1 todo. Next: lint, rule (c)
- lint: oxlint --type-aware --deny-warnings clean on owned files.
- Rule (c): non-test numstat host.ts +35/-314, host-reporter +27/-3, room-host +7/-5, new hosted-room.ts 376 -> net +123. NOT met: class overhead (fields, open/build split, docs, test seam) over the closure; no real duplication left to delete in owned files.
- Deviation: resumeQueue renamed to startDispatch with no alias (only room-host.test used it); CheckpointPublisher built right after RoomHost (as before) rather than at open step 7, so IPC can never see it unset.
- needs-followup (not owned): packages/e2e/src/host-resume.test.ts:374 comment should point at packages/cli/src/room/resume.test.ts (from phase A).
DONE.

## Review (independent reviewer)
- Checked against host-engine.md#hosted-room Phase B and DECISIONS.md. Present: HostReporter, RoomHost holdDispatch/startDispatch, the HostedRoom class (open/start/execute/end/stop/pause/done/state/restored/snapshot), hostRoom rewired, and the old closure deleted from host.ts with no parallel path left. `startAgent` is shared by createRoom and HostedRoom. stopPlan matches the old shutdown() rule exactly: keep = pausing && (saved || running); forget = !keep && (!saved || running || relay.connected).
- Lifecycle compared with HEAD host.ts:
  - The pump and the relay hooks are registered before reopen and adapter.start.
  - `done` never settles when the agent's stream ends.
  - SIGINT ends the room and returns. SIGTERM/SIGHUP pause, then exit 0. IPC/stdin `end` waits 50 ms, ends, then exits 0. A lost room returns, and the finally block stops it.
  - The CheckpointPublisher exists before IPC listens. No change to the wire, IPC, flags, status fd or the saved v1 shape. No external callers of resumeQueue/reportReady remain.
- Minor behaviour differences, accepted and not fixed:
  - stdin `input` now closes in hostRoom's finally, not first thing in shutdown. A line typed while stopping can still be queued, as relay participants' prompts already can. The pause path exits right away.
  - An IPC `end` that arrives while start() is still running now ends with start()'s error rather than exit 0.
- Accepted spec deviations: the resumeQueue alias was dropped (no callers; owner rule (b)). There is one hostReporter object, not separate console and UI-events objects.
- Verified:
  - build-locked: dist is current. The only tsc errors are in another task's session-model.compat.test.ts.
  - vitest hosted-room, room-host, resume, room-saver and checkpoint-publisher: 86 passed.
  - e2e host-resume and saved-room-resume against dist: 15 passed, 1 todo.
  - oxlint is clean on the changed owned files.
- Rule (c) NOT met. Non-test numstat vs HEAD: host.ts +35/-314, host-reporter.ts +27/-3, room-host.ts +7/-5, hosted-room.ts +376 (new); net +123. The old duplicated code is gone. The excess is the class the spec requires (fields, open/build, engine methods, reporter interface). No honest cut of 124+ lines exists in the owned files: room-host.ts, resume.ts, room-saver.ts and checkpoint-publisher.ts have no duplication left to remove. Squeezing lines was rejected. The owner and the gate need to accept this or waive it.
- Follow-up outside the owned files (from the implementer): the comment at packages/e2e/src/host-resume.test.ts:374 should point at packages/cli/src/room/resume.test.ts.
