# demand-gated-lazy-bundles progress

- [x] 1. Survey current code (checkpoint-publisher, hosted-room, room-host, checkpoint-transfer, workspace mirror API)
- [x] 2. MirrorPublisher class (mirror-publisher.ts): update/announce/demand/bundleFor, cache cap, single queue
- [x] 3. RoomHost: onMirrorParticipant option + hasMirrorParticipants()
- [x] 4. Wire into host (hosted-room/checkpoint-publisher/host.ts): detached publish, bundleFor on request, remove eager full bundle
- [x] 5. Move workspaceCheckpointDescriptor into publisher; delete old copies in checkpoint-transfer.ts
- [x] 6. Protocol doc clarification (descriptor meaning)
- [x] 7. Tests: mirror-publisher.test.ts, mirror-sync.test.ts host-level
- [x] 8. Build (build-locked.sh) + focused vitest + lint

## Notes
- Code moved since spec: host.ts logic lives in hosted-room.ts + checkpoint-publisher.ts. CheckpointPublisher keeps host chain (locked), hands tree to MirrorPublisher.update detached; pump awaits mirrorSettled() so announce precedes diff (e2e compat scenario ordering).
- RoomHost.publishWorkspaceCheckpoint kept (used by packages/e2e compat scenario + tests); needs broadcastError() on RoomHost.
- checkpoint-transfer.ts to be deleted (descriptor moved into mirror-publisher.ts).
- Done: RoomHost onMirrorParticipant/hasMirrorParticipants/broadcastError; CheckpointPublisher host-chain only (+mirrored()); hosted-room wired; checkpoint-transfer.ts deleted; protocol doc. Next: tests.
- Tests written: mirror-publisher.test.ts (8), mirror-sync (harness on MirrorPublisher + non-mirroring joiner test), room-host (hooks), hosted-room (>32 MiB host), checkpoint-publisher updated. Next: build + run.
- build ok; mirror-publisher, checkpoint-publisher, room-host, mirror-sync tests pass. Next: hosted-room, host, resume, room-saver tests + lint/typecheck.
- All focused tests pass (mirror-publisher, checkpoint-publisher, room-host, mirror-sync, hosted-room, host, resume, room-saver, compat, protocol). Build + oxlint clean.

## needs-followup
- packages/e2e/src/host-resume.test.ts tests 1 and 2 fail by design: they wait for a checkpoint announcement but harness participants (packages/e2e/src/harness/harness.ts participant()) don't declare workspace-mirror-v1, and announcements now need a mirroring participant. Fix: let participant() take protocolCapabilities and have Alice join with "workspace-mirror-v1".
- packages/workspace createPortableWorkspaceCheckpoint has no production caller now; delete once workspace/vscode tests move to createMirrorCommit/createMirrorBundle.
- git bundle ^have excludes only objects under the mirror base (boundary), not the previous version's: announce bundles are 'all room changes since base', not the last delta. thin-bundles-have should account for it.

## Review (independent)

Checked against workspace-perf.md#demand-gated-lazy-bundles and DECISIONS.md. The design is implemented: MirrorPublisher (update/demand/announce/bundleFor, single serial queue owning the mirror ref, single-flight cache with a 96 MiB cap that evicts full bundles first, a too-large announce warned once per streak plus one broadcast room.error, a too-large full bundle failing only the requester). Also: RoomHost onMirrorParticipant/hasMirrorParticipants/broadcastError; CheckpointPublisher commits only the host chain under the lock and hands off to the mirror detached; startup and onPrompt no longer wait on mirroring. checkpoint-transfer.ts is deleted and nothing references it. The protocol change is a doc comment only, and saved state {sequence, parent} is unchanged. No new file under 50 lines. This is not a consolidation task. publishWorkspaceCheckpoint is kept and its comment names the e2e compat caller.

Fixed in review:
- **Joiner left waiting forever.** bundleFor dropped every request made while an announce was queued or running. When that announce then announced nothing, no `available` followed, so the joiner never got any version. That happens when the announce is too large (inside a streak there is not even a room.error), fails for another reason, or finds latest reverted to the announced commit. Now bundleFor waits for pending announces. It drops the request only if a newer version was actually announced, and otherwise serves the announced one. New test: "serves the welcome's version to a joiner who asked while an announce that then failed was running".
- **Repeated warning while git config is paused.** A failed announce caused by a paused git config (a GitConfigChangedError from guarded git) went straight to reporter.warn, so the host heard it again each time a mirror joined. MirrorPublisher's warn now also receives the error, and hosted-room filters it through safety.pausedBy, as it already does for update failures.
- mirror-sync.test.ts: moved the vi.mock block out of the middle of the import list.

Verified: build-locked.sh is clean and oxlint passes on cli/room and protocol. Focused vitest passes: mirror-publisher, checkpoint-publisher, room-host, mirror-sync, hosted-room, resume, room-saver, host and protocol index (137 tests). Also passing: e2e compat/cross-version, saved-room-resume, room-host.compat and compat.

Confirmed follow-up (file not owned): tests 1 and 2 of packages/e2e/src/host-resume.test.ts fail. They wait for a `workspace.checkpoint.available`, which now comes only when a workspace-mirror-v1 participant is present; the behaviour change is intended. Harness participants need protocolCapabilities ["workspace-mirror-v1"]. The full `npm test` stays red until that lands.
