# extension-split progress
Baseline non-test lines: extension.ts 993 + workspace-handoff.ts 134 = 1127 (must end lower)
- [x] read sources
- [x] HandoffStore in workspace-handoff.ts + tests (WorkspaceHandoffInput: connection w/o token, token?, explicit roomLabel; host persist stores no secret, deletes stale)
- [x] room-process.ts + tests (real child via fd 3; stop SIGINT->SIGKILL with fake setTimeout; pause SIGTERM; env passthrough)
- [x] room-actions.ts + tests (routing table every action x host/participant x connected/reconnecting; reviewerInvite via HostControl `reviewer-invite`)
- [x] commands.ts (registerCommands + picks, input boxes, PR/limit/usage/claudeMode/copy invites, workspace confirmations, doctor)
- [x] extension.ts composition with RoomSessionState; clearRoom = idleState()
- [x] tsc -p apps/vscode --noEmit clean; oxlint clean; vitest apps/vscode/src 21 files pass
- [x] line rule: git diff --numstat non-test owned files net -5 (643 added / 648 deleted)
Notes: build-locked failed on packages/cli/src/session-model.compat.test.ts (another task's files), not ours.
extension.ts is 588 lines (spec target 350 not met); commands.ts 188, room-actions 94, room-process 68.
needs-followup: none. Manual dev-host run (host, reload, join, stop) not done.

## Review (independent reviewer, wave 19)
- Checked against host-engine.md#extension-split and DECISIONS.md. Every design item is present:
  - RoomProcess: fd-3 spawn, caller env, stop is SIGINT then SIGKILL, pause detaches then signals, no vscode imports.
  - HandoffStore: built on the existing validator, same v1 key, secret key and cap of 20. A host persist stores no secret and deletes a stale one; `get` never reads the secret for a host handoff. Join is unchanged.
  - RoomActions: one routing table with typed failures.
  - commands.ts: all 17 command IDs, matching package.json `contributes.commands`.
  - extension.ts: a single RoomSessionState, and clearRoom is `state = idleState()`.
- Compared behaviour with HEAD's extension.ts path by path:
  - restore (join and host), host and join start, onStatus and onExit (resumeFailure is captured before clearRoom), the alive timer, persist, forget, setProvider, the fatal error path, dispose, and every chat and command action.
  - The only differences are the ones the implementer listed (warning vs error toast, host-without-room-id refusals, and the reviewer invite read over IPC).
  - Reviewer invite and older CLIs: CLIs since 485e345 emit `reviewerToken` and also answer the IPC `reviewer-invite`. v0.4.18 has neither, and a request to it gets HostControl's "needs a newer MultiCode CLI" message, so it fails with a clear upgrade message.
  - Downgrade: HEAD's restore takes the host branch before it reads the secret, so a secret-less host handoff still restores.
- Duplication: the old submit, resolve, interrupt, workspace, PR, limit, usage, mode, role and invite methods and the handoff read/write helpers are gone from extension.ts. None of the new files is under 50 lines.
- Rule (c): `git diff --numstat HEAD` on the owned non-test files shows extension.ts +241/-646 and workspace-handoff.ts +52/-2. The new files add 350 (commands 188, room-actions 94, room-process 68). Net is 643 - 648 = -5. Confirmed.
- Verification:
  - `npx tsc -p apps/vscode --noEmit` passes, and oxlint `--type-aware --deny-warnings apps/vscode/src` is clean.
  - vitest on room-actions, room-process, workspace-handoff, workspace-trust and chat-view: 5 files, 112 passed.
  - build-locked.sh fails only in packages/cli/src/session-model.compat.test.ts, which another task owns.
- Not changed (soft target):
  - extension.ts is 588 lines against the spec's target of 350. Moving the remaining workspace-file helpers into another module would break the net-decrease rule, and the owner's rule wins.
  - The manual dev-host run (host, reload, join, stop) is still outstanding.
- Verdict: good. No fixes were needed.
