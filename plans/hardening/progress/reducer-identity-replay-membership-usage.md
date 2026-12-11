# reducer-identity-replay-membership-usage progress

Baseline: HEAD 250cb45. Consolidation task (rule c: non-test lines in owned files must drop).

- [x] 1. Read spec, reducer scaffold, session-model, chat-model, output.ts
- [x] 2. Reducer: types (RoomFact family 1), copy.ts, reduce.ts cases (welcome/history/participants/usage/config/context)
- [x] 3. reduce.test.ts family-1 tests
- [x] 4. CLI session-model: SessionState.room, applyUiEvent via reducer, delete duplicated logic; ui.tsx/tui readers
- [x] 5. output.ts uses copy notices
- [x] 6. VS Code chat-model: room view, clock via received, delete replayAuthority
- [x] 7. Tests session-model/chat-model new cases; build-locked + vitest focused
- [x] 8. Line count check (numstat), lint/typecheck

needs-followup:
- packages/protocol/src/usage.ts imports zod, so reduce.ts inlines promptCount; move usageReportSchema out so the reducer can import promptCount.

Design notes (decided in step 1):
- copy notices go in reduce.ts (rule a: copy.ts would be tiny + single importer).
- Reducer tracks activePrompt/activePromptStartedAt/activeTurns minimally (needed to settle replay); facts for prompts/turns stay family 2.
- VS Code drops its own activePrompt/activePromptStartedAt (reads view); CLI keeps activePrompt/queue/turnStartedAt until family 2.
- Extra fact agentConfigChanged{previous,config,newWarnings} (policy warnings shared) besides agentModeChanged.
- session-model.compat.test.ts (not owned) reads state.role/selfId/roomCode/promptLimit/usage -> needs-followup.
- steps 2-3: reduce.ts family 1 + notices (no copy.ts), types facts, 21 reducer tests pass. Next: CLI session-model.
- steps 4-5: session-model uses state.room + applyFact; tui readers updated; output.ts uses notices; reducer keeps prompt start across reconnect. Next: VS Code chat-model (not yet built/tested CLI).
- step 6: chat-model drives from facts (applyFact/handleMessage), clear() merges 3 reset blocks, drops own activePrompt/start/participants/usage/config/context; sameParticipantName exported from reducer. Next: build + tests.
- step 7: chat-model test for replayed command timing added; build-locked ok except compat test (below); focused vitest 10 files / 226 pass; compat test verified passing with renamed paths (temp copy, deleted).
- step 8: oxlint clean on owned files; webview tsc ok; non-test numstat +345 -347 (net -2).
DONE.
needs-followup (cont.):
- packages/cli/src/session-model.compat.test.ts (not owned) breaks tsc -b: rename state.role -> state.room.localRole, state.selfId -> state.room.selfId, state.roomCode -> state.room.roomCode, bob.promptLimit -> bob.room.promptLimit, bob.usage -> bob.room.usage (lines 43-45, 63-64). Verified the suite passes with exactly these edits.

## Review (independent reviewer)

Checked against room-reducer.md#identity-replay-membership-usage and DECISIONS.md.

- Planned items: all present. Reducer cases for welcome, history settlement (with priorActivePromptId), participants, capabilities, synced/syncing, room.usage, agent.config and context.usage. Facts are emitted after `received`. Both clients drive identity, membership, usage, limit, config and context from the view. CLI `hosting` uses hostingView. VS Code sets the clock from `fact.at` for replayed facts. replayAuthority, settleReplay, setAgentConfig, the participant Map and the CLI's roleName/roleSuffix are deleted. output.ts uses the shared notices. All spec tests are present: reduce.test.ts, the session-model truncated replay and reconnect test, and the chat-model replayed-timing test.
- Correctness: I traced the welcome, history and settle fact order for both clients, including old hosts with no history and reconnects with incremental history. Behaviour matches the old code except for the deviations the implementer reported. Two more visible changes are improvements:
  - VS Code's "Connected to room" line now uses the canonical code (ABCDE-FGHJK).
  - A VS Code welcome without agentConfig keeps the previous config instead of clearing it, matching the CLI.
- Fixed: `policyItems`' default warnings param had lost the "only new warnings" filter. The `hosting` path calls it with that default, so a host TUI that got agent.config before `hosting` would print the same warning again. I exported `newPolicyWarnings(previous, config)` from reduce.ts and use it in both the reducer's `setAgentConfig` and the default. The rule is now in one place. I added an assertion to the session-model "shows partial enforcement's warning ... once" test.
- Noted, not changed:
  - Facts are applied after the whole message is reduced, so legacy handlers that read `room.agentConfig.displayName` during a replay see the final config, not the config at that point in the history. Today nothing renames the agent mid-room.
  - The `promptCount` one-liner copy in reduce.ts is named in a comment (follow-up: move usageReportSchema out of usage.ts).
- Rules: (a) no new files. (b) the old copies are gone. (c) non-test numstat on owned files is now +346 / -347 (net -1).
- Verification:
  - build-locked: only `packages/cli/src/session-model.compat.test.ts` errors. That file isn't owned and needs the five path renames listed above. I re-checked that the suite passes with them (13 passed) using a temporary copy, which I then deleted.
  - Focused vitest: reducer, session-model, validation, ui, chat-model, chat-model compat, browser bundle, tui, dom and alerts all pass.
  - oxlint is clean.
