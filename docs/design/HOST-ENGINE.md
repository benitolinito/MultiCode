# The unified host engine

The contract for how a MultiCode host process talks to the programs on the same machine (the VS Code
extension, the Ink TUI, the `multicode` CLI subcommands and a plain terminal), and the rules that keep
older hosts, CLIs, relays and saved rooms working while that changes.

Reviewers check each host-engine PR against this document. Each item updates the status table at the
end when it lands. The detailed specs are in `docs/design/hardening/host-engine.md`, and the owner's decisions
in `docs/design/hardening/DECISIONS.md` override anything here.

Line numbers below are from commit 36070f0 and will drift.

## 1. Where we are today

A host process (`hostRoom()` in `packages/cli/src/host.ts`) exposes four host-local channels, and two
separate command dispatchers sit behind them:

| # | Channel | Who uses it | What it carries |
|---|---------|-------------|-----------------|
| 1 | In-process print (`printAgentEvent`, `printRoomMessage` in `output.ts`) | a plain terminal host | the human-readable transcript on stdout and stderr |
| 2 | UI-events fd (`MULTICODE_UI_EVENTS_FD=3`, `ui-events.ts`, set by `tui/session-process.ts:35`) | the Ink TUI host | `UiEvent` JSON lines: `room` (every RoomHost broadcast), `hosting`, `invite`. Commands go back as JSON-encoded slash text on stdin. |
| 3 | Status fd (`MULTICODE_STATUS_FD=3`, `protocol/src/session-status.ts`, set by `extension.ts:676`) | the VS Code extension | `SessionStatusEvent` kinds `workspace`, `invite`, `resume-failed`, `joined` |
| 4 | `daemon.sock` (POSIX) or `\\.\pipe\multicode-<ROOM>` (Windows), a token-gated `LocalIpcServer` (`host.ts:519`) | the CLI subcommands; VS Code indirectly, by spawning the 4.9 MB bundled CLI for every click | untyped JSON command payloads |

The command side is duplicated:

- the IPC handler casts an untyped payload;
- the stdin dispatcher (also used by the TUI) has its own regexes, and `/grant` resolves names
  in-process while IPC needs a full capability set;
- the CLI subcommands build payloads ad hoc.

The VS Code host has no room view of its own. It joins its own room through the relay with the reviewer
token (`extension.ts:725-743`), so a relay outage blinds it to an agent running on the same machine.

## 2. The end state: one engine, three surfaces

There is one engine, `HostedRoom implements HostEngine`. Every command, whatever its source, becomes one
`HostCommand` and goes through one `executeHostCommand(engine, cmd)`. The engine has three host-local
surfaces, and each has one job:

| Surface | VS Code | Ink TUI | Plain terminal | CLI subcommands |
|---------|---------|---------|----------------|-----------------|
| **Bootstrap and lifecycle** | status fd | (the child's lifetime) | (none) | (none) |
| **Room view** | loopback `RoomClient` over a gated 127.0.0.1 listener, falling back to the relay | UI-events fd | in-process print (the console `HostReporter`) | (none) |
| **Commands** | typed IPC | stdin slash text, parsed by `parseSlashCommand` | stdin slash text, parsed by `parseSlashCommand` | typed IPC through `HostControlClient` |

How the counts reconcile. The wave plan describes this as collapsing "four channels to two": a room view
over the loopback `RoomClient`, plus typed IPC for host-only commands. That describes the VS Code host,
which today needs the status fd, a relay self-join, CLI spawns that reach IPC, and a raw stdin fallback.
Afterwards it needs the loopback view and typed IPC, plus the status fd. The status fd cannot go away. A
spawned host has to tell its parent where the room is (the `workspace` path and session id, the loopback
URL, the invite) before any socket exists. After the change it carries only bootstrap and lifecycle
events, never room content. Across all frontends the honest count is three surfaces. The TUI keeps its fd
for the reasons in section 6.

### 2.1 Components

- **`HostCommand` schema** (`packages/protocol/src/host-command.ts`, item host-command-schema). A zod
  discriminated union on `type` that matches today's IPC payloads exactly:
  - `status`, `prompt`, `interrupt`, `workspace.action`, `mode`, `approval.resolve`, `input.resolve`,
    `capabilities`, `usage`, `limit`, `reviewer-invite`, `pr`, `end`;
  - plus one new command, `role`: an atomic grant or revoke that the host resolves.

  Variants are non-strict, so unknown keys are stripped. `parseHostCommand` returns exactly
  `unsupportedHostCommand` (`'Unsupported session command'`) for an unknown or missing type, and
  `Invalid <type> command: <issue>` for bad fields. `hostCommandTimeoutMs(type)` keeps today's timeouts:
  5 s by default, 30 s for workspace.action, 15 s for end and 120 s for pr. Results are typed through
  `HostCommandResults`.
- **`HostControlClient`** (`packages/session-core/src/host-control.ts`, session-core-ipc-client), together
  with `sessionEndpoint` and `sessionsRoot`. These are the only definitions of the socket and pipe path
  and of `~/.multicode/sessions`. The client re-reads the token file on every call, so it picks up a
  restarted host's new token.
- **`executeHostCommand` and `parseSlashCommand`** (`packages/cli/src/host-commands.ts`,
  execute-host-command).
  - The executor is an exhaustive switch over `HostCommand`.
  - The parser is pure and keeps today's regexes. Anything it does not recognise, including `/compact`
    and unknown `/words`, passes through as a prompt.
  - `renderForTerminal` reproduces today's stderr output.
  - The IPC handler, the stdin adapter and the CLI subcommands become thin adapters over these.
- **`HostedRoom`** (`packages/cli/src/room/hosted-room.ts`, hosted-room phase B), built on phase A's
  `resume.ts`, `RoomSaver` and `CheckpointPublisher`.
  - `open()` and then `start()` run in the order the spec fixes. In particular, the agent event pump and
    the relay hooks start before `relay.reopen` and `adapter.start`.
  - The lifecycle states are `opening`, `running`, `stopping` and `closed`, plus a `restored` flag.
  - `pause()` and `end()` reproduce today's `shutdown()` truth table exactly.
  - `done` resolves on `'ended'`, `'paused'` or `'lost'`, and never because the agent's event stream ended.
- **Loopback transport** (`packages/cli/src/room/transports.ts`, loopback-transport).
  - `DirectTransport` with `{pathSecret, loopbackOnly, maxConnections}`: it binds only to 127.0.0.1 on
    port 0 and requires the path `/host-ui/<secret>/v3/rooms/<code>` (secret compared with
    timingSafeEqual), no `Origin` header, and `Host: 127.0.0.1:<port>`.
  - A `CompositeTransport` multiplexes the relay, direct and loopback parts and records each
    connection's `origin`.
  - `RoomHost.resync(filter)` leaves loopback connections alone when the relay comes back.
  - `RelayTransport.onConnectionChange` drives the new `relay` status event.

## 3. Host authority

**Host authority = the local IPC token only; RoomHost never grants host.**

- The IPC socket is the only path to host-only commands: mode, limit, pr (which runs `git push`), role,
  capabilities, reviewer-invite and end. Its boundary is the filesystem: a 0600 token in a 0700 session
  directory, plus a 0600 socket or the per-room pipe.
- No room message carries host authority, and no `'host'`-capability room messages exist.
  `RoomHost.setParticipantCapabilities` strips `'host'` (`room-host.ts:309`). The `role` schema rejects
  `'host'` (it accepts only viewer, prompter and reviewer).
- Loopback grants no privilege. A loopback connection goes through the same sealed handshake as a relay
  one and receives only the capabilities its invite grants (the host UI uses the reviewer invite). The
  path secret only keeps unsolicited local connections out. Origin tagging in `CompositeTransport` is
  used for routing and resync and never for authorization.
- This is enforced by loopback-transport test (d): no admitted participant ever holds `'host'`, on any
  origin, including after a `capabilities` call that includes `'host'`.

## 4. Compatibility rules

These rules hold at every step. No relay deploy is needed for any item. Nothing changes on the room wire
for remote participants. The saved room-state shape (`SavedRoom`, version 1) is unchanged throughout, and
v1 rooms must resume, as checked against compat-harness's committed room-state fixtures.

1. **IPC stays local and token-gated.** Nothing exposes host commands beyond the socket or pipe and its
   token file. The endpoint path, the pipe name (upper-case room id), the token file format and the
   newline-delimited JSON framing are frozen.
2. **IPC payloads are a frozen superset.** Every payload any shipped CLI or extension produces still
   parses with the same meaning, guarded by `packages/protocol/src/fixtures/host-commands-v1.json`. New
   commands are additive. An old host answers a new command with `unsupportedHostCommand`, and every
   client either falls back or shows a clear upgrade message: 'This needs a newer MultiCode CLI than the
   one set in multicode.executable.' There is no `{v:2}` envelope.
3. **Status-fd kinds are additive.** New kinds (`loopback`, `relay`, `reviewer-invite`) are never required
   by a consumer. Old parsers ignore unknown kinds, because `parseSessionStatusEvent` returns undefined,
   and session-status.test.ts keeps a copy of the previous schema to prove it. Existing kinds and fields
   are not changed or removed.
4. **Loopback is opt-in and always falls back to the relay.**
   - The listener exists only when `MULTICODE_HOST_UI=loopback` (`hostUiEnv`) and the status fd are both
     set.
   - The extension falls back to today's relay self-join in three cases: no `loopback` event (an old
     executable), no welcome within 5 s, or a transport error before the first welcome.
   - The loopback secret and port are per process and are never saved, logged or persisted in a
     handoff. The handoff stores only `relayUrl`.
5. **No `'host'`-capability room messages** (section 3).
6. **The Ink TUI host keeps its UI-events fd** (section 6). Stdin slash syntax is unchanged, so a new TUI
   works with an old host child and an old TUI with a new one.
7. **CLI flags, subcommand output text, VS Code command IDs, settings keys, and globalState and
   SecretStorage keys are unchanged.**

### 4.1 Legacy branches and when they go

Each branch carries a comment naming its removal condition. Both go once protocol-evolution's minimum CLI
version is enforced for `multicode.executable`. feature-negotiation (W11) provides the version fields;
the enforcement step is not scheduled yet.

| Branch | Where | Why it exists |
|--------|-------|---------------|
| Relay self-join when the CLI announces no `loopback` | `apps/vscode/src/room-process.ts` / `host-connection.ts` | custom or git-cloned executables that predate loopback |
| `role` falls back to `status`, a host-side id-or-exact-name lookup (an ambiguous name is an error), then `capabilities` | `HostControlClient.setRole` (`// legacy: remove with the minimum-host-version gate (protocol-evolution)`) | hosts that predate `role` |

The fallback runs only when the error equals `unsupportedHostCommand`. Any other error is reported as is.

There is no `cli.run` fallback when the IPC transport fails (vscode-host-control modification 4). The
wave plan's "spawn fallback for an external multicode.executable that predates the IPC commands" is met by
the `role` fallback and the upgrade message. Every host that emits the `workspace` status event already
serves every other v1 command over IPC, and spawning the same old binary would fail the same way. VS Code
keeps `cli.run` only for three things: `end` of a paused room with no live host, `cleanup` of legacy
worktrees, and doctor.

## 5. Deliberate behaviour deviations

Each is listed in its PR and is the only behaviour change in that item:

1. **An ambiguous `/grant` errors.** When several participants share a name, the host replies 'Several
   participants are named X; use the id from /participants' instead of picking the first match.
   (execute-host-command)
2. **A malformed IPC payload of a known type gets a specific error**, `Invalid <type> command: …`, instead
   of the generic one. (host-command-schema, execute-host-command)
3. **A host interrupt is announced to the room.** `RoomHost.noteHostInterrupt()` broadcasts
   `agent.interrupt.requested`, but only while a prompt is active. It ships as its own commit.
   (execute-host-command)
4. **New rooms hold dispatch until the agent starts.** RoomHost gets `holdDispatch` and `startDispatch()`,
   and `resumeQueue` stays as an alias. An IPC prompt sent before `adapter.start` completes no longer
   reaches an unstarted adapter. (hosted-room phase B)
5. **Host-mode handoffs no longer store the reviewer token.** `HandoffStore.persist({mode:'host'})` stores
   no secret and deletes one left by an earlier version. Host-mode restore never read it, and old handoffs
   still restore. (extension-split)

## 6. Dropped items and why

### host-engine:host-commands-over-room (dropped)

We will not add room messages that need a `'host'` capability. A room-message admin path would make host
control depend on origin tagging in `CompositeTransport` being right, and host control includes `pr`,
which runs `git push`, and mode changes. A bug there would turn a relay connection into host control. The
IPC socket already authenticates the host with a filesystem boundary. The CLI subcommands need IPC anyway,
and after vscode-host-control the extension reaches it cheaply, so nothing is gained. The rule is recorded
in section 3 and enforced by loopback-transport test (d).

### host-engine:tui-host-loopback (dropped)

The Ink TUI host keeps its room view on the UI-events fd. The TUI parent and its host child have the same
lifetime, because the child is killed with the UI. The fd already carries every broadcast through
RoomHost `onRoomEvent`, locally and with no relay. Loopback would add a RoomClient, the room key and a
third bootstrap shape to the TUI, and users would see no difference. Keeping hosts and participants from
drifting apart is room-reducer's job. The TUI's host commands already go through stdin, which
`parseSlashCommand` turns into the same `HostCommand` and executor.

**Revisit triggers** (any one reopens this):

1. The TUI needs per-connection messages, such as a welcome with `selfId` or a history replay.
2. A detached or reattachable host.
3. The shared room reducer wants a single input shape. In that case the child should first emit a
   synthetic welcome on the fd, before anyone considers loopback.

## 7. Order

The dependency order from the spec, mapped to the hardening waves (the wave plan, `plans/hardening/plan.json`, is kept at the git tag `archive/plans`):

| Step | Item | Wave |
|------|------|------|
| 1 | fix-host-prompt-fallback, remove-yjs-vestiges | W01 |
| 1 | host-command-schema, plus this document (unified-host-engine) | W06 |
| (pre) | compat-harness host-resume-e2e (W03) and room-state-fixtures (W05) | W03, W05 |
| 2 | session-core-ipc-client | W09 |
| 3 | execute-host-command | W17 |
| 4 | vscode-host-control | W18 |
| 6a | hosted-room phase A, its own PR, after host-resume-e2e is green | W18 |
| 5 | extension-split | W19 |
| 6b | hosted-room phase B, a separate PR, after host-resume-e2e is green on phase A | W19 |
| 7 | loopback-transport | W22 |
| 8 | command-permission-table | W27 |

Phases A and B and loopback each ship separately, so a regression can be bisected.
ui-structure:protocol-subpath-exports-for-webview was dropped, so command-permission-table's webview
change goes into webview-split's `apps/vscode/src/webview/command-menu.ts` rather than waiting on a
protocol subpath.

## 8. Tests

The union of the items' tests, as specified in `docs/design/hardening/host-engine.md`. Each layer has these
anchors:

- **Wire freeze:**
  - `host-commands-v1.json` parses through `parseHostCommand` with nothing the host reads stripped.
  - The same fixtures drive a real `LocalIpcServer` wired to the executor (execute-host-command test c).
  - They also drive the VS Code `HostControl` (vscode-host-control test a).
- **Parser:** a table test for `parseSlashCommand` that lifts every stdin example in today's `host.ts`.
- **Authority:** loopback-transport test (d), no connection ever holds `'host'`.
- **Fallbacks:**
  - `role` falls back on `unsupportedHostCommand` and on no other error (session-core host-control
    tests).
  - The extension's connection choice picks loopback, the relay on a timeout or a pre-welcome error, or
    the relay when nothing is announced. The persisted handoff relay is never a loopback URL
    (loopback-transport test h).
- **Status fd:** the previous schema ignores the new kinds without throwing (loopback-transport test g).
- **Lifecycle:** hosted-room tests (a) to (f). These cover dispatch held until `adapter.start`, the
  pause/resume round trip, forget versus keep, IPC `end`, `done` not resolving when the agent stream ends,
  and the shutdown truth table.
- **Resume end to end:** compat-harness's host-resume e2e test against the bundled CLI (SIGTERM, then
  resume, with a participant keeping its id, roles and history). It runs after execute-host-command, after
  each hosted-room phase, and after loopback-transport.

## 9. Status

Every item had been written, landed or dropped by the end of wave 30 (2026-12-12).

| Item | Status |
|------|--------|
| fix-host-prompt-fallback | landed (W01) |
| remove-yjs-vestiges | landed (W01) |
| host-command-schema | landed (W06) |
| unified-host-engine (this document) | written (W06) |
| session-core-ipc-client | landed (W09) |
| execute-host-command | landed (W17) |
| vscode-host-control | landed (W18) |
| hosted-room phase A | landed (W18) |
| extension-split | landed (W19) |
| hosted-room phase B | landed (W19) |
| loopback-transport | landed (W22) |
| command-permission-table | landed (W27) |
| host-commands-over-room | dropped (section 6) |
| tui-host-loopback | dropped (section 6) |
