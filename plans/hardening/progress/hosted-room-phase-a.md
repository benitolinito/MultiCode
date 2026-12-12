# hosted-room-phase-a progress
Baseline: owned non-test lines host.ts 670, room-common.ts 152, room-host.ts 843 (=1665). e2e host-resume + saved-room-resume + room-state.compat: 49 pass before.
Plan: no hosted-room.ts (phase B); room-host.ts unchanged. host-reporter in phase A per plan.json.
- [x] 0 baseline
- [x] 1 room/resume.ts (processAlive, waitForExit, loadAfterPausingHost, resumeConflict, endPausedRoom, restoringPausedRoom, planResume, launchOptions) + resume.test.ts (move tests from host.test.ts)
- [x] 2 room/room-saver.ts RoomSaver + room-saver.test.ts
- [x] 3 room/checkpoint-publisher.ts CheckpointPublisher + test
- [x] 4 room/host-reporter.ts (printPolicyStatement, reportReady banner)
- [x] 5 host.ts rewired; localInviteCode -> generateRoomCode; delete alias in room-common.ts
- [x] 6 start/stop invariants comment in host.ts
- [x] 7 build-locked + focused tests + e2e resume suites
- [x] 8 line count check (rule c)
Next: rewire host.ts (step 5/6), then tests.
Tests written (resume/room-saver/checkpoint-publisher; host.test keeps printPolicyStatement). tsc --noEmit clean for my files. Next: run focused vitest.
- Unit tests pass (44). Compacted checkpoint-publisher/host-reporter; merged RoomHost.findConnection into findParticipant (-7).
- Line count still net positive (~+98): extraction overhead; no further legit consolidation found. Report in deviations.
- Next: build-locked, focused tests incl room-host tests, e2e resume suites, lint.
DONE: build emitted (tsc -b only fails on session-model.compat.test.ts, another task's file). 12 focused files incl e2e host-resume + saved-room-resume + room-state.compat: 182 pass. oxlint --type-aware clean.
Rule (c): non-test lines +434/-336 (net +98): host.ts +80/-322, room-common +1/-3, room-host +4/-11, new resume 174, room-saver 57, checkpoint-publisher 57, host-reporter 61. NOT met; reported.
needs-followup: none outside owned files.

## Review (independent reviewer)
- Items: all Phase A pieces are in (resume.ts with planResume/launchOptions, RoomSaver, CheckpointPublisher, host-reporter per plan.json, invariants comment, localInviteCode -> generateRoomCode, alias deleted). hosted-room.ts correctly not created (phase B).
- Behaviour check against HEAD's hostRoom: planResume reproduces every branch (ok/conflict, newer refuse incl. room-only, unreadable with/without envelope, none/expired, room-only refuse reasons); `notResumed` only surfaces when a resume was asked, matching the old `wantsResume && notResumed` guards. launchOptions keeps claudeAuth/thread/model/effort/mode precedence and drops the prompt on resume. shutdown keeps `keep = pausing && (saved || running)` and the forget condition; closing the saver first now also stops a pending 5 s timer from re-saving after forget (strictly safer). Saving-on-change starts at the same points as before. Checkpoint numbering, +1000 skip and sendLatestTo error text unchanged. Banner/UI/status-fd output unchanged. No wire/IPC/flag/saved-state change. No other importers of the moved host.ts exports (only index.ts imports createRoom/endRoom/hostRoom).
- Accepted small deviations: heartbeat for a resumed room starts at enable() but only touches a room already saved by the saver; createRoom hides its thread line under UI events; checkpoints usable from RoomHost construction.
- Rules: (a) new files 57-174 lines, OK. (b) old copies gone (host.ts, room-common alias, RoomHost.findConnection). (c) NOT met: `git diff --numstat HEAD` on owned non-test files = host.ts +80/-322, room-common.ts +1/-3, room-host.ts +4/-11, plus new resume.ts 174, room-saver.ts 57, checkpoint-publisher.ts 57, host-reporter.ts 61 -> net +98. No real duplication left in the owned files to delete without pulling phase B (HostedRoom) forward or compressing code for its own sake; the net reduction is expected from phase B.
- Verified: build-locked.sh (tsc -b errors only in another task's session-model.compat.test.ts; dist emitted), 10 focused files incl. e2e host-resume, saved-room-resume, room-state.compat, room-host(.compat): 176 passed, 1 todo. oxlint --type-aware --deny-warnings clean on owned files.
- Follow-up outside owned files: packages/e2e/src/host-resume.test.ts:374 comment still says restoringPausedRoom tests live in packages/cli/src/host.test.ts; they are now in packages/cli/src/room/resume.test.ts.

## Retry
- [x] room-common.ts: dropped unused `path` import; marketplace URL inlined into host-reporter.ts (its only user), export deleted.
- [x] build-locked (tsc errors only in another task's session-model.compat.test.ts); 11 focused files incl. e2e host-resume, saved-room-resume, room-state(.compat), room-host(.compat), host-commands: 223 pass, 1 todo. oxlint clean.
- Rule (c) now: host.ts +80/-322, room-common +1/-5, room-host +4/-11, new files 348 -> net +95. Still NOT met; reported.
DONE.

## Review 2 (independent reviewer, after retry)
- Items: every Phase A piece is present: resume.ts (planResume, launchOptions and the moved helpers), RoomSaver, CheckpointPublisher, host-reporter (per plan.json), the start/stop invariants comment in hostRoom, and localInviteCode replaced by generateRoomCode with the alias deleted. hosted-room.ts is correctly absent, since it belongs to phase B.
- Re-checked against HEAD's hostRoom:
  - planResume covers the ok/conflict, newer, unreadable (with and without an envelope), none and room-only branches, and notResumed is only reported when a resume was asked.
  - launchOptions keeps the flag precedence and drops the prompt on resume.
  - shutdown keeps `keep = pausing && (saved || running)` and the forget rule.
  - Saving on change starts at the same points as before.
  - The checkpoint numbering, the +1000 skip and the sendLatestTo error are unchanged.
  - The banner, status-fd and UI events are unchanged.
  - The room-host findConnection merge is equivalent.
  - No caller outside these files imports the moved host.ts exports; index.ts imports only createRoom, endRoom and hostRoom.
  - No wire, IPC, flag or saved-state change.
- Tests are meaningful and match the spec's Phase A list: the RoomSaver tests use fake timers, and the CheckpointPublisher tests run on a temp git repo.
- Verified:
  - build-locked.sh: tsc errors only in another task's session-model.compat.test.ts.
  - vitest on 11 focused files (resume, room-saver, checkpoint-publisher, host, room-host(+compat), room-state(+compat), host-commands, e2e host-resume, e2e saved-room-resume): 223 passed, 1 todo.
  - oxlint --type-aware --deny-warnings is clean on the owned files.
- Rules:
  - (a) OK: every new file has more than 50 lines.
  - (b) OK: the old copies are deleted.
  - (c) NOT met. `git diff --numstat HEAD` gives host.ts +80/-322, room-common.ts +1/-5, room-host.ts +4/-11, plus 348 lines in the new files, a net of +95. Phase A is defined as pure extraction, which only adds module and class overhead. No real duplication is left in the owned files that could go without pulling phase B forward or squeezing code just to cut lines. No fix applied; the reduction should be checked at phase B.
- Follow-up outside the owned files: the comment at packages/e2e/src/host-resume.test.ts:374 should point to packages/cli/src/room/resume.test.ts.
