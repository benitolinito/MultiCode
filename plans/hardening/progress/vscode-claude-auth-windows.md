# vscode-claude-auth-windows

Task: the extension stops spawning the Claude executable for its fixed-mode
sign-in checks (`claudeAuthentication` = apiKey / subscription) and gets the
same facts from `multicode agent-login`.

## Status: done

- [x] CLI: `agent-login --agent claude` adds `claudeStatus: { loggedIn?, authMethod? }`
      (typed fields only) or, when `claude auth status` did not parse to an object,
      `claudeStatusError` (Claude's output if it exited non-zero, else "unreadable").
      Existing fields untouched; Codex output unchanged (no new keys).
      `packages/cli/src/agent-login.ts`: `claudeStatusFacts` + `AgentLogin.claudeStatus/claudeStatusError`.
- [x] Extension: `readClaudeAuthStatus` removed. New `readClaudeStatus` = `agentLogin(..., { passThrough: false })`
      + exported pure `claudeAuthStatus(report)`; callers use `claudeHasConsoleLogin` (apiKey)
      and `claudeSubscriptionProblem` (subscription). `spawn` import stays (agentLogin uses it).
- [x] Tests: `packages/cli/src/agent-login.test.ts` (facts + real `agentLoginCommand` JSON for
      claude/codex), `apps/vscode/src/agent-sign-in.test.ts` (new: pure mappings, and both
      callers end to end against a fake CLI node script, including a hung CLI).
- [x] `npx tsc -b apps/vscode packages/cli`: no errors in these files (room-state/resume test
      errors belong to another task in progress). oxlint clean on touched files.
- [x] CHANGELOG line under Unreleased > Agents.

## Behaviour mapping (unchanged for both callers)

- apiKey: no stored key / ANTHROPIC_API_KEY -> agent-login; `loggedIn && authMethod === "api_key"`
  -> `{}` (Console login, no key to pass). Anything else, including any failure -> the existing
  "needs an Anthropic API key" dialog (errors were already swallowed).
- subscription: failure (CLI error, timeout, `claudeStatusError`, or no `claudeStatus` from an
  older `multicode.executable`) -> existing Continue / Open Sign-In Terminal dialog, message
  "MultiCode could not verify the local Claude login: <reason>". Old CLI reason: "the MultiCode
  CLI set in multicode.executable is too old to report it. Update that CLI, or clear the setting
  to use the one built into the extension." Not logged in -> error; api_key -> error.
- Executable: the check now passes `configuredExecutable` (undefined when unset) like the auto
  path, so the CLI picks the same Claude the host will run (MULTICODE_CLAUDE_EXECUTABLE or
  `claude`). The sign-in terminal still defaults to `claude`.

## Environment (item 3)

`MultiCodeCli.environment()` without `passThrough` deletes ANTHROPIC_API_KEY,
ANTHROPIC_AUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN; with `passThrough` it keeps
them. The old direct check used no passThrough. That is also exactly what the
host's Claude gets in these modes: the CLI's `claudeEnvironment("api-key" |
"subscription")` deletes the same three (api-key re-adds only a key the
extension passes, and the apiKey check only runs when there is none). With
passThrough, a VS Code started with ANTHROPIC_API_KEY would make the
subscription check report `api_key` and refuse a host that would in fact run on
the plan. So `agentLogin` gained `{ passThrough?: boolean }` (default true, as
the auto path needs) and the two fixed-mode checks pass `false`. The CLI's
agent-login hands its own environment to `claude auth status` unchanged, so
Claude sees what the old direct spawn saw (plus the same PATH/host-control
additions environment() always made). One difference: cwd is now the
workspace (agentLogin's cwd, same as the auto path and the host) instead of
the extension host's cwd, so project-level Claude settings are seen as the
host will see them.

## Timeouts (item 4)

agentLogin keeps 20s (the CLI stops `claude` after 10s with killProcessTree).
On timeout it now settles once, destroys the stdout/stderr pipes (so a
grandchild cannot hold `close` open), sends SIGTERM, then SIGKILL after 2s if
the CLI still has not exited (unref'd timer), and rejects with "MultiCode did
not answer within 20s". Before, it only sent SIGTERM and waited for `close`,
reporting "MultiCode exited with code unknown". The CLI is `node <bundled cli>`
(not a shim), so child.kill reaches the real process on Windows too.
Constructor takes an optional `agentLoginTimeoutMs` for tests. The hang test
checks the fake CLI's pid is gone (mutation-checked: fails without the kill).

## Sign-in terminals (item 5) - left unchanged

`createTerminal({ shellPath: "claude" | "codex" })`: VS Code's pty host
validates the shell with `findExecutable` (src/vs/base/node/processes.ts). For
a bare name it walks PATH and, on Windows, tries each PATHEXT extension
(default `.COM;.EXE;.BAT;.CMD`) before the extensionless name, so it resolves
npm's `claude.cmd` / `codex.cmd` rather than the POSIX `claude` script beside
it. node-pty then starts it with CreateProcess, which runs `.cmd` files through
cmd.exe itself; the args (`auth login`, `login`) have no characters cmd.exe
would reinterpret. Native installs are `.exe` and work as before. So both work
with npm installs; no change, only a doc comment on openClaudeSignInTerminal.
Known edge (not changed): a `claudeExecutable`/`codexExecutable` set to an
absolute path of npm's extensionless shim (`...\npm\claude`) is taken as is
and fails to start; the CLI's windowsLaunch handles that case, the terminal
cannot without a shell. Users normally set the `.cmd` or `.exe` path.
