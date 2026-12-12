# chat-snapshot-types progress
- [x] 1. baseline bundle at scratchpad cst-chat.before.js (esbuild, same opts); listFiles before: chat-model.ts, webview-protocol.ts, webview/chat.ts
- [x] 2. create chat-snapshot.ts (types verbatim)
- [x] 3. chat-model.ts imports + re-exports
- [x] 4. webview-protocol.ts imports from chat-snapshot
- [x] 5. verify: listFiles, typecheck, build, bundle cmp, vitest chat-model + harness, lint
- [x] 4b. added type-only guard test in chat-model.test.ts; webview listFiles now chat-snapshot, webview-protocol, webview/chat only
- DONE: build-locked ok, vitest chat-model/dom harness/chat-view 66 pass, webview tsc ok, oxlint ok, dist/webview/chat.js byte-identical to baseline. needs-followup: none

## Review
- Checked the spec against the code: all five types moved unchanged (diffed against HEAD's chat-model.ts lines 4-86). TimelineMetadata stays private in chat-model.ts. chat-model.ts re-exports the types with `export type`. webview-protocol.ts imports from ./chat-snapshot.js. The three removed protocol type imports are really unused, and AgentPlanItem is still imported because chat-model.ts uses it.
- Callers: only chat-view.ts and chat-model.test.ts import from chat-model, and both import only ChatModel. Nothing else imported the types from there.
- Fix: removed a leftover double blank line in chat-snapshot.ts, where TimelineMetadata used to be.
- Ran again: `tsc -p apps/vscode/src/webview --listFiles` lists only chat-snapshot.ts, webview-protocol.ts and webview/chat.ts. build-locked.sh exited 0. dist/webview/chat.js matches the baseline byte for byte under `cmp`. vitest on chat-model, chat-webview.dom and chat-view gave 66 passed. oxlint with --type-aware --deny-warnings is clean.
- Compatibility: the change is type-only, with no wire, saved-state or runtime change. Skipping .vscodeignore is correct according to the plan.
- Verdict: good.
