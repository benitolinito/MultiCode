# compat-matrix-tests progress
Plan (spec protocol-evolution.md#compat-matrix-tests):
- protocol compat.matrix.test.ts: pure matrix. Frozen v0.4.18 + HEAD(a52f921) client algos; frozen relay gens (v0.4.18 Worker, HEAD Worker, HEAD Node) + new relay; frozen HEAD host kicks vs kickControl. Old relay+new client == HEAD algo; new relay+old clients == HEAD relay outcome except Worker rate-limit/too-large (Node: binary-only becomes fatal); outdated refusal fatal everywhere.
- room-client compat.matrix.test.ts: (1) fixture-replay old host (frozen hello schemas 4550694/v0.4.18/HEAD) + new RoomClient; all frames delivered, no message.invalid, approval answer digest.
- cli room/compat.test.ts: (2) new RoomHost + v0.4.18/v0.4.16-shaped hellos; (3) legacy relay double (v0.4.18 Worker / HEAD Worker / HEAD Node) + RelayTransport + RoomHost + RoomClient: resync, reviewer-invite replacement, rate limit, room end, resume refusal. Imports frozen algos from relay conformance.ts.
- relay conformance.ts: (4) export frozen old-client algos + recorded HEAD relay sequences; Peer keeps full control log; each scenario asserts old-client outcome unchanged (exceptions named).

- [x] read spec + existing compat tests/fixtures/conformance
- [x] protocol compat.matrix.test.ts (31 tests pass; typecheck pending)
- [x] relay conformance.ts: oldClients+headRelays+newRelayChanges, Peer.log, expectOldClientsUnchanged in 12 cases; Node suite 23 pass (mutation-checked). Worker run pending
- [x] room-client compat.matrix.test.ts: 3 frozen hello schemas x 3 recorded participants, 9 pass
- [x] cli room/compat.test.ts: 18 pass (new host+old clients; LegacyRelay x3 modes e2e)
- [x] build-locked clean, oxlint clean, worker tsc clean; focused 5 files 84 pass; Worker conformance under wrangler dev 17 pass + 1 skipped (Node-only tooSlow). One earlier Worker run timed out on "keeps participants through a host reconnect" (181 s, machine under load); passed alone and on full rerun. DONE.

## Review (wave 22, independent reviewer)
- Checked every frozen copy against git history: v0.4.18 (a7aacab) and a52f921 RoomClient decision logic (`oldClients` in conformance.ts and the protocol matrix copy); the v0.4.18 Worker, a52f921 Worker and a52f921 Node drop sequences (refuse = fatal control + close; Node plain 1003/1008/1009/1013, hostGone 1001; Worker 4004 for not-found and full); the 4550694, a7aacab and 631e0de `sessionHelloSchema`. All match.
- All four spec parts are covered: (1) old host + new client (room-client); (2) new host + v0.4.18/v0.4.16 hellos and the digest-less approval (cli); (3) LegacyRelay double in three modes, end to end (cli); (4) `expectOldClientsUnchanged` in 12 conformance cases, with named exceptions. The test file names follow the plan.json instructions (compat.matrix.test.ts), not the spec.
- Fixed: the room-client test's `not.toHaveProperty("client")` held by construction, because zod strips unknown keys. It now also records the raw hello and asserts that the new `client` field was sent, so the test proves an old host accepts the new hello and drops the field.
- Fixed: the cli outdated-refusal test built its kick by hand. It now uses `kickControl(conn, hostOutdatedMessage, "outdated")`, the bytes RelayTransport actually sends.
- Accepted: the frozen client and relay logic is copied in packages/protocol/src/compat.matrix.test.ts and packages/relay/src/conformance.ts. protocol cannot depend on relay. Both copies are test support and frozen by design, and no non-test source was duplicated. This is not a consolidation task, so size rule (c) does not apply.
- Not covered end to end: Node's 1013 (too slow) and 1001 (host gone) closes are not driven through the LegacyRelay double. They are covered at the decision level in the protocol matrix and by the Node conformance cases.
- Verified: build-locked clean; oxlint clean on the 4 files; `npx vitest run` on the 3 matrix files plus packages/relay/src/server.test.ts: 81 passed. After my edits the 3 matrix files pass again: 58. I did not rerun the Worker conformance under wrangler dev, because conformance.ts is unchanged by this review.
