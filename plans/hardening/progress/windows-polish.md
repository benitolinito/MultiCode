# windows-polish progress

Task: leftovers from the Windows CI work (ci-agent-adapters.md, ci-cli.md, ci-gate.md).

- [x] 1 cli versionOf / probes use agent-adapters windows-spawn (one Windows launcher); Claude detection checked
- [x] 2 timeout/stop paths kill the whole tree on Windows (taskkill /T /F), injectable platform tests
- [x] 3 npm .cmd shim: run `node <script>` directly, cmd.exe only as fallback; detect command-line limits and report the true cause
- [x] 4 cause-specific partial-enforcement warnings (room summary, host reasons, doctor); pinned texts updated
- [x] 5 README: Windows cannot verify Codex's read sandbox

## Log
- windows-spawn.ts: npmShimTarget (npm 6/7+, pnpm, explicit node, native-bin shims; node beside shim, else PATH); windowsLaunch starts the target directly, cmd.exe only otherwise; WindowsCommandLineTooLong (32766 direct, 8191 via cmd.exe); killProcessTree (taskkill /T /F, injectable platform/spawn). Exported from the index.
- codex.ts: defaultCodexSpawn uses killProcessTree; connect() catches WindowsCommandLineTooLong on the profiled launch -> cause `command-line-too-long`, retry without flags. `unsupported` now carries why (no profiles / not listed / listed not allowed / probe timeout). Reasons reworded: only an older Codex is told to update.
- policy.ts: CodexSandboxCause moved here (codex.ts re-exports); agentPolicySummary(..., codexCause) gives a cause-specific room warning; README row label mentions Windows.
- claude.ts: claudeCodeExecutable() gives the SDK the .exe or the npm shim's script on Windows (the SDK cannot run claude.cmd).
- cli agent-exec.ts: delegates to windowsLaunch (removed the duplicate findWindowsExecutable lookup and the EINVAL plain-word restriction); own timeout kills the tree. agent.ts resolveExecutable uses resolveWindowsCommand. doctor shows the reason.
- README: regenerated the policy block from the build (dist agentPolicyMarkdown), added the Windows paragraph.

## Verification (macOS)
- `sh plans/hardening/build-locked.sh`: ok.
- `npx vitest run packages/cli packages/agent-adapters packages/protocol apps/vscode/src/chat-model.test.ts apps/vscode/src/webview/format.test.ts`: 77 files, 1727 passed, 50 skipped, 1 expected fail.
- policy-readme.test.ts passes (README block regenerated from dist agentPolicyMarkdown()).
- `oxlint --type-aware --deny-warnings` on every touched file: exit 0.
- Windows-only real round trips (windows-spawn.test: npm-style shim started directly, other batch file through cmd.exe) need the next windows-latest run.

## Open
- apps/vscode agent-sign-in.ts readClaudeAuthStatus still `spawn(executable, ...)`: on Windows an npm `claude.cmd` fails there (ENOENT), and its timeout kills only the direct child. The extension does not bundle agent-adapters; fixing it means bundling windows-spawn or asking the CLI. Not in this task's files.
- The Claude Agent SDK kills only the process it spawned; with npm's cli.js that is node itself, so fine, but a tree kill would need the SDK's spawnClaudeCodeProcess option.
- pnpm shims set NODE_PATH, which the direct launch does not repeat (Codex's and Claude's scripts do not use it).
- Room warnings now name the cause (e.g. "on Windows"), which tells the room the host's OS; no paths or Codex output reach the room.

## Independent review
- Verdict: corrected (three small fixes); the rest holds up. No network/allowlist code is touched by this task; the profile fallbacks (command-line-too-long, rejected) degrade to the same older sandbox as before and the room is warned, so no silent widening.
- Fix: npmShimTarget matched any token before the script, so a shim passing node flags (`"%_prog%" --flag "x.js" %*`, from a `#!/usr/bin/env node --flag` bin) would start `node x.js` with the flags silently dropped. The node token must now be `"%_prog%"`, `node`, `node.exe` or a quoted `.exe`; anything else falls back to cmd.exe. Test added in windows-spawn.test (fails with the old regex).
- Fix: the room warning for `command-line-too-long` said "Windows refused the command line", but MultiCode refuses it before launching. Now "...is longer than Windows allows, so Codex runs without it"; codex.test and policy.test pins updated.
- Fix: README said only the first cause is fixed by updating and that the Windows statement is "the partial row above" (true only in Sandboxed mode); it now names the command-line cause, says updating helps only a too-old Codex, and covers the other modes' partial form.
- Checked: build-locked ok; `npx vitest run packages/cli packages/agent-adapters packages/protocol apps/vscode/src/chat-model.test.ts apps/vscode/src/webview/format.test.ts`: 77 files, 1727 passed, 50 skipped, 1 expected fail; policy-readme.test passes (README table unchanged by the review); `tsc -b` and oxlint --type-aware --deny-warnings on touched files: exit 0.
- Still open (unchanged): the Windows-only round trips need windows-latest CI; cmd.exe's 8191 check is approximate (the shim re-expands `%*`), but a miss still ends in the safe `rejected` fallback; vscode readClaudeAuthStatus spawn; SDK-side tree kill.
