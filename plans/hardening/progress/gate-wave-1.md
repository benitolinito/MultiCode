# Gate wave 1 (W01 Safety nets and low-risk groundwork)

## Log
- Started gate. No prior log.
- `npm run build && npm run typecheck`: green on first run.
- `npx vitest run` (full suite): 48 files, 381 tests passed.
- No fixes needed.
- git status checked: no build output (dist/, out/ ignored), no .vsix, no release-notes.md, no secrets; untracked files are all wave sources, tests, scripts and progress logs.
- Follow-ups left for later tasks (not small or owned elsewhere):
  - host.ts publishCheckpoint should catch MirrorTooLargeError at startup/onPrompt (demand-gated-lazy-bundles owns host.ts; pre-existing behaviour).
  - webview chat.ts never restores saved model/effort on its own (appliedSharedSettings starts as ''); pre-existing, a precedence decision for a task that owns chat.ts.
  - bundle-smoke-test must add `smoke` to release.needs and the `vsce ls --no-dependencies` step.
  - shellcheck and the Windows tsc spawn are only exercised in CI.
- Committed as "Hardening wave 1: Safety nets and low-risk groundwork".
