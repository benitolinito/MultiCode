# cross-version-e2e progress

- [x] 1. packages/e2e/src/harness/worker.ts: startWorker extracted from worker.test.ts; worker.test.ts imports it
- [x] 2. packages/e2e/src/compat/cross-version.test.ts: (A) HEAD host + old client, (B) old host + HEAD client, Node relay (+ Worker variant opt-in)
- [x] 3. package.json: `compat:cross` script (worktree/archive in temp dir, npm ci, tsc -b cli room-client, run test)
- [x] 4. build-vscode-extension.yml: compat-n-1 job (non-gating)
- [x] 5. build-locked + focused tests (worker.test.ts, cross-version with v0.4.18), typecheck/lint of e2e

needs-followup:
  - step1 done: worker.ts created (startWorker/wranglerAvailable), worker.test.ts imports it
  - step2: cross-version.test.ts written; next: build + run vs v0.4.18
  - step3 done: scripts/compat-cross.mjs (new, task-specific) + compat:cross script
  - step4 done: compat-n-1 job (continue-on-error, path check step, tsc -b packages/e2e, npm run compat:cross)
  - run1 vs v0.4.18 (old build kept at scratchpad/multicode-compat-v0.4.18-dZJfbf): A pass both relays; B failed on digest assertion -> fixed to client-side
  - resumed: rebuilding (build-locked) and rerunning vs v0.4.18
  - run2 (after rebuild): node relay A+B pass; worker A/B flaky: Bob never sees turn.completed, runs take ~1000s wall time (machine loaded by other agents' wrangler/vitest)
  - added relayLog() diagnostics to failure message; tsc (e2e, relay-worker) + oxlint clean; rerunning worker variants
  - diagnosis: ~15min stalls are the laptop sleeping (pmset log: Maintenance Sleep ~1000s, on battery 10%), not code. Standalone script (scratchpad/xv.mjs): node relay A/B 6/6 pass; worker A/B pass in awake windows (1 B flake: approval request wait timed out at 15.8s)
  - worker.test.ts run (07:03-08:02): 14 pass, 3 "Test timed out in 90000ms" with wall durations 388-2097s (spanning laptop sleep); harness start/stop itself verified fast (scratchpad/wtime.mjs: start <1.4s, stop ~20ms)
  - NEXT: on an awake machine (on power) rerun: npx vitest run apps/relay-worker/test/worker.test.ts; MULTICODE_COMPAT_OLD_ROOT=<scratchpad>/multicode-compat-v0.4.18-dZJfbf npx vitest run packages/e2e/src/compat/cross-version.test.ts; then tick step 5

## Review (wave 9, independent reviewer)

Verdict: good. No code changes were needed in the owned files.

Checked:
- Design items are all present. worker.ts was extracted and the old copy in worker.test.ts was deleted; it has two importers and is over 50 lines. cross-version.test.ts covers (A) and (B) on both relays, with feature gating through sharedFeatures and old-client.ts. The manifest feature cross-check and the floor/`refused-outdated` branch are there. compat-cross.mjs and `compat:cross` exist, and the compat-n-1 job is non-gating.
- `npx tsc -p packages/e2e --noEmit` is clean. `oxlint --type-aware --deny-warnings` is clean on the owned files and scripts/compat-cross.mjs. `node --check scripts/compat-cross.mjs` is OK. Rebuilt with build-locked.sh first.
- `npx vitest run apps/relay-worker/test/worker.test.ts`: 17 passed, 1 skipped, in 144s.
- cross-version against v0.4.18, all on the real tree:
  - (A) node, (B) node and (A) worker passed in one run.
  - In that same run, (B) worker timed out after 989s of wall time. pmset shows a 991s Maintenance Sleep at 08:20:47, so the machine slept during the test.
  - A rerun of (B) worker alone passed in 6.4s.
  - So all four combinations are green.
- The deliberate-break runs from the spec were done on a scratch APFS clone of the tree, passed in with MULTICODE_COMPAT_NEW_ROOT and MULTICODE_COMPAT_WORKER=0, editing the clone's protocol dist:
  - Making `hello.history` required does NOT break 0.4.18. Its RoomClient always sends `history: {}` (room-client/src/index.ts:126 at v0.4.18), so both directions passed. The spec's premise is wrong for this version.
  - Making `hello.reviewer` required (a field 0.4.18 never sends) fails (A) with a readable message. The label names both builds, and the relay log shows `kick ... "Invalid room handshake" 4003` and the client's fatal close.
  - Adding `"zz-unknown-v1"` to the hello's protocolCapabilities enum, which the HEAD client then announces, fails (B). The 0.4.18 host's z.enum refuses the hello ("Invalid room handshake"), and the relay log shows it. This proves the test sees that direction.
- Old-ref choice: the script picks the newest v* tag that does not point at HEAD. The spec says "differs from apps/vscode/package.json's version". Today HEAD's version is 0.4.18 and v0.4.18 is tagged, so the spec's rule would pick v0.4.16. That is below the floor, and it is not what users run. The implemented rule picks v0.4.18, the build VSIX and git-clone users actually have, and that is the run the spec expects to pass. This deviation is justified.
- Compatibility: these are test, CI and script changes only. There is no wire, relay or saved-state change. compat-cross.mjs uses `git archive` into a temp dir, so the index, branches and worktrees are never touched. The CI job has no secrets, no deploy and `contents: read`.

Open (not owned here):
- ci-release should confirm the job order and decide when to make compat-n-1 gating (drop continue-on-error and add it to release.needs).
- In scenario.ts, a client that gets a fatal handshake refusal still waits the full 10s for its welcome before the test fails. A fail-fast on `fatal` would make break runs quicker, but this is cosmetic.

## Retry (final)
- Rebuilt (build-locked OK), tsc -p packages/e2e clean, cross-version (Node relay) vs v0.4.18: 2/2 pass. Task complete.

## Review (wave 9, second independent reviewer)

Verdict: good. No changes to the owned files.

Checked:
- Every planned item is present. worker.ts (82 lines, two importers) replaces the copy in worker.test.ts, which is deleted. cross-version.test.ts covers (A) and (B) on the Node relay and the Worker relay. It gates features through sharedFeatures, cross-checks them against the manifest's own capture, and has the floor/`refused-outdated` branch. scripts/compat-cross.mjs uses `git archive` into a temp dir, so the index and branches are untouched. The CI job compat-n-1 has `contents: read`, no secrets, is non-gating, and its path filter is a superset of the spec's. v0.4.18's CLI has no native deps, so `npm ci --ignore-scripts` for the old tree is safe. `tsc -b packages/e2e` builds everything the test and the Worker import.
- build-locked.sh exits 0. `tsc -p packages/e2e --noEmit` is clean. oxlint `--type-aware --deny-warnings` is clean on the owned files and on the script.
- cross-version against v0.4.18, five runs on the real tree with the Node and Worker relays: three runs were 4/4. One had a sleep-induced timeout: (A) worker hit the 180s limit, and pmset shows a 214s Maintenance Sleep at 09:45:03 during the test (battery at 8%). One was a real flake, described next.
- The flake: (A) on the HEAD host failed with `room.error "Could not start prompt: A Codex turn is already active"` right after turn.completed. The cause is a pre-existing race in packages/agent-adapters/src/codex.ts (same code at HEAD, lines 947/962/1117). sendPrompt sets `activeTurnId = turnId` after `await this.request("turn/start")`. When the turn/start reply and turn/completed arrive in the same stdout chunk, readline handles both lines synchronously. turn/completed clears activeTurnId first, then the await continuation sets it again to a turn that has already finished. The adapter then refuses every later prompt. This happens with the fake Codex under load or after a sleep, and could happen with a real Codex turn that finishes very fast. The test is right to fail here.

- `npx vitest run apps/relay-worker/test/worker.test.ts` (under caffeinate -i, on battery at 8%): 15 passed, 1 skipped, 2 failed. Both failures are 90s timeouts. One took 783s of wall time, spanning a ~760s Maintenance Sleep at 10:14:37. The other took 114s, spanning sleeps at 10:28 and 10:30. The machine was asleep, so this is not a code problem; the earlier reviewer's awake run was 17 passed, 1 skipped.

needs-followup (not owned here):
- codex.ts owner: in sendPrompt, do not set activeTurnId when turn/completed for that turnId has already been seen (for example, track the last completed turn id, or set it only if it is still unset and was not completed). Add a unit test that feeds the reply and turn/completed in one chunk. The Claude adapter should be checked for the same pattern.
- As noted before: ci-release decides when compat-n-1 becomes gating.
