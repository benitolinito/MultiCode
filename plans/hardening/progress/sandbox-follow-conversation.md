# sandbox-follow-conversation

## Plan
A) Record the Claude sandbox with the per-workspace conversation record; `--resume` in a new room applies it.
- agent-session.ts: optional `claudeSandbox: { allowedDomains }` in the record (Claude only); readLastAgentConversation returns it, damaged -> on with no domains.
- agent.ts: adapterFor decides the sandbox where it reads the record; WeakMap of each adapter's sandbox in effect; rememberAgentSession records it; hosted-room snapshot reads it.
- Shared notice helper (keptClaudeSandbox) used by resume.ts's launchOptions and adapterFor.
B) VS Code: reword the CLI's "Could not run X (CODE). Install it or pass --agent-executable." to name multicode.claudeExecutable / codexExecutable. agentLoginCommand test seam for the data directory.

## Progress
- [x] agent-session.ts record field + readLastAgentConversation; agent-session.test.ts
- [x] agent.ts: keptClaudeSandbox (shared with resume.ts launchOptions), adapterFor applies the recorded sandbox, adapterSandboxes WeakMap, rememberAgentSession records it, launchedClaudeSandbox for hosted-room snapshot
- [x] agent.test.ts: --resume in a new room keep/replace/drop/damaged/plain/paused
- [x] README + apps/vscode/CHANGELOG sentences
- [x] B: agentLoginFailure in apps/vscode/src/agent-sign-in.ts + tests; agent-login.test.ts temp HOME
- [x] build (build-locked.sh), tsc -b packages/cli apps/vscode clean, oxlint clean on changed files
- [x] Mutation check: removing the recorded-sandbox step in adapterFor fails 4 of the new agent.test.ts tests

## Tests run
npx vitest run packages/cli/src/agent-session.test.ts packages/cli/src/agent.test.ts packages/cli/src/agent-login.test.ts
  packages/cli/src/room/resume.test.ts packages/cli/src/room/room-state.test.ts packages/cli/src/room/room-state.compat.test.ts
  packages/cli/src/host-options.test.ts packages/cli/src/room/room-saver.test.ts apps/vscode/src/agent-sign-in.test.ts  -> 220 passed
npx vitest run packages/cli/src/room/hosted-room.test.ts packages/cli/src/index.test.ts -> 32 passed
(A first combined run of all 11 files at once took 17 minutes under load and had 3 timing failures in
hosted-room.test.ts's relay-reconnect test (waitFor at line 406); run again on their own, both files pass.)

## Notes
- The sandbox in effect is kept per adapter (WeakMap in agent.ts). rememberAgentSession records it, and the
  hosted room's saved state reads it through launchedClaudeSandbox, so a room started by --resume from the
  record and then paused saves the sandbox too. Stand-in adapters in tests fall back to the launch options.
- A saved paused room with no threadId (its agent never started) plus --resume reads the record as before; the
  record's sandbox then applies only when the command line has no sandbox flag (launchOptions already set
  claudeSandbox when the saved room had one).
- 0.4.18 reads only sessionId; when it records a conversation it drops the field, and its --resume would
  continue a sandboxed conversation without the sandbox (cannot be changed in old builds).
- B: the extension rewords the CLI's "Install it or pass --agent-executable." in agent-login failures (all
  dialogs that go through agentLogin). The host process's own output channel text is unchanged.
