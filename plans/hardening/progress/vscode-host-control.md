# vscode-host-control progress
- [x] 1. read spec, session-core client, extension.ts call sites
- [x] 2. host-control.ts (HostControl, describeHostControlError)
- [x] 3. extension.ts call sites -> HostControl; deleted approval.ts(+test), host-prompt.ts(+test)
- [x] 4. package.json dep + tsconfig ref
- [x] 5. host-control.test.ts (a-d) - 8 pass
- [x] 6. tsc -p apps/vscode ok, oxlint ok, apps/vscode/src vitest 19 files pass; non-test owned lines net -3
Note: build-locked.sh fails on packages/cli/src/session-model.ts(201) (other task's file), not ours.
needs-followup:
- package-lock.json: add "@multicode/session-core": "0.1.0" to packages["apps/vscode"].dependencies (npm ci sync)
- participant showUsage from ChatModel needs a usage/promptLimit accessor on MultiCodeChatView/ChatModel (not owned); participants keep the "only the host" warning

## Review (independent, wave 18)
- Read through the call sites against host-engine.md#vscode-host-control. approve, answer, interrupt, workspace.action, pr (typed result, no stdout scrape), limit, usage (host), mode, setRole, grantHostReviewer and the submitPrompt host fallback (`{type:'prompt', text, model?, effort?}`) all go through HostControl. cli.run is left only for `end` of a paused room and legacy `cleanup`, as the spec allows.
- The payloads built in extension.ts match host-commands-v1.json: pr with draft:true, limit as the trimmed string, answers null for cancel, and approval requestId passed through raw, the same way the participant path sends it.
- The workspace event's sessionId is required by the schema, so HostControl never falls back to discovery from the extension host's cwd. hostControl is cleared in clearRoom and startSession. The resume path resets roomCode, so markReady runs again on the new invite.
- Deleted code: approval.ts(+test) and host-prompt.ts(+test) are gone. Nothing in apps/, packages/ or scripts/ still references them.
- Rule (c): non-test lines are 75 added (45 in tracked files plus 30 in host-control.ts) and 78 removed, so net -3.
- Rule (a): host-control.ts is 30 lines and only extension.ts imports it. It stays because the spec names it, and keeping it free of vscode imports is what lets it be tested without a vscode mock.
- No plan.json spawn fallback: accepted. host-engine.md mod (4) drops it on purpose, and the session-core client covers the only command an old host lacks (`role`) by falling back to status plus capabilities.
- Checks run:
  - tsc -p apps/vscode --noEmit: clean.
  - Locked build: 24 errors, none in apps/vscode, session-core or protocol. All are in packages/cli, in files other wave-18 tasks are editing.
  - vitest apps/vscode/src: 19 files pass, 265 tests pass.
  - oxlint: clean.
- No code changes were needed.
- Still open (needs files this task does not own):
  1. Participant showUsage from ChatModel. Needs an accessor on chat-view.ts/chat-model.ts.
  2. package-lock.json packages["apps/vscode"].dependencies is missing "@multicode/session-core", so `npm ci` will report that the lock file is out of sync.

## Retry check (wave 18)
- Re-verified: tsc -p apps/vscode clean; host-control.test.ts 8 pass; apps/vscode/src 19 files / 265 tests pass; no stale approval/host-prompt imports; owned non-test lines net -3 (75 added, 78 removed).
- No changes needed. needs-followup items above still open (ChatModel has no public usage/promptLimit accessor; package-lock.json).

## Review (second independent reviewer, wave 18)
- Read the diff and the new files against host-engine.md#vscode-host-control and DECISIONS.md. Made no code changes.
- Call sites: every host action named in the spec now goes through HostControl. cli.run remains only for `end` of a paused room (:205) and legacy `cleanup` (:927). Doctor still spawns directly.
- Payloads: each payload matches host-commands-v1.json. I also compared them with the pre-wave IPC handler (b0f4471 host.ts:536-560). A git-cloned host from before this wave accepts every command the extension now sends, including prompt with model and effort. The one exception is `role`, and the session-core client falls back to status plus capabilities for it.
- Socket path: the extension's sessionEndpoint(sessionId) resolves to the same directory and socket as the host's endpointAt(roomId, sessionDirectory). On Windows the pipe name differs only in case, and pipe names are case-insensitive.
- Event ordering: the host emits the `workspace` event once per process (room-common.ts:54, or host.ts:203 on resume), and it comes before `invite`. So markReady is not lost to a second HostControl being created.
- Approvals: requestId now passes through in its original type, as the participant path already does. The old CLI path stringified it and then re-parsed it.
- Error handling: HostControl.setRole never rejects, so grantHostReviewer clearing reviewerGrantPending without a finally block is safe. `await x?.setRole() ?? []` parses as `(await x?.setRole()) ?? []`.
- Rule (b): approval.ts(+test) and host-prompt.ts(+test) are deleted. No reference to hostApprovalCliArgs or hostPromptFallbackArgs remains in apps/, packages/ or scripts/.
- Rule (c): numstat on the owned non-test files gives 75 added and 78 removed, a net change of -3.
- Rule (a): host-control.ts is 30 lines and extension.ts is its only importer. I kept it anyway: the spec names the file, and keeping it free of vscode imports is what lets it be tested without a vscode mock. Wave 30's cleanup and wave 19's extension split can revisit it.
- Checks:
  - tsc -p apps/vscode --noEmit: clean.
  - oxlint on the owned files: clean.
  - vitest on host-control, chat-view and cli tests: 22 pass.
  - build-locked.sh: fails only in packages/cli/src/session-model.compat.test.ts, which another task owns. Nothing in apps/vscode fails.
- Still missing (needs files this task does not own):
  1. The spec's participant showUsage, which should read ChatModel's usage and promptLimit. ChatModel.room is private, and MultiCodeChatView exposes no accessor for it. Participants still get the "Only the host can do that" warning, so nothing regressed. Fix: add a `usageReport()` accessor on ChatModel and MultiCodeChatView, owned by wave 19 reducer-pending-decisions or the extension split, then branch showUsage on mode.
  2. package-lock.json `packages["apps/vscode"].dependencies` lacks "@multicode/session-core": "0.1.0", so `npm ci` will report the lock file as out of sync until the gate or another task updates it.

## Fix-up (wave 18)
- Participant showUsage (spec mod 2) is now implemented:
  - chat-model.ts: added `usageReport(): UsageReport`, which returns the reducer view's usage and promptLimit (from the welcome and `room.usage`).
  - chat-view.ts: `MultiCodeChatView.usageReport()` delegates to it.
  - extension.ts showUsage: join mode reads `this.chat.usageReport()`. Host mode still sends the IPC `usage` command. With no running room (or a host whose control is not ready yet), it warns "Room usage is shown while a room is running." instead of "Only the host can do that". The QuickPick rendering is the same for both.
- package-lock.json: added "@multicode/session-core": "0.1.0" to packages["apps/vscode"].dependencies. `npm ci --dry-run --ignore-scripts` now succeeds.
- packages/cli/src/session-model.compat.test.ts:54-55: changed to `state.room.activePrompt` and `state.room.queue`. This is the needs-followup item from reducer-queue-turn-lifecycle, and it was the only thing breaking the locked build.
- Tests: chat-model.test.ts usage test now asserts usageReport() after `room.usage`, and again after the limit is removed.
- Checks:
  - build-locked.sh: exit 0.
  - vitest chat-model, chat-view, host-control and session-model.compat: 73 pass, 2 skipped.
  - vitest apps/vscode/src: 19 files, 265 pass.
  - oxlint on the touched files: clean.
- Compatibility: no wire, saved-state or CLI changes. Participants read only data that relays and hosts already send.

## Review (after fix-up, wave 18)
- Read the full diff of extension.ts, host-control.ts(+test), package.json and tsconfig.json, plus the fix-up's changes to chat-model.ts and chat-view.ts, against host-engine.md#vscode-host-control and DECISIONS.md. Made no code changes.
- Every planned item is now done:
  - All the host call sites go through HostControl.
  - Participant showUsage reads `chat.usageReport()` (spec mod 2).
  - approval.ts(+test) and host-prompt.ts(+test) are deleted. No source in apps/, packages/ or scripts/ references them. The copies left in apps/vscode/out are gitignored build output.
  - The session-core dependency and tsconfig reference are added, and the package-lock entry is fixed.
- hostSession/ownHostControl:
  - In host mode before the `workspace` event, the action warns or refuses. It never falls through to the participant path. This matches the old `roomWorkspace` guard, because roomWorkspace and hostControl are only ever set together in host mode (:714-716). The other assignments, at :232 and :776, are join-only.
- Join-mode showUsage with no reported usage shows "No prompts have run in this room yet." That is acceptable.
- pr: the IPC result is not validated, so it comes from the host as-is. Every host's pr result includes `branch` (`PullRequestResult`), so dropping the `?? "the branch"` fallback is safe.
- Rule (c): numstat on the owned non-test files gives +78 / -80 (net -2). That counts extension 46/58, approval 0/12, host-prompt 0/10, package.json 1/0, tsconfig 1/0, and host-control.ts +30. Rule (a): the exception for host-control.ts, which the spec names, still stands.
- Checks:
  - build-locked.sh: exit 0.
  - vitest apps/vscode/src plus session-core host-control: 20 files, 272 passed and 2 skipped.
  - oxlint on the touched files: clean.
  - `npm ci --dry-run --ignore-scripts`: ok.
  - esbuild bundle of src/extension.ts into a scratch directory: ok, and session-core is inlined.
- Not exercised here: the spec's manual dev-host click-through, including the run with multicode.executable pointed at the previous release.
