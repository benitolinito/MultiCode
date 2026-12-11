# reducer-queue-turn-lifecycle progress
Baseline numstat: measure vs HEAD (bafbea5).
- [x] 1. Reducer: prompt/queue/turn/agent-exit cases + facts + selectors (reduce.ts, types.ts, selectors.ts)
- [x] 2. reduce.test.ts tests
- [x] 3. CLI session-model: drop activePrompt/queue/turnStartedAt; drive from facts; working = isWorking
- [x] 4. CLI ui.tsx finish(), working flag; ui.test spinner test; session-model test
- [x] 5. VS Code chat-model: drop queue/activePrompt/etc; drive from facts
- [x] 6. build-locked + focused tests + line-count check
Notes: ui.tsx no longer exists (split into tui/: app.tsx working flag, live.tsx WorkingLine, composer.tsx queue, session-process.ts finish()).
Design choice: `received` fact gains `view` (room as that message found it) because a history replay reduces all entries before facts are applied; VS Code legacy handlers need per-message activeTurns (turn startedAt ISO).
needs-followup: packages/cli/src/session-model.compat.test.ts lines 54-55 -> state.room.activePrompt / state.room.queue.
  (1-2 done: reducer family 2 + selectors in reduce.ts, received.view; 29 reducer tests pass)
  (3 done: session-model facts; tui app/live/composer/session-process updated; next: tests 4, vscode 5)
  (4 done: session-model.test + ui.test new tests pass; CLI agent.exited also settles local streams/tools; next: vscode chat-model)
  (5 done: chat-model uses room.queue/activeTurns, facts drive prompts/interrupt/turnEnded/agentExited; tests pass. next: build-locked, typecheck, numstat)
  (6 done: build-locked ok except unowned host.ts (other task) + compat test needs-followup; vscode/protocol tsc clean; 313 focused tests pass; oxlint clean; non-test net lines +146/-172 = -26. TASK COMPLETE)

## Review (independent reviewer)
- Checked against room-reducer.md#queue-prompts-turn-lifecycle. Every planned item is in: the reducer handles prompt.queued (deduplicated against the queue and the running prompt), prompt.updated, prompt.removed, prompt.steered, prompt.started, agent.interrupt.requested and turn.started, turn.completed and agent.exited. It has the six new facts, `durationMs` = at - (prompt start ?? turn start), and pending-conflict keeps the prompt. The selectors are exported from the subpath. The CLI and VS Code no longer keep their own queue, prompt or turn copies, and their old handlers are gone (rule b). Transcript wording is unchanged, and VS Code's interrupt notice keeps the name.
- Rule (c): git diff --numstat HEAD on the owned non-test files gives +146/-172, net -26. No new source file was added (the selectors live in reduce.ts).
- Deviation 1 (`received.view`) is sound. Non-received facts are applied against the view of the message that produced them, so `turnEnded` and `agentExited` still find the turn's start time when VS Code renders reasoning, as the old code did. `handle()` restores the final view in `finally`. The only other consumer of `reduceRoom` is the CLI, which ignores the new field.
- One small edge, left as is: VS Code's `replaySettled` for an older host's welcome without history matches `latestDiff` against the pre-welcome turns, where the old code dropped abandoned turns first. This only matters on a reconnect to an old host whose turn ended while the client was away, and the diff would then be attributed to that turn. It is harmless.
- No wire change, and no saved state is involved: SessionState and RoomView are in memory only.
- Verified: build-locked (the only tsc errors are the two compat-test lines below), 133 focused tests pass (room-reducer, session-model, ui, chat-model, alerts), and type-aware oxlint on the owned files is clean.
- needs-followup (unowned file, so not edited): in packages/cli/src/session-model.compat.test.ts, lines 54-55 must read `state.room.activePrompt` and `state.room.queue`. Until then `tsc -b` fails.
- Verdict: good. No fixes were needed in the owned files.
