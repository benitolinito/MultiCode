# host-close-handling progress
- [x] 1. RoomTransport.kick(conn, reason, kind: KickKind) + room-host.ts call sites; participant-limit room.error code 4007
- [x] 2. transports.ts: RelayTransport kickControl, RelayRefusal{code}, resume uses isRoomGoneClose/4010; delete local regex
- [x] 3. DirectTransport codes (kick, close 4005, limit 4007, text 4006, rate 4008, slow 4012)
- [x] 4. host.ts reopen catch uses isRoomGoneClose; delete regex
- [x] 5. Tests in room-host.test.ts (relay + direct) incl legacy fake relay
- [x] 6. build-locked + focused vitest + lint

## notes
- 1 done: interface kick(conn, reason, kind: KickKind) (required); all call sites mapped per spec; limit room.error has code via untyped const.
- 2-4 done: RelayRefusal exported from transports.ts; local regex + pauseCloseCode deleted; DirectTransport refuse() helper; host.ts uses isRoomGoneClose. Next: tests.
- 5 written: describe.each relay/direct kicks, DirectTransport codes, RelayTransport resume (fake relays). Next: build + run.
- 6 done: build-locked OK except e2e scenario.ts (followup below); room-host/compat/self-cancel/room-state.compat/mirror-sync/host/pipe tests pass (102); oxlint clean.

## needs-followup
- packages/protocol/src/index.ts: room.error type should gain `code?: number` (owned by host-command-schema this wave).
- packages/e2e/src/compat/scenario.ts:390 InMemoryTransport.kick(conn, reason, fatal = true) no longer type-checks against RoomTransport; change to `kind: KickKind = "removed"`, fatal = kind not catch-up/reconnect, close code per kind.

## Review
Independent review (wave 6). Verdict: good. Planned work is complete; I made no code changes.
- Checked against protocol-evolution.md#host-close-handling:
  - Every kick call site maps to its KickKind as the spec says, and RelayTransport.reopen's kicks use 'catch-up'.
  - RelayRefusal carries the control's code, or the close code when the relay closes without a control.
  - resume() stops on isRoomGoneClose or 4010. host.ts uses the shared helper.
  - DirectTransport codes: 4003/4005/4010 with a coded fatal control; 4021/4022 bare closes; close() gives a coded 4005; pause() stays 1012; 4007, 4006, 4008, 4012.
  - The sealed room.error for the participant limit carries code 4007.
- Duplication: the regex copies in transports.ts and host.ts and the local `pauseCloseCode` constant are gone. The only copy left is in protocol pipe.ts.
- Compatibility:
  - Old relays still receive `fatal:false` for reconnect kinds and no `fatal` field otherwise, so they behave as before.
  - Close reasons are unchanged, so old clients of a direct host decide by the legacy regex as before (catch-up stays routine, the reviewer-invite kick is a notice, and 'ended' arrives as a fatal control).
  - Saved state is untouched.
- Tests are meaningful: they run the real RoomClient over both transports, use fake legacy and coded relays, and check retry and non-retry.
- Verified:
  - room-host, room-host.compat, room-state.compat, room-host.self-cancel, mirror-sync, host and protocol pipe tests: 102 passed.
  - wire-freshness passes.
  - oxlint --type-aware is clean on the owned files.
- Still open (outside owned files):
  - BLOCKER for `npm run build`: packages/e2e/src/compat/scenario.ts:390 (TS2416/TS2322). No task in this wave owns it. At runtime it also treats every kind string as truthy `fatal`, so 'catch-up' and 'reconnect' kicks would be recorded as fatal if fixtures were regenerated.
    - Fix: `kick(conn, reason, kind: KickKind = "removed")`, with `fatal = kind !== "catch-up" && kind !== "reconnect"`.
    - Keep the 4003 close, which matches today's relays and the golden fixtures.
  - packages/protocol/src/index.ts room.error should gain `code?: number`. room-host.ts then inlines its `full` const and drops the workaround comment.
