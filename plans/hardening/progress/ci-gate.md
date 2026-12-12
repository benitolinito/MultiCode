# CI gate: fixes for the main @ 5ec42ce CI failures

Inputs: plans/hardening/ci/ci-linux.log, ci-windows.log (not committed). Four area reviews, all
approved or corrected by their reviewers: relay-worker, agent-adapters, cli, workspace-session-core.

## Gate run (macOS, caffeinate -i)

- `sh plans/hardening/build-locked.sh`: ok.
- `npm run typecheck`: ok.
- `npm run lint` (tsc -b + oxlint --type-aware --deny-warnings packages apps): ok.
- `npx vitest run --reporter=dot`: 129 files, 2310 passed, 1 failed, 58 skipped, 1 expected fail, 1 todo (153 s).
  - The failure was `packages/room-client/src/index.test.ts > RoomClient > passes on the host's presence from relay notices`
    (`waitFor` timed out waiting for the first message). No change touches room-client. Run alone 3 times, it passed
    23/23 each time, so this was a load flake under the full parallel run. Left as is.

## Commits (one per area, not pushed)

The codex.ts / codex.test.ts changes come from two areas. The hunks were split: the stdin EPIPE grace
(`stdinErrorGraceMs`, the stdin error handler, and its "reports Codex's exit and output, not the EPIPE" test)
go in the cli commit, because they fix the Linux agent.test.ts failure the cli area owned. Everything else in
those files goes in the agent-adapters commit.

## Open, carried from the area reviews

- Workflow: `--exclude "apps/relay-worker/**"` in test-windows/test-macos has no effect with the vitest
  projects config, so the comment saying those jobs skip the wrangler suite is wrong (owner: workflow).
- Codex via a .cmd shim fails past cmd.exe's 8191-character command line (about 10+ nested protected
  directories); it falls back safely, but the reason text says "update Codex".
- The Windows partial-enforcement warning still says "update Codex to restore the read sandbox" (text pinned
  in cli and vscode tests).
- cli `versionOf` execFile('codex') and README Windows wording; probes through a .cmd shim that time out leave
  the shim's node process running.
- Pre-existing Windows skips in agent.test.ts (POSIX sh fakes) remain.
- Not verifiable here, needs the next windows-latest run: taskkill /T, wrangler.js launch, 8.3 expansion,
  Git for Windows hooks under core.hooksPath, `git worktree list` path spelling, named-pipe takeover.
