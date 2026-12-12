# adapter-provider-and-modes progress
- [x] 1 protocol: provider/setPermissionMode on AgentAdapter, parseAgentPermissionMode, isAgentPermissionMode + tests
- [x] 2 claude.ts provider, claudePermissionMode alias, remove currentPermissionMode, tests
- [x] 3 codex.ts provider
- [x] 4 factory.ts top-level permissionMode
- [x] 5 agent.ts: provider-based, no instanceof, agentMode, resolveAgentMode + agent.test.ts
- [x] 6 index.ts --agent-mode flags, mode subcommand + index.test.ts
- [x] 7 session-model /mode desc
- [x] 8 room-state permissionMode + schema + fixture; host.ts snapshot/resume + tests
- [x] 9 build-locked + focused tests
- done 1 (protocol helpers+tests), 2 (claude provider/alias, tests), 3 (codex provider + test assert)
- done 4 factory (+claude.test assertions)
- done 5 agent.ts (resolveAgentMode, createAgentAdapter for claude w/ steering via factory Pick) + agent.test
- done 6 index.ts flags + index.test (needs host.ts early resolveAgentMode in createRoom/hostRoom)
- done 8a room-state.ts savedAgentModeFields/savedAgentMode + schema permissionMode
- done 7 session-model desc; 8b host.ts snapshot/resume/early validation
- done 8c fixture compat-fixtures/room-state/v1/fba406df59b2-maximal (hand-built from maximal + permissionMode); room-state tests. NEXT: build + focused tests
## needs-followup
- packages/agent-adapters/src/testing/contract.ts:148 (not owned): the instrument() wrapper literal typed AgentAdapter needs `provider: inner.provider,` (and optionally `...(inner.setPermissionMode ? { setPermissionMode: (mode) => inner.setPermissionMode!(mode) } : {})`). tsc -b reports TS2741 there until then (TS still emits).
- packages/e2e/src/compat/capture-room-state.ts:396 (not owned): maximal scenario should write `...savedAgentModeFields("claude", claudeConfig.permissionMode)` so a recapture keeps agent.permissionMode; fixture fba406df59b2-maximal was hand-built from a52f9216e89a-maximal plus permissionMode.
- compat-fixtures/README.md (not owned): maximal row could mention agent.permissionMode.
- done 9: build (only contract.ts TS2741, see needs-followup), 9 focused test files pass (276 tests), contract/session-model.compat/agent-session pass, oxlint clean on changed files

## Review
Reviewer checked the diff against codex-parity-status.md#adapter-provider-and-modes-interface and DECISIONS.md.
- All of Design, Compatibility and Tests are implemented. The protocol gets `provider`, an optional `setPermissionMode`, and the parse and is helpers. The instanceof checks are gone. resolveAgentMode handles the alias, the conflict and the Codex transitional error. `--agent-mode` is on all three hosting commands. The `mode` subcommand is provider-neutral. Saved state stays at version 1: `mode` is written only for Claude and `permissionMode` always. Resume prefers `permissionMode` and falls back to the legacy `mode`. An unknown saved mode gives a warning and the room still resumes. The schema drops an unknown `permissionMode` with a warning. Fixture fba406df59b2-maximal adds the new field, and all v1 fixtures still pass room-state.compat and saved-room-resume.
- Callers: nothing outside owned files used currentPermissionMode, the instanceof checks, or the concrete-class imports in agent.ts. VS Code still passes --claude-mode for Claude, which is unchanged.
- Reviewer fixes:
  - Deleted `claudePermissionModes` from claude.ts and from the agent-adapters index export. It duplicated protocol's `agentPermissionModes`, and nothing used it once the shared parser replaced it (rule b).
  - index.ts `agentModeArgument` now returns `AgentPermissionMode`, so the `mode` action no longer parses its already-parsed argument a second time.
- Verified: build-locked shows only the known contract.ts TS2741. Focused tests pass: protocol index, claude, codex, cli agent, index, room-state, room-state.compat, session-model, session-model.compat, host, saved-room-resume and contract. oxlint is clean.
- Still needs a follow-up outside the owned files, as listed above: contract.ts:148 needs `provider: inner.provider` (and a `setPermissionMode` passthrough). Until that lands, `tsc -b` exits non-zero, so `npm run build` stops before build:webview. capture-room-state.ts should use savedAgentModeFields.
