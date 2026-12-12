# relay-shared-room-code-limits progress
- [ ] read spec + code
- [ ] shared-room-code: pipe.ts helpers; worker + node relay import; room-common alias
- [ ] shared-limits-module: protocol/src/limits.ts + subpath export; relay uses it; delete old copies
- [ ] direct-transport-byte-limit: DirectTransport budget + sealed cap
- [ ] tests
- [ ] build-locked + focused vitest
- [ ] line count check (rule c)
## log
- done: pipe.ts roomCodeAlphabet/roomCodeFromBytes/generateRoomCode; worker + node relay use them and @multicode/protocol/limits; limits.ts + ./limits export; rate-limit.ts(+test) deleted, test moved to protocol/limits.test.ts w/ new cases; relay index re-export removed; room-common localInviteCode alias (deprecated).
- note: accidentally ran `git rm --cached` on rate-limit.test.ts, immediately restored with `git reset HEAD -- file` (index back to HEAD).
- next: cli transports.ts / room-state.ts / index.ts / session-commands.ts; DirectTransport byte limit; tests.
- done: cli transports.ts (limits import, defaults, DirectTransport byte bucket + sealed cap), room-state.ts, index.ts defaults/help, session-commands comment.
- next: tests (pipe.test, transports.test), build-locked, vitest, line count.
- done: tests written (pipe.test room codes, limits.test, transports.test, room-state pin). next: build + vitest
- compacted limits.ts/pipe.ts for rule (c): net non-test lines -3 (58+44 added, 105 removed)
- DONE: build-locked ok, worker tsc ok, oxlint ok, focused vitest 7 files/137 tests pass, `relay serve --help` shows shared defaults + corrected text.
## needs-followup
- packages/cli/src/host.ts: switch localInviteCode -> generateRoomCode, then delete alias in room-common.ts.
- duplicate alphabet copies outside owned files: packages/cli/src/room/compat-fixtures.ts:118, packages/e2e/src/compat/scenario.ts:287 (could use roomCodeFromBytes/generateRoomCode).
- worker.test.ts under wrangler dev not run here.
## Review (independent reviewer)
- Items: all three implemented as specced, with the plan's overrides respected: `@multicode/protocol/limits` subpath only (protocol `index.ts` untouched by this task, so server.ts imports from the subpath rather than the root as the spec text said); `host.ts` not edited, `localInviteCode = generateRoomCode` kept as a commented deprecated alias. Shared close codes (`closeCode.tooLarge/rateLimited/binaryOnly`) used in DirectTransport instead of raw 1009/1008/1003, matching the Node relay as the spec allows.
- Old copies gone: Worker alphabet/generator/TokenBucket, Node relay alphabet/generator, `rate-limit.ts` (+test moved), `defaultHostResumeWindowMs`, `inviteAlphabet`, the relay `TokenBucket` re-export, and the hardcoded 32/100/5/600_000/budget numbers in both relays, transports.ts, room-state.ts and the `relay serve` defaults. `TokenBucket` is a verbatim move (same semantics; Worker's old bucket returned a bool, call sites now use `.allowed`, cost>capacity was already a refusal there). Grep: no remaining importers of removed symbols. `randomBytes` stays in server.ts (resume token).
- Compat: no wire/close-code/reason change; budgets and defaults pinned by exact-value tests; `resumableForMs` pinned at 660_000, so saved rooms resume. Old participants already obey the sealed cap and budgets via relays.
- Rule (c): `git diff --numstat HEAD` on owned non-test files = +58/-105 plus new limits.ts (44) => net -3 (-7 excluding package.json). limits.ts < 50 lines but imported by Worker, Node relay and 3 CLI modules (rule a ok).
- Tests meaningful: the 12x200 KiB burst would not close without the byte bucket; the oversize test would deliver without the sealed cap; 150x1 KiB guards against over-limiting. Ran transports.test.ts 5x, no flakes.
- Verified: build-locked.sh ok; `tsc -p apps/relay-worker` ok; oxlint clean; focused vitest (pipe, limits, transports, room-state, relay server, room-host, cli index) 137/137; `apps/relay-worker/test/worker.test.ts` under local wrangler dev 17 passed / 1 capability-skipped (reader-backlog), which exercises the Worker's shared import and `.allowed` rate-limit path; `relay serve --help` shows shared defaults and "not counting the host".
- No fixes needed. Follow-ups (outside owned files) as listed above: host.ts -> generateRoomCode then drop alias; test-helper alphabet copies in packages/cli/src/room/compat-fixtures.ts:118 and packages/e2e/src/compat/scenario.ts:287 could use `generateRoomCode`.
