# Gate wave 11: Coordinated wire release

## Log
- Started gate. Running build + typecheck.
- Build+typecheck green. First full vitest run hung >40min (wrangler dev workers left running, single worker idle); killed. Applied follow-ups: hello fixtures in self-cancel/room-state.compat tests, room-host.compat expects digest-less refusal, capture-room-state history:{}, FROZEN comments in both relays, TimelineItem.expiredReason typed, re-captured wire/head.
- Rebuilt+typecheck green after fixes. Unit project: 94 files passed, 4 skipped; 1550 tests passed, 1 expected fail, 45 skipped. Running e2e project.
- e2e project: 3 files passed, 1 skipped (21 passed, 4 skipped, 1 todo).
- Full `npx vitest run` rerun: Test Files 97 passed | 5 skipped (102); Tests 1571 passed | 1 expected fail | 49 skipped | 1 todo (1622). No stray wrangler/workerd processes.
- Net non-test source lines: +440/-84.
- Left open: compat.test.ts it.todo for a below-floor (refused-outdated) wire capture needs a new process-mode capture of a <=0.4.17 client; not small.
- PASSED; committing.
