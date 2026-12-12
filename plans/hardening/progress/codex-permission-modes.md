# codex-permission-modes progress (W23)

- [x] 1 explore. BLOCKER: AgentPermissionMode lives in protocol/agent-config.ts (unowned); claude.ts Record<mode> + room-state-schema enum + policy.ts codex summary also unowned. Approach: write owned code against post-followup types; unowned edits go in progress/codex-permission-modes.followup.patch (gate applies, like W13). Verify in scratch copy /private/tmp/claude-501/s/726200471832/scratchpad/tree (rsync owned files in + apply patch, build there).
- [x] 2 protocol index.ts: agentModesOf(config), parse msg keeps old substring; agent-config.ts change is in followup patch
- [x] 3 codex.ts: codexTurnPolicy, refusedThreadPolicy, diff-based turn policy, lazy collaborationMode/list probe, routeApproval (plan decline+notice, auto-edit async accept via policy.evaluate), setPermissionMode + mid-turn notice, config permissionMode(s)
- [x] 4 claude.ts unowned -> followup patch (Exclude sandboxed); factory.ts validates via claudePermissionMode
- [x] 5 factory forwards codex mode; agent.ts defaultAgentMode, legacyModeNotice, announceMode, changeAgentMode checks agentModesOf
- [x] 6 resume.ts launchOptions sets announceMode for legacy codex; hosted-room publishes notice (host.ts needed no change)
- [x] 7 vscode: codexMode setting, codexModeArguments (room-process.ts), selectAgentMode + selectClaudeMode alias; new test agent-mode-command.test.ts
- [x] 8 webview format.ts modeOptions/modeTitle; TUI already shows raw mode; session-model /mode args from agentModesOf
- [x] 9 README modes + Codex limits + regenerated policy table
- [x] 10 tests written. Binary harness (codex 0.157, ran in copy, 6 pass) found: untrusted asks even for ls; an approved command runs OUTSIDE the sandbox (.git write) -> plan now declines all commands; statements say approved commands run as host user; MCP tools not offered to model (recorded)
- [x] 11 verified in scratch copy (not the shared tree, which cannot typecheck until the follow-up patch is applied): npm run build exit 0, typecheck clean, oxlint --type-aware clean on changed files, focused vitest across protocol/adapters/cli/vscode pass (only index.test doctor-first-line fails, because the copy has no .git), binary harness 6/6 with codex 0.157

## needs-followup

Apply plans/hardening/progress/codex-permission-modes.followup.patch (`git apply`, checked clean). The shared tree does not typecheck until it is applied. Files:
- packages/protocol/src/agent-config.ts: AgentPermissionMode/agentPermissionModes add "sandboxed"; AgentConfig.permissionModes?
- packages/agent-adapters/src/claude.ts (+claude.test.ts): ClaudePermissionMode excludes sandboxed; claudePermissionMode rejects it; factory test expectations
- packages/agent-adapters/src/policy.ts (+policy.test.ts): Codex ask/auto-edit/plan summaries; README policy rows for the Codex modes
- packages/cli/src/room/room-state-schema.ts: mode enum adds "sandboxed"; room-state.test.ts unknown-mode example becomes "careful"
- packages/cli/src/index.ts (+index.test.ts): --agent-mode / mode help mentions sandboxed; tests for Codex sandboxed and Claude rejection
Optional: chat-view-styles for data-mode="sandboxed"; DOM test for the mode picker. No release note (CHANGELOG edits are forbidden).

## Review (independent reviewer, W23)

Checked against codex-parity-status.md#codex-permission-modes and #codex-default-mode and DECISIONS.md (sandboxed is a Codex-only fourth mode and the Codex default).

Verification ran in a private APFS clone of the shared tree with the follow-up patch applied (/private/tmp/claude-501/s/726200471832/scratchpad/rvcpm, since removed). The shared tree can't build until the gate applies the patch:
- `npm run build`: exit 0.
- `npm run typecheck`: clean.
- `oxlint --type-aware --deny-warnings` on codex.ts and codex.test.ts: clean.
- Focused vitest, 13 files and 406 tests, all pass, index.test included (the clone has .git): codex, claude, policy, protocol index, agent, hosted-room, resume, room-state, session-model, cli index, room-process, agent-mode-command, webview format.
- Also passing: room-reducer, ui, chat-model, webview/*, contract, vscode cli and workspace-trust.
- `MULTICODE_BINARY_TESTS=1` codex.binary.test.ts against real codex 0.157.0 (the version floor): 6/6 pass.
- `git apply --check` on the follow-up patch: clean.

Findings:
- Fixed: plan declined only the three known approval kinds. serverRequestRouteFor sends any newer `*/requestApproval` method to the room, so in plan mode a future approval kind would have reached the room and could have been approved. routeApproval now declines every approval in plan, and codex.test.ts covers an unknown kind.
- Accepted deviation: plan under the profile keeps the profile (workspace-write plus kernel read denies) and does not switch to the readOnly sandbox. This is safe because under `untrusted` every write and non-known-safe command asks, and plan declines them all.
- Accepted deviation: plan declines command approvals even on a readOnly turn. The binary harness shows that an approved command runs outside Codex's sandbox. Limitation: on codex 0.157 even `ls` asks, so a Codex plan turn can't run shell reads at all. The README already says that plan declines any command Codex asks for.
- Note: defaultAgentMode (cli/agent.ts) and defaultCodexPermissionMode (codex.ts) are two constants. agent.test.ts keeps them equal to each other and to the package.json default. agent.ts can't import the adapter's constant because agent-adapters/src/index.ts isn't owned.
- Compat checked:
  - No wire enum validates permissionMode (relay, room-client, protocol reducer), and AgentConfig.permissionModes is additive.
  - Legacy Codex saved state has neither mode field, so it resumes in sandboxed (the old policy) with one notice.
  - An older CLI resuming new state drops or warns on an unknown mode and starts with its old Codex policy.
  - VS Code passes --agent-mode only when the mode isn't the default, so an older custom executable still starts.
  - The selectClaudeMode alias is kept, with a comment saying why.
- Size and duplication rules: no new non-test source file. The old roomThreadPolicy/profileThreadPolicy and the composer's mode tables were removed, not duplicated. This isn't a consolidation task.

Still required: the gate must apply progress/codex-permission-modes.followup.patch (agent-config, claude, policy, room-state-schema, cli index and their tests). Without it the shared tree doesn't typecheck.

## Retry re-verification (2026-12-11)
- [x] follow-up patch still applies clean to shared tree. Fresh APFS clone + patch: npm run build 0, typecheck 0, oxlint clean, 13 focused vitest files 406/406 pass, codex 0.157 binary harness 6/6. Clone removed. No code changes needed.

## Review 2 (independent reviewer, W23 retry)

Re-read the spec (codex-parity-status.md#codex-permission-modes, #codex-default-mode), DECISIONS.md (sandboxed is a Codex-only fourth mode and the Codex default) and the full diff plus the follow-up patch. Every planned item is in place: sandboxed default; ask, auto-edit and plan as per-turn untrusted policies with adapter enforcement; fail-closed start; lazy collaborationMode/list probe; setPermissionMode with the mid-turn notice; factory forwarding; defaultAgentMode with the sync test; agentModesOf for pickers and /mode; Claude rejects sandboxed (patch); legacy Codex resume plus a one-time notice; multicode.codexMode, codexModeArguments (non-default only) and selectAgentMode with the selectClaudeMode alias; README modes and limits.

Finding fixed (codex.ts, codex.test.ts, README.md):
- A switch to plan left approvals already waiting in the room open. Someone could still approve one, and then Codex would run the command or apply the patch under plan. setPermissionMode("plan") now declines every pending approval: it replies decline to Codex, sends approval.resolved decline with the plan reason, and posts the plan notice once per turn. declineForPlan now takes (requestId, PendingApproval) so both paths share it. New test: "declines what the room was already asked when the host switches to plan". The README Plan bullet mentions this.

Verification ran in a private APFS clone with the follow-up patch applied (since removed):
- npm run build: exit 0
- npm run typecheck: exit 0
- oxlint --type-aware --deny-warnings on codex.ts and codex.test.ts: clean
- 13 focused vitest files: 407/407 pass. The files: codex, claude, policy, protocol index, agent, hosted-room, resume, room-state, session-model, cli index, room-process, agent-mode-command, webview format.
- git apply --check on the follow-up patch still passes.

Size and duplication: there is no new non-test source file. The old roomThreadPolicy/profileThreadPolicy and the composer mode tables were removed and not duplicated. This is not a consolidation task.

Still required: the gate must apply progress/codex-permission-modes.followup.patch, or the shared tree does not typecheck.
