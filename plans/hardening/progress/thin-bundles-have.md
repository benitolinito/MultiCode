# thin-bundles-have progress
- [x] 1 protocol: request.have, start.prerequisite (+tests) DONE
- [x] 2 checkpoints.ts helpers + thin bundle (^have^{tree}) DONE
- [x] 3 workspace index.ts exports + index.test.ts PASS
- [x] 4 mirror-publisher: validHave (replaces known set), thin+full fallback, prerequisite on start; tests PASS
- [x] 5 mirror-receiver: have/skipUnchanged/thin-fail full retry; tests PASS
- [x] 6 collaboration.ts wiring (features on; mirrorCommit() replaced by readMirrorState); tests PASS (after build-locked)
- [x] 7 mirror-sync.test.ts e2e (5MB one chunk, restart unchanged/changed, lost tree -> full retry); assertMirrorUnchanged reads tree hash from raw commit
- [ ] 8 build + focused tests

## Notes
- Experiment: `bundle create ref ^have` keeps sibling have's tree objects (full delta since base). Fix: also pass `^have^{tree}` -> real thin bundle; prerequisite header still = base; fetch works when have objects present, fails ("missing blob") when absent.
- room-host.ts / hosted-room.ts (not owned) don't forward `have` to bundleFor -> needs-followup. e2e harness reads have from participant's sent request.
- collaboration.ts mirrorCommit() marker reader -> replace with readMirrorState (consolidate).
- [x] 8 build-locked OK; focused vitest PASS (protocol index, workspace index + mirror-receiver, cli mirror-publisher + mirror-sync, vscode collaboration: 107 tests); oxlint clean; neighbours (room-host, hosted-room, checkpoint-publisher, e2e cross-version, saved-room-resume) pass.

## needs-followup (files not owned)
- packages/cli/src/room/room-host.ts: type `onCheckpointRequest(participantId, sequence, transfer: { windowed: boolean; have?: string })` and at the `workspace.checkpoint.request` case pass `{ windowed, ...(message.have ? { have: message.have } : {}) }`.
- packages/cli/src/room/hosted-room.ts:188: `async (participantId, sequence, { windowed, have }) => this.mirror?.bundleFor(participantId, sequence, { windowed, ...(have ? { have } : {}) })`.
  Until then real hosts never see `have`, so every client gets full bundles (safe; skip-unchanged path works regardless). mirror-sync.test.ts harness reads `transfer.have` first, falling back to the participant's sent request.
- packages/e2e compat wire fixture: add a request carrying `have` replayed through the N-1 host schema (protocol index.test.ts covers the zod strip with an older schema).

## Review (independent reviewer)
- Checked against workspace-perf.md#thin-bundles-have: protocol `have`/`prerequisite` (additive; client check keeps unknown descriptor fields via `.loose()` and passes the original object, so `prerequisite` reaches the receiver), `readMirrorState`, `adoptUnchangedPortableCheckpoint`, apply `prerequisite` check before any change, `MirrorPublisher.validHave` (memoized, replaces `known`), thin-then-full fallback, receiver `have`/`skipUnchanged`/one full retry, VS Code wiring, and the duplicate marker reader `mirrorCommit()` deleted. No new non-test files; no parallel old paths left. Old hosts strip `have` (sealed end to end, relay untouched); old clients never send it, so they only get full bundles; marker format unchanged.
- `^have^{tree}` deviation verified as needed (mirror commits are siblings on the base); the 5 MB one-chunk e2e test pins it. `cat-file -e <prerequisite>^{tree}` (instead of `^{commit}`) is a strict superset of the spec's check: accepted.
- Fixed: race in `MirrorReceiver.request` (windowed). A newer checkpoint announced while a failing adopt ran was held back by `applying`, and the fall-through then requested the older sequence, which the host ignores (it serves only the announced one), leaving the receiver waiting with no transfer and no watchdog. It now asks for the newer one instead. Test added in mirror-receiver.test.ts ("asks for a checkpoint announced while a failed adopt ran..."), confirmed failing without the fix.
- Not fixable here (not owned), already listed under needs-followup: room-host.ts / hosted-room.ts must forward `have` to `bundleFor`; until then real hosts send full bundles (safe), while skip-unchanged already works. Compat-harness wire fixture for `have` in packages/e2e also pending.
- Nits left as is: the hex commit regex appears in protocol, checkpoints.ts and mirror-publisher.ts (defensive re-checks before git argv use).
- Verification: build-locked.sh fails only on packages/cli/src/room/room-state-schema.ts(200) (schema/interface equality guard), caused by another task's in-progress room-state.ts edits, not by these files; protocol/workspace dist rebuilt, `tsc --noEmit` clean for apps/vscode, and cli shows only that same unrelated error. Focused vitest: protocol index, workspace index + mirror-receiver, cli mirror-publisher + mirror-sync, vscode collaboration: 6 files, 108 tests pass. oxlint clean on the changed sources.
