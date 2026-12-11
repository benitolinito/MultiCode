# server-message-validation progress
- [x] 1. Survey protocol types, room-client receiveFrame, fixtures in compat-fixtures/wire
- [x] 2. packages/protocol/src/server-messages.ts (guards, checkRoomServerMessage, checkHistoryEntries) + export from index.ts
- [x] 3. server-messages.test.ts (fixtures, static 4550694 check, identity, digest, failures, history)
- [x] 4. room-client receiveFrame: validation + defensive trackHistory
- [x] 5. room-client index.test.ts tests (+ test-host.ts if needed)
- [x] 6. chat-model.validation.test.ts / session-model.validation.test.ts reducer safety
- [x] 7. build-locked.sh + focused vitest
needs-followup: packages/protocol/src/session.ts ParticipantSession.receive reads `(frame.m).type` unguarded, so a sealed frame whose m is null throws a TypeError (RoomClient reports it via onError; the connection carries on). Guard with `frame.m && typeof frame.m === "object"` there.

notes: checkpoint schemas+constants move index.ts -> server-messages.ts (avoid circular value import; index re-exports).
 fixtures (new, test-only): packages/protocol/src/fixtures/server-messages-4550694.json (static check), minimal-server-messages.json (reducer safety, shared by 3 tests).
- step 2 done: server-messages.ts written; index.ts re-exports it, checkpoint schemas moved there.
- step 3 done: server-messages.test.ts passes (107); fixtures added under packages/protocol/src/fixtures/. Next: room-client.
- step 4 done: RoomClient validates (isRecord, defensive trackHistory/trackSeq, checkRoomServerMessage, checkHistoryEntries). test-host: hellos, welcome param, sendToLatest any. Build ok.
- step 5 done: room-client tests pass. Next: reducer safety tests (step 6).
- step 6 done: reducer safety tests pass; found+fixed: command.output/tool.output need text (join stdout.write). Next: broader focused tests, lint.
- step 7 done: build-locked ok; focused vitest (protocol, room-client, cli join/session-model/room, vscode chat-model/collaboration) 550 pass; oxlint clean; relay-worker tsc clean. TASK COMPLETE.

## Review (wave 8, independent reviewer)
- Spec items checked against protocol-evolution.md#server-message-validation. All are implemented: the per-type loose guards (Record over every RoomServerMessage type, so the compiler enforces coverage), the agent-event refinement table, checkRoomServerMessage returning the same object with a path-only issue, checkHistoryEntries keeping entries by identity and dropping nested welcome/history, and RoomClient steps 1-5 in the specified order (shape check, defensive seq tracking before the guard, guard, history filter, then fatal/trackDecisions/onMessage). The relay-control parser shares isRecord.
- Compatibility: I checked the extra required fields (diff.revision, command/tool output text, command.started command, tool.started displayName/summary, input.answered answers, workspace.action.applied actorName/paths/skipped, model supportedReasoningEfforts, usage entries) against `git show 4550694` types and the 4550694 and HEAD claude/codex adapters plus workspace-actions.ts. Every emitter always sets them, so no older or current host sends a message these guards drop. Every frame in compat-fixtures/wire passes, and so does every v1 room-state transcript entry.
- Edge cases I probed in the built dist: Infinity `at` and seq > MAX_SAFE_INTEGER are rejected; `__proto__`/`constructor` as message types are refused, and as event types they pass harmlessly (Object.hasOwn lookup).
- Moving the checkpoint schemas to server-messages.ts is justified (it avoids a circular value import), the index re-export keeps every importer (cli checkpoint-transfer, room-host, tests) working, and nothing is left duplicated. This is not a consolidate task, and the new file is well over 50 lines.
- Tests are meaningful: the static 4550694 check reads required paths off the zod definitions, the minimal fixtures are proven minimal by removing fields, and the reducer safety tests run alone, after a welcome, in sequence and through history.
- Verified: build-locked.sh ok; vitest on server-messages, protocol index, pipe, room-client, chat-model.validation and session-model.validation: 6 files, 264 tests pass; type-aware oxlint is clean on the changed files.
- No changes needed. Follow-up stands, outside owned files: in session.ts, ParticipantSession.receive dereferences `frame.m.type` without a guard, so a null `m` throws. It reaches onError and the connection is not lost.
- Note, not a defect: welcome.latestCheckpoint is checked only as "object or null", as the spec says. The mirror's announced() does not throw on a bare object, and making it stricter would risk dropping whole welcomes.
