# mirror-receiver-extraction progress
- [x] 1. Characterization tests in apps/vscode/src/collaboration.test.ts (against current bridge), pass -- done: 7 new tests pass on the pre-move bridge (11 total). Next: step 2.
- [x] 2. packages/workspace/src/mirror-receiver.ts (MirrorReceiver, verbatim move) + export in index.ts -- done. Next: step 3 (bridge rewiring).
- [x] 3. collaboration.ts uses MirrorReceiver; characterization tests still pass -- done; build ok, 11 tests pass. Next: step 4 unit tests.
- [x] 4. packages/workspace/src/mirror-receiver.test.ts unit tests -- done; 11 unit tests pass.
- [x] 5. packages/cli/src/room/mirror-sync.test.ts harness (RoomHost + RelayServer + RoomClient + MirrorReceiver) -- done; 2 tests pass.
- [x] 6. build-locked + focused vitest + lint -- done: 50 focused tests pass; oxlint clean; build errors only in other tasks' files (cli host.ts, host.test.ts, room-state.test.ts: LoadedRoom WIP), none in owned files.
needs-followup: (none)

## Review
- Compared the moved code line by line with the HEAD bridge: request, start, chunk and complete keep the base64 canonicality check, the declared-size, chunk-count and sha256 checks, the per-sequence AAD decrypt, the ack, the diagnostics and the error texts. The key and room ID are still read synchronously before the first await, as before. The `mirrorWorkspace` guard moved from `requestWorkspaceCheckpoint` to the two call sites, and the data-directory guard became "no receiver without a data directory". Both are equivalent. `workspaceDiskOwner` does not exist in the code; `mirrorWorkspace` plays that role.
- Characterization check: I temporarily put the HEAD `collaboration.ts` back and ran the new `collaboration.test.ts` against it. All 11 tests passed, then I restored the file. The tests really do pin the pre-move behaviour.
- Accepted deviations: (1) a stray chunk or complete with no data directory now says "Received an unexpected workspace checkpoint". It still matches the messageFailed classification and still raises the same toast, and the spec asks for the receiver to be built only when a data directory exists. (2) `onApplied` carries no changed paths. That matches the Design signature, and agent-policy:vscode-untrusted-workspaces computes its own `git diff --name-only` in collaboration.ts, so nothing downstream needs them here.
- No wire change, no persisted-state change, and no DECISIONS.md conflict. `@multicode/relay` is already a cli dependency. Other callers are unaffected: only private methods were removed, and the constructor signature is unchanged.
- Verified: `build-locked.sh` passes except one error in `packages/cli/src/room/room-state.test.ts` (another task's LoadedRoom work, not an owned file). The focused vitest run passed 50 of 50 tests (mirror-receiver, workspace index, collaboration, mirror-sync). `oxlint --type-aware --deny-warnings` is clean on all owned files.
- No fixes needed.
