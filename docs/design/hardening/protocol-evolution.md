# Hardening spec: protocol-evolution

Validated (design + adversarial challenge). Status per item is the decision field.

## coordinated-bump: One coordinated wire release: version policy, what does not bump, and a rollout order that accounts for auto-publish on merge

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:single-version, ci-release:relay-deploy-guard, compat-harness:wire-fixtures
- **Files:** packages/protocol/src/features.ts, apps/vscode/CHANGELOG.md

**Rationale.** I checked the core claims against the code. They hold:
- SessionChallenge.version is never read: ParticipantSession.receive checks only type and challenge.
- The /v3/ paths and the 'multicode/v3/*' HKDF/AAD labels would fork the network if they changed.
- zod 4.4.3 z.object strips unknown keys. I ran it.
- Every pipe-v3 host from 4550694 to v0.4.18 parses protocolCapabilities with a z.enum and rejects unknown values.
- v0.4.18 RoomClient always sends rejoin and history (history defaults to {}), but no digest.
So the only signals that work are 'gate on features and required fields' and 'never on semver'.

Three corrections to the original spec:
(1) The rollout order was wrong. build-vscode-extension.yml publishes the VSIX on any push to main whose apps/vscode/package.json version has no release yet. So 'merge the 0.5.0 PR, then deploy the Worker, then publish the VSIX' cannot happen in that order. Merging a version bump is the publish. The code also reaches git-clone CLI users the moment it lands on main, version bump or not. So every intermediate merge must itself be safe for every mixed pair.
(2) The claim 'the digest floor must ship with pause/resume because stale cards approve the wrong command' is overstated. chat-model upserts approvals by `approval:${requestId}`, so a new request with a reused Codex id replaces the stale card's text. RoomClient.withDigest also attaches the latest digest seen for that id, not the digest of the card the user clicked. A digest requirement therefore does not by itself stop a stale-card click race for current clients. Binding the answer to the card's own digest is an approvals-cluster change. Requiring digests is still right, because it stops a room-key holder from showing a granted reviewer a doctored request, and it removes a downgrade branch. It is not a reason to hold or weld the Unreleased batch.
(3) The deployed Worker's exact revision is unknown (no deploy guard yet). Compat fixtures must therefore cover both the v0.4.18 Worker, which ignores kick fatal:false, and the HEAD Worker.

**Design.** Write the version policy as a header comment in packages/protocol/src/features.ts:
- pipeProtocolVersion stays 3. SessionChallenge.version stays 3. All 'multicode/v3/*' and 'multicode/v2/*' labels stay as they are.
- The product version (from ci-release:single-version) is informational only. It travels in hello.client.version, welcome.host.version and RoomParticipant.version. Code never branches on it.
- Behaviour is gated only on feature strings or on required hello fields.
- Rules:
  - New server message types and agent-event types must be safe for old clients to ignore, or be sent only to participants whose features include the matching string.
  - New client message types are sent only when welcome.host.features includes the matching string.
  - Never add a value to hello.protocolCapabilities.
  - Relay and host kick reason strings are frozen, because old clients regex them. Add a 'FROZEN: matched by deployed clients' comment next to each one in both relays and in room-host.ts.
  - A relay error control carries `code` if and only if a close with that code follows.

Release contents: close-code-registry, relay-close-codes, client-close-handling, host-close-handling, feature-negotiation, server-message-validation, security-floor and remove-leftover-fields. superseded-host may follow later. The cluster does not need to wait for, or hold back, the Unreleased batch; ship whichever is ready first.

Rollout (the owner runs every deploy or publish step; nothing is deployed by this work):
0. Prerequisites land first: ci-release deploy guard (P2) and single version (P27). Also the compat-harness fixtures, captured from git history rather than from the live service: hello, welcome, history and approval frames from v0.4.18 and HEAD; frozen copies of the v0.4.18 and HEAD sessionHelloSchema and roomClientMessageSchema; frozen copies of the v0.4.18 and HEAD RoomClient close and control decision logic; and relay close/control sequences from the v0.4.18 Worker, the HEAD Worker and the HEAD Node relay.
1. Merge the cluster's PRs to main with apps/vscode/package.json left at its current version. The release job sees an existing release and skips publishing. Git-clone users get the code immediately; the matrix proves every mixed pair.
2. Deploy the Worker from that main commit using the guarded relay:deploy. Watch it for a day. `wrangler rollback` is the rollback.
3. Merge a separate version-bump PR (0.5.0 plus a CHANGELOG section). That merge publishes the VSIX, and auto-update moves VS Code hosts and participants.
4. Git-clone CLIs and self-hosted Node relays follow whenever their owners pull.
5. Optional, in a later release and only if a concrete legacy branch is worth deleting: also require hello.client, which refuses 0.4.18 participants. The legacy close-reason regexes stay indefinitely, because old self-hosted relays and old hosts persist.

Compatibility matrix ('old' means: the v0.4.18 or HEAD Worker, the HEAD Node relay, 0.4.18 or current-main clients, or a pipe-v3 git-clone host back to 4550694):
- Old relay + new client: no `code` on controls, so both decisions take the legacy path. It behaves exactly as today, including old-Worker rate-limit closes staying fatal.
- New relay + old client: reason strings and fatal flags are unchanged, except rate-limit and too-large, which become non-fatal reconnects (benign). 4021 and 4022 closes carry the reasons the old regexes already treat as routine or as a notice.
- Old host + new client: the hello.client key is stripped, and protocolCapabilities holds only the frozen values, so the client is admitted exactly as today. welcome.host is absent, so the client assumes the baseline. All old frames pass the loose guards.
- New host + old client: 0.4.18 is admitted, but its digest-less answers are refused with an update message. Clients at 0.4.17 or older get a sealed fatal room.error plus an outdated kick, which every pipe-era client shows.
- Direct invites: the same as the host rows.

**Compatibility.** Purely additive on every hop. No saved room-state migration: RoomHostSnapshot is unchanged, transcript entries gain only optional fields (room.error.code), and `returning` is untouched. The Worker's Durable Object storage is unchanged. To roll back, reverse the order: the Worker can be rolled back on its own at any time, and new clients and hosts work against the old Worker. Because publishing happens on merge, a bad VSIX is fixed forward with a patch version, not rolled back.

**Tests.** Covered by compat-matrix-tests. Release gate: the 0.5.0 CHANGELOG section states the user-visible effects. 'MultiCode 0.4.17 and older can no longer join rooms hosted with 0.5.0.' 'Reviewers on 0.4.18 must update to approve or answer.' 'Being rate-limited by the relay now reconnects instead of leaving the room.'

## close-code-registry: One close-code table plus two pure decision functions (for controls and for closes) in @multicode/protocol/pipe, with today's regexes kept verbatim as the legacy path

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:wire-fixtures
- **Files:** packages/protocol/src/pipe.ts, packages/protocol/src/pipe.test.ts

**Rationale.** Distinct codes are right, and two additions from the earlier revision are kept. 4022 is needed because the 'reviewer invite replaced' kick must show a notice, while the catch-up kick must stay silent. Sending a non-fatal control instead would make 0.4.18 clients, which have no routine filter, show 'catching you up' as an error. 4007 separates 'full' from 'not found'.

I removed the deferred-fatal-control machinery (closingControl, the 2 s finalize timer, the combined control+close classifier). Its only purpose was to turn the old Worker's 'fatal control + 4008/4009' into a reconnect. The rollout deploys the new Worker before the VSIX, and the Node relay never sent a fatal control for those cases. So the deferral would only ever affect the window before the Worker deploy, and it adds a timer, a new ordering rule and a guess about relay behaviour. Without it, the legacy path is byte-for-byte today's behaviour, which is easier to review and to prove.

The real race (the close handler deciding before earlier frames and controls are processed) is fixed in client-close-handling by chaining the close decision onto receiveTail. That needs no deferral. Splitting the logic into controlDisposition and closeDisposition mirrors the two events the client actually receives, and keeps each function a small table-driven pure function.

**Design.** packages/protocol/src/pipe.ts stays dependency-free, because the Worker imports this subpath.

Close codes:
- `export const closeCode = { hostReplaced: 4000, setupTimeout: 4001, badSetup: 4002, kicked: 4003, notFound: 4004, ended: 4005, binaryOnly: 4006, full: 4007, rateLimited: 4008, tooLarge: 4009, outdated: 4010, tooSlow: 4012, busy: 4013, hostPaused: 4020, catchUp: 4021, reconnect: 4022 } as const`.
- Document that 4020 is host→relay only, that 4000, 4001, 4002 and 4013 are host-socket only, and that 1000 from a host ends the room.

Types:
- HostControl kick becomes `{ t:'kick'; conn; reason; fatal?: boolean; code?: number }`.
- RelayControl and ParticipantControl error become `{ t:'error'; message; fatal?: boolean; code?: number }`, documented as 'code present iff a close with that code follows'.
- `export const fatalKickCodes = [4003, 4005, 4010] as const` and `export const reconnectKickCodes = [4021, 4022] as const` are the allowlists that relays honour.
- `export type KickKind = 'removed' | 'ended' | 'outdated' | 'catch-up' | 'reconnect'`.
- `export function kickControl(conn, reason, kind): HostControl` emits `fatal:false` plus code 4021/4022 for catch-up and reconnect, and code 4003/4005/4010 (no fatal field, meaning the default fatal) for the others. Old relays read only `fatal`, so their behaviour is unchanged.

Messages:
- `export const relayOutdatedMessage` holds the existing exact text, moved here from both relays.
- `export const hostOutdatedMessage = "This MultiCode version is too old for this room's host. Update MultiCode (the extension, or the CLI), then join again."` It must stay under 120 characters and match the legacy fatal regex.
- Move `fatalCloseReason` and `routineCloseReason` here with their patterns unchanged.

Decision functions:
- `export type Disposition = { kind: 'fatal' | 'reconnect' | 'routine' | 'notice' | 'ignore'; message?: string; code?: number; outdated: boolean }`.
- `export function controlDisposition(control: { message: string; fatal?: boolean; code?: number }): Disposition`.
  - Coded: classify by the table. A fatal code gives fatal, with outdated set for 4010. Any other code gives ignore, because the close that follows decides.
  - Uncoded: today's logic verbatim. fatal plus a routine-regex match gives ignore. fatal gives fatal. Non-fatal gives notice.
- `export function closeDisposition(close: { code: number; reason: string }): Disposition`.
  - Codes with one meaning on every relay and host generation are decided by the table. Fatal: 4004, 4005, 4006, 4007, 4010. Routine: 4021. Reconnect with a notice of the reason: 4022, 4008, 4009, 4012.
  - Every other code, including 4003, 1001, 1006, 1008, 1012 and 1013, takes `legacyCloseDisposition`, which is today's logic verbatim. A reason matching the fatal regex gives fatal. Otherwise a reason matching the routine regex gives routine. Otherwise a non-empty reason gives reconnect with a notice, and an empty one gives a silent reconnect.
  - Export legacyCloseDisposition for the compat tests.
- `export function isRoomGoneClose(code: number | undefined, message: string): boolean` returns true for code 4004 or 4005, or when /room has closed|credentials are invalid|room not found/i matches. That regex is moved here from transports.ts and host.ts unchanged.

**Compatibility.** Types are additive. Old hosts, clients and relays ignore the JSON `code` field, since none validates strictly. Without codes, both functions reduce exactly to today's RoomClient behaviour (the compat test pins that against a frozen copy). New close codes 4007, 4012, 4021 and 4022 fall in the 3000–4999 range that both the Workers runtime and ws accept. Old clients treat them by reason regex, and the reasons are frozen.

**Tests.** New packages/protocol/src/pipe.test.ts, table-driven.

Rows for the new relay: every code, with and without a coded control.

Legacy rows, from compat-harness sequences recorded from the v0.4.18 Worker, the HEAD Worker, the HEAD Node relay and an old DirectTransport:
- An uncoded fatal control 'The host reconnected; catching you up' gives ignore, and its 4003 close gives routine.
- An uncoded fatal control 'Rate limit exceeded' gives fatal (unchanged from today).
- Close 1001 'The host ended the room' gives fatal.
- Close 1008 'Rate limit exceeded' gives reconnect with a notice.
- Close 4003 'The host replaced the reviewer invite' gives reconnect with a notice.
- Close 1012 'The host is restarting' gives reconnect with a notice.
- Close 1006 with an empty reason gives a silent reconnect.

Property test: for every uncoded input, the result equals the frozen HEAD RoomClient logic.

Also assert:
- hostOutdatedMessage and relayOutdatedMessage both match the fatal regex.
- hostOutdatedMessage is shorter than 120 characters.
- kickControl(…, 'catch-up') has fatal:false.

## relay-close-codes: Both relays adopt the table: distinct codes, `code` on every error control that precedes a close, host-chosen kick codes from an allowlist, rate-limit/too-large/slow become plain reconnect closes, reason strings frozen

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** protocol-evolution:close-code-registry, ci-release:relay-deploy-guard
- **Files:** packages/relay/src/server.ts, packages/relay/src/server.test.ts, packages/relay/src/conformance.ts, apps/relay-worker/src/index.ts

**Rationale.** Verified:
- The Worker already has distinct codes, but treats rate-limit and too-large as fatal (dropParticipant → refuse).
- The Node relay uses 1001, 1003, 1008, 1009 and 1013, and a fatal control plus 1001 for 'The host did not reconnect' and 'The relay is restarting'.
- Both use 4003 for every kick.
- The conformance suite runs against both relays in npm test: server.test.ts, and worker.test.ts under wrangler dev.

One change from the earlier revision: no 'warnAndClose' control for 4008, 4009 and 4012. The close frame already carries the code and the frozen reason, and new clients decide by close code. Adding a non-fatal control would (a) push another frame into a socket we are closing precisely because its buffer is over 4 MiB, (b) send a `t:'error'` to the host socket on a slow host, which RelayTransport turns into a console warning, and (c) break the 'code iff a close follows' rule only to say the same thing twice. Plain closes also match what the Node relay does today, so old clients see no change there.

I dropped the dependency on relay-shared:shared-relay-pieces. The shared constants live in protocol/pipe.ts, which both relays already import. Only a merge-conflict coordination remains.

**Design.** Both relays:
- `refuse(socket, message, code)` sends `{t:'error', message, fatal:true, code}`, then closes with the same code. This covers participant and host refusals.
- Rate limit (4008), too large (4009) and Node's slow reader (4012) close with `socket.close(code, frozenReason)` and send no control.
- Kick handling:
  - When `fatal === false`: close with `message.code` if it is in reconnectKickCodes, else 4021. No control.
  - Otherwise: refuse with `message.code` if it is in fatalKickCodes, else 4003.
- Participant limit uses 4007 (was 4004). Room not found, a closed room and an invalid resume stay 4004.
- Informational error controls that are not followed by a close carry no code. These are 'The host is reconnecting; that message was not delivered.' and 'Invalid data frame'.

Worker (apps/relay-worker/src/index.ts):
- Delete the local `close` table and `outdatedClientMessage`. Import `closeCode` and `relayOutdatedMessage` from @multicode/protocol/pipe.
- dropParticipant takes a disposition per call site: rate limit and too large → plain close; binary only → refuse with 4006; kick → per the rules above.
- closeRoom already uses 4005.

Node relay (packages/relay/src/server.ts):
- PipeRoom.close sends participants refuse(…, 4005) whatever the host code. The host socket keeps the given code (1001 on a relay shutdown, so the host tries to resume, gets 4004 and reports the room lost).
- deliver() closes a slow reader with 4012 and the same reason.
- A text frame from a participant is refused with 4006 (was close 1003). Oversize closes with 4009 (was 1009). Participant rate limit closes with 4008 (was 1008). Host rate limit closes with 4008 (was 1008).

**Compatibility.** Old clients see the same reasons and the same fatal flags, with one exception. On the Worker, rate-limit and too-large become reconnect-with-notice, as they already are on the Node relay. This is benign: the client reconnects with a fresh bucket after 5 s.

Old hosts never send `code`, so the relay derives it from `fatal`, which is today's behaviour. The one loss is the reviewer-invite-replaced kick from a git-clone main host (485e345 or later, before this change): it closes as 4021 and is silent to new clients instead of showing a notice. That is accepted.

Old hosts' request() treats any `t:'error'` as a refusal (unchanged), and their resume regex still matches the unchanged messages. Old hosts on a Node relay now see 4008 instead of 1008 on a host rate limit; they resume on any close anyway.

No Durable Object storage changes. Self-hosted Node relays change only when their operator updates.

**Tests.** Extend packages/relay/src/conformance.ts, run against both relays. Assert the close code, the reason, and whether a control was sent and what it contains:
- A default kick gives 4003 plus a fatal control with code 4003.
- `fatal:false` gives 4021 and no control.
- `fatal:false` with code 4022 gives 4022.
- Code 4010 gives 4010. Code 4005 gives 4005. An unknown code such as 4999 gives 4003. `fatal:false` with code 4003 gives 4021.
- Room not found gives 4004. The participant limit gives 4007.
- A host closing with 1000 gives participants 4005 plus 'The host ended the room'.
- Host-away expiry gives 4005.
- Participant rate limit gives 4008 and no control. Oversize gives 4009 and no control. A text frame gives 4006 plus a fatal control.
- A bad resume token gives the host socket 4004 plus a coded control.
- A create on a resume-only connection gives 4013.
- A second resume gives the previous host socket 4000.
- The legacy paths give 4010.
Keep every existing reason assertion.

Node-only unit tests in packages/relay/src/server.test.ts:
- A slow reader gets 4012.
- RelayServer.close() gives participants 4005 and the host 1001.

## client-close-handling: RoomClient decides each control and each close with the pure functions, decides a close only after earlier frames are processed, and gives the UIs a structured 'outdated' fatal

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** protocol-evolution:close-code-registry
- **Files:** packages/room-client/src/index.ts, packages/room-client/src/index.test.ts, packages/room-client/src/test-host.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, packages/cli/src/join.ts

**Rationale.** The race is real. In ws, the 'close' event can fire while receiveTail is still awaiting onMessage for earlier frames. The current close handler then shows a notice, sets 'reconnecting' and arms a timer before the queued fatal control runs and cancels it, so the user sees a flicker of 'reconnecting' and a stray notice before the fatal.

The fix is to keep the synchronous bookkeeping (this.socket = undefined, so send() returns false) and chain only the decision onto receiveTail. The 2 s finalize timer and the deferral of uncoded fatal controls from the earlier revision are dropped, for the reasons given in close-code-registry. An uncoded fatal control is decided when it arrives, exactly as today.

The structured `outdated` flag matters even though no 0.5 client will be refused by a 0.5 host. The client that will see a future floor raise is the one shipping now, so the update action has to exist before it is needed.

I dropped the earlier plan to reword the reviewer-refused notice from welcome.host.features. Git-clone main hosts (485e345 and later) have reviewer invites but no welcome.host, so 'absent features means no reviewer invites' would mislabel them. Today's either/or text is accurate.

The dead /host connection interrupted/ branch is confirmed dead. That text was only ever produced locally by collaboration.ts, and connectionNotice already resets the checkpoint transfer on host-away.

**Design.** packages/room-client/src/index.ts:
- Delete the local regexes. Keep exporting `isFatalCloseReason` as a thin wrapper over the protocol regex. It has no external users, but removing an export is needless churn.
- receiveControl:
  - Validate the shape first: an object with a string `t`. For 'host', status must be 'away' or 'back' and waitMs a finite number or absent. For 'error', message must be a string, fatal a boolean or absent, and code an integer or absent. Ignore anything else, with diagnostic 'relay.control_invalid'.
  - Then apply controlDisposition. fatal → `this.fatal(message, { code, outdated })`. notice → notice. ignore → nothing.
- Close handler, synchronous part (unchanged): if the closed socket is not the current one, return. Otherwise set socket and session to undefined and record a diagnostic.
- Close handler, decision: `this.receiveTail = this.receiveTail.then(() => this.decideClose(code, reason))`. decideClose returns at once if the client is stopped. Otherwise it calls closeDisposition:
  - fatal → fatal(message, { code, outdated }).
  - routine → status 'reconnecting' and schedule the reconnect.
  - reconnect → a notice if there is a message, then reconnect.
  - The reconnect timer is armed only inside decideClose.
- A sealed `room.error` with fatal:true still goes fatal immediately, because it is end-to-end authenticated. Its optional `code` passes through, with outdated = code === 4010.
- `onFatal?: (message: string, info?: { code?: number; outdated: boolean }) => void | Promise<void>`. Existing callers still compile.
- The `RoomClientNotice` error variant gains an optional `code`.

UI wiring:
- apps/vscode/src/collaboration.ts: fatalRoomError(message, info). When info?.outdated, show `vscode.window.showErrorMessage(message, 'Update MultiCode')`, and run `workbench.extensions.action.checkForUpdates` when it is chosen. Delete the /host connection interrupted/ branch in receive().
- packages/cli/src/join.ts onFatal: when outdated, add 'Update with `git pull && npm run setup:cli`, or update the VS Code extension.'

**Compatibility.** Without codes, decisions match today's. The only ordering change is that a close decision now runs after every frame and control received before it. That is strictly more correct: nothing is lost, and the generation check already discards later frames. The onFatal signature change is additive and optional.

**Tests.** Extend packages/room-client/src/test-host.ts so a test can send arbitrary text controls and close with any code and reason. Then, in packages/room-client/src/index.test.ts:
- Close 4021 gives a silent reconnect: statuses go reconnecting → connected, with no notice.
- 4022 gives one notice, then a reconnect.
- A coded fatal control plus 4010 gives exactly one onFatal, with outdated:true.
- Legacy: an uncoded fatal 'The host reconnected; catching you up' plus 4003 gives a silent reconnect.
- Legacy: an uncoded fatal 'Rate limit exceeded' plus 4008 gives fatal (unchanged).
- Legacy: 1001 'The host ended the room' with no control gives fatal.
- Ordering: the test host delays onMessage (a slow async handler), then sends a fatal control and closes with 1006. Expect no 'reconnecting' status and no notice before onFatal.
- A sealed room.error with fatal and code 4010 just before the close gives exactly one onFatal, with outdated:true.
- Malformed controls (`{t:'host', status:'x'}`, `{t:'error'}` with no message, an array) are ignored with a diagnostic.
- The existing wrong-secret and oversize tests stay unchanged.

In apps/vscode/src/collaboration.test.ts: the outdated fatal shows the update action, with the vscode stub's showErrorMessage spied.

## host-close-handling: Host side: kicks carry a KickKind, transports map it to codes, and the resume loop and host.ts share one isRoomGoneClose helper

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** protocol-evolution:close-code-registry
- **Files:** packages/cli/src/room/room-host.ts, packages/cli/src/room/transports.ts, packages/cli/src/host.ts, packages/cli/src/room/room-host.test.ts

**Rationale.** Verified:
- transports.ts:200 and host.ts:477 duplicate the same regex.
- RelayTransport.request rejects with only the reason text, losing the code.
- DirectTransport closes with 1001, 1003, 1008, 1013 and 4004.

Two changes from the earlier revision:
(1) The 2 s 'wait for the close after an uncoded error control' in request() is removed. Resume refusals use a frozen reason that the regex matches on every relay generation, and new relays put the code on the control. So code-or-regex is already sufficient, without a new timer.
(2) The 4000 'superseded' handling moves to its own item (superseded-host). That keeps this item independent of host-engine:hosted-room. 4000 already has one meaning on every relay generation, so that fix never needed the new registry anyway.

The 'Replaced by a newer connection' kick becomes catch-up (non-fatal). Today it is fatal, but the client it targets has already replaced that socket, so the change only stops new relays from sending a pointless fatal control.

**Design.** RoomTransport.kick(conn, reason, kind: KickKind = 'removed') replaces the `fatal?: boolean` parameter.

Call sites in packages/cli/src/room/room-host.ts:
- resync → 'catch-up'.
- 'Replaced by a newer connection' → 'catch-up'.
- setReviewerInvite → 'reconnect'.
- close() → 'ended'.
- Handshake timeout, invalid key and invalid handshake → 'removed'.
- Participant limit → 'removed'. Its sealed room.error gains `code: 4007`.
- RelayTransport.reopen's kicks → 'catch-up'.

RelayTransport (packages/cli/src/room/transports.ts):
- kick sends kickControl(conn, reason, kind).
- request() rejects with `class RelayRefusal extends Error { readonly code?: number }`. The code comes from the control's `code`, or from the close code when the socket closes without a control.
- resume() breaks when isRoomGoneClose(error.code, error.message), or when code === 4010. Everything else retries with backoff, as today.

DirectTransport:
- kick, fatal kinds: send `{t:'error', message, fatal:true, code}`, then close with that code.
- kick, catch-up and reconnect: close with 4021/4022 and send no control.
- close() closes with 4005 and sends a fatal coded control (was 1001 with no control).
- pause() stays 1012 'The host is restarting', which the legacy path treats as a reconnect with a notice.
- The participant limit sends a coded control and closes with 4007.
- Text frames close with 4006 after a fatal control. Rate limit closes with 4008. A slow reader closes with 4012.

packages/cli/src/host.ts: the reopen catch uses `isRoomGoneClose(error.code, error.message)` instead of its own regex.

**Compatibility.** Old relays ignore `code` and still receive fatal:false for catch-up and reconnect kicks, so their behaviour is unchanged. New relays need no cooperation from old hosts. Old clients of a direct host see the same reasons. 'The host ended the room' now arrives with a fatal control plus 4005; old clients handle it either through the control or through the regex. The loopback composite transport (host-engine and loopback clusters) must forward `kind` unchanged.

**Tests.** In packages/cli/src/room/room-host.test.ts, against both the in-process RelayServer and DirectTransport:
- resync gives participants 4021 and a silent RoomClient reconnect.
- setReviewerInvite gives 4022 and one notice.
- RoomHost.close gives 4005 and onFatal with 'The host ended the room'.
- A participant limit gives a sealed room.error with code 4007.
- Resuming against a relay that has dropped the room stops after one attempt.
- Against a minimal fake legacy relay that sends an uncoded refusal control with the frozen text and closes with 1008, resume also stops after one attempt, via the regex.

Unit-test isRoomGoneClose in pipe.test.ts.

## superseded-host: A hosted relay socket closed with 4000 (another host resumed this room) stops auto-resuming instead of ping-ponging, and leaves room-state alone

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** host-engine:hosted-room
- **Files:** packages/cli/src/room/transports.ts, packages/cli/src/host.ts, packages/cli/src/room/room-host.test.ts

**Rationale.** Verified:
- RelayTransport.adopt resumes on any close.
- Both relays, in every generation, close the previous host socket with 4000 only when another connection resumes with the token.
- A host never resumes while its own socket is open, so a 4000 on the current socket always means another resumer.

Today two live hosts kick each other on every resume. Each resume also runs resync, which bounces every participant. The checkout lease (resumeDirectHostedWorkspace waits on a live pid and its control socket) makes two hosts on one checkout rare, so this is an edge-case fix. That is why it is split out and sequenced after HostedRoom.

Alternative considered: keep ping-ponging as resilience against someone who stole the resume token. It does not protect the room: the thief cannot complete the end-to-end handshake either way, and the ping-pong keeps every participant churning. The owner can always re-run `--resume` deliberately.

The superseded host must neither forget() nor saveNow(). The other host owns room-state.json now, and either write would clobber or delete its state.

**Design.** transports.ts:
- In adopt's close handler, when the close code is 4000: set `this.superseded = true` and call the lost handlers with `new RoomSuperseded()`, an exported Error subclass. Do not resume.

host.ts, via the HostedRoom shutdown modes from host-engine:
- A new shutdown mode, 'superseded'. It logs 'Another MultiCode host took over room X; this one is stopping. Its changes stay in the checkout.'
- It stops the agent, the watchers and IPC.
- It skips forget(), saveNow(), room.close() and relay close/pause.
- It releases the checkout lease only if this run owns it. releaseDirectCheckoutLease already checks the nonce; verify that and test it.
- It emits a session status, 'resume-failed' with reason 'another host took over'.

**Compatibility.** This affects only new hosts. Relays and clients are unchanged.

**Tests.** In packages/cli/src/room/room-host.test.ts or a transports test: two RelayTransports resume the same room on an in-process RelayServer. The first receives RoomSuperseded exactly once, the resume count stays at 1, and no further 4000 closes occur within the backoff window.

A host.ts-level test, through HostedRoom: a superseded shutdown leaves room-state.json byte-identical and does not release the other run's lease.

## feature-negotiation: Open-ended features: strippable hello.client {version, features}, per-field tolerant parsing on new hosts, welcome.host {version, features}, RoomParticipant.version, and a minimal feature registry

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:single-version, compat-harness:wire-fixtures
- **Files:** packages/protocol/src/features.ts, packages/protocol/src/session.ts, packages/protocol/src/index.ts, packages/protocol/src/session.test.ts, packages/room-client/src/index.ts, packages/cli/src/room/room-host.ts, packages/cli/src/host.ts, packages/cli/src/room/room-host.test.ts, apps/vscode/src/collaboration.ts, packages/cli/src/join.ts

**Rationale.** The core design holds, and I verified it:
- Every pipe-v3 host rejects unknown protocolCapabilities.
- z.object strips unknown keys, so a new top-level `client` key is the only way to add client features without locking out old hosts.

Changes from the earlier revision:
(1) The version is supplied by the caller (RoomClientOptions.clientVersion and RoomHostOptions.hostVersion) rather than read inside @multicode/protocol. The protocol package has no product version (package.json says 0.1.0, and the CLI hard-codes 0.2.0), and ci-release:single-version injects the version at the app level.
(2) Parsing is tolerant per field and per element, so one malformed feature string or version does not silently drop the whole `client` object or all capabilities.
(3) An unknown requestedRole maps to 'viewer', the least privilege, instead of being caught to undefined. Undefined means the prompter default, so a future client asking for some narrower role would otherwise be given more rights than it asked for.
(4) agent.ts and RoomParticipant.protocolCapabilities stay as they are. Every existing gate reads a legacy capability, and those are still sent, so no participantHas plumbing is needed until a new client feature has a consumer. The host keeps the merged set on the connection for future gates and for the digest warning.
(5) The host feature list starts minimal. Every listed string is a permanent commitment, so list only strings some client checks. At 0.5.0 nothing checks any (the reviewer-notice rewording was dropped), so ship `currentHostFeatures` containing only strings that later clusters add with their consumers (agent.status, the typed approval request, loopback host commands). Each cluster adds its own string. Shipping the field now, empty, is what lets those clusters rely on it.

**Design.** packages/protocol/src/features.ts (new, re-exported from index):
- `export const legacyProtocolCapabilities = ['agent-config-v1','generic-tools-v1','structured-input-v1','workspace-mirror-v1'] as const`, documented 'FROZEN: hosts before 0.5 reject anything else'. ProtocolCapability is derived from it.
- `export const clientFeature = { decisionDigest: 'decision-digest-v1' } as const`.
- `export const baselineClientFeatures = [clientFeature.decisionDigest]`: features every RoomClient supports. Per-app features (mirror, structured input) stay with each app.
- `export const hostFeature = {} as const` and `export const currentHostFeatures: readonly string[] = []`, to be extended by later clusters.
- `export function hostFeatures(welcome): ReadonlySet<string>` returns an empty set when welcome.host is absent, meaning the pipe-v3 baseline.
- `export const featurePattern = /^[a-z0-9][a-z0-9.-]{0,63}$/`.

packages/protocol/src/session.ts sessionHelloSchema:
- protocolCapabilities becomes a tolerant array: `z.array(z.unknown()).max(32).optional().catch(undefined)`, transformed to the strings of at most 64 characters.
- requestedRole becomes `z.unknown().optional()`, transformed: undefined → undefined; 'viewer' or 'participant' → itself; anything else → 'viewer'.
- New `client: z.object({ version: z.string().max(32).regex(/^[0-9A-Za-z.+-]+$/).optional().catch(undefined), features: z.array(z.unknown()).max(64).optional().catch(undefined) }).optional().catch(undefined)`. features is transformed to the unique strings that match featurePattern. These transforms run only on the host, so they are safe; no digest covers hellos.
- `ParticipantHelloFields` gains `client?: { version?: string; features?: string[] }`. ParticipantSession always emits `client: { ...(version ? { version } : {}), features: unique([...baselineClientFeatures, ...(client.features ?? [])]) }`. protocolCapabilities is still emitted exactly as given, and the type guarantees it holds only legacy values.

packages/room-client/src/index.ts: RoomClientOptions gains `clientVersion?: string` and passes it into the hello's client field. collaboration.ts and join.ts pass the product version from ci-release.

packages/cli/src/room/room-host.ts:
- RoomHostOptions gains `hostVersion?: string`. host.ts passes it.
- admit():
  - `features = new Set([...protocolCapabilities, ...(hello.client?.features ?? [])])` is stored on the admitted connection.
  - RoomParticipant.protocolCapabilities is the legacy-filtered subset, as today.
  - Set `RoomParticipant.version = hello.client?.version` when it is present.
- The welcome gains `host: { ...(hostVersion ? { version: hostVersion } : {}), features: [...currentHostFeatures] }`.
- received(): when the parse fails and `value.type` is a string that is not one of roomClientMessageSchema's types, reply with room.error "This room's host runs an older MultiCode and can't do that yet." Keep 'Invalid room message' for a known type with a bad shape.

packages/protocol/src/index.ts: RoomParticipant gains `version?: string`. The room.welcome type gains `host?: { version?: string; features: string[] }`.

**Compatibility.** Old host + new client: the `client` key is stripped and protocolCapabilities holds only frozen values, so the hello is admitted exactly as today. That is proven against the frozen v0.4.18 and HEAD schemas.

New host + old client: there is no `client`, so features = protocolCapabilities. Old clients ignore welcome.host and RoomParticipant.version, because they do not validate.

The requestedRole change affects only malformed or future values; both real values behave exactly as today.

No snapshot change: `returning` stores no features, which are re-derived from each hello.

**Tests.** packages/protocol/src/session.test.ts:
- The new schema accepts unknown protocolCapabilities and features, drops malformed elements individually, drops a malformed version without losing features, and maps requestedRole 'reviewer' (or 42) to 'viewer'.
- Critical: the FROZEN v0.4.18 and HEAD sessionHelloSchema (compat-harness fixtures) parse a hello produced by the new ParticipantSession for every combination of protocolCapabilities that collaboration.ts and join.ts can produce, with and without a reviewer, rejoin and history.
- Property test (fast-check if it is already a dependency, otherwise an exhaustive loop over the small field space): for every legal ParticipantHelloFields, both frozen schemas parse the emitted hello.

room-host.test.ts:
- The welcome carries host.version and host.features.
- participant.joined carries version.
- A hello whose client.features contains unknown strings is admitted.
- An unknown client message type gets the 'older MultiCode' error.
- A known type with a bad shape still gets 'Invalid room message'.

## server-message-validation: Validate host→participant messages in RoomClient with loose, non-transforming per-type guards that require only fields every pipe-v3 host sends; drop invalid messages and history entries without touching originals

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** compat-harness:wire-fixtures
- **Files:** packages/protocol/src/server-messages.ts, packages/protocol/src/server-messages.test.ts, packages/protocol/src/index.ts, packages/room-client/src/index.ts, packages/room-client/src/index.test.ts, apps/vscode/src/chat-model.test.ts, packages/cli/src/session-model.test.ts

**Rationale.** Verified: session.ts casts frame.m to RoomServerMessage, and collaboration.ts receive() dereferences `message.event.type.endsWith` unguarded. So any room-key holder can crash a participant's message handling.

Verified with zod 4.4.3: z.looseObject keeps unknown keys but returns a new object. The design must therefore forward the original value, not the parse output, or digests change. That was already in the spec and is correct.

Additions:
(1) Which fields a guard may require is a compatibility contract, not a judgement call. A guard may require only fields that exist in 4550694's RoomServerMessage and AgentEvent, the first pipe-v3 host. I checked: the welcome envelope, the participant, prompt and checkpoint messages, and the AgentEvent shapes the reducers dereference are all unchanged since then. Git-clone hosts can lag indefinitely, and fixtures recorded only from v0.4.18 would not catch a guard that is too strict for an older host.
(2) The real goal is 'reducers never throw on a message that passes the guard'. The original test plan only checked that valid fixtures pass. I add a test that feeds minimal guard-passing messages (required fields only, every optional field absent) into the actual reducers.
(3) trackHistory itself dereferences `message.entries.map` and `Math.max(...seqs)` on unvalidated input. Seq tracking must be defensive: finite, safe, non-negative integers only.

**Design.** packages/protocol/src/server-messages.ts (new, exported from index):
- `roomServerMessageGuards: Record<RoomServerMessage['type'], z.ZodType>`, built only from z.looseObject. Enums are z.string(). Optional fields are validated only when present. `seq` is optional and, when present, a safe non-negative integer.
- Required fields:
  - room.welcome: roomId and selfId (strings); participants, queue and collabHistory (arrays); activePrompt, latestDiff and latestCheckpoint (object or null).
  - room.history: epoch (string), entries (array), done (boolean).
  - participant.joined: participant { id, name (strings), capabilities (string[]), host (boolean) }.
  - participant.left, participant.capabilities, participant.syncing and participant.synced: participantId (string). capabilities, when the type has it, is a string[].
  - prompt.queued, prompt.updated, prompt.steered and prompt.started: prompt { promptId, participantName, text (strings) }. prompt.removed: promptId.
  - agent.config: config { provider, displayName (strings), models (array), capabilities (object) }.
  - agent.event: event, a looseObject with a string `type`, plus a refinement table keyed by event type that covers exactly what the chat-model, session-model and join printRoomMessage reducers dereference unguarded:
    - text on message and reasoning delta and completed events;
    - itemId on command.* and tool.*;
    - turnId on turn.*;
    - items (an array of objects) on plan.updated;
    - requestId (string or number) and details (object) on approval.requested;
    - requestId (string) and questions (an array of { id, question, options: array }) on input.requested.
    Unknown event types pass.
  - workspace.diff: diff.text (string).
  - workspace.checkpoint.*: the existing descriptor and chunk zod schemas, wrapped loose.
  - collab.event: event { id, kind, payload (strings) }.
  - room.usage: usage (array).
  - room.error: message (string), optional fatal (boolean), optional code (integer).
- `export function checkRoomServerMessage(value: unknown): { ok: true; message: RoomServerMessage } | { ok: false; type?: string; issue: string }`. On success it returns `value` itself, cast. `issue` is the zod path only, never content.
- `export function checkHistoryEntries(entries: unknown[]): TranscriptEntry[]` keeps, in order, each entry that is { seq: safe integer, at: finite number, message } where message passes and is not room.history or room.welcome. Entry objects are kept by identity.

packages/room-client/src/index.ts receiveFrame, for each message:
1. If it is not a non-null object with a string `type`, drop it with diagnostic 'message.invalid'.
2. Run a defensive trackHistory over the raw seq values. For room.history, use the seqs of array entries only, ignore non-integer seqs, and fold the maximum with a loop instead of spreading.
3. checkRoomServerMessage. On failure, diagnostic('message.invalid', { type, issue }) and drop.
4. For room.history, pass `{ ...message, entries: checkHistoryEntries(message.entries) }`.
5. Continue as today: fatal room.error, trackDecisions, onMessage.
Unknown top-level types are dropped after their seq is tracked.

This stays in RoomClient. Every production consumer goes through it, including the VS Code host's own view and the future loopback client. When the room-reducer cluster moves the reducers into protocol/room-state, the guards and the reducer test move alongside.

**Compatibility.** New client + old host: guards require only fields that every pipe-v3 host has sent since 4550694, which is enforced by fixtures plus a static check (see tests). Fields added later (epoch, history, host, agentConfig, usage, promptLimit, truncated, typed approval `request`, agent.status) are optional or ignored.

New host + old client: no change.

No wire change, and digests are unchanged because the original objects are forwarded.

**Tests.** packages/protocol/src/server-messages.test.ts:
- Every golden frame from every recorded host version (v0.4.18 and HEAD from compat-harness) is ok.
- Static compat check: build each guard's required-field list and assert each path exists in a fixture synthesised from 4550694's type definitions. These are minimal messages checked in by hand once, with a comment naming the commit.
- Identity: the returned message is the very same object as the input.
- An approval.requested with extra unknown fields keeps the same decisionDigest after the check.
- Unknown agent-event types pass. Unknown top-level types fail.
- These fail: agent.event without event; room.history with entries that is not an array; a participant without id; approval.requested whose details is a string; input.requested whose questions is not an array.
- A history chunk with one malformed entry keeps the others in order and by identity.

Reducer safety test (new), in apps/vscode/src/chat-model.test.ts and packages/cli/src/session-model.test.ts: for every message type and every agent-event type, construct the minimal guard-passing message and feed it to the reducer. Assert it does not throw.

packages/room-client/src/index.test.ts:
- The test host sends a malformed agent.event, then a valid one. onMessage receives only the valid one, the connection stays up, and one diagnostic is emitted.
- An unknown message type with seq 7 is dropped, and the reconnect hello asks for history after 7.
- A room.history whose entries is a string does not throw.

## security-floor: Presence-based floor: refuse hellos without rejoin+history with a coded outdated refusal, require digests on every remote answer, and warn the host when granting review to a client that can't send them

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** protocol-evolution:close-code-registry, protocol-evolution:host-close-handling, protocol-evolution:feature-negotiation
- **Files:** packages/protocol/src/features.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts

**Rationale.** Verified:
- matchesDecision (room-host.ts:602) accepts any digest-less answer from a non-invite reviewer.
- Every RoomClient since this branch attaches a digest (withDigest).
- v0.4.18 sends rejoin and history but no digest.
- 0.4.16 and older clients send neither, and they show both a fatal sealed room.error (pre-accept d: frames are delivered as messages) and a fatal relay control.

Corrected rationale for requiring digests. The protection that matters is against a room-key holder broadcasting a doctored approval.requested for a real request id to a host-granted reviewer. The reviewer's client then digests the doctored text, and the host refuses the answer. A digest-less 0.4.18 reviewer has no such protection.

The stale-card-after-restart argument is weaker than claimed. Cards are upserted by requestId, and withDigest attaches the latest digest for that id rather than the one on the card that was clicked, so a click race remains even with digests required. Fully closing it needs digests bound to the card in the UI. I flag that to the approvals and room-reducer clusters; it is not part of this item. (Done since: see [HOST-IDENTITY.md](../HOST-IDENTITY.md#answers).)

I dropped the dependency on approvals:settle-cancelled-approvals. The code is independent, and only the old rationale linked them. I added a dependency on host-close-handling, because the refusal uses kick kind 'outdated'.

The floor is enforced per action for 0.4.18 (it can join, watch and prompt, but not answer), so a host update does not force every participant to upgrade the same day.

**Design.** packages/protocol/src/features.ts:
- `export function helloFloorRefusal(hello: SessionHello): string | undefined` returns hostOutdatedMessage when `!hello.rejoin || !hello.history`.
- Write it as a named list of checks, so the next raise is one line.
- Note that `rejoin` must be present but need not verify. A failed proof already means 'no rejoin key' downstream and is treated as today.

packages/cli/src/room/room-host.ts admit():
- Immediately after acceptHello succeeds, before the `remembered` lookup, any retire-old-connection kick, and the participant-limit check:
  - If the hello is refused: `transport.send(conn, channel.seal({ type:'room.error', message, fatal:true, code: closeCode.outdated }))`, delete the connection, `kick(conn, message, 'outdated')`, then `onWarning(\`Turned away ${hello.name}: their MultiCode is too old for this room.\`)`. Return.
- matchesDecision becomes:
  `if (digest !== undefined && this.decisionDigests.get(key) === digest) return true; fail(digest === undefined ? 'Update MultiCode to answer requests in this room.' : "That request is no longer open, or isn't the one the agent made. Nothing was answered."); return false;`
  The reviewerByInvite special case and its 'taken at their word' comment go away. Host-local answers (TUI stdin, IPC in host.ts:392) do not pass through matchesDecision and are unaffected.
- setParticipantCapabilities: when 'reviewer' is newly granted to a connection whose stored feature set lacks 'decision-digest-v1', call `onWarning(\`${name} runs an older MultiCode and can't approve or answer until they update.\`)`. The VS Code host shows this through its existing warning path.

Follow-ups for host-engine, not in this item: delete resync's 'older clients stay and get the backlog' branch and the no-history welcome path, since every admitted connection now has history.

**Compatibility.** Participants on 0.4.17 or older are refused with a message every pipe-era client shows. On new relays it is a coded 4010 fatal control. On old relays the kick becomes 4003 plus a fatal control, still fatal and still matching 'update multicode'. The sealed room.error also arrives first.

0.4.18 participants can still join, watch and prompt; only their answers are refused, with an update message.

Old hosts are unaffected.

No state migration: `returning` stays keyed by rejoinKey.

**Tests.** room-host.test.ts:
- Change the test Participant helper to default to `rejoin: newRejoinIdentity(), history: {}`, so existing tests keep their meaning.
- A hello without rejoin, and a hello without history, each get a sealed room.error with fatal and code 4010. The in-process RelayServer closes the socket with 4010. The participant is never announced, and a remembered participant's live connection is not retired.
- A v0.4.18-shaped hello (compat fixture: rejoin and history, no client) is admitted.
- approval.resolve and input.resolve without a digest, from a host-granted reviewer, are refused with the update message, and the adapter's resolveApproval/resolveInput is not called.
- A correct digest is accepted.
- A doctored-display case: the client digests a forged event for the same id, and the host refuses it.
- Granting reviewer to a participant without 'decision-digest-v1' emits the warning. Granting it to one that has the feature does not.
- The existing test 'A client that predates history gets none' becomes a refusal test.

## remove-leftover-fields: Remove the superseded-plan leftovers (CollaborationEvent transactionId/partIndex/partCount, the 'pending-conflict' status checks)

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/alerts.ts, packages/cli/src/room/room-host.ts

**Rationale.** Verified:
- The three fields are only declared (protocol/index.ts:386-388).
- 'pending-conflict' appears only in two checks (room-host.ts:254, alerts.ts:61), and no adapter in 4550694, v0.4.18 or HEAD emits it.
- Codex turn statuses come from app-server (completed, interrupted, failed), and Claude's come from SDK result subtypes.

They mislead whoever designs fragmentation (P4). This is a type-only change with no effect on the wire.

**Design.** - Delete the three optional fields from CollaborationEvent.
- room-host.ts: `if (event.type === 'turn.completed') { this.activePrompt = null; this.dispatchNext(); } else if (event.type === 'agent.exited') { this.activePrompt = null; }`.
- alerts.ts: drop the `event.status !== 'pending-conflict'` clause.
- The guards in server-messages.ts are loose, so a stray field is still accepted.

**Compatibility.** No host has ever sent these fields or that status, so dispatch and alert behaviour is unchanged. Coordinate with the room-reducer cluster if it moves alerts.ts.

**Tests.** The existing alerts.test.ts and room-host.test.ts. tsc proves there are no remaining readers.

## compat-matrix-tests: Version-skew tests for this bump: old relays, hosts and clients simulated from recorded fixtures and frozen decision logic, in both directions

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:wire-fixtures, protocol-evolution:close-code-registry, protocol-evolution:relay-close-codes, protocol-evolution:client-close-handling, protocol-evolution:host-close-handling, protocol-evolution:feature-negotiation, protocol-evolution:server-message-validation, protocol-evolution:security-floor
- **Files:** packages/protocol/src/compat.test.ts, packages/room-client/src/compat.test.ts, packages/cli/src/room/compat.test.ts, packages/relay/src/conformance.ts

**Rationale.** The matrix must be proven by tests. Two corrections from the earlier revision:
(1) There are two 'old client' behaviours, not one. v0.4.18 has no routine filter on fatal controls, and its routine regex lacks 'The host restarted'. Current main (what git-clone users run now) has both. 'Old client' tests must run both frozen algorithms.
(2) There are two possible deployed Workers. The v0.4.18 Worker ignores kick fatal:false; the HEAD Worker honours it. The deploy revision is unknown until the ci-release guard exists, so the legacy-relay double must cover both.

**Design.** Using compat-harness fixtures (frozen v0.4.18 and HEAD schemas, golden frames, frozen copies of both RoomClient decision algorithms, recorded relay sequences):
(1) Old host + new client. A fixture-replay 'old host' parses hellos with each frozen sessionHelloSchema and answers with recorded welcome, history and approval frames. A new RoomClient is admitted, every frame reaches onMessage with no 'message.invalid' diagnostics, and its approval answer carries the digest the recorded frame implies.
(2) New host + old clients. Feed the new RoomHost hellos shaped like v0.4.18 (rejoin, history, no client) and v0.4.16 (neither), sealed by a ParticipantSession configured to mimic them. Expect admission and refusal respectively. Expect the refusal text to be fatal under both frozen client algorithms. Expect a 0.4.18 approval answer without a digest to be refused.
(3) Old relays + new client and host. A 'legacy relay' test double runs in two modes:
  - v0.4.18 Worker: every kick gets a fatal control plus 4003; rate limit gets a fatal control plus 4008.
  - HEAD Worker and Node: a fatal:false kick gives 4003 with no control; Node uses 1001, 1008 and 1013.
  Drive RoomClient and RelayTransport end to end through resync, reviewer-invite replacement, room end and resume refusal.
(4) New relays + old clients. In the conformance suite, for every scenario, compute each frozen old-client algorithm's outcome on the new relay's observed control and close, and assert it equals that algorithm's outcome on the recorded HEAD-relay sequence for the same scenario. The listed exceptions are Worker rate limit and too large, which become reconnects.

**Compatibility.** Tests only.

**Tests.** This item is the tests. They run in npm test on every PR; the Worker cases run under wrangler dev, as worker.test.ts already does.

## drop-version-number-bumps: Do not bump pipeProtocolVersion, SessionChallenge.version, or the v3/v2 crypto labels; do not advertise features in the challenge or from the relay

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** Verified:
- No client reads SessionChallenge.version: ParticipantSession.receive checks only type and challenge. Raising it signals nothing.
- pipeProtocolVersion is in the /v3/ paths of both relays, DirectTransport and every invite URL. Bumping it would refuse every lagging host and client, or force both path families to be served.
- The HKDF and AAD labels are key material; changing them partitions every room.
- Advertising host features in session.challenge, or a relay `{t:'relay', features}` announcement, is unnecessary. The strippable hello.client removes any need to tailor the hello, coded controls plus new-only close codes identify new relays on each close, and welcome.host carries host features after admission.
The floor is expressed as required hello fields (security-floor), which is exact and immune to wrong version strings (the CLI reports 0.2.0 inside VSIX 0.4.18).

**Design.** No code. Record the decision in the features.ts header comment (coordinated-bump), so a later contributor does not 'helpfully' bump these.

**Compatibility.** Keeps every deployed host, client and relay on the same paths and keys.

**Tests.** None.

