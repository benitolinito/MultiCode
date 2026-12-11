# resume-wait-and-e2e progress
- [x] read spec + DECISIONS
- [x] host.ts: waitForExit + loadAfterPausingHost (hostRoom, endRoom); host.test.ts 8 passing
- [x] packages/e2e scaffold (package.json, tsconfig, vitest config, root refs, lockfile)
- [x] fake-codex.mjs (shebang, chmod +x) + harness
- [x] scenarios 1-8 (9,10 todo)
- [x] build-locked + focused tests; scenario 1 --repeat 20
needs-followup: apps/vscode/dist/multicode-cli.mjs is stale (old positional CodexAppServerAdapter ctor) - rebuild bundle before the MULTICODE_E2E_CLI leg; git must record fake-codex.mjs as 100755 (chmod done, index untouched)
- done: fake-codex.mjs (chmod 755), e2e package.json/tsconfig, lockfile entries (npm lock-only agrees), root tsconfig ref
- next: vitest configs, harness.ts, host-resume.test.ts
- done: vitest projects (root + packages/e2e/vitest.config.ts), harness.ts written; next: host-resume.test.ts
- done: host-resume.test.ts written (1-8, 9/10 todo); next: build + run
- build ok; next: run e2e
- fixed: temp dirs under /tmp (unix socket path length limit); debug test removed
- e2e suite passes (12s); scenario 1 x21 passes
- experiment done: without the fix the reload scenarios still pass (x21 each); fix restored + rebuilt
- harness: codex shim on PATH; bundle leg: stale apps/vscode/dist/multicode-cli.mjs fails 1-3 (no thread/resume; its createAgentAdapter uses old positional ctor) - needs bundle rebuild, not ours
- COMPLETE: build ok, lint ok, host.test 8/8, e2e 8 pass + 2 todo (~12s), scenario 1 x21 ok

## Review (independent reviewer)
- Checked against compat-harness.md (both items), plan.json instructions and DECISIONS.md. Both items are implemented as specified: waitForExit/loadAfterPausingHost (250 ms poll, 15 s budget, positive-int pid that is not process.pid, second load only after exit, first result kept on timeout) used by hostRoom (with or without --resume) and endRoom; packages/e2e with fake Codex, allowlisted env, fd-3 status pipe, real RoomClient participants, scenarios 1-8, 9/10 as it.todo; root tsconfig ref after cli; root vitest projects (unit excludes packages/e2e; e2e sequential, 60 s, skipped on win32); lockfile consistent (`npm install --package-lock-only --offline` leaves it byte-identical).
- vscodeHostArgs matches extension.ts hostArguments with default settings. No wire, format or relay change; v1 saved state is read unchanged.
- Fixed: harness cleanup SIGKILLed every pid in the fake-Codex log, which could hit an unrelated process if a pid had been reused. It now kills a pid only while `ps` shows it still running the fake (fake-codex.mjs or the machine's `bin/codex` shim).
- Accepted deviations: MULTICODE_E2E_REPEAT instead of --repeat (vitest 4 has no such flag); temp dirs under /tmp (socket path length); the e2e does not reproduce the race on this machine, so the unit tests are the evidence for the fix. Known cost, as the spec accepts: a host or `end` started while another live (not pausing) host owns the checkout's saved room now waits up to 15 s before the existing lease/"still running" path.
- Follow-ups for others (unchanged): git must record fake-codex.mjs as 100755 (file mode is 755 on disk); apps/vscode/dist/multicode-cli.mjs needs a rebuild before the bundle leg. A leftover empty /tmp/mc-home-mhkUw5 (19:26) is from an interrupted earlier run, not from the suite.
- Verified: build-locked ok, oxlint clean on owned files, host.test.ts 8/8, e2e 8 pass + 2 todo (~12.7 s), scenario 1 x10 in a row pass, no leftover fake-codex processes after the runs.
