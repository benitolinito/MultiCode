# asymmetric-reviewer-invite progress

- [x] 1. Explore: session.ts invite/hello/challenge/reviewer proof, room-host verification, room-state SavedRoom, host.ts reviewer-invite CLI, room-client join, vscode invite.ts
- [x] 2. protocol/session.ts: v2 invite segment parse/format, key derivation (HKDF Ed25519/X25519), challenge.reviewerDh, hello.reviewer union, v2 proof sign/verify, channel key derive
- [x] 3. session.test.ts: v2 tests + golden old parser + wire golden
- [x] 4. room-state.ts: SavedRoom.reviewerKeys (optional), no seed persisted; tests + fixture
- [x] 5. room-host.ts: verify v2 reviewers, per-challenge reviewerDh, channel key; v1 kept until --new
- [x] 6. host.ts CLI: mint v2 by default, --legacy-reviewer-invite, reviewer-invite reprint/mint/--new
- [x] 7. room-client: parse v2 invite, sign hello, derive channel key
- [x] 8. vscode invite.ts (no change needed: token text is opaque; extension rebuilds tokens from ParsedInvite.reviewerSecret = raw segment)
- [x] 9. README rotation/reprint docs
- [x] 10. clone: build OK, relay-worker tsc OK, oxlint clean, focused vitest pass (protocol session/compat/status, cli room/*, host, host-commands, room-client, e2e saved-room-resume + wire-freshness, vscode host-connection/room-actions)

## Notes
- session.ts API: ReviewerCredential {secret=raw 3rd segment, v1 or v2}, ReviewerVerifier {code, secret?, keys?}, ReviewerPublicKey {id,x25519Pub,createdAt ISO}, reviewerSeed, newReviewerInvite, newReviewerExchange, reviewerProofV2, reviewerChannelFor; HostSession.challenge(reviewerExchange?) -> exchange; acceptHello(ch, bytes, verifier?, exchange?). ParsedInvite.reviewerSecret stays raw segment (unowned extension.ts rebuilds tokens from it).
- needs-followup: room-state-schema.ts (reviewerKeys), cli index.ts (--legacy-reviewer-invite), compat-fixtures/README.md (scenario row). Write as progress/asymmetric-reviewer-invite.followup.patch; do SavedRoom change LAST (compile guard breaks shared tree until patch applied).
- room-host: setReviewerInvite(verifier, revoke=true); challenge offers exchange iff keys; v2 integration test added & passing. Built OK.
- WORKING COPY: hosted-room/room-state/host/resume/reporter work happens in APFS clone /private/tmp/claude-501/s/726200471832/scratchpad/rvari (shared tree can't typecheck SavedRoom.reviewerKeys until schema followup patch). Shared tree hosted-room.ts reset to HEAD temporarily; the clone has the real edits. At the end: copy owned files from clone back to shared tree + write followup patch.
- (clone) room-state.ts reviewerKeys + tests; schema (unowned, patch); resume.ts launchOptions -> HostedRoomOptions; host-reporter reviewerToken lazy fn; hosted-room v2 mint/reprint/additional/--new + 4 tests; fixture compat-fixtures/room-state/v1/a99eb50e1898-reviewer-keys. Clone build OK, room-state/compat/resume/hosted-room tests pass.
- NEXT: README, room-client test (v2 invite), index.ts flag (patch), followup patch, copy back, verify.
- room-client test-host + index.test v2 test (shared tree + clone), pass.
- followup patch written: progress/asymmetric-reviewer-invite.followup.patch (room-state-schema reviewerKeys, cli index --legacy-reviewer-invite, compat-fixtures/README row); `git apply --check` clean on shared tree.
- DONE: copied clone owned files (host.ts, hosted-room(.test).ts, resume.ts, host-reporter.ts, room-state(.test).ts, fixture dir) back to shared tree after thin-bundles-have finished step 8. Verified fresh clone of shared tree + patch: build OK, 25 focused test files pass. Clones removed. TASK COMPLETE (pending gate applying the patch).

## needs-followup
1. Gate: `git apply plans/hardening/progress/asymmetric-reviewer-invite.followup.patch` (room-state-schema.ts reviewerKeys; cli index.ts --legacy-reviewer-invite; compat-fixtures/README.md scenario row). Shared tree cli does not typecheck until applied (schema/interface guard).
2. e2e compat capture (packages/e2e/src/compat/scenario.ts, capture-wire.ts): a process-mode capture whose host is this tree's CLI now gets a v2 reviewer token; capture-wire's reviewerChannelKey (v1) can't open v2 reviewer-channel frames (needs the host's per-challenge X25519 key), and an older client given it is refused. Pass --legacy-reviewer-invite to such hosts (or capture v2 frames opaquely) before the next process capture.

## Review (independent reviewer)

Verified in an APFS clone of the shared tree with the follow-up patch applied (clone removed afterwards): full build OK; focused vitest pass for protocol session/compat/session-status, cli room-host(+compat), room-state(+compat), hosted-room, resume, compat, host, room-saver, checkpoint-publisher, room-client index + compat.matrix, vscode protocol-browser-bundle/collaboration/room-process/invite/host-connection/room-actions, e2e saved-room-resume, host-resume, compat wire-freshness. oxlint clean on changed files.

Checked against agent-policy.md#asymmetric-reviewer-invite and DECISIONS.md: v2 segment (0x02||seed, 44 chars), HKDF labels, per-challenge reviewerDh, hello.reviewer union, signed payload (label, challenge, sid, rejoinKey, name, reviewerDh, canonical code), channel-key HKDF/salt, SavedRoom.reviewerKeys with no seed, v1 kept until `--new`, `--legacy-reviewer-invite`, reprint/mint-on-restart, README rotation/reprint docs, golden vector, saved-state fixture: all implemented. Mixed-version behaviour matches the spec (old client + v2 invite refused; v2 client + old host admitted as participant with the refused notice). A relay-MITM substituting reviewerDh cannot get the real host to accept (signature binds the host's reviewerDh). No new small source files; not a consolidation task.

Fixed:
1. Regression not caught by the implementer: `packages/e2e/src/host-resume.test.ts` scenarios 1-3 asserted that a resumed host reports the *same* reviewerToken; with v2 a restart shows a new one (owner decision b). Scenarios 1 and 3 failed. Updated the assertions (new token for the same room; Grace's earlier invite still reconnects as reviewer, already asserted) and added the edit to `asymmetric-reviewer-invite.followup.patch` (file not owned). With the patch, host-resume passes (11/11). `git apply --check` clean on the shared tree.
2. README: the reprint paragraph implied only `multicode reviewer-invite` mints after a restart; a restarted host that shows an invite (terminal, or VS Code after every window reload) also mints one, so with the 32-key cap the oldest handed-out invites eventually stop working. Documented that and the remedy.

Follow-ups (not owned, for the gate / a later task):
- Apply `plans/hardening/progress/asymmetric-reviewer-invite.followup.patch` (schema reviewerKeys, cli `--legacy-reviewer-invite`, compat-fixtures README row, e2e host-resume assertions). The shared cli does not typecheck until it is applied.
- `packages/e2e/src/compat/scenario.ts` / `capture-wire.ts` / `cross-version.test.ts` direction (A) (this tree's host with the N-1 client): the host now hands out a v2 reviewer token, which the N-1 client is (by design) refused with, so the scenario's reviewer step throws; capture-wire cannot decrypt v2 reviewer frames. Skipped by default (needs MULTICODE_COMPAT_OLD_ROOT); pass `--legacy-reviewer-invite` to this tree's host there, or expect the refusal, before the next `compat:cross`/process capture.
- Design note: VS Code-hosted rooms mint one v2 key per window reload (the host UI needs a reviewer invite); with the 32-key cap a long-lived room reloaded 32+ times drops the earliest shared invites. Documented; acceptable per decision (b), but a future change could exempt the host UI (e.g. a loopback-local credential) from minting.
