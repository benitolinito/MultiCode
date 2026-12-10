# adapter-seams-origin-stderr progress
- [x] 1 redact.ts (redactSecrets, stripAnsi) + redact.test.ts
- [x] 2 codex.ts: CodexAppServerAdapterOptions {executable, environment, resumeThreadId, spawnProcess, clientVersion, onDiagnostic}; CodexProcess/CodexSpawn/defaultCodexSpawn; stderr+non-JSON stdout -> redacted 50-line tail + onDiagnostic (never room); start() failure appends last 10 lines; abnormal mid-session exit -> generic agent.error + notice; stderrTail(); cachedCodexModels(env)
- [x] 3 testing/fake-codex.ts (scriptedCodex, startScripted); codex.test.ts has no private access; new seam tests
- [x] 4 claude.ts: ClaudeQuery/ClaudeQueryFactory (SDK Options), compile-time SDK fit check, origin {kind:'human'} w/ trust comment, SDK stderr -> onDiagnostic, ". stderr:" tail stripped from room error, redactSecrets, effort validated (claudeEffort)
- [x] 5 testing/fake-claude.ts (FakeQuery, fakeQueryFactory); claude.test.ts has no casts
- [x] 6 factory.ts (top-level onDiagnostic, codex Pick), index.ts exports; new src/diagnostics.ts (AgentDiagnostic, sinks)
- [x] 7 cli agent-log.ts (+test), agent.ts adapterFor(options, {roomId}), host.ts passes room id, doctor prints log path; agent.test.ts integration
- [x] 8 build-locked OK; focused vitest: adapters + cli agent/agent-log/agent-login all pass
DONE. needs-followup: none.

## Review
- Checked all five items against the specs and DECISIONS.md: Codex options object with process-adapter seam (`CodexProcess`/`defaultCodexSpawn`), hand-declared `ClaudeQuery` with SDK `Options` and a compile-time fit check, human origin stamped on prompts/steers/`/compact` with the trust comment, Codex stderr and non-JSON stdout kept off the room (redacted 50-line tail, last 10 lines in start errors, 200 ms drain, generic room message on abnormal exit), Claude `. stderr: ` tail stripped (verified against the pinned SDK's `formatStderrTail`), CLI agent log (0700/0600, 2 MB rotation, serialized, notice dedup), room id wired from createRoom and hostRoom, doctor prints the path. No private-field access or `as unknown as` left in codex/claude tests. No protocol, wire or saved-state change; callers of the Codex constructor are only factory.ts and the tests.
- Fixed: `redactSecrets` had added a `\b` before `sk-ant-`, so a key following a word character (for example URL-encoded `%3Dsk-ant-…`) was no longer redacted in room-bound Claude errors, a regression from the old `redact()`. Dropped the boundary for the Anthropic pattern (kept it for the generic `sk-` pattern to avoid matching words like `risk-…`) and added a test.
- Fixed: Claude's stderr line splitter never flushed a final line without a trailing newline; consume()'s finally now logs it.
- Accepted: Claude effort is now validated against the SDK's EffortLevel set (an unknown level throws instead of reaching the SDK); saved rooms carry efforts that came from the SDK's own model list, so resume is unaffected.
- Rebuilt with build-locked.sh (OK); focused vitest: agent-adapters/src + cli agent, agent-log, agent-login: 76 passed.
