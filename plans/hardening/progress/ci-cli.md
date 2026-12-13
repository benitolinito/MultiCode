# CI follow-up: CLI area (main @ 5ec42ce)

Logs: plans/hardening/ci/ci-linux.log, plans/hardening/ci/ci-windows.log.
Not committed. Verified on macOS only. Linux and Windows still need a CI run.

## Linux

1. agent.test.ts "sends the agent's stderr to the host's agent log": the test got `write EPIPE` where it expected "Codex exited with code 1 ... failed to load config.toml".
   - Classification: product bug. When Codex exits at once, the initialize write can fail with EPIPE before the exit event arrives. The stdin error handler rejected every pending request with the bare EPIPE, so the host never saw why Codex stopped. The early-exit retry without the profile was also skipped.
   - Fix (packages/agent-adapters/src/codex.ts, launch()): a stdin error now waits up to `stdinErrorGraceMs` (1 s) for the exit. If Codex exits, handleExit reports it (CodexEarlyExit retry, then "Codex exited with code N" plus Codex's output). If it does not exit, the old "Codex input closed" error and fail() still happen.
   - Test: codex.test.ts "reports Codex's exit and output, not the EPIPE, when Codex exits as start writes to it". It sends the EPIPE first, then stderr, then the exit, which is the Linux order. It fails against the old code and passes with the fix.
2. Five unhandled `write EPIPE` errors from compat-fixtures.ts:144 (room-state.compat.test.ts, e2e saved-room-resume).
   - Classification: test-helper bug. `runGit` called `stdin.end(input)` even when input was "", which writes an empty chunk. Git had often exited already, and the stdin stream had no error listener.
   - Fix: added a stdin error listener that ignores EPIPE (the exit code is the result), and the helper now ends stdin without writing when there is no input.
   - Test: room-state.compat.test.ts "runs git through a helper that tolerates git exiting before it reads its input (self-check)". It pipes 1 MiB into `git --version`. Against the old helper it reproduces the unhandled EPIPE on macOS.
3. mirror-publisher.test.ts, 3 tests: "unknown revision refs/multicode/mirrors/K7MNP4XQ2R".
   - Classification: test assumption, not a product bug. The product names the ref with sanitizeRoomId, which lowercases it: `refs/multicode/mirrors/k7mnp4xq2r`. The test hard-coded the room ID in upper case. Git resolves loose refs through the filesystem, so the wrong case still resolved on case-insensitive macOS and Windows but not on Linux ext4. The ref name in descriptors is consistent end to end.
   - Fix: the test now spells the ref in lower case and asserts that `announced[0].ref` equals it exactly, so a case mismatch now fails on macOS too.

## Windows

4. agent-login.test.ts, 8 tests: "Could not run C:\...\claude (ENOENT)".
   - Classification: test assumption, which exposed a real product gap. The fake CLI was an extensionless `#!/usr/bin/env node` script, and Windows cannot run that. The product gap is that npm installs `claude` and `codex` on Windows as `.cmd` shims, and the CLI's probes (`execFile`) could not run those: a bare name only finds .exe/.com files, and Node refuses .cmd/.bat files without a shell.
   - Product fix: new packages/cli/src/agent-exec.ts. `findWindowsExecutable` does a PATH/PATHEXT lookup, ignores relative PATH entries (the workspace), and only accepts .com/.exe/.bat/.cmd. `agentCommand` runs a .cmd/.bat shim as `cmd.exe /d /s /c ""<shim>" args"`, like Node's own shell:true. Arguments must be plain words, and a path containing `%` or `"` is refused with code EINVAL. `execAgentFile` uses it, and is now called by agent-login `run()`, claude-auth `readClaudeAuthStatus` and agent `versionOf`. On Windows, `resolveExecutable` now uses the same lookup, so it no longer returns npm's extensionless sh shim. agent-login also maps EINVAL to "Could not run".
   - Test fix: on Windows, fakeCli writes `<name>.js` plus a `<name>.cmd` shim (`@"node.exe" "<name>.js" %*`), the way npm installs agents, and returns the extensionless path.
   - New agent-exec.test.ts exercises the Windows rules on any OS through an injected platform and file check.
5. agent.test.ts "records the conversation under the adapter's provider": the thread ID was undefined.
   - Classification: test assumption. `os.homedir()` reads USERPROFILE on Windows, and the test only set HOME.
   - Fix: the test stubs both HOME and USERPROFILE (vi.stubEnv; unstubAllEnvs in afterEach).
6. pull-request.test.ts, 2 tests: "spawn git ENOENT".
   - Classification: test assumption, not a product bug. The product keeps process.env plus hardenedGitEnv and never strips PATH. The test replaced PATH with `dirname(git --exec-path)`, `/usr/bin` and `/bin`. On Windows that is `...\mingw64\libexec` plus POSIX paths, and git.exe is in none of them.
   - Fix: `pathWithGitOnly()` uses the directory the real git runs from (resolveExecutable), plus `/usr/bin` and `/bin` only on POSIX.
7. room-state.test.ts: mode was 438 (0o666) where 384 (0o600) was expected.
   - Classification: test assumption. Windows has no POSIX modes, and Node reports writable files as 0o666.
   - Fix: the test expects 0o666 on win32 and 0o600 elsewhere. room-state.ts writeAtomically now documents that on Windows the file inherits the ACL of the user's profile directory (the user, SYSTEM and administrators), which holds the default ~/.multicode. No product change.

## Verification (macOS)

- `sh plans/hardening/build-locked.sh` passed. `npx tsc -b` passed.
- `npx vitest run packages/cli packages/agent-adapters/src/codex.test.ts`: 45 files and 775 tests passed. `packages/e2e/src/saved-room-resume.test.ts` passed.
- `oxlint --type-aware --deny-warnings` on every touched file: clean.

## Open / cross-area

- A concurrent agent added packages/agent-adapters/src/windows-spawn.ts (windowsLaunch, with full caret escaping) for Codex's own spawn. It is not exported from the package index. If it gets exported, `agentCommand` in packages/cli/src/agent-exec.ts could delegate to it, which would remove the duplicated lookup.
- The Claude adapter passes `executablePath` ("claude" by default) to the Agent SDK. Whether the SDK can start an npm `claude.cmd` on Windows was not checked here (agent-adapters area).
- The adapterFor and claudeSteering tests in agent.test.ts stay skipped on Windows. Their fakes are POSIX shell scripts. They were not failing, so I left them unchanged.

## Independent review

Checked each change against plans/hardening/ci/ci-linux.log and ci-windows.log. The area has 4 Linux failures, 5 unhandled EPIPE errors and 12 Windows failures (agent-login x8, agent x1, pull-request x2, room-state x1). All are addressed, and no test was skipped to get there.

- Classifications hold:
  - EPIPE vs exit is a product bug: `fail()` rejected the pending initialize with the bare stdin error before `handleExit` ran.
  - The mirror ref case is a test bug: `sanitizeRoomId` lowercases the ID, and the fixtures' refs use `{{SESSION_ID}}`, which is lowercase too.
  - The `.cmd` shims are a real product gap. Nothing called the probes successfully on Windows before (ENOENT).
  - The USERPROFILE, PATH-for-git and 0o666 failures are test assumptions. The product does not strip PATH.
- Windows semantics I checked:
  - The `cmd.exe /d /s /c ""<shim>" args"` line plus `windowsVerbatimArguments` matches what Node's own `shell: true` builds.
  - The CVE-2024-27980 EINVAL is thrown synchronously, and `execAgentFile` catches it.
  - libuv adds SYSTEMROOT and the other required variables to a minimal env such as `{ PATH }`.
  - PATHEXT `.JS` is filtered out. The runner's 8.3 temp path (`RUNNER~1`) is safe inside quotes.
  - On timeout, Node's execFile destroys stdout and stderr, so a hung shim cannot hang the probe. Only the orphaned grandchild keeps running.
- Changed `compat-fixtures.ts` runGit: it now ignores every stdin error instead of only EPIPE. On Windows, libuv reports ERROR_BROKEN_PIPE as EOF. That can arrive before "close", and the old code would then reject a git that exited 0. This would have made the new 1 MiB self-check flaky on Windows. The exit code is still the result.
- Re-verified on macOS:
  - The locked build passed.
  - The focused tests passed: agent-exec, agent-login, agent, pull-request, room-state, room-state.compat, mirror-publisher, codex (254 tests), and e2e saved-room-resume.
  - oxlint is clean.
- Residual risk:
  - On Windows, a probe that times out kills cmd.exe but not the node process the shim started. Codex's own spawn uses `taskkill /T`; the short probes do not.
  - The pre-existing Windows skips of the resolveExecutable, startAgentVersionWarning and adapterFor tests remain, because their fakes are /bin/sh scripts. agent-exec.test covers the new Windows lookup on every OS.
