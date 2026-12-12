# webview-strict-types progress

- [x] 0. Baseline: esbuild 0.25.12 iife es2022 via scratch bundle.sh; HEAD chat.js sha256 31d10edd...a1917 (49 SNC errs, 122 with both)
- [x] 1. strictNullChecks commit A (types only): override removed, annotations (parts/rows/fragment/controls/group/desiredChildren/groups/messages, Segment, QuestionGroup, RoomCommand, mention.files, scrollAnimationFrame, codePointAt!, MessageEvent<HostToWebview>). Bundle cmp IDENTICAL to base (31d10edd). Left 2 errors for B: modeTitles (484) + roomCommands filter(Boolean) (predicate emits JS, so moved to B)
- [x] 2. commit B: modeTitles guard + roomCommands `.filter((item): item is RoomCommand => Boolean(item))`; tsc clean; bundle 931df3eb (diff = exactly those 2 lines); harness+bundle tests 35/35 pass; node probe confirms equivalence
- [x] 3. noImplicitAny: override removed; params/Sets/Maps/Records/StepPresentation/MentionMenu/CommandMenu annotated; few `!`/`as` (activityId, item.changes!, item.approval! in closures, hidden as boolean). tsc clean; bundle cmp IDENTICAL to step-B bundle (931df3eb)
- [x] 4. Verify: build-locked.sh OK (dist chat.js = 931df3eb), webview tsc clean, vitest chat-webview.dom/webview-bundle/chat-view 39/39, oxlint webview clean

DONE. Bundle proof: base 31d10edd == after SNC-A; after B 931df3eb (2-line diff: modeTitles guard, filter predicate) == after noImplicitAny. Cmd: esbuild src/webview/chat.ts --bundle --format=iife --target=es2022 (esbuild 0.25.12), shasum/cmp.

## needs-followup
- (optional) harness assertion for agentMode title with/without permissionMode (harness file not owned); equivalence verified by node probe

## Review
- Both items are implemented. tsconfig no longer overrides strictNullChecks or noImplicitAny, and `tsc -p apps/vscode/src/webview` is clean.
- Bundle check done independently: esbuild 0.25.12 of HEAD chat.ts against the working tree, both iife es2022. The output differs in exactly two lines: the modeTitles guard and `.filter((item) => Boolean(item))`. Both are equivalent. An empty or unset mode falls back to 'Approval mode' as before, and the filter keeps the same items. Everything else is byte-identical. Working-tree bundle = dist = 931df3eb.
- Accepted deviation: the roomCommands predicate went into commit B, because esbuild emits it as an arrow, not `Boolean`.
- The non-null assertions are safe. `item.changes!`: both callers check `changes?.files?.length`. `item.approval!`: inside closures under the `if (item.approval)` guard. `dataset.activityId!`: the selector requires `[data-activity-id]`.
- Fixed in review, whitespace only (bundle hash unchanged): a stray line break in the modeTitles literal and four blank lines the change added (after effortLabel, in the answers handler, at the start of renderWorking and of commandKeydown).
- After the fixes: build-locked.sh OK; vitest chat-webview.dom, webview-bundle and chat-view 39/39; oxlint --type-aware --deny-warnings clean.
- No new files. Not a consolidation task. No wire or saved-state impact.
- Follow-up stands: add a harness assertion for the agentMode title (harness file not owned).
