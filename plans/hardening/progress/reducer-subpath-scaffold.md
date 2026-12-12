# reducer-subpath-scaffold progress

- [x] 1. agent-config.ts: move agent config types + canCompactAgent out of index.ts; index re-exports
- [x] 2. room-reducer/{types,reduce,index}.ts (createRoomView, hostingView, reduceRoom w/ received facts, welcome localRole ??=)
- [x] 3. package.json exports ./room-reducer
- [x] 4. room-reducer/reduce.test.ts
- [x] 5. apps/vscode/src/protocol-browser-bundle.test.ts (esbuild browser bundle, metafile check)
- [x] 6. build-locked.sh + focused vitest + typecheck/lint

Notes:
- 1-3 done: agent-config.ts holds AgentModel..AgentConfig + canCompactAgent; room-reducer/{types,reduce,index}.ts written; exports map added.
- selectors.ts/copy.ts NOT created (would be empty; size rule) -> later families create them.
- usage.ts re-export: pending check whether it drags zod (usageReportSchema is top-level z.object).
- 4-6 done: build-locked ok for protocol (cli error in session-commands.ts/live-session.js belongs to another task); vitest packages/protocol + both bundle tests green (329 pass); tsc -p apps/vscode --noEmit clean; oxlint clean.
- usage.ts NOT re-exported: probe showed it drags all of zod (top-level usageReportSchema). ui-structure.md also says no webview import of the reducer.

needs-followup:
- To re-export usage helpers from room-reducer, move usageReportSchema out of packages/protocol/src/usage.ts (not owned) into e.g. host-command.ts/server-messages.ts.
- selectors.ts / copy.ts created by the families that fill them (identity-replay, queue, selectors).

## Review

Independent review against room-reducer.md#reducer-subpath-scaffold, DECISIONS.md and the size rules.

- Design: exports-map entry, agent-config.ts extraction (index.ts re-exports it, so the public surface is unchanged; every caller imports from the main entry), RoomView with all spec field groups and no Maps, RoomFact/`received`, pure total `reduceRoom` with history recursion that uses each entry's `at` and `replayed: true`, `createRoomView`, `hostingView` (matches session-model.ts `hosting` handling), welcome sets `localRole` only when unset, and a module comment listing the rejected alternatives. All present.
- Deviations accepted:
  - The usage.ts helpers are not re-exported. usage.ts builds a zod schema when it loads (confirmed: bundling dist/usage.js for the browser pulls in node_modules/zod). ui-structure.md#sequencing and the browser-subpath drop item also rule out any webview import of the reducer, so the reason for that re-export is gone. The follow-up stays as logged.
  - selectors.ts and copy.ts are not created, because they would be empty files under the size rule. Later families create them.
- Compatibility: no wire change, nothing persisted, pipe.ts untouched (no relay redeploy).
- Size rules: agent-config.ts (51 lines) is imported by index.ts and room-reducer. room-reducer/index.ts is the subpath entry the spec requires. index.ts is a net -45 lines. No parallel copies remain.
- Tests: reduce.test.ts covers every case the spec lists. The browser-bundle check works: a probe bundle of dist/usage.js matched its `node_modules/zod/` filter, and the subpath resolves through the package name to dist/room-reducer/index.js.
- Fix applied: the agent-config.ts header said "type-only", but the file exports runtime values (`agentPermissionModes`, `canCompactAgent`). It now says "import-free".
- Verified: build-locked.sh is clean; `npx vitest run packages/protocol apps/vscode/src/protocol-browser-bundle.test.ts apps/vscode/src/webview-bundle.test.ts` gives 329 passed and 2 skipped; `tsc -p apps/vscode --noEmit` and oxlint on the owned files are clean.
