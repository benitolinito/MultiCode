# webview-derived-flags progress

- [x] 1. chat-snapshot.ts: add canCompact, contextSummary
- [x] 2. chat-model.ts snapshot(): compute canCompact + contextSummary
- [x] 3. chat-model.test.ts: canCompact matrix + contextSummary tests
- [x] 4. webview/chat.ts: remove canCompact/formatTokenCount/contextDescription; rewrite renderContextChip
- [x] 5. chat-webview.dom.test.ts: update named context-text test ('1.5k'), slash-menu /compact, hidden <50%
- [x] 6. (entry const + cross-check vs bundle.mjs and harness) webview-bundle.test.ts: esbuild metafile input boundary guard
- [x] 7. (optional) protocol formatTokens boundary fix + alerts.test.ts
- [x] 8. build-locked + focused vitest + typecheck/lint

needs-followup: (none yet)

DONE: build-locked ok; tsc webview + apps/vscode clean; oxlint clean on changed files; vitest chat-model, chat-webview.dom, webview-bundle, chat-view, protocol alerts = 79 pass; cli ui.test 17 pass.
- formatTokens boundary fix included (999,999 -> "1M", 999.6 -> "1k"); CLI text changes the same way.
- webview-bundle.test.ts has its own WEBVIEW_ENTRY, cross-checked against scripts/bundle.mjs and the harness's export line (the split must update all three).
- sanity: a stdin bundle importing protocol/src/usage.ts lists ../../packages/... in metafile inputs, so the guard catches it.

## Review

Verdict: good. No changes needed.

- Design 1-4 all implemented as specified: ChatSnapshot gains `canCompact` and `contextSummary`, computed once in snapshot() from protocol `canCompactAgent` and `formatTokens` with the clamped percentUsed; `context` stays as it was, so the existing toEqual test holds. The webview's `canCompact`, `contextDescription` and `formatTokenCount` copies are deleted (no old copies remain). renderContextChip uses the early return the spec gives, and roomCommands, the chip title and the usage panel read the snapshot fields.
- Equivalence: the old webview flag `(mode === 'host' || canManageQueue)` equals canManageQueue, which already includes host. `canCompactAgent` reads `capabilities.compaction` without `?.`, but AgentConfig has always carried `capabilities` (since the first Claude commit), so older hosts are safe. The usage-panel Context row now depends on `contextSummary`, which is set exactly when `context` is.
- formatTokens boundary fix checked by hand: 999.6 -> "1k", 9,960 -> "10k", 999,999 -> "1M", 12.5M unchanged, NaN gives the same "NaNM" as before. No test or caller pins "1000k".
- Tests: the chat-model canCompact matrix and contextSummary cases match the spec's Tests list. The harness already covers /compact only where allowed (line 768), viewer commands, and the chip hidden below 50%. Only the named context-text test changed. The webview-bundle guard checks the entry against bundle.mjs and the harness constant.
- Compatibility: WebviewState stays inside the VSIX. vscode.setState persists only the composer model and effort, which is unchanged. There is no wire or saved-state change.
- Verification (reviewer): build-locked fails only in packages/cli host.ts, host.test.ts and room/room-state.test.ts (`LoadedRoom.room`). That comes from another task's concurrent room-state work, not this task, and protocol dist was rebuilt with the new formatTokens. `tsc -p apps/vscode/src/webview`, `tsc -p apps/vscode --noEmit` and `tsc -p packages/protocol --noEmit` are clean. oxlint type-aware with deny-warnings is clean on the changed files. vitest passed 96 tests across chat-model, chat-webview.dom, webview-bundle, chat-view, protocol alerts and cli ui.
