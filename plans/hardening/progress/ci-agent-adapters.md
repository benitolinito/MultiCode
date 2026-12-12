# CI failures: agent-adapters area

Area: packages/agent-adapters/src/** (codex.ts, claude.ts, policy.ts, testing/**, tests).
Logs: plans/hardening/ci/ci-windows.log (12 adapter failures in 4 files); ci-linux.log has no failure in an
adapter test file. The Linux cli agent.test EPIPE failure has its product side in codex.ts (stdin EPIPE beat the exit);
another agent edited that concurrently (stdinErrorGraceMs + new codex.test case) and those edits were left as they were.

## Failures and fixes
| Test | Class | Fix |
|---|---|---|
| claude.test "types each tool's request" (`src\a.ts`) | product bug | new tools.ts `roomPath()`: workspace-relative wire paths always use `/`; claude.ts uses it |
| codex.test "patch ... kinds parsed", "image view ... path" | product bug | codex.ts `shownPath` -> `roomPath` (step summaries and file-change approval `files[].path/movePath`) |
| codex.test "continues a previous thread" (spawn ENOENT) | product bug + test assumption | new windows-spawn.ts: PATH+PATHEXT lookup (never cwd), .cmd/.bat via `cmd.exe /d /s /c` with MSVCRT quoting + double caret escaping, windowsHide, taskkill /T tree kill. Test fake now an npm-style `codex.cmd` shim on Windows |
| codex.test profile x4 (self-test expectations) + checkSandbox 20 s timeout | test assumption + honesty fix | Windows default no longer claims `full` without a check: cause `unverified`, enforcement partial, profile kept on the thread. Tests inject `policy.platform: "linux"` to run the self-test logic on every OS; new tests for win32 |
| codex.test "declines a permissions request" (root entry) | product bug | `special: root` mapped to the root of every relevant drive (cwd, workspace, home, data dir, credentials), not process.cwd()'s drive |
| policy.test "escapes awkward paths" | test assumption | Windows forbids `"` in names and `\` is the separator; platform-specific dir name, expected TOML built from the real path |
| testing.test scrubber `{{tmp}}\workspace` | tooling bug (scrubber) | realForms also uses realpathSync.native, which expands 8.3 names (RUNNER~1) |

## Verification
- macOS: npx vitest run packages/agent-adapters (all pass), plus cli agent/host/session-model tests; build-locked ok; oxlint --type-aware clean.
- Windows logic tested on any OS: tools.test.ts (path.win32), windows-spawn.test.ts (resolver with injected fs, cmd+MSVCRT parse simulation). A win32-only real round trip through a .cmd shim runs in Windows CI.

## Independent review
Checked the diff against ci-windows.log. All 12 adapter failures are covered: claude 1, testing 1, policy 1, codex 9. The Linux log has no adapter failure. I agree with each classification, and no test was skipped or weakened to hide a product bug. The Windows profile tests inject `platform: "linux"` so the self-test logic still runs everywhere. The real Windows default (`unverified`, partial, profile kept) has its own tests for start and checkSandbox. The 20 s checkSandbox timeout was the old test waiting for two self-test `command/exec` calls that Windows never sends.

Points checked:
- roomPath: only relative results are rewritten. POSIX output is unchanged (a backslash in a POSIX name is kept). path.win32.relative ignores case, and a different drive or an outside path stays absolute.
- The special `root` entry now maps to every relevant drive root. The existing decline test covers the D:\ cwd vs C:\ temp layout on CI.
- scrub: on Windows only realpathSync.native expands 8.3 names. fs.promises.realpath, which the test's workspace() uses, is native, which is why `{{tmp}}\workspace` appeared.
- windows-spawn: matches cross-spawn's approach (MSVCRT quoting, the same caret set, `/d /s /c "<line>"`, verbatim args). Double escaping is right for any batch file that passes `%*` on, including npm's global shims in %APPDATA%\npm, because cmd parses the expanded `%*` line again. Never resolving in cwd (the workspace) is the right call.
- The EPIPE grace (another agent's edit) is harmless when the adapter stops: the exit sets `exited` well inside the 1 s grace.
- macOS: `npx vitest run packages/agent-adapters` passes (413 tests); cli agent/host/session-model/doctor tests pass; oxlint --type-aware --deny-warnings exits 0 on every touched file.

Known limit, measured: with the policy for a short home path, the `.cmd` line is about 4.4k characters (cmd.exe's limit is 8191). About 10 nested protected directories (a submodule `.git`, `pkg/.vscode`) push it past 8191: 20 directories give about 10.5k. Codex then exits before initialize, MultiCode retries without the profile, and reports cause `rejected` (partial). That is safe and honest about enforcement, but the reason text ("update Codex") is wrong there. A later fix could run npm's shim target (`node <codex.js>`) directly, without cmd.exe: CreateProcess allows 32767 characters, and the raw arguments for 50 directories are about 15.6k. Not done here; it needs parsing the shim, and the fallback is already safe.
