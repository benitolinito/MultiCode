# vscode-handoff-validation progress
- [x] read spec + decisions (no zod import in vscode; zod not a declared dep -> hand-written validator)
- [x] validator in workspace-handoff.ts (parseWorkspaceHandoff, readWorkspaceHandoffs, withWorkspaceHandoff, buildWorkspaceHandoff, workspaceHandoffsKey moved here)
- [x] replace cast in extension.ts (5 reads via storedWorkspaceHandoffs; join falls back to displayName when name undefined)
- [x] fixture compat-fixtures/vscode-handoff/v1/0.4.18.json (host claude+roomId, join participant+roomId, join viewer no roomId)
- [x] tests in workspace-handoff.test.ts (17 pass)
- [x] build-locked OK, vitest 17/17, oxlint clean on owned files. DONE.

## Review
- Checked against compat-harness.md#vscode-handoff-validation and DECISIONS.md (nothing task-specific there). Every Design, Compatibility and Tests point is implemented: critical fields (workspace, mode, finite updatedAt, relay for join) drop the record; name/role/provider/roomLabel/roomId default; all five globalState reads go through readWorkspaceHandoffs; buildWorkspaceHandoff extracted; module header states the .v1/.v2 rule; key and stored format unchanged.
- Fixture verified: gitSha matches tag v0.4.18; the v0.4.18 persistWorkspaceHandoff builds the same fields in the same order; host record role 'participant' matches what the host's own client connects as; keys equal workspaceHandoffId.
- Callers: handoff.name is used only by resumeHostedRoom (hostArguments already falls back) and the join restore (now falls back to displayName/default). A host record with relay '' is safe: resumeHostedRoom never reads relay. Hand-written validator instead of zod is acceptable (zod not a declared apps/vscode dep).
- Fix: readWorkspaceHandoffs assigned entries with `handoffs[id] = ...`, so a stored "__proto__" key would set the result's prototype (inheriting record fields as map entries). Now built with Object.fromEntries (own properties only); added a test.
- Verification: build-locked.sh shows no apps/vscode errors (current failures are in packages/cli/src/host.ts and room-state.test.ts from another task's concurrent work); `tsc -p apps/vscode --noEmit` clean; vitest workspace-handoff.test.ts 18/18; oxlint --type-aware --deny-warnings clean on the three files.
