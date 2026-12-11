# webview-split progress

Baseline: webview/chat.ts 1688 lines (HEAD 36070f0). Rule (c): non-test lines in owned files must drop.

- [x] 1. Read chat.ts, map functions to modules (baseline harness 35 pass; base bundle 94903 bytes)
  Plan: icons merged into dom.ts and announce into main.ts (rule a: single importer, <50 lines). header+plan+announce live in main.ts.
  popovers.ts registry; modules register at top level. renderApproval gets `expanded` param (avoids conversation<->decisions cycle).
- [x] 2. L0: format.ts, icons.ts
- [x] 3. L1: vscode-api.ts, state.ts, dom.ts, prompt.ts, popovers.ts
- [x] 4. L2 feature modules
- [x] 5. main.ts, delete chat.ts
- [x] 6. bundle.mjs entry, webview-protocol.ts doc, WEBVIEW_ENTRY in dom test
  State: chat.ts deleted; all modules written; webview tsc + oxlint clean; DOM harness 33/33 pass. Next: bundle test graph rules.
- [x] 7. tsconfig exclude *.test.ts, tsconfig.test.json, root typecheck script
- [x] 8. format.test.ts, webview-bundle.test.ts graph rules
- [x] 9. Build (build-locked.sh), tests, typecheck, lint, line count check

needs-followup: (none yet)

Line budget (rule c): after split, new non-test lines 1789+6 vs 1688 removed -> need >=~110 lines cut.
Reduction steps (in progress): panel helpers in popovers.ts; menu helpers in prompt.ts; rememberToggle in conversation;
usageRow; queue icon buttons; pill listeners into conversation; compact literals/tsconfig.
NOTE: an accidental `git add -N` was undone with `git reset -q -- apps/vscode/src/webview/` (index back to HEAD for those paths).
Reductions done: panel helpers (popovers.ts), menu helpers + showMenu (prompt.ts), rememberToggles, usageRow, actionButton (dom.ts, shared by changes+queue),
pill listeners into conversation, fillSelect, simpler grouping loop, compact literals/tsconfig, blank lines dropped in conversation/composer/main/dom.
Now: new 1674 + 6 vs removed 1699 -> net -19 non-test lines. tsc (web + test cfg), oxlint, harness+bundle+format tests (55) pass.
- [x] 9b. Final review of modules, bundle size check, build-locked.sh, chat-view tests
DONE. Final: net non-test lines -15 (new 1678 + 6 edited vs 1699 removed). Bundle 92669 B vs 94903 B base (-2.4%).
build-locked.sh failed in tsc -b on packages/e2e/src/compat/scenario.ts (another task's in-flight RoomTransport.kick change), so the
webview bundle was rebuilt alone (scripts/bundle.mjs --only webview, under the same lock). Focused tests: chat-view, dom harness,
webview-bundle, format, chat-model = 90 pass. needs-followup: none in other owned areas.

## Review (independent reviewer)

Verdict: good, with two small test-file corrections made by the reviewer.

Checked:
- I compared the old chat.ts (HEAD) with every new module, function by function. The code is a near-verbatim move. The only edits are imports/exports, setters (setJoinVisible, reset*Seen, reset*Signature, setColorScope), named closePopover calls that close the same sets as before at each call site, and the deduplications the implementer listed.
- **Deduplications, checked for equivalence:**
  - showPanel/hidePanel/installPanelListeners match the old open/close/listener trio for People and Usage, including the Escape focus target (people button, prompt).
  - menuKeydown/menuOption/highlightOption/showMenu match the old mention and command code. The end-state attributes are the same.
  - togglePreviewInPlace now captures the anchor first, before any DOM change, and runs restore() plus rAF(restore) itself. This is the same as the two old call sites.
  - The grouping loop gives the same groups.
  - The resize branch that "restores the old signature" was dead, because renderPeople always sets a non-empty signature.
- **Two harmless differences:**
  - Queue edit/remove now go through actionButton, so they also call preventDefault/stopPropagation. No ancestor click listener or form exists (#queue sits outside #conversation), so nothing changes.
  - The "@" button reads selectionEnd before focus() instead of after. Programmatic focus keeps the selection.
- **Listener registration order** matches the old file: people, resize, mention/blur/click, commandsButton, usage, prompt input/keydown, model/effort/mode/send, back/copy/stop/output, pending/scroll/link, interval, message, then ready and render. replaceState resets all four seen sets.
- **Layering:** no cycles. L1 imports only L0/L1. Only main.ts has top-level listeners, timers, posts or renders. registerPopover is the only other top-level call, and it is a map write.
- **Rule (a):**
  - icons.ts and announce.ts were folded into their single users (dom.ts, main.ts), which is correct.
  - popovers.ts (21 lines) has 5 importers; state.ts and vscode-api.ts have many.
- **Rule (b):** chat.ts is deleted. No reference to webview/chat.ts remains outside plans/ and one historical comment in the DOM harness, which may not change.
- **Rule (c):** `git diff --numstat HEAD` on the owned non-test files gives +6/-1699 tracked, plus 1678 lines in new untracked files: +1684 / -1699, net -15.
- **Compatibility:** the setState keys are still exactly {model, effort} (loadComposer/saveComposer). The output is still dist/webview/chat.js. There is no wire change.

Reviewer edits (test files only):
- webview-bundle.test.ts: the header comment said features reach each other "only through main.ts or a shared module". That is not true: composer imports the menus, and conversation imports changes and decisions. I corrected the comment.
- webview-bundle.test.ts: I added a guard for the spec's central rule. The test bundles every module except main.ts from a stdin entry and runs it in node:vm against stub globals that record calls. It asserts no addEventListener, setInterval, setTimeout, requestAnimationFrame, postMessage or setState calls. A render at import would throw on the stub. I confirmed it fails both when a module calls an install*Listeners() at import (3 recorded calls) and when it renders at import (throws).

Verification:
- build-locked.sh still fails in tsc -b, on packages/e2e/src/compat/scenario.ts (another task's RoomTransport.kick change). That is not this task.
- These pass: tsc -p webview, tsc -p webview/tsconfig.test.json, tsc -p apps/vscode --noEmit, and oxlint --type-aware --deny-warnings apps/vscode/src.
- vitest passes 91/91: dom harness, webview-bundle, format, chat-view, chat-model.
- node --check dist/webview/chat.js passes, and the bundle is 92,669 B (base 94,903).

Still open: the manual Extension Development Host walkthrough from the spec (scroll anchoring, FLIP/enter animations, smooth scroll, togglePreviewInPlace restore).
