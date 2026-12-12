# Gate wave 7 (W07 Version and workspace performance)

- First `npm run build && npm run typecheck`: pass.
- First full suite: 1 failure, packages/workspace/src/config-guard.test.ts "run git only through git.ts" flagged packages/cli/src/doctor.ts (productVersionLine called `execFileAsync("git", ...)`). Fixed: it now uses the hardened `git()` helper from @multicode/workspace.
- Follow-ups handled here:
  - packages/cli/src/room/room-state.ts: `roomStateWriterVersion` is now `productVersion` (was a stale "0.2.0"; writer.version is informational, saved rooms still resume).
  - apps/vscode/CHANGELOG.md (Unreleased): hosting needs a trusted folder plus control-file warning; `--version`/doctor report the real version; faster checkpoints and more reliable change detection.
- Final: build + typecheck + lint pass; full suite 82 files passed, 4 skipped; 1074 tests passed, 1 expected fail, 34 skipped, 1 todo.
- Net non-test source lines: +643/-162.
- Follow-ups left for their owning tasks:
  - Bundle smoke test: check the bundled CLI's `--version` equals apps/vscode/package.json (no bundle smoke test exists yet).
  - packages/agent-adapters/src/testing/synthetic/codex.ts: fixture clientInfo.version "0.1.0" (data only).
  - apps/vscode/src/workspace-root.ts shouldOpenAsSoleWorkspaceRoot: case-sensitive path comparison on Windows (pre-existing).
  - chat-webview.dom.test.ts: add Enter/Tab on an empty mention/command list.
  - AgentPreviewWatcher.endTurn() is not tied to a turn id (refresh cadence only).
  - Optional: snapshotter for the participant mirror cleanliness check; remove unused chokidar dependency.
  - Manual `npm link` check from the single-product-version spec (changes global links).
- git status checked: no build output, .vsix, .env or secrets staged.
- status: committed
