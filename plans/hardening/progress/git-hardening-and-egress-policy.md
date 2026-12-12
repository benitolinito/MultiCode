# git-hardening-and-egress-policy progress

## Design notes (decided)
- One egress filter = `egressTreeFilter({point, consent, reference})`, a MirrorTreeFilter (the wave-1 hook type): diff-tree reference..tree, reset withheld paths to reference in a temp index. createWorkspaceCheckpoint applies it (default: consent from base); PR uses it with point pull-request, reference HEAD.
- git diff has no --pathspec-from-file: previews pass kept paths after `--` with --literal-pathspecs (only when something is withheld).
- config origins from `git config --show-origin` are relative to the worktree root.

## Checklist
- [x] 1 git.ts: hardenedGitArgs/Env, gitDiffArgs, guard registry, GitConfigChangedError
- [x] 2 config-guard.ts + config-guard.test.ts (incl. static git-call test, fsmonitor/hook markers)
- [x] 3 route all execFileAsync("git") through workspace helpers (room-workspace, room-common, session-commands, pull-request)
- [x] 4 doctor.ts git version warnings
- [x] 5 checkpoints.ts egressTreeFilter + egressConsent; index.ts exports
- [x] 6 room-workspace readWorkspaceDiff list-then-diff
- [x] 7 workspace-actions symlink-safe mentions
- [x] 8 pull-request shared helper (point pull-request), gh env
- [x] 9 host.ts: guard register, consent, alerts
- [x] 10 policy.ts doc egress points
- [x] 11 tests (workspace index.test, room-workspace.test, workspace-actions.test, pull-request.test, static test)
- [x] 12 build-locked + focused vitest

## Log
- steps 1,2,5 code written (no tests/build yet). next: room-workspace
- steps 3(except PR),4,6 done; execFileAsync moved from room-common into doctor. next: workspace-actions, PR
- 7-10 code done (HostGitSafety class in room-workspace.ts holds guard+consent+filter+alerts; host wires it). next: build + tests
- workspace tests pass (index.test egress block, config-guard.test). inspectRepository rethrows GitConfigChangedError. next: room-workspace.test, workspace-actions.test, pull-request.test
- all new tests pass (room-workspace, workspace-actions, pull-request). next: typecheck/lint, full focused run, line count
- DONE. build-locked ok for owned packages (only pre-existing agent-adapters/src/testing/record.ts errors from another task); tsc --noEmit cli/workspace clean; oxlint clean; focused vitest: workspace/src, cli room-workspace/workspace-actions/pull-request/host/agent/room/*, protocol policy, vscode collaboration all pass.

## needs-followup
- apps/vscode/src/extension.ts:373 runs `execFile("git", ["config", key])` directly (read-only config read; no hooks/fsmonitor run). Not owned; static test scans packages/ only.
- CHANGELOG (not edited per rules): PR push no longer runs git hooks; textconv no longer affects previews; local git config changes pause sharing/previews/PRs until reverted or restart; untracked/unconsented sensitive files no longer reach checkpoints/previews; @mentions through symlinks out of the workspace or to sensitive files/.git are skipped.
- doctor gitVersionCheck has no unit test (doctor.test.ts not owned).

## Review (independent reviewer)
- Checked against agent-policy.md#git-hardening and #egress-policy and DECISIONS.md. Both items are implemented: hardened args/env and gitDiffArgs in git.ts; every package git call routes through it (static test; only apps/vscode/src/extension.ts:373 remains, a read-only `git config` outside owned files); config tripwire registry plus RepositoryConfigGuard (local, worktree and include files watched); egressTreeFilter plugged into createWorkspaceCheckpoint's filterTree; list-then-diff previews; policy-resolved, O_NOFOLLOW mentions; PR uses the same filter at point pull-request with HEAD as reference (same content as before); host wires HostGitSafety at start/resume and before watchers, and unregisters it before releasing the checkout.
- Accepted deviations: reset-to-reference instead of `rm --cached` (keeps PR content identical and covers post-base commits); extra doctor warning below git 2.26; re-arm of the alert happens on the next successful checkpoint, not on check() itself (close enough to the spec).
- Compatibility: no wire or SavedRoom change; applyPortableWorkspaceCheckpoint unchanged and tested against a filtered tree, including a mirror that got .env.local from an unfiltered (older) host.
- Side effect to note for the CHANGELOG: `multicode export` (session-commands exportRoom) now uses the default checkpoint filter too, so exported patches/branches leave out unconsented sensitive files.
- Fix made: git.ts assertConfigUnchanged treated a cwd under a directory named like `..foo` as outside the guarded root (`relative.startsWith("..")`); now only `..` or `../` counts as outside.
- Verified: build-locked.sh clean; focused vitest on config-guard, workspace index, room-workspace, workspace-actions, pull-request, host, session-commands and protocol policy tests all pass; oxlint clean on the owned files.
- File-size and duplication rules: config-guard.ts is 129 lines (above the threshold); the old PR temp-index filter and the room-common execFileAsync were removed, not kept alongside. Not a consolidation task, so rule (c) does not apply.
