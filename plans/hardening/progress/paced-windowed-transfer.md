# paced-windowed-transfer progress

- [x] 1 read code. Design notes:
  - RoomTransport optional: kind, connected, bufferedAmount(conn?), bulkDelayMs, onOutage(handler(affects)), partFor(conn) (composite lanes)
  - RoomHost keeps publishWorkspaceCheckpoint(checkpoint,target?,{windowed?}) as wrapper over announce/send (e2e scenario + checkpoint-publisher use it); windowed defaults to conn's last request flag, so publisher/hosted-room need no change
  - receiver: start accepted if applied < seq <= requested; leftovers ignored w/ diagnostic; integrity/out-of-order -> reset+re-request once
  - feature-registry string (features.ts) not owned -> needs-followup
- [x] 2 protocol: windowed on request, progress message, descriptor transferId/window/ackEvery, constants + tests
- [x] 3 transports: kind, bufferedAmount, connected, hostBudget shadow, bulkDelayMs, onOutage + tests
- [x] 4 checkpoint-sender + tests pass; transports tests pass
- [x] 5 room-host + tests pass
- [x] 6 no host.ts/hosted-room change needed: RoomHost subscribes transport.onOutage itself; windowed defaults from conn's last request
- [x] 7 mirror-receiver + tests (14 pass)
- [x] 8 vscode: features.windowed on; tests pass
- [x] 9 mirror-sync tests pass
- [x] 10 build-locked OK; focused tests pass (protocol, sender, transports, room-host, mirror-sync, mirror-receiver, vscode collaboration, publisher, compat, hosted-room, wire-freshness); oxlint clean + focused tests + lint

needs-followup: register a host feature string (e.g. hostFeature.checkpointWindow) in packages/protocol/src/features.ts (not owned) if the registry should also gate windowed transfer; today the gate is the `transferId` in `start`, which only new hosts send.

STATUS: complete

## Review (independent reviewer)

Checked against workspace-perf.md#paced-windowed-transfer, DECISIONS.md and the size/duplication rules.

- Protocol: additive only. `windowed` uses `.catch(undefined)`, the progress message is bounded, and the descriptor fields are optional. index.ts imports `maxCheckpointChunks` from server-messages.ts, which imports only types from index.ts, so there is no runtime cycle. The client guards pass the original object, so `transferId`, `window` and `ackEvery` reach the receiver.
- CheckpointSender matches the Design:
  - no cancel on announce, and one pending request per connection, the newest;
  - a same-sequence request restarts the transfer, and an older one is dropped;
  - each chunk is sealed at send time;
  - the round-robin pump uses an unref'd timer and clears it when idle;
  - the window, uplink, direct-socket, legacy-rate and bulk-reserve gates are all there;
  - progress that isn't a step forward is ignored silently, and a transfer with no progress for 60 s is dropped.
- RoomHost: the old synchronous chunk loop is gone, and `publishWorkspaceCheckpoint` only wraps announce and send, so there is no parallel path. Stale acks and requests are silent. Progress has no rate limit and no `room.error`. Disconnect, close and outage all cancel transfers.
- Transports: RelayTransport already had `connected`. HostBudget charges every frame it writes, flushed frames included. HostBudget stays separate from TokenBucket because it charges without refusing and keeps a reserve, which TokenBucket cannot do.
- Callers: e2e scenario.ts, capture-room-state.ts and the compat MemoryTransports still type-check, because every new member is optional.
- Tests cover every item the spec lists. One deviation: the older-host test in mirror-sync forces `windowed: false` on the host instead of using the compat-harness N-1 schema. The client behaviour under test is the same, so I accepted it.
- Fixed: after a reset during an apply (host-away while applying), `complete()` asked again for the latest checkpoint even when it was the one just applied. The windowed path did this because `reset()` clears `requestedSequence`. It now asks again only when the latest announced sequence is newer than the one applied, for both modes. Added the test "after a reset during the apply, asks again only for a newer checkpoint than the one applied".
- Known edge case, left as the spec has it: if a windowed transfer of N-1 fails mid-transfer (out of order) after N was announced, the receiver asks for N. The host queues that request behind the abandoned N-1 transfer, which it drops only after 60 s without progress. This needs a corrupted ordered channel, and the transfer recovers.
- Feature-registry deviation accepted: the spec deliberately gates on per-request fields and the `transferId` in `start`, not on a hello capability. The follow-up above stays optional.
- Verified: build-locked.sh passes, and the focused tests pass: protocol index, checkpoint-sender, transports, room-host, mirror-sync, mirror-receiver, VS Code collaboration, checkpoint-publisher, hosted-room, compat, room-host.compat, wire-freshness and cross-version. oxlint is clean on the changed files.
