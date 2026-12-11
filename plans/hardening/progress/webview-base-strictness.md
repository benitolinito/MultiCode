# webview-base-strictness progress
- [x] 1. tsconfig.json extends base
- [x] 2. widen WebviewMessage optional fields (webview-protocol.ts), type-only
- [x] 3. fix noUncheckedIndexedAccess errors in webview modules (guards)
- [x] 4. typecheck webview + test config + extension program
- [x] 5. focused tests (harness, chat-view.test.ts, format.test.ts)
needs-followup: none
- steps 1-4 DONE: tsconfig extends base; WebviewMessage widened (bundle cmp identical); guards in command-menu, mentions, composer, format; non-empty tuple Segment, [number,number] selection, regex `!`/guard. All 3 typechecks clean. Next: tests + lint.
- step 5 DONE: dom harness, chat-view, webview-bundle, format tests pass (60); oxlint clean; build-locked ok. Emit diff limited to 5 guards. Task complete.

## Review
- Verdict: good, no changes made by the reviewer.
- tsconfig.json matches the spec's Design (extends base, no strict overrides); `--showConfig` confirms noUncheckedIndexedAccess and exactOptionalPropertyTypes are on. tsconfig.test.json unchanged.
- webview-protocol.ts: every optional WebviewMessage field widened to `?: T | undefined`; type-only (erased), no wire change, v1 saved state unaffected.
- Emit-changing guards (command-menu, mentions, composer, format) are behaviour-neutral: menuKeydown only calls choose when count > 0, and `active` is clamped (command-menu.ts:41) or reset (mentions.ts:60), so the guarded index is always in range. `label.charAt(0)` equals `label[0]` for the non-empty labels. `searchMatch[2]!` is a mandatory group after a successful exec, as the spec allows.
- Re-ran: `tsc -p` webview, webview test config and apps/vscode: all clean. vitest (chat-webview.dom, chat-view, webview-bundle, webview/format): 60/60 pass. oxlint --type-aware --deny-warnings on owned files: rc 0.
- No new source files; not a consolidation task, so the line-count rule does not apply (diff is +30/-27, all in place).
- Gap (non-blocking, outside owned files): the DOM harness drives the command menu with Enter but the mention menu only with mousedown, and no test presses Enter/Tab with an empty list. The spec's Tests section assumes the harness covers this. The guarded paths are trivially safe, but a harness scenario in chat-webview.dom.test.ts would make that coverage real.
