# vscode-host-prompt-and-yjs-cleanup progress
- [x] 1. host-prompt.ts helper hostPromptFallbackArgs + host-prompt.test.ts
- [x] 2. extension.ts submitPrompt: stdin write replaced with cli.run(hostPromptFallbackArgs) in host mode; join/no-session -> warning; cli errors -> warning
- [x] 3. collaboration.ts: removed setWorkspaceRoot/_captureLocalText; connect(relay, token, name, {role, mirrorWorkspace}); field+diagnostic renamed mirrorWorkspace; flag in equality check
- [x] 4. extension.ts: 3 setWorkspaceRoot calls deleted; connect call sites updated
- [x] 5. collaboration.test.ts: mirrorWorkspace false/true test (hello caps via acceptHello spy, checkpoint request, reconnect on flag change); old call sites unchanged (defaults)
- [x] 6. build-locked.sh OK; vitest collaboration+host-prompt 7/7 pass. No lint script in repo.
DONE. needs-followup: none

## Review
- Both items are implemented as the host-engine.md spec says. fix-host-prompt-fallback: no stdin write remains in submitPrompt. Host mode with a session id runs `multicode prompt --session <id> -- <text>`; join mode and the case with no session id show the warning. remove-yjs-vestiges: setWorkspaceRoot and _captureLocalText are gone with no callers left (grep), connect takes `{role, mirrorWorkspace}`, mirrorWorkspace is in the early-return check, the diagnostic key is renamed, and both extension.ts call sites keep their old behaviour (host: no mirror; restore and join: mirror).
- Compatibility: checked that the CLI parses the argv. `node packages/cli/dist/index.js prompt --session x -- "-x\n/end"` gets past option parsing and fails only on the missing session token. The `prompt` subcommand with `--session` exists in current and older CLIs. Nothing changes on the wire or in saved state. DECISIONS.md has nothing specific to these items.
- Fixed: the new collaboration test had an ordering race in its negative check. It sent the prompt before the bridge had received `workspace.checkpoint.available`, so a wrongly-sent checkpoint request could arrive after the prompt, and the test would still pass. The test now waits until the bridge has seen the announcement (any request goes out synchronously on receipt) before it sends the prompt, so a stray request would arrive first on the ordered socket and fail the assertion.
- build-locked.sh passes. `npx vitest run apps/vscode/src/collaboration.test.ts apps/vscode/src/host-prompt.test.ts` passes 7/7.
- Still open: the manual dev-host check (stop the relay, type a two-line prompt, confirm it is queued once) has not been run.
