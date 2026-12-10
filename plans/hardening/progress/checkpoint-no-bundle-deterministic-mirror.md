# checkpoint-no-bundle-deterministic-mirror
- [x] read specs + DECISIONS + code
- [x] types.ts: WorkspaceCheckpointCommit, MirrorTreeFilter
- [x] checkpoints.ts: commitWorkspaceTree, createWorkspaceCheckpoint w/o bundle; mirrorCommitEnvironment, createMirrorCommit(filterTree), createMirrorBundle + MirrorTooLargeError/MirrorBundleEmptyError, portable wrapper
- [x] index.ts exports
- [x] tests (spec 1-3 no-bundle, 1-7 deterministic, legacy<->new mirror interop) - 26/26 pass
- [x] build-locked ran (unrelated agent-adapters errors from another task); tsc --noEmit clean for workspace, cli, vscode; collaboration.test.ts passes; no lint script exists
DONE.
Notes: direct host rejects dirty trees, so no-bundle test(2) drives createWorkspaceCheckpoint with direct-host args on a dirty tree.
commitWorkspaceTree takes an extra required baseCommit (needed for the returned record).
needs-followup: host.ts publishCheckpoint should catch MirrorTooLargeError at startup/onPrompt (host.ts owned by demand-gated-lazy-bundles).

## Review (independent reviewer)
- Checked the diff of checkpoints.ts/types.ts/index.ts/index.test.ts against workspace-perf.md#host-checkpoint-no-bundle and #deterministic-mirror-commits and DECISIONS.md.
- host-checkpoint-no-bundle: createWorkspaceCheckpoint builds no bundle, has no size check, returns WorkspaceCheckpointCommit, still update-refs refs/multicode/checkpoints/<room>; commitWorkspaceTree split out with --no-gpg-sign. All callers (host.ts, session-commands.ts, direct-host.ts, legacy-fixtures.ts) read only sequence/commit; none read `.bundle`. No wire or saved-state change.
- deterministic-mirror-commits: mirrorCommitEnvironment (memoized, all identity/date vars explicit, `@<ct> +0000`), createMirrorCommit (`-c i18n.commitEncoding=UTF-8 commit-tree --no-gpg-sign`, constant messages, filterTree identity default applied to base and source tree, objects only), createMirrorBundle (^have, list-heads check, MirrorBundleEmptyError, MirrorTooLargeError with unchanged message), wrapper kept. Apply path unchanged; nothing reads the old `MultiCode mirror <n>` message. Deterministic hashes for an unchanged tree under a new sequence still apply cleanly (marker v2 HEAD = constant base).
- Tests: spec no-bundle (1)(3) and deterministic (1)-(7) covered and meaningful (the 3x12 MiB case would have thrown under the old code); legacy<->new interop test applies old/new/new/old/new mirrors with adds and deletes. No-bundle (2) adapted because prepareDirectHostedWorkspace rejects dirty checkouts; accepted.
- Verified: build-locked.sh still fails only in packages/agent-adapters/src/factory.ts (TS2554, another task); workspace dist is current; `tsc --noEmit` clean for packages/workspace and packages/cli; vitest packages/workspace/src/index.test.ts 26/26, apps/vscode/src/collaboration.test.ts + packages/cli/src/ui.test.ts 21/21.
- No code changes needed. Follow-up stays with demand-gated-lazy-bundles (owns host.ts): catch MirrorTooLargeError / mirror failures in publishCheckpoint at startup and in onPrompt.
- Verdict: good.
