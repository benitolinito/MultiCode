# snapshot-index-and-watcher progress

- [x] 1. snapshotter.ts (WorkspaceSnapshotter: open/capture, read-tree -m every capture, recovery, serialization)
- [x] 2. snapshotter.test.ts (equivalence steps incl. newly-ignored untracked file, concurrency, stale lock, corruption; perf smoke gated by MULTICODE_PERF)
- [x] 3. index.ts export
- [x] 4. TurnHistory injected capture (4th ctor arg) + overlap test
- [x] 5. host.ts: snapshotter at <session>/snapshot.index, used by TurnHistory + publishCheckpoint (filter + commitWorkspaceTree)
- [x] 6. room-workspace.ts: shared WorkspaceWatch (error handler), ReconcilingWatcher base, 30s/5s/2s intervals, 1s/5s max-wait debounce, nudge()
- [x] 7. room-workspace.test.ts (7 cases, fake timers + injected factory)
- [x] 8. host.ts: one WorkspaceWatch, nudge on command.exited/tool.completed, previewWatcher.endTurn on turn.completed
- [x] 9. build-locked ok; focused vitest pass; oxlint clean

## needs-followup
- config-guard.test "run git only through git.ts" fails on packages/cli/src/doctor.ts (another task's concurrent edit, not owned).
- Optional (spec): mirror cleanliness snapshotter in applyPortableWorkspaceCheckpoint; removing unused chokidar dep (package.json not owned).

## Review
- Checked both items against workspace-perf.md (Design, Compatibility, Tests) and DECISIONS.md. persistent-snapshot-index: WorkspaceSnapshotter re-seeds with `read-tree -m HEAD` on every capture (the modified design), serializes its own calls, clears a stale lock at open, rebuilds once on failure but rethrows GitConfigChangedError, and goes through the guarded and hardened gitRaw. host.ts opens it at `<sessionDirectory>/snapshot.index` (outside the worktree) for new and resumed rooms. TurnHistory and publishCheckpoint share it, and publishCheckpoint still applies safety.checkpointFilter before commitWorkspaceTree. The fresh-index captureWorkspaceTree and createWorkspaceCheckpoint stay for one-off callers (direct-host, session-commands, pull-request, legacy fixtures) and serve as the test oracle. watcher-reconcile: one shared WorkspaceWatch with an 'error' handler that warns once, a 30 s/5 s host reconcile, a 1 s debounce with a 5 s max-wait, nudges that go through the debounce, only .git and sensitive paths ignored for checkpoints, and preview pacing of 30 s idle, 5 s in a turn, 2 s in a turn with a broken watch. host.ts creates one watch, nudges on command.exited and tool.completed, and calls endTurn on turn.completed.
- Compatibility: nothing changes on the wire or in room-state. Undo snapshots are still plain tree ids, and the index is a disposable cache in the 0700 session directory. Other callers of TurnHistory (the e2e compat capture) use the default capture and are unaffected.
- Rules: snapshotter.ts has 57 non-test lines and is exported through index.ts and used by host.ts. The old per-watcher FSWatcher code is deleted, not kept beside the new code.
- Added: a snapshotter test showing that the git config tripwire rejects with GitConfigChangedError, leaves the cached index alone, and that capture works again once the guard is lifted.
- Verified: build-locked passes. Focused vitest on snapshotter, room-workspace, workspace-actions, workspace index and host tests: all pass (1 perf smoke skipped). oxlint is clean. config-guard.test fails only on packages/cli/src/doctor.ts, which belongs to another task.
- Nits, not changed: endTurn() is not tied to a turn id, so if two turns overlapped, the first to finish would put the preview back on the idle interval. fs.watch events with a null filename are still dropped, as before; the reconcile covers them.
