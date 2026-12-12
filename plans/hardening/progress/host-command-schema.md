# host-command-schema progress
- [x] read code (host.ts IPC handler, session-commands.ts, cli index.ts, protocol index.ts, usage.ts, pull-request.ts)
- [x] host-command.ts: sub-schemas (workspaceActionSchema moved here to avoid an index<->host-command value cycle), union, results map, timeouts, unsupportedHostCommand, parseHostCommand, PullRequestResult + schema
- [x] protocol index.ts: imports sub-schemas from host-command.ts, re-exports host-command
- [x] usage.ts: UsageReport + usageReportSchema
- [x] cli pull-request.ts re-exports PullRequestResult from protocol
- [x] fixtures/host-commands-v1.json
- [x] host-command.test.ts (a-e), index.test.ts room-message shape test (f)
- [x] build-locked (only failures: other tasks' RoomTransport.kick KickKind errors), tsc -p protocol --noEmit clean, vitest protocol + pull-request green, oxlint clean
- note: optional fields use zod exactOptional() to match exactOptionalPropertyTypes
needs-followup: (none yet)

## Review (wave 6, independent reviewer)
- Spec items checked against host-engine.md#host-command-schema: sub-schemas extracted and reused unchanged in roomClientMessageSchema; grantableCapabilitySchema; 14-variant non-strict union incl. new `role` and optional undo-turn turnId; HostCommand/HostCommandResults/HostCommandResult; HostStatus without hostVersion; PullRequestResult moved to protocol with lenient schema (cli re-exports the type, old interface deleted); usageReportSchema; hostCommandTimeoutMs matches today's 5s/30s/15s/120s; unsupportedHostCommand; parseHostCommand error contract. All present.
- Compared the union with the live IPC handler (cli/src/host.ts ~L487-518) and every sender (cli index.ts, session-commands.ts, host.ts, live-session.ts; extension goes through the CLI). Every payload any sender produces parses unchanged; the fixture covers all 13 pre-existing types plus the spec's required edge cases. Stricter-than-today cases (empty prompt text, non-string model, oversized answers, turnId "") are only reachable by hand-crafted payloads and follow the spec's choice to reuse the room-message shapes.
- workspaceActionSchema move into host-command.ts is justified (avoids a value import cycle) and re-exported, so public API is unchanged; consumers (room-client, cli, vscode, session-core) typecheck clean.
- Fix applied: `room.usage` in RoomServerMessage now uses `{ type: "room.usage" } & UsageReport` instead of a second inline copy of the same shape.
- Not a consolidation task; file-size rule satisfied (host-command.ts is 142 lines, imported by index.ts and cli).
- Follow-up for session-core-ipc-client (not owned here): cli `LiveSessionStatus`, `ReturnType<RoomHost["usageReport"]>` and RoomHost.usageReport's inline return type should switch to HostStatus/UsageReport, and host.ts's IPC handler should use parseHostCommand.
- Verified: build-locked (only failures are other tasks' claude.test.ts / KickKind errors), tsc --noEmit clean for protocol, room-client, cli (excluding KickKind files), vscode, session-core; vitest protocol + pull-request + room-client: 221 passed, 2 skipped; oxlint clean.
