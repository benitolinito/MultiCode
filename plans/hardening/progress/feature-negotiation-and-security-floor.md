# feature-negotiation-and-security-floor (W11)

- [x] 1 features.ts (registry, version policy header, hostFeatures, helloFloorRefusal) + index.ts exports/types
- [x] 2 session.ts tolerant hello schema, client field emission
- [x] 3 session.test.ts (tolerant parsing, frozen 0.4.18/HEAD schema compat loop)
- [x] 4 room-client clientVersion option; collaboration.ts/join.ts pass productVersion
- [x] 5 room-host: hostVersion, features on conn, welcome.host, participant.version, unknown-type error, floor refusal, digest required, reviewer warning; host.ts passes hostVersion
- [x] 6 room-host tests
- [x] 7 build-locked + focused vitest

Notes: features.ts written; index.ts re-exports, ProtocolCapability now from features.ts; session.ts tolerant schema + SentHello input type + client emission (protocol tsc --noEmit clean).
room-client clientVersion, collab/join/host pass productVersion; room-host floor/digest/warning/welcome.host/version/unknown-type/FROZEN comments done; build-locked OK.
needs-followup (not owned): room-host.self-cancel.test.ts hello {name} lacks rejoin+history; room-state.compat.test.ts join() hellos lack history (l.144) / rejoin (l.127); e2e capture-room-state.ts memoryParticipant hellos lack history; FROZEN comments in both relays.
room-host tests updated + new (negotiation, unknown type, warning, floor relay/direct): 33 pass.
session/room-client/join/collab tests added; build-locked OK; focused vitest 9 files 242 pass; oxlint clean.
needs-followup also: compat-fixtures/wire must be re-captured (`npm run compat:capture -- --in-process`): wire-freshness reports new shapes session.hello.client(.features), room.welcome.host(.features). compat.test.ts it.todo for refused-outdated captures can become real once a below-floor capture exists.
DONE.

## Review (independent reviewer, W11)

Checked against protocol-evolution.md #feature-negotiation, #coordinated-bump, #security-floor and DECISIONS.md.
- All three items are implemented as designed: features.ts (version-policy header, FROZEN legacyProtocolCapabilities, clientFeature, baselineClientFeatures, empty hostFeature/currentHostFeatures, featurePattern, tolerant hostFeatures, helloFloorRefusal as a named check list); per-field tolerant hello schema (requestedRole unknown -> viewer, capabilities filtered to strings <= 64, strippable `client`); ParticipantSession always emits `client`; RoomClientOptions.clientVersion and productVersion passed from collaboration.ts, join.ts and host.ts (hostVersion); welcome.host, RoomParticipant.version, legacy-filtered protocolCapabilities, per-connection feature set; unknown-type vs bad-shape errors; floor refusal placed before the remembered lookup/retire/limit (sealed room.error code 4010, kick 'outdated', host warning); matchesDecision requires a digest on every remote answer (reviewerByInvite special case removed; host-local IPC answers bypass it); reviewer-grant warning.
- Never-bump rules respected: pipeProtocolVersion, SessionChallenge.version, crypto labels and existing capability values untouched. Saved state unaffected (no snapshot change; `returning` stores no features).
- Frozen hello schemas in session.test.ts verified byte-for-byte against `git show 4550694/a7aacab/631e0de:packages/protocol/src/session.ts`. Exhaustive 288-case loop is meaningful.
- File-size rule: features.ts (~90 lines) is imported by session.ts, index.ts and room-host.ts. Not a consolidate task.
- Rebuilt via build-locked.sh (clean). Focused vitest over packages/protocol/src, packages/room-client/src, packages/cli/src/room, join, host, collaboration: owned files all pass; e2e host-resume and saved-room-resume pass; oxlint clean on owned files.
- No code changes made by the reviewer.

Additional needs-followup the implementer's report missed (not owned):
- packages/cli/src/room/room-host.compat.test.ts (2 failures, both 0.4.18 wire captures): the test asserts "takes a granted reviewer's digest-less approval" (around line 170-174, `expect(calls.approvals).toContainEqual(...)`). This is the intended behaviour change of security-floor: the digest-less answer is now refused with "Update MultiCode to answer requests in this room." and onApproval is not called. Update the test name and assertions to expect the refusal (the old hello is still admitted, which the test already checks).
Confirmed the implementer's listed follow-ups still fail as described: room-host.self-cancel.test.ts (1), room-state.compat.test.ts (8), e2e wire-freshness.test.ts (new shapes; re-capture fixtures), capture-room-state.ts hellos need `history: {}`, FROZEN comments in both relays.
Note for approvals/host-engine: a current client that never saw an open request's approval.requested (e.g. evicted from a size-capped transcript) now gets the "Update MultiCode" message rather than being taken at its word; rare, and the spec's intended trade-off.
