# Gate wave 21 (Reducer family 5 and superseded host)

- [x] npm run build && npm run typecheck: green on first run
- [x] npx vitest run (full): 106 files passed, 6 skipped; 1930 tests passed, 1 expected fail, 51 skipped, 1 todo
- No fixes needed.
- Net non-test source lines: +274/-311 (net -37)
- Deferred follow-up (not small): closing a superseded host's LocalIpcServer can unlink a same-checkout successor's control socket (libuv unlinks the pipe path on close); needs a session-core change.
- [x] git status checked; committed as "Hardening wave 21: Reducer family 5 and superseded host"
