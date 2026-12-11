# reducer-streams-and-tools progress

Baseline (HEAD): reduce.ts 331, types.ts 141, index.ts 35, session-model.ts 384, chat-model.ts 513, tui/app.tsx+live.tsx unchanged so far. Measure with git diff --numstat HEAD excl tests.
Decisions: no workspace-text.ts (rule a: one importer) -> unwrapShellCommand in reduce.ts; toolFinished uses `toolKind` (kind clashes with fact kind); ui.tsx is now tui/app.tsx+live.tsx.

- [x] 1. Read reducer (types/reduce), session-model, ui.tsx, chat-model
- [x] 2. Reducer: streams/tools state + facts + turn-end/agent-exit order
- [x] 3. (unwrapShellCommand in reduce.ts, exported from subpath) shellCommand -> protocol/workspace-text.ts
- [x] 4. reduce.test.ts tests
- [x] 5. CLI session-model: drop streaming/thinking/tools, fact-driven
- [x] 6. (tui/app.tsx + live.tsx) CLI ui.tsx live region from room.streams/tools
- [x] 7. chat-model fact-driven, clock deleted, new interrupted test added VS Code chat-model fact-driven, delete clock; new interrupted test
- [x] 8. build-locked + focused vitest; line-count check

## needs-followup

Done. Focused tests: reduce.test, session-model.test, ui.test, tui/*, chat-model*.test, protocol-browser-bundle, chat-webview.dom, chat-view, output.test all green. Build (locked) + oxlint clean. Net non-test lines: -38 (+214/-252).
Notes: toolOutput also carries toolKind; CLI ordering test updated to documented fact order (message, expired decision, turn).

## Review

Every spec item is implemented. The reducer handles streams and tools, emits all the facts, and settles a turn end in the documented order (streams, tools, decisionsExpired, turnEnded). The eight reduce.test cases are present. CLI streaming, thinking and tools are gone, and so are the CLI's applyAgentEvent and shellCommand and VS Code's clock, now() and nowIso(). The "exit unknown" label is kept. Two deviations are accepted: there is no workspace-text.ts (rule a) and the field is named `toolKind`.

Fixes made in review:
- `tui/session-process.ts` exit path still set the removed `tools: []` and `streaming: []` fields, and TS did not flag them. So on room-process exit, `room.streams`, `room.tools` and `outputs` were never cleared. They are now cleared under `room` and `outputs: {}`.
- CLI `toolOutput` stored output for item ids that were not running (late output after a settle, or replay without the start), and those entries were never removed. Output is now kept only for running tools, matching the old CLI. A test assertion was added.
- In VS Code, `toolOutput` that arrived after a turn end had settled the item set it back to "running", which undid the purpose of this item. The finished status is now kept. A test assertion was added.

Checks:
- build-locked passed and oxlint is clean.
- The focused tests passed: reduce, session-model (including compat and validation), ui, tui/* and chat-model*, 297 passed and 4 skipped.
- Owned non-test lines: +218 / -253, net -35 (rule c met).
