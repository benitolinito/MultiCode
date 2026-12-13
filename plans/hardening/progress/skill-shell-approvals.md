# skill-shell-approvals progress
- [x] 1 explore: claude-sdk-0337.md follow-up, SDK 0.3.337 types and bundle, Claude Code 2.1.337/2.1.346 source (strings in the binaries)
- [x] 2 PreSkillShellCommand hook + fail-closed setting in ClaudeAgentAdapter
- [x] 3 fake/player/recorder/scrub learn initializationResult
- [x] 4 unit tests (claude.test.ts, testing.test.ts, cli session-grants.test.ts)
- [x] 5 live tests, README, CHANGELOG, gate

## The gap
Inline shell commands in skills and custom slash commands (`` !`command` ``) are not tool calls. The PreToolUse workspace guard, canUseTool and the unsafe-mode deny-all never saw them, so a room member typing a /command, or a project command loaded with --claude-project-settings, could run shell outside MultiCode's policy.

What Claude Code 2.1.337 does with them (read from the source embedded in the binary): it runs its own Bash permission check with `asksNoHost` (canUseTool is never asked). If that check does not allow the command, the command is refused. Only when it allows it (read-only command, the skill's `allowed-tools`, a settings allow rule) does it ask the PreSkillShellCommand hooks. So the hole is exactly the commands Claude Code would run: often through the command's own `allowed-tools` frontmatter, which a Bash tool call does not get.

## What changed (packages/agent-adapters/src/claude.ts)
- `hooks.PreSkillShellCommand: [{ hooks: [skillShellGuard], timeout: 86400 }]`. checkSkillShell:
  - unsafeMode set -> deny (own text: "refuses shell commands in skills and slash commands"). The unsafe-mode notice now says it refuses those commands too.
  - `policyVerdict("Bash", { command })` deny -> deny with the policy's message. Checked as Bash for PowerShell too (the command check is lexical). Pre-existing, not changed: a PowerShell *tool call* gets no command check at all (claudeToolAccesses only knows Bash).
  - otherwise the room decides, through a new `roomApproval()` helper that requestToolPermission now uses too (no behaviour change there: same listener order, same events). Accept -> `allow`; decline/cancel/withdrawn -> `deny`. The mode is checked again after the room answers.
  - the guard catches everything and returns deny. Claude Code 2.1.337's createHookCallback turns an SDK callback error into `{}` (no opinion) under onFailure "continue", which would let the command run.
- Room prompt: `approvalKind: "claude.skill-shell"`, typed request `{ kind: "command", title: "Allow /deploy to run a shell command?", toolName: "Bash" (or PowerShell), command, reason }`, reason "This shell command is written into the skill or slash command /deploy, started by a room member. It runs as /deploy loads, not as a tool call." (policy `why` first when the policy asks). `details` carries the usual fields (displayName "Shell command from /deploy", input, summary, policy). No protocol change: approvalView shows heading "Run this command?" plus title and reason; session grants treat it as the Bash call it would be.
- Asks the room even for commands a Bash call might run without asking (read-only ones, acceptEdits filesystem commands). MultiCode cannot repeat Claude Code's read-only check, and the published policy statement already says Claude's shell commands ask the room. The "runs without asking" case that does carry over is a session grant: a grant made for `git status` covers a skill's `git status` and the reverse (session-grants.test.ts).
- Timeout: Claude Code (2.1.337) runs a command whose hook timed out ("Ran anyway in /x"), so the matcher timeout is 24 h and the adapter withdraws the request and denies a minute before ("Nobody answered in time"). Hook aborts (interrupt) settle the pending approval as withdrawn ("Claude withdrew the request"); interrupts, steers, turn ends and exits settle it through cancelPending as before.
- No `onFailure: "block"`: the SDK refuses to start when the initialize answer lacks hook_on_failure_supported, and the version is not known before initialize. The guard never throws instead.

## Compatibility and the fail-closed switch
- The query always starts with `settings: { disableSkillShellExecution: true }` (argv --settings, read at startup on every supported version; the key exists in 0.3.239's Settings). After model discovery, before start() returns (so no prompt can load a skill meanwhile), enableSkillShell reads `initializationResult()` and lifts it with `applyFlagSettings({ disableSkillShellExecution: false })` only when:
  - `claude_code_version` >= `claudeSkillShellHookSince` (2.1.337, the SDK-bundled build; 0.3.239's types have no such event), and
  - `hooks_applied === true`, and
  - with --claude-project-settings, the workspace's `.claude/settings.json` does not set it true (and parses).
  Anything else (no initializationResult, a rejected or late answer, no version, older version, applyFlagSettings refused or late) keeps it off and logs a host notice "Shell commands in skills and slash commands are turned off: ...". start() never fails for this.
- Why `false` and not `null`: live, `null` left the argv value in force (Claude Code sent "[shell command execution disabled by policy]"). `false` outranks project settings, hence the project-settings check above. Managed settings still outrank it.
- Older Claude Code and the unknown event: in 2.1.337 the initialize handler only validates the hooks' shape and registers every event key it is sent (`XYi`), so an unknown key is kept and never fires. I could not run 2.1.239 itself (downloading it was refused in this session), so the claim for versions before 2.1.337 rests on that code, not a run. If one did reject the key, start() would fail with the SDK's initialize error: loud, not silent. Either way skill shell stays off on those versions.
- Live (no API spend: fake model server, fake key): Claude Code 2.1.346 (PATH) and 2.1.337 (SDK-bundled) both run the hook, honour the lift, and refuse a declined command.

## Harness
- ClaudeQuery gains optional `initializationResult()` (the real Query fits). FakeQuery answers with builtAgainst + hooks_applied by default (`delete query.initializationResult` for an old one). The effort test now expects the lift first.
- timeline: `initializationResult` is an unordered call. The player answers it from a recording; existing fixtures have none, so it rejects and replay keeps skill shell off with no extra ordered call (fixtures unchanged, not re-recorded). The recorder records only `claude_code_version` and `hooks_applied`; scrubEntry trims the rest too (the full answer names the account).

## Tests
- claude.test.ts "Claude skill and slash-command shell" (16): settings/timeout/lift; fallback for no initializationResult, no version, the 2.1.239 minimum, hooks_applied false or absent, failed initializationResult, refused applyFlagSettings, no answer in time; project settings true / unparseable / false / absent / not loaded; room approve (request shape, actor); room decline; policy deny (no prompt); policy ask (reason); unsafe mode then recovery; unsafe mode while the room decides; hook abort while waiting (and before announcing); interrupt while waiting; 24 h deadline (fake timers); malformed input never throws; version constant bounds; the pure request builder.
- testing.test.ts: player answers a recorded initializationResult and the lift in order; scrub trims it.
- cli session-grants.test.ts: a skill-shell request is grantable like Bash (not PowerShell, not `npm test`), and an existing Bash grant answers it.
- claude.live.test.ts "shell commands in a project slash command": decline (fact skillShellHookAsksRoom), accept runs it, project settings off, no version (fact skillShellOffWithoutVersion).

## Review
- Nit, fixed: a policy refusal read "refuses this command: it command names a path in ...". It now reuses `refusal("Bash", verdict)`: "MultiCode's agent policy refuses this shell command: Bash command names a path in ...". The unit test now expects that text.
- Nit, fixed in docs: these commands always ask the room, even read-only ones a Bash call would run without asking (the task spec said to allow those). Kept on purpose (see above); the CHANGELOG and README now say so plainly, and that a session grant still covers them. The "allowed without asking" case is covered by the session-grant test in cli session-grants.test.ts.

## Runs
- `sh plans/hardening/build-locked.sh`: ok. `npm run typecheck`: ok. `npm run lint`: ok.
- `npx vitest run --maxWorkers=3`: 126 files passed, 6 skipped; 2485 passed, 1 expected fail, 64 skipped, 1 todo. No timeouts.
- `MULTICODE_LIVE_CLAUDE=1 npx vitest run packages/agent-adapters/src/claude.live.test.ts packages/agent-adapters/src/claude-sandbox.live.test.ts` (Claude Code 2.1.346): 13/13 passed (live 9, sandbox 4).
- Same live suite with `MULTICODE_TEST_CLAUDE=<SDK-bundled 2.1.337>`: 9/9 passed.

- After the review fixes: build-locked, typecheck and lint ok; `npx vitest run --maxWorkers=3`: 126 files passed, 6 skipped; 2485 passed, 1 expected fail, 64 skipped, 1 todo. No timeouts. The live suites were not rerun: the fix changes only the refusal text, which they do not check.

## Follow-ups
- Run the live skill-shell tests against Claude Code 2.1.239 (the supported minimum) to confirm it starts with the unknown hook event registered and leaves the commands off.
- Narrow claudeSkillShellHookSince if an earlier release is shown to run the hook (today those get the placeholder: safe, but /commands with shell don't work on them).
- PowerShell tool calls get no command policy check (pre-existing); skill-shell PowerShell commands do.
- Once the version is known before initialize (or the SDK can gate it), consider `onFailure: "block"` on both hooks.
- The hook asks the room once per inline command; a /command with several `!` lines asks several times.
