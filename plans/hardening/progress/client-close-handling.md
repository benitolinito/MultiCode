# client-close-handling progress

- [x] 1. room-client index.ts: control validation + controlDisposition, close decision chained on receiveTail, onFatal info, notice code, sealed room.error code
- [x] 2. test-host.ts: arbitrary text controls + close(code, reason)
- [x] 3. index.test.ts: spec tests
- [x] 4. collaboration.ts: fatalRoomError(message, info) + Update action; delete /host connection interrupted/ branch
- [x] 5. collaboration.test.ts: outdated fatal shows update action
- [x] 6. join.ts onFatal outdated hint (+ join.test.ts)
- [x] 7. build-locked + focused vitest

Notes: room.error type in protocol index.ts lacks `code`; read via narrow cast in room-client. connection.closed diag keeps fatal/reconnecting (from closeDisposition) for e2e old-client harness.

## needs-followup
- apps/vscode/src/extension.ts handleFatalRoomError(message) also toasts 'MultiCode room ended: ...'; for info.outdated the bridge now shows the 'Update MultiCode' toast, so extension.ts should accept (message, info) and skip its own toast when info?.outdated (avoid two toasts).
- packages/protocol/src/index.ts room.error type should gain optional `code?: number` (spec server-message-validation); room-client reads it via a narrow cast meanwhile.

Done: build-locked fails only on other tasks' in-progress files (KickKind in cli/room/transports, e2e scenario); room-client/vscode/join compile clean. Focused vitest (room-client, collaboration, join, pipe, session-status, mirror-sync) pass; oxlint clean. One cold-run timing flake seen once under load, not reproducible in 8 reruns.

## Review

Independent review of the diff against protocol-evolution.md#client-close-handling and DECISIONS.md.

- Design items all present. Local regexes deleted and `isFatalCloseReason` wraps the protocol regex. Controls are shape-checked (host status/waitMs; error message/fatal/code; arrays and unknown `t` dropped with `relay.control_invalid`), then go through `controlDisposition`. The close handler clears socket and session at once. The decision is chained on `receiveTail` through `enqueue`/`decideClose`, and the reconnect timer is armed only there. A sealed fatal `room.error` passes `code` through, with outdated for 4010. `onFatal(message, info?)` and the notice `code` are additive.
- Compatibility: uncoded inputs go through `legacyCloseDisposition`/the uncoded branch of `controlDisposition`, which is today's logic. Current relays send `waitMs` only as a finite number, so the stricter host-control check drops nothing they send. The deleted /host connection interrupted/ branch was only reachable from pre-pipe relays (5d402eb), which pipe-v3 clients cannot talk to anyway. The old fatal-close path (`receiveTail.then(fatal)` without a catch) now goes through `enqueue` with error handling.
- Tests cover every spec row: 4021, 4022, coded plus 4010, the three legacy cases, ordering (a slow onMessage, then a fatal control, then 1006 gives no reconnecting status or notice before fatal), sealed room.error 4010, and malformed controls. The VS Code tests cover the outdated update action and its absence for other fatals. join.test.ts covers the CLI hint.
- File-size and duplication rules: no new source files, and no parallel old paths. This is not a consolidation task.
- Fixed: `collaboration.ts` called `void this.offerUpdate(...)` without handling errors, so a rejected `showErrorMessage`/`executeCommand` would have been an unhandled rejection in the extension host. It now reports a `room.update_failed` diagnostic instead.
- Still open (not owned): the extension.ts double toast and the `code` field on the protocol `room.error` type, both listed under needs-followup above.
- Verified: build-locked.sh fails only on packages/e2e/src/compat/scenario.ts (host-close-handling's KickKind change). `tsc --noEmit -p apps/vscode` is clean, oxlint is clean, and vitest passes for room-client, collaboration and join (32 tests).
