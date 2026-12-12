# policy-core progress

- [x] 1 protocol/src/policy.ts (pure core) + index.ts export + ./policy subpath (package.json)
- [x] 2 protocol/src/policy.test.ts
- [x] 3 workspace/src/control-files.ts + index export + test
- [x] 4 agent-adapters/src/policy.ts + test + index export
- [x] 5 claude.ts: use AgentPolicy for containment (thin assertToolPathsWithinWorkspace)
- [x] 6 factory.ts policy option; cli/agent.ts wiring; vscode cli.ts env var
- [x] 7 build-locked + focused vitest + lint

needs-followup:
- apps/vscode/src/extension.ts: construct `new MultiCodeCli(context.extensionPath, this.output, [context.globalStorageUri.fsPath])` so MULTICODE_HOST_CONTROL_PATHS is set (cli.ts side done).
- packages/agent-adapters/src/codex.ts (+factory.ts): accept `policy?: AgentPolicyOptions` and call AgentPolicy.create in start(); factory currently forwards policy to Claude only. Natural home: codex-permission-profile (wave 4).
  - done: policy.ts (isSensitiveWorkspacePath moved, index re-exports *), ./policy subpath, policy.test.ts + file-policy subpath case pass
  - done: control-files.ts + test (4 pass), exported from workspace index
  - done: agent-adapters/policy.ts written (AgentPolicy, evaluate, evaluateCommand, summary), index exports, claude.ts thin wrapper + adapter.policy, factory policy option (claude only). NEXT: policy.test.ts, cli wiring, vscode
  - done: adapter policy.test.ts (26 pass), claude.test.ts policy case (27 pass). NEXT: cli agent.ts wiring + test, vscode cli.ts
  - done: cli agentPolicyOptions + adapterFor passes policy (agent.test 3 pass); vscode cli.ts ctor hostControlPaths -> MULTICODE_HOST_CONTROL_PATHS; dropped nearestExistingRealpath dup (resolveRealTarget replaces it)
  - NEXT: build-locked, rerun focused tests, lint
  - done: build-locked ok, oxlint ok on owned files, focused tests 161 pass. COMPLETE.

## Review

Independent review against agent-policy.md#policy-core and DECISIONS.md.

- Design A (protocol pure core, `./policy` subpath, `isSensitiveWorkspacePath` unchanged and still on the root), B (control-files: includes, includeIf, hooksPath, linked-worktree git dirs) and C (AgentPolicy create/evaluate order, identity checks, evaluateCommand, summary, thin `assertToolPathsWithinWorkspace`) are implemented as the spec describes. Spec test tables are covered, including the pull-request regression guard. No wire or saved-state change; existing `isSensitiveWorkspacePath` callers (room-common, pull-request, workspace-actions, room-workspace) are untouched and their tests pass.
- Wiring (D): the CLI computes policy options from the repo root (the direct-hosted workspace is `repository.root`, so `extraProtected` paths line up). Two parts are blocked by file ownership and are recorded as follow-ups above: Codex does not take `policy` yet (codex.ts; codex-permission-profile, wave 4, owns codex.ts and factory.ts), and extension.ts does not yet pass `globalStorageUri.fsPath` to `MultiCodeCli`.
- Replacing `nearestExistingRealpath` with `resolveRealTarget` (returns the real ancestor plus the missing tail) is fine: same dangling-link and hop behaviour, the old function was private, and the old `assertToolPathsWithinWorkspace` tests still pass.

Fixes made in review:
1. `AgentPolicy` containment and control-files' `within` treated any relative path starting with `..` as outside, so a workspace file named `..notes` was refused as "outside-workspace". The check now treats only `..` or `../...` (and absolute) as escaping. Test added.
2. The `evaluateCommand` refusal message read "command names a path is in MultiCode's data directory…". Reworded to "command names a path in …"; the table test now checks it.

Verified: build-locked passes; oxlint clean on all owned files; focused vitest (protocol policy/file-policy/index, workspace control-files/index, adapter policy/claude, cli agent, pull-request, workspace-actions) all pass.

Notes, not fixed (outside spec): `CLAUDE_CONFIG_DIR`/`CODEX_HOME` overrides are not added to credential paths; lexical `normalizePolicyPath` does not fold win32 `.. ` into `..` (only lexical callers are affected; file-tool checks use real paths).
