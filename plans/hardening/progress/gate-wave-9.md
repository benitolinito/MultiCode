# Gate wave 9

- Started gate: build + typecheck
- build + typecheck: green
- Full suite run 1: many ~166 s timeouts across unrelated files; pmset shows the laptop slept 10:40-11:01 (battery 7%). Running under caffeinate for reruns.
- Follow-ups handled:
  - package-lock.json: session-core -> @multicode/protocol, workspace -> @multicode/session-core.
  - kickDisposition moved to packages/protocol/src/pipe.ts (shared by both relays); stale 1013 comment fixed.
  - room-host.test.ts: closeCodes tightened to [code] now the Node relay uses the table.
  - e2e compat scenario kick() now models coded kicks the way relays do.
  - codex.ts: turn/start reply + turn/completed in one chunk no longer leaves a finished turn active (lastCompletedTurnId); regression test added.
- Rebuilt after follow-ups; build+typecheck green; previously failing files all pass on rerun (unit 205, compat+workspace 58, worker 17+1 skipped). Codex regression test confirmed failing without the fix. Starting full-suite rerun under caffeinate.
- Full suite rerun: Test Files 93 passed | 5 skipped (98); Tests 1400 passed | 1 expected fail | 37 skipped | 1 todo (1439).
- Net non-test source lines: +1771/-412.
- Left as follow-ups: make compat-n-1 gating (ci-release); move usageReportSchema out of usage.ts so the room-reducer subpath can re-export usage helpers; compat-fixtures.ts hostFreshWorkspace could use sessionsRoot (kept: fixture models the on-disk layout); webview activitySummary counts an "Edit files" aggregate as one file when no turn diff.
- Committed as "Hardening wave 9".
