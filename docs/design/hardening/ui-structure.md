# Hardening spec: ui-structure

Validated (design + adversarial challenge). Status per item is the decision field.

## webview-dom-harness: Add a DOM test harness that drives the real ChatModel -> MultiCodeChatView -> webview bundle path (lands before any webview change)

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/src/chat-webview.dom.test.ts, apps/vscode/src/test-fixtures/room-messages.ts, apps/vscode/.vscodeignore, package.json, package-lock.json

**Rationale.** The premise holds. chat.ts is 1,681 lines with no tests, and the split fails in ways tsc cannot see. The original design had five defects, verified against the code. (1) Its 'fresh page per test' did not work. vi.resetModules() does nothing to a bundle evaluated with new Function. chat.ts registers listeners on window (message, resize) and document (two mousedown, two keydown) and starts a setInterval, so each test would stack another full webview's handlers onto the shared window. That produces duplicate posts and cross-test bleed, which is exactly the failure class the harness exists to catch. (2) Delivery was synchronous both ways. The bundle ends with `post('ready'); render();`, so a synchronous round-trip would render state inside post('ready'), before the initial render. Real VS Code never does that, so the harness could mask ordering bugs or invent them. (3) It used structuredClone. VS Code requires JSON-serializable messages, and the JSON round-trip that drops undefined keys is the behaviour exactOptionalPropertyTypes work relies on. (4) It ignored missing DOM APIs. chat.ts calls Element.animate (toggleDetailsInPlace, togglePreviewInPlace, the FLIP move in renderConversation) and scrollIntoView, which DOM emulators lack or no-op, and layout values are all zero. (5) It overclaimed. Scroll anchoring, FLIP and enter animations cannot be verified without layout, so they stay a manual Extension Development Host check. Two scope fixes: extracting builders from chat-model.test.ts would collide with room-reducer, which is about to rework that file, so the harness gets its own fixtures. And a fixtures module under src/ is emitted to dist/test-fixtures/, which the current .vscodeignore denylist would ship. Alternative considered: Vitest browser mode with Playwright Chromium, which gives real layout. Rejected as the primary net because of the CI browser install and flake risk; it can be revisited if scroll regressions appear.

**Design.** 1. Add `happy-dom` (>=20, which avoids the 2025 VM-escape advisories) to the ROOT package.json devDependencies, because the root vitest is what resolves the environment. Commit package-lock.json, since CI runs `git diff --exit-code -- package-lock.json`.
2. New apps/vscode/src/chat-webview.dom.test.ts with `// @vitest-environment happy-dom`. It sits outside src/webview, so it is typechecked by the extension tsconfig (lib defaults include DOM) and never pulls webview sources into the extension program. Export one constant `WEBVIEW_ENTRY = 'src/webview/chat.ts'`; the split changes only this line.
3. beforeAll: `esbuild.build({ entryPoints: [WEBVIEW_ENTRY], absWorkingDir: apps/vscode, bundle: true, format: 'iife', target: 'es2022', write: false })`. Import esbuild from the apps/vscode tree so it resolves to apps/vscode/node_modules/esbuild 0.25.12, the same version build:webview uses (the root copy is 0.28.2). Keep the bundle text.
4. mount(store?) helper, run per test:
   a. vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout','setInterval','clearInterval','requestAnimationFrame','cancelAnimationFrame','Date'] }) and vi.setSystemTime(fixed).
   b. Before evaluating, wrap window.addEventListener and document.addEventListener to record (target, type, listener, options). afterEach removes every recorded listener, runs vi.clearAllTimers() and vi.useRealTimers(), and resets document.documentElement. This is the per-test isolation; one test asserts that the recorded counts after mount are exactly window {message: 1, resize: 1} and document {mousedown: 2, keydown: 2}, so a listener installed twice or dropped by the split fails loudly.
   c. Install stubs only where happy-dom lacks the API: Element.prototype.animate returns a fake Animation whose finish fires on the next timer tick, and scrollIntoView is a no-op.
   d. Construct `new MultiCodeChatView(uri, spyActions)` with the vscode mock (vi.mock hoisted in this file, same shape as chat-view.test.ts). fakeView provides a webview with cspSource and asWebviewUri, an `options` setter, and an `html` recorder; `onDidReceiveMessage(l)` stores l; `onDidDispose`, `badge` and `visible` are also stubbed. `postMessage(m)` does `queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', { data: JSON.parse(JSON.stringify(m)) })))` and resolves true.
   e. Call resolveWebviewView(fakeView). Parse fakeView.webview.html with DOMParser and copy <head> styles, <body> attributes (data-logo is read by renderEmpty) and children, without the <script>.
   f. Define `globalThis.acquireVsCodeApi = () => ({ postMessage: m => queueMicrotask(() => listener(JSON.parse(JSON.stringify(m)))), getState: () => store.value, setState: v => { store.value = v } })`, then `new Function(bundle)()`.
   g. settle(): `await vi.advanceTimersByTimeAsync(0)` plus a microtask drain. Every interaction awaits it, because ChatView.receive is async (fileSearch awaits searchFiles before posting fileResults).
5. apps/vscode/src/test-fixtures/room-messages.ts holds its own small builders (welcome, participant, prompt, agent events, approval, input, diff, context.usage, usage). chat-model.test.ts is not touched. Add `dist/test-fixtures/**` to apps/vscode/.vscodeignore; the ci-release allowlist makes this moot later.
6. Scenarios assert DOM state and posted actions, not markup snapshots:
   - start screen: host and join flows.
   - connected header and people count; people panel; role toggle -> setRole.
   - composer: Enter, Shift+Enter, empty submit; model and effort change -> agentSettings plus persisted {model, effort}.
   - remount with the same store restores model and effort.
   - timeline: user message, agent markdown, reasoning, and commands grouped into one activity with its summary label; expand/collapse survives a re-render.
   - approval: pending as reviewer (Allow -> approve action), as viewer (no buttons), and ExitPlanMode.
   - input questions: single, multi, freeform, cancel.
   - changes card: accept/revert -> acceptFile/revertFile.
   - queue: edit, steer, remove.
   - slash menu: '/', '/pr' ranks the PR item first for a host, a viewer sees no host items, compact appears only when allowed, Escape closes.
   - mentions: '@src' posts fileSearch with an increasing requestId after the 90 ms debounce, stale fileResults are ignored, choosing inserts '@path '.
   - insertMention from the explorer.
   - usage chip and panel; context chip at 75%.
   - actionFailed resets the mode picker.
   - announcer text for a new pending decision.
   - timeline reset when the state goes empty clears the enter-animation memory.
   - no console.error and no uncaught error during any test, enforced with a spy.
7. Id-coverage test in the same file: extract every `byId('...')` id from the webview sources (glob src/webview/*.ts) with a regex and assert each exists in the mounted HTML. This covers the unchecked `as T` cast in byId.
8. Keep the context-chip token-text assertion in one clearly named test, because webview-derived-flags changes it on purpose ('2k' -> '1.5k').
Out of scope, stated in the file header: scroll anchoring, FLIP and enter animations, and any real layout. These stay on the manual checklist.

**Compatibility.** Test-only, plus one root devDependency. The test files compile to dist/*.test.js, which .vscodeignore already excludes. The fixtures compile to dist/test-fixtures/**, excluded by the new .vscodeignore line. vsce packages with --no-dependencies. No protocol, IPC or saved-state impact.

**Tests.** This item is the tests. It must pass against today's unmodified chat.ts before it merges. It must pass after webview-strict-null-checks, webview-no-implicit-any and webview-split, with only the WEBVIEW_ENTRY line changed, and only the named context-text test may change, in webview-derived-flags. Self-check: temporarily duplicate one document listener registration in a scratch branch and confirm the listener-count test fails. Runtime target under 3 s.

## chat-snapshot-types: Move the snapshot types out of chat-model.ts so the webview type program stops compiling ChatModel

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/src/chat-snapshot.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/webview-protocol.ts, apps/vscode/.vscodeignore

**Rationale.** This coupling was missed. `tsc -p apps/vscode/src/webview --listFiles` shows that the webview program compiles apps/vscode/src/chat-model.ts in full, because webview-protocol.ts imports ChatSnapshot and TimelineItem from it, and it does so with `types: []` and the webview's looser flags. The room-reducer cluster is about to rewrite chat-model.ts. Every import it adds, such as a protocol room-state subpath or anything touching Node types, must then also typecheck under the webview tsconfig, and a failure there would surface as a confusing webview typecheck error. The types are a small, cohesive block at chat-model.ts lines 4-86 (ConnectionState, TimelineKind, TimelineItem, ParticipantView, ChatSnapshot). Moving them into a type-only module makes the renderer contract explicit and leaves chat-model free to change. Alternative: leave it and accept the coupling. Rejected, because the move costs about 90 lines and removes a cross-cluster trap.

**Design.** Create apps/vscode/src/chat-snapshot.ts holding the exported types ConnectionState, TimelineKind, TimelineItem, ParticipantView and ChatSnapshot verbatim, with only `import type` from @multicode/protocol. The private TimelineMetadata alias stays in chat-model.ts. chat-model.ts imports them and re-exports them with `export type { ... } from './chat-snapshot.js'`, so chat-model.test.ts, chat-view.ts and extension.ts are unchanged. webview-protocol.ts imports from './chat-snapshot.js'. Verify with `npx tsc -p apps/vscode/src/webview --listFiles | grep apps/vscode/src`: it should list only webview-protocol.ts, chat-snapshot.ts and webview/*.

**Compatibility.** Type-only. tsc emits an empty chat-snapshot.js, which the extension bundle never includes; add `dist/chat-snapshot.js` to .vscodeignore, or rely on the ci-release allowlist. No runtime, protocol or state change.

**Tests.** `npm run typecheck`, plus the listFiles check above, recorded in the PR. The harness and chat-model tests pass unchanged.

## webview-derived-flags: Fix the canCompact and token-format drift by computing them in ChatModel's snapshot, not in the webview

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ui-structure:webview-dom-harness, ui-structure:chat-snapshot-types
- **Files:** apps/vscode/src/chat-snapshot.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/chat.ts, apps/vscode/src/webview-bundle.test.ts, apps/vscode/src/chat-webview.dom.test.ts, packages/protocol/src/usage.ts, packages/protocol/src/alerts.test.ts

**Rationale.** The drift is confirmed. chat.ts:1518 copies canCompactAgent (protocol index.ts:55). formatTokenCount at :1520 renders 1,500 tokens as '2k', where protocol formatTokens (usage.ts:8) renders '1.5k'. Computing derived values in the extension-host snapshot follows the pattern already used for canApprove, canManageQueue, usageBadge and usageSummary. It keeps protocol runtime code out of the browser bundle (protocol index.ts imports node:crypto and zod) and adds no export surface. Corrections to the earlier draft: (a) canManageQueue already includes `mode === 'host'` (chat-model.ts:432), so the webview's `(state.mode === 'host' || state.canManageQueue)` equals canManageQueue and the flag is `canCompactAgent(agentConfig) && canManageQueue`. (b) The formatTokens unit tests live in packages/protocol/src/alerts.test.ts, not index.test.ts. (c) This item lands before the strict-flag work, not after it. That way the renderContextChip rewrite happens once, here, and removes two of the strictNullChecks narrowing errors (lines 1528 and 1536) instead of patching them first. Coupling: canCompact is a permission decision. When the host-commands cluster's single permission table lands, the snapshot is where canInterrupt and canUndo should come from too. That reconciles today's undo disagreement (the menu shows undo for hosts, the changes card for canApprove). It is not in scope here.

**Design.** 1. chat-snapshot.ts ChatSnapshot (or chat-model.ts if chat-snapshot-types has not landed) gains `canCompact: boolean` and `contextSummary?: string`. In snapshot(), compute canManageQueue once in a local and set `canCompact: canCompactAgent(this.agentConfig) && canManageQueue`. Set contextSummary only when context is set: `${formatTokens(used)} of ${formatTokens(window)} tokens (${percentUsed}%)`, reusing the clamped percentUsed. It is top-level so the `context` toEqual test at chat-model.test.ts:82 stays valid.
2. Webview: delete canCompact, formatTokenCount and contextDescription. roomCommands and renderContextChip read state.canCompact; the chip title and the usage-panel Context row read state.contextSummary. Rewrite renderContextChip with an early return: `const context = state.connection === 'connected' ? state.context : undefined; if (!context || context.percentUsed < 50) { elements.contextChip.hidden = true; return; } elements.contextChip.hidden = false; ...`.
3. Guard test apps/vscode/src/webview-bundle.test.ts (node environment, outside src/webview so it is typechecked with node types). It builds WEBVIEW_ENTRY with esbuild `metafile: true` and asserts every input is under apps/vscode/src/webview/. Type-only imports are erased and do not appear. webview-split extends this same file with layering rules.
4. Optional separate commit: fix protocol formatTokens at the boundaries, where 999,999 renders as '1000k' and 999.6 as '1000'. Promote to the next unit, and add cases to alerts.test.ts. This changes CLI and VS Code text identically.

**Compatibility.** WebviewState travels only between the extension and its own webview in one VSIX, so the two cannot skew. Visible change: the VS Code context chip and usage panel show '1.5k' and '12.5M', matching the CLI. The persisted vscode.setState payload is untouched. No wire or saved-state change.

**Tests.** chat-model.test.ts: canCompact is true for a Claude host and for a Claude prompter, false for a viewer, true for Codex only with capabilities.compaction, and false with no agentConfig. contextSummary for 1,500 of 200,000 is '1.5k of 200k tokens (1%)'. Harness: the context chip title and the usage-panel row contain '1.5k'; '/compact' appears in the slash menu only when allowed; the chip stays hidden below 50%. webview-bundle.test.ts covers the input boundary. alerts.test.ts covers the optional boundary fix.

## webview-strict-null-checks: Turn on strictNullChecks in apps/vscode/src/webview (P22), proving the change is type-only with a byte-identical bundle

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ui-structure:webview-dom-harness, ui-structure:webview-derived-flags
- **Files:** apps/vscode/src/webview/tsconfig.json, apps/vscode/src/webview/chat.ts

**Rationale.** Verified: `tsc -p apps/vscode/src/webview --strictNullChecks true` gives 51 errors. Most come from empty array literals inferred as never[]: parts, messages, the segment and group arrays, commandMenu.items, mention.files. The rest are narrowing gaps:
- codePointAt at 157
- `scrollAnimationFrame = undefined` at 322
- `modeTitles[config?.permissionMode]` at 483 (undefined indexes as the key 'undefined', so the fallback works)
- `.filter(Boolean)` in roomCommands at 1448-1449
- `context` after the `show` guard at 1528 and 1536; webview-derived-flags removes these first.
None is a live bug. DOM lookups go through `byId(...) as T`, which strictNullChecks never sees, and the harness's id-coverage test covers that. The value is forward-looking: the split and the parity work become null-checked. The two-commit landing (byte-identical types-only, then a reviewed behaviour-equivalent rewrite) is the right way to make review cheap.

**Design.** Commit A, types only (dist/webview/chat.js must be byte-identical). In apps/vscode/src/webview/tsconfig.json, delete the `"strictNullChecks": false` override; `strict: true` already implies the flag. Then:
- annotate the empty arrays (`const parts: string[] = []`, `const messages: string[] = []`);
- add `type Segment = { item: WebviewTimelineItem } | { activity: WebviewTimelineItem[] }` for renderConversation, and a QuestionGroup type for renderInput;
- add a `RoomCommand` interface, with `items: [] as RoomCommand[]` and `files: [] as string[]`;
- type `let scrollAnimationFrame: number | undefined = 0`;
- use `character.codePointAt(0)!`, which is safe because it iterates code points;
- in roomCommands, use `.filter((item): item is RoomCommand => Boolean(item))`, an erased type predicate rather than a cast;
- type the window listener parameter as `(event: MessageEvent<HostToWebview>) =>`, an erased annotation, not a new local, so the `state` / `fileResults` / `insertMention` / `actionFailed` branches are checked.
Verification: build dist/webview/chat.js with apps/vscode's esbuild 0.25.12 on the base commit and on commit A, then `cmp` them. Record the commands in the PR description.
Commit B, behaviour-equivalent rewrites that change emitted JS, each listed in the commit message: `(config?.permissionMode ? modeTitles[config.permissionMode] : undefined) || 'Approval mode'`. Nothing else should remain once derived-flags has landed. Keep `byId` as a cast and do not make it throw: a throw would blank the whole view instead of one control, and the harness id test prevents shipping a missing id.

**Compatibility.** Commit A causes no runtime change, proven by the identical bundle. Commit B is equivalent and covered by the harness. The webview ships in the same VSIX as the extension, so there is no cross-version concern.

**Tests.** `npm run typecheck` (it already runs `tsc -p apps/vscode/src/webview`); the bundle cmp for commit A; the harness passes unchanged after A and after B.

## webview-no-implicit-any: Turn on noImplicitAny in the webview before the split, as a byte-identical, types-only change

- **Decision:** implement
- **Risk:** low
- **Depends on:** ui-structure:webview-strict-null-checks
- **Files:** apps/vscode/src/webview/tsconfig.json, apps/vscode/src/webview/chat.ts

**Rationale.** I agree with doing this before the split. Most helpers take untyped parameters (personColor, renderItem(item, latestChanges), renderChanges(item, latest), reconcileConversationChildren(box, desiredChildren), enterOnce, toggleDetailsInPlace), so moving them between modules or wiring them to the wrong state would typecheck no matter what. Measured cost corrected: 126 errors with both flags against 51, so about 75 more, not 82. Annotations erase, so the identical-bundle proof still applies. One correction to the draft: activityScrollState holds `{ scrollTop: number; follow: boolean }` (chat.ts:224), not `{ top, pinned }`.

**Design.** Delete the `"noImplicitAny": false` override; strict implies the flag. Annotate parameters with existing types:
- `WebviewTimelineItem`, `WebviewState['participants'][number]`, `NonNullable<WebviewTimelineItem['changes']>`, `NonNullable<WebviewState['context']>`;
- `AgentConfig`, as a type import through webview-protocol, chat-snapshot or @multicode/protocol, erased at build;
- DOM event and element types such as `KeyboardEvent`, `MouseEvent`, `HTMLDetailsElement`.
Give the collections type arguments: `new Set<string>()` for the expanded, collapsed and seen sets; `new WeakMap<Element, string>()` for renderSignatures; `new Map<string, number>()` for colorSlots; `new Map<string, { scrollTop: number; follow: boolean }>()` for activityScrollState. Type `iconPaths`, `modeLabels` and `modeTitles` as `Record<string, string>`, keeping the string-keyed lookup and the `|| iconPaths.tool` fallback. Add `mention` and `commandMenu` interfaces. Verify with the same before/after `cmp` of dist/webview/chat.js. Any spot that needs a runtime change goes in a separate small commit with harness coverage.

**Compatibility.** No runtime change; the bundle is identical.

**Tests.** Typecheck; bundle cmp; the harness passes unchanged.

## protocol-subpath-exports-for-webview: Expose pure protocol helpers to the webview through @multicode/protocol subpath exports

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** webview-derived-flags fixes the drift this was meant to solve, with no new export surface. The webview never sees RoomState, only the ChatSnapshot that ChatModel projects in the extension host, where the main @multicode/protocol entry already works. A browser-facing subpath would add three costs with no remaining benefit: (a) a public surface that must stay free of node:crypto and zod forever; (b) a build-order dependency of build:webview on packages/protocol/dist; (c) webview type resolution through dist .d.ts files. A direct relative import of protocol/src/usage.ts is no better: usage.ts imports types from index.ts, which would pull the node:crypto-dependent module into the webview type program. Cross-cluster note: the Conflicts section justified the `@multicode/protocol/room-state` location partly by 'lets the webview import its selectors'. That justification does not hold, and room-reducer should not plan any webview import of the reducer or selectors. Its consumers are chat-model (extension host) and session-model (CLI).

**Design.** No change. webview-bundle.test.ts makes the renderer boundary explicit and is the single place to revisit it.

**Compatibility.** Not applicable.

**Tests.** Covered by webview-bundle.test.ts.

## webview-split: Split webview/chat.ts into layered modules with no listeners or timers registered at import (P23)

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** ui-structure:webview-dom-harness, ui-structure:webview-strict-null-checks, ui-structure:webview-no-implicit-any, ui-structure:webview-derived-flags
- **Files:** apps/vscode/src/webview/chat.ts, apps/vscode/src/webview/main.ts, apps/vscode/src/webview/format.ts, apps/vscode/src/webview/icons.ts, apps/vscode/src/webview/vscode-api.ts, apps/vscode/src/webview/state.ts, apps/vscode/src/webview/dom.ts, apps/vscode/src/webview/prompt.ts, apps/vscode/src/webview/popovers.ts, apps/vscode/src/webview/conversation.ts, apps/vscode/src/webview/changes.ts, apps/vscode/src/webview/decisions.ts, apps/vscode/src/webview/queue.ts, apps/vscode/src/webview/people.ts, apps/vscode/src/webview/usage.ts, apps/vscode/src/webview/mentions.ts, apps/vscode/src/webview/command-menu.ts, apps/vscode/src/webview/composer.ts, apps/vscode/src/webview/announce.ts, apps/vscode/src/webview/format.test.ts, apps/vscode/src/webview/tsconfig.json, apps/vscode/src/webview/tsconfig.test.json, apps/vscode/src/webview-bundle.test.ts, apps/vscode/src/chat-webview.dom.test.ts, apps/vscode/src/webview-protocol.ts, apps/vscode/package.json, package.json

**Rationale.** Worth doing: chat.ts is where approvals, agent.status and plan-approval UI will land. The draft's layering, though, was not achievable as a verbatim move, as the code shows:
- mentions -> insertPromptText (composer) and composer -> closeMentions/mentionKeydown form a cycle;
- command-menu runCommand -> updateSendButton (composer) and composer -> closeCommands/commandKeydown form another;
- command-menu -> openUsage/openPeople while openUsage -> closeCommands and openPeople -> closeCommands make a third.
The draft's fix, `closePopovers(except?)`, would change behaviour, because call sites close different sets today. submitPrompt and the prompt blur handler close only mentions and commands. renderComposer closes commands and usage but not people. Each L1 singleton also has an import-time read (acquireVsCodeApi, vscode.getState, the byId lookups, matchMedia), so 'no side effects at import' has to mean 'no listeners, timers, posts or renders at import'. The draft also proposed a regex import parser and placed node-environment tests under src/webview. The webview tsconfig `include: ["*.ts"]` would then pull vitest and @types/node into the browser type program, changing global setTimeout typings. Finally, TS 7 (tsgo) has no stable JS compiler API, so graph checks must come from esbuild's metafile, which lists runtime imports only. Kept from the draft: ES live bindings for shared state (passing state as a parameter would leave listeners on reconciled nodes reading stale snapshots), install*() functions that keep today's listener order, and no UI framework rewrite.

**Design.** Entry: rename to apps/vscode/src/webview/main.ts. build:webview becomes `esbuild src/webview/main.ts --bundle --format=iife --target=es2022 --outfile=dist/webview/chat.js`; the output name is unchanged, so chat-view.ts and its tests are untouched. Update the doc comment in webview-protocol.ts and the harness's WEBVIEW_ENTRY.
Layers. L0 and L1 never import L2. The graph has no cycles. Only main.ts registers listeners or timers, posts, or renders at top level.
L0, no runtime imports:
- format.ts: clock, shortDuration, baseName, shortCommand, plural, messageTime, effortLabel, initials, isActivity, isFailure, commandPresentation, toolPresentation, stepPresentation, activitySummary;
- icons.ts: the iconPaths data.
L1:
- vscode-api.ts: the single acquireVsCodeApi() call, post(), loadComposer()/saveComposer() with the exact {model, effort} keys;
- state.ts: `export let state`; replaceState(next) returning whether the timeline was emptied; selectors agentName() and canInterrupt();
- dom.ts: elements via byId, node, markdownNode, icon, glyph, chevron, whoDisc, personColor with its private colorSlots and colorScope, renderSignature, reconcileConversationChildren, enterOnce, restoreSummaryAnchor, toggleDetailsInPlace, togglePreviewInPlace, smoothScrollToBottom, activity scroll-state helpers, reducedMotion;
- prompt.ts: insertPromptText, updateSendButton with sendButtonMode and a getter for it. These two moves are what break the composer cycles;
- popovers.ts: `registerPopover(name, close)` and `closePopover(...names)`, named so every call site closes exactly the set it closes today.
L2, features. Each owns its mutable state as module-private lets, exports render functions, and exposes setters and resetSeen() where another module writes today (joinVisible via back, the seen-set clears on timeline reset):
- conversation.ts
- changes.ts
- decisions.ts
- queue.ts
- people.ts
- usage.ts
- mentions.ts
- command-menu.ts
- composer.ts (model controls, renderComposer, submitPrompt, publishAgentSettings)
- announce.ts
If a verbatim move would still create a cycle, move the shared function down to L1. Never inject callbacks.
main.ts: render() in today's order; the typed HostToWebview message switch using replaceState plus each owner's resetSeen; the 1 s data-since interval; every install*Listeners() call in today's registration order (people document listeners before usage's, and so on); then `post('ready'); render();`.
Mechanics: one PR, one commit per extracted module (L0 -> L1 -> each L2 -> main), with the harness passing at every commit. Within a commit, move code verbatim. The only edits allowed are export/import lines, setter calls replacing cross-module writes, and named closePopover calls replacing direct close calls.
Tests:
- Extend apps/vscode/src/webview-bundle.test.ts, which lives outside src/webview. From the esbuild metafile `inputs[*].imports` it asserts no cycles, that format.ts and icons.ts have no runtime imports, that L1 imports only L0/L1, and that the input set is still confined to src/webview.
- Add apps/vscode/src/webview/format.test.ts, typechecked by a new apps/vscode/src/webview/tsconfig.test.json that extends the webview tsconfig with `types: ["node"]`, `include: ["*.test.ts"]` and `exclude: []`.
- The webview tsconfig gains `exclude: ["*.test.ts"]` so the browser program never sees vitest or node types.
- The root `typecheck` script gains `tsc -p apps/vscode/src/webview/tsconfig.test.json --pretty false`.

**Compatibility.** No protocol, wire or persisted-state change. The webview's vscode.setState payload keeps the exact {model, effort} keys; the harness remount test proves it. dist/webview/chat.js keeps its name. src/** is excluded from the VSIX, and the extension tsconfig excludes src/webview/**, so no stray outputs are emitted. If ci-release replaces .vscodeignore with a files allowlist, it must include dist/webview/chat.js. Bundle size should stay within about 2%; check it in the PR.

**Tests.** The harness passes unchanged, except WEBVIEW_ENTRY, at every commit; that is the primary proof, including the exact listener-count test. format.test.ts covers activitySummary pluralization and ordering, stepPresentation categories (read, search, command, edit, other), shortCommand truncation, clock and shortDuration boundaries, and messageTime. webview-bundle.test.ts covers the graph rules. The existing 'ships a syntactically valid webview bundle' test and typecheck, including the new test tsconfig, also pass. Manual check in the Extension Development Host, required for what happy-dom cannot see (scroll anchoring, FLIP and enter animations, smooth scroll): host a Claude room; walk through the start screen, a turn with tools, expanding and collapsing an activity mid-stream, an approval, a changes card with accept/revert, @-mentions, the / menu, the people and usage panels, and a queue edit; reload and confirm model and effort are restored.

## webview-base-strictness: After the split, make the webview tsconfig extend tsconfig.base.json (adds noUncheckedIndexedAccess and exactOptionalPropertyTypes)

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ui-structure:webview-split
- **Files:** apps/vscode/src/webview/tsconfig.json, apps/vscode/src/webview-protocol.ts, apps/vscode/src/webview/*.ts

**Rationale.** Worth doing for consistency: the rest of the repo and the snapshot types the webview consumes are written under these flags. Measured total with all flags on today's file is 151 errors, about 25 more than strict alone (the draft said 179 and 39). Modification: the exactOptionalPropertyTypes errors on posts such as `post('submit', { model: selectedModel || undefined })` should be fixed by widening the WebviewMessage optional fields to `?: T | undefined`, not with conditional spreads. That is type-only, so the emitted JS does not change. It is also the honest type, because these fields come through a JSON channel and the extension already validates each one with `?.trim()` or typeof. The extension program, already base-strict, accepts the widening without edits. Only the noUncheckedIndexedAccess fixes then change emit.

**Design.** apps/vscode/src/webview/tsconfig.json becomes: `{ "extends": "../../../../tsconfig.base.json", "compilerOptions": { "lib": ["ES2022","DOM","DOM.Iterable"], "module": "ESNext", "moduleResolution": "Bundler", "types": [], "noEmit": true, "declaration": false, "declarationMap": false, "sourceMap": false }, "include": ["*.ts"], "exclude": ["*.test.ts"] }`, with no strict overrides. tsconfig.test.json still extends it and adds node types.
Commit 1, types only, bundle cmp identical: widen WebviewMessage optional fields in webview-protocol.ts to `?: T | undefined`. Use `!` only where the invariant is local and obvious, such as `match[2]` after a successful regex with a mandatory group.
Commit 2, emit-changing: explicit guards for the remaining indexed accesses (`label[0]`, `mention.files[mention.active]`, `commandMenu.items[commandMenu.active]`, parts lookups).

**Compatibility.** Webview-internal, plus a type-only widening of webview-protocol.ts. No wire change: JSON drops undefined keys, so the payloads are identical.

**Tests.** Typecheck (webview, webview test config and the extension program); bundle cmp for commit 1; the harness unchanged, which covers the submit, queueUpdate and agentSettings payloads and Enter/Tab with empty mention and command lists; chat-view.test.ts dispatch tests.

## cli-tui-split: Split packages/cli/src/ui.tsx into packages/cli/src/tui/*, extracting the session-process hook and pure key reducers (P29)

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/cli/src/ui.tsx, packages/cli/src/tui/text.ts, packages/cli/src/tui/launcher.tsx, packages/cli/src/tui/transcript.tsx, packages/cli/src/tui/live.tsx, packages/cli/src/tui/decisions.tsx, packages/cli/src/tui/composer.tsx, packages/cli/src/tui/session-process.ts, packages/cli/src/tui/app.tsx, packages/cli/src/tui/composer.test.ts, packages/cli/src/tui/decisions.test.ts, packages/cli/src/index.ts, packages/cli/src/ui.test.ts

**Rationale.** The timing argument holds. host-engine will rewrite the TUI's spawn and fd-3 event path, room-reducer will reshape SessionState and the approval data, and approvals and agent.status will add rendering. Each of those becomes a one-file change after the split. Three defects in the draft's refactor commits, found by reading ui.tsx:
(1) `editDraft(draft, input, key): Draft | undefined` loses the 'handled but unchanged' case. Backspace at cursor 0 returns true today (ui.tsx:822-826) without changing the draft. It has to return the same draft reference for a handled no-op and undefined only when the key is not handled. setDraft with the same reference does not re-render.
(2) A single pure `questionKey(progress, ...)` called with render-time state would change semantics. Navigation (arrows, Space toggle) uses functional setQuestion updaters today (ui.tsx:918-921), so two keys delivered before a re-render both apply; a pure function fed the render value would drop one. Answering uses the render-time `question` (as today). So navigation and submission must be separate functions.
(3) 'Keep the hook order for a clean diff' cannot hold once session state and the child ref move into one hook, and it does not need to. React requires a stable order across renders of one build, not between versions.
Also, InteractiveCliOptions should live with the spawn code so session-process.ts does not import types from app.tsx. Keeping the ui.tsx barrel during commits 1-3, so ui.test.ts proves the move, is right.

**Design.** Commit 1, verbatim move. ui.tsx stays as a barrel re-exporting the public names (InteractiveCli, runInteractiveCli, terminalAlert, SessionChoice, InteractiveCliOptions, SessionProcess, CheckLogin, AcceptPlan, QuestionProgress, and the text helpers), so index.ts and ui.test.ts are unchanged.
- tui/text.ts: sanitizeTerminalOutput, isHigh/LowSurrogate, previousCursor, nextCursor, maskRoomToken, colorFor, personColors, spinnerFrames, formatDuration, truncate, outputPreview, terminalAlert (one small function; no separate alerts file).
- tui/launcher.tsx: Screen, SessionChoice, choices, Welcome, Launcher, CheckingLogin, consentOptions, PlanConsent, JoinPrompt, CheckLogin, AcceptPlan, defaultCheckLogin, defaultAcceptPlan.
- tui/transcript.tsx: Gutter, Result, ToolHeader, TranscriptEntry, ParticipantLine.
- tui/live.tsx: Spinner, ThinkingLine, PlanList, WorkingLine, plus a LiveTools component for the inline tools JSX.
- tui/decisions.tsx: approvalOptions, ApprovalPrompt, QuestionProgress, freshProgress, QuestionPrompt.
- tui/composer.tsx: Draft, emptyDraft, Composer, Suggestions, QueueTray, StatusLine.
- tui/session-process.ts: InteractiveCliOptions, SessionProcess, SpawnSession, defaultSpawn, childEnvironment, lineReader.
- tui/app.tsx: InteractiveCli, runInteractiveCli.
Commit 2: extract `useRoomSession({ spawnSession, onAlert, onExit, exit })` into tui/session-process.ts. It owns session/setSession, the child ref, the stdout/stderr/events readers with roomAlert, finish(), the unmount SIGTERM effect, `send(text)` (encodeUiInput), `start(args, initialSession)` and `leave()`. The UI-side setState calls in startSession (setPendingHost, setDraft, setScreen) stay in app.tsx. This hook is the seam host-engine replaces when the TUI moves to loopback RoomClient.
Commit 3:
- pure `editDraft(draft, input, key): Draft | undefined` in tui/composer.tsx. It returns the same `draft` reference when handled but unchanged and undefined when not handled. The caller does `const next = editDraft(draft, input, key); if (next) { if (next !== draft) setDraft(next); return true }`.
- In tui/decisions.tsx, pure `questionNavigation(progress, question, input, key): QuestionProgress | undefined`, applied inside the functional updater `setQuestion(current => questionNavigation(current, ...) ?? current)` but called first to decide whether the key was handled, as today.
- pure `questionSubmit(progress, question, input, key): { answer } | { cancel } | undefined`, fed the render-time progress as today.
- Split useInput's body into handleLauncherKey, handleConsentKey, handleJoinKey and handleSessionKey inside app.tsx.
Commit 4: point index.ts at ./tui/app.js and ui.test.ts at the tui modules, then delete ui.tsx. The package is unpublished and a permanent shim is clutter.

**Compatibility.** No protocol, IPC or persisted-state change. The VSIX's dist/multicode-cli.mjs is built by esbuild from packages/cli/src/index.ts and picks up tui/*.tsx with packages/cli's react-jsx setting. Git-clone users rebuild with `tsc -b`; a stale dist/ui.js left in old clones is harmless because nothing imports it. `files: ["dist"]` covers subfolders, and the bin entry is unchanged.

**Tests.** ui.test.ts passes unchanged after commits 1-3. It covers the launcher, hosting, approval keys, alerts, thinking, slash commands, plan consent, signed-out Claude and token masking.
New tui/composer.test.ts (vitest includes *.test.ts) covers editDraft:
- emoji surrogate pairs
- Ctrl+W/U/A/E and Home/End
- backspace at 0, which returns the same reference
- an unhandled key, which returns undefined
- CRLF normalization
New tui/decisions.test.ts:
- wrap-around navigation
- Space toggles multi-select
- numbered pick is disabled for multi-select
- Enter with nothing picked selects the highlighted option
- Escape cancels
- two navigation keys applied through successive updaters both take effect
Add a ui.test.ts case that sends two down-arrows in one write to the question prompt and asserts the selection moved by two.
Run ci-release's bundle smoke test (`node dist/multicode-cli.mjs --help`) once it exists. Manual: the `multicode` launcher -> host Codex -> prompt -> approval -> /usage -> Ctrl+C twice.

## sequencing: Order of ui-structure work relative to room-reducer, host-engine and the other UI-touching clusters

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** The critic's condition on P23 ('split after the shared selectors exist') assumed the webview would import room-state selectors. It will not: selectors run in ChatModel, and the webview receives precomputed flags. So the split does not wait for room-reducer. Two corrections to the draft order. (1) chat-snapshot-types and webview-derived-flags go first, before room-reducer touches chat-model.ts, because both edit the ChatSnapshot shape and its location, and the strict-flag work is then smaller. (2) The split must not become a gate for high-priority fixes. The approval-clearing fix (P3) and the truncated-approval marker (P4/missed, a review-integrity issue) may land in chat.ts at any time before the split starts. The split is a verbatim move and simply carries them along, so chat.ts is frozen only while the split PR is open.

**Design.** 1. webview-dom-harness, and chat-snapshot-types in parallel.
2. webview-derived-flags. room-reducer's chat-model migration starts after steps 1 and 2. When it lands its shared selectors, it re-points snapshot.canCompact at them, and later the host-commands permission table supplies canInterrupt and canUndo the same way.
3. webview-strict-null-checks, then webview-no-implicit-any. Both are byte-identical type commits, so they are fast to review.
4. webview-split, landed promptly to keep the chat.ts freeze short, then webview-base-strictness.
5. cli-tui-split runs in parallel with steps 1-4 (no shared files). It must land before host-engine changes the TUI host's event path (fd 3 -> loopback RoomClient, which replaces useRoomSession's internals) and before room-reducer changes SessionState fields the TUI renders.
6. After step 4: approvals (typed request/approvalView rendering, which replaces the ExitPlanMode special case at chat.ts:986 and moves into decisions.ts) and codex-parity-status (agent.status display in conversation.ts or composer.ts). Each adds harness scenarios for its new UI.
7. Not gated on this cluster: P3 and P4 webview edits. If they land first, the split moves them verbatim. If they land after, they go into decisions.ts.
8. Soft: ci-release's bundle smoke test and the .vscodeignore allowlist. When the allowlist lands it must include dist/webview/chat.js, and it makes the .vscodeignore lines added here moot.
Each step is an independent PR on the architecture-hardening line. Nothing is pushed or deployed as part of this planning.

**Compatibility.** No item in this cluster touches the relay protocol, the room protocol, host IPC or the saved room-state format. They can ship in any auto-published VSIX without regard to deployed relays or lagging git-cloned CLIs.

**Tests.** Each step's own tests, plus the full `npm run typecheck && npm test` on every PR.

