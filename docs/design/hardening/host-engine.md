# Hardening spec: host-engine

Validated (design + adversarial challenge). Status per item is the decision field.

## remove-yjs-vestiges: Remove the dead Yjs-era code from CollaborationBridge and give its workspace-owner flag a clear name

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, apps/vscode/src/extension.ts

**Rationale.** Checked against the code. setWorkspaceRoot (collaboration.ts:132) is a no-op called at extension.ts:222, 708 and 760. `_captureLocalText` (collaboration.ts:86) is never read, and extension.ts:743 passes `false` for it. `workspaceDiskOwner` is live: it decides whether the client advertises workspace-mirror-v1 (collaboration.ts:225) and whether it requests checkpoints (collaboration.ts:307). It keeps its behaviour and gets a new name. Removing the protocol-level leftovers (collab.event, collabHistory) is out of scope, as P7 says. The original spec also deleted approval.ts here "only if vscode-host-control has already landed". A conditional deletion like that makes the commit order-dependent, so the deletion moves to vscode-host-control, which is the item that makes the file dead.

**Design.** 1. collaboration.ts: delete `setWorkspaceRoot` and the `_captureLocalText` parameter. Change the signature to `connect(relayUrl, inviteToken, name, options: { role?: 'viewer'|'participant'; mirrorWorkspace?: boolean } = {})`. role defaults to 'participant' and mirrorWorkspace to true. Rename the private field to `mirrorWorkspace` and the `connection.requested` diagnostic key to `mirrorWorkspace`. Add mirrorWorkspace to the early-return equality check at the top of connect(), so a call that changes only that flag reconnects instead of being ignored.
2. extension.ts: delete the three setWorkspaceRoot calls. Update the two connect() call sites: :230, participant restore → `{role: handoff.role}`; :743 → `{role: pending.role, mirrorWorkspace: this.mode !== 'host'}`.

**Compatibility.** Extension-internal. Nothing changes on the wire, in saved state or in the CLI.

**Tests.** Update the collaboration.test.ts call sites (:63, :84, :101). Add one test: connect with `{mirrorWorkspace:false}` against the existing in-test host, and assert that the hello's protocolCapabilities omit workspace-mirror-v1 and that no workspace.checkpoint.request is sent when a checkpoint is announced. Running `tsc -b` catches any call site that was missed.

## fix-host-prompt-fallback: Stop the VS Code host's prompt fallback from writing raw text to the host's stdin

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/src/extension.ts, apps/vscode/src/host-prompt.ts, apps/vscode/src/host-prompt.test.ts

**Rationale.** New item, split out of vscode-host-control so the bug is fixed now and not after the IPC work. Verified: when the bridge can't send (before the welcome, or while the relay is reconnecting), submitPrompt (extension.ts:281-286) writes `${prompt}\n` to the child's stdin. VS Code does not set MULTICODE_UI_EVENTS_FD, so promptInput (room-common.ts:100) reads raw lines. A multi-line prompt from the webview composer therefore becomes several prompts. A prompt that starts with a host slash command (/end, /grant bob reviewer, /reviewer-invite new, /pr) runs that command, so text typed into a chat box can end the room or change roles. Every host version already has the `multicode prompt` subcommand, which sends an IPC `prompt` straight to submitHostPrompt. Neither slash parsing nor line splitting applies there.

**Design.** extension.ts submitPrompt: in host mode, when the bridge refuses, replace the stdin write with `await this.cli.run(['prompt', '--session', this.roomSessionId, '--', prompt], this.roomWorkspace)`. The `--` keeps commander from reading a prompt that starts with '-' as an option. If there is no roomSessionId yet, show the existing 'reconnecting; the prompt was not sent' warning. Join mode keeps the warning and never writes to stdin, as before (the join child is --bootstrap-only). Model and effort are not carried, just as the stdin path did not carry them. vscode-host-control later swaps this cli.run for the typed IPC `prompt` with settings.

**Compatibility.** `multicode prompt` exists in every CLI that has the IPC socket, so old custom executables work. No change to the wire or to saved state.

**Tests.** In a small extracted helper, `hostPromptFallbackArgs(sessionId, text)`: a unit test that multi-line text and text beginning with '/end' or '-x' come out as a single argv element after '--'. A manual check in a dev host: stop the relay, type a two-line prompt, and confirm it is queued once.

## host-command-schema: Define the host command set once, as a typed zod union in @multicode/protocol that matches today's IPC payloads exactly

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/host-command.ts, packages/protocol/src/host-command.test.ts, packages/protocol/src/fixtures/host-commands-v1.json, packages/protocol/src/usage.ts, packages/protocol/src/index.ts, packages/cli/src/pull-request.ts

**Rationale.** Verified: the IPC handler casts an untyped payload (host.ts:382-406). Stdin uses its own regexes (host.ts:538-580), and the CLI subcommands build payloads ad hoc (index.ts:134-158, session-commands.ts). The binding constraint is that hosts started from a git-cloned or custom `multicode.executable` lag the auto-updated extension. The union therefore describes exactly what current hosts accept, so every existing host serves every v1 command and no version negotiation is needed. A `{v:2}` envelope would break all deployed hosts for no gain.
The only new command is `role`, an atomic grant or revoke resolved on the host. The stdin /grant needs it anyway, because the executor has to resolve names in-process. It also replaces the status + capabilities read-modify-write, which can drop a role that changed between the two calls.
Modifications to the earlier spec:
(1) hostVersion is dropped from hostStatusSchema. Today the bundled CLI reports 0.2.0 inside a 0.4.18 VSIX (P27), so a version field is meaningless until the version-unification item lands. That item and protocol-evolution own it. `unsupportedHostCommand` is the feature probe.
(2) The decision, answers and capability shapes are taken from the existing room-message schemas (protocol/index.ts:244-257), not invented. They must not be stricter than what the IPC accepts today. The golden fixtures enforce that.

**Design.** New file packages/protocol/src/host-command.ts, exported from the protocol index:
- Extract `approvalDecisionSchema`, `approvalRequestIdSchema` and `agentInputAnswersSchema` from roomClientMessageSchema (index.ts:244-257) into named exports, and reuse them there unchanged. Add `grantableCapabilitySchema = z.enum(['viewer','prompter','reviewer'])`.
- `hostCommandSchema = z.discriminatedUnion('type', [...])`. All variants are non-strict (unknown keys are stripped):
  status {}
  prompt {text: string.min(1), model?: string, effort?: string}
  interrupt {}
  'workspace.action' {action: workspaceActionSchema with undo-turn's turnId optional}. The host fills a missing turnId with withLastTurn, as today.
  mode {mode: string}. changeAgentMode still validates the value.
  'approval.resolve' {requestId, decision}
  'input.resolve' {requestId: string, answers?: answers|null}
  capabilities {participantId: string, capabilities: string[]}. 'host' is still filtered out by RoomHost.setParticipantCapabilities, so the schema stays as loose as the IPC is today.
  role {participant: string.min(1), capability: grantableCapabilitySchema, grant: boolean} (NEW)
  usage {}
  limit {limit?: string|number|null}
  'reviewer-invite' {rotate?: boolean}
  pr {title?: string, draft?: boolean}. An absent draft means true.
  end {}
- `HostCommand`, the `HostCommandResults` map and `HostCommandResult<T>`. status → `HostStatus {roomId, mode:'remote'|'local', workspacePath, participants, relayConnected?}`; role → `{participant: RoomParticipant}`; usage and limit → UsageReport; pr → PullRequestResult; the other results are as in the earlier spec.
- Move the PullRequestResult interface into protocol with a lenient `pullRequestResultSchema` (only `branch` required). cli/src/pull-request.ts re-exports the type. Add `usageReportSchema` to protocol/src/usage.ts.
- `hostCommandTimeoutMs(type)`: 5 s by default, 30 s for workspace.action, 15 s for end and 120 s for pr. These are today's values.
- `export const unsupportedHostCommand = 'Unsupported session command'`.
- `parseHostCommand(payload)`: an unknown or missing type returns exactly unsupportedHostCommand. A known type with bad fields returns `Invalid <type> command: <first issue>`.
Committed fixture: packages/protocol/src/fixtures/host-commands-v1.json. It holds every payload the current CLI and extension produce (built by reading session-commands.ts, index.ts and host.ts), including `{type:'limit',limit:'off'}`, `{type:'limit',limit:3}`, `{type:'pr',draft:false}`, an undo-turn with no turnId, a numeric approval requestId, `answers:null`, and a capabilities array that contains 'host'.

**Compatibility.** The IPC wire is unchanged for every existing command. An old host that receives `role` replies with unsupportedHostCommand, and clients fall back (see session-core-ipc-client). Relays, room messages and saved state are untouched. The only behaviour change is that a malformed payload of a known type now gets a specific error instead of the generic one. The only producers of those payloads are our own CLI and extension, and the fixtures prove that none of them is malformed. Extracting the room-message sub-schemas leaves roomClientMessageSchema byte-for-byte equivalent, which the existing protocol tests confirm.

**Tests.** packages/protocol/src/host-command.test.ts:
(a) Every fixture payload parses, and the parsed value deep-equals the input minus nothing. No field the host reads is stripped.
(b) Unknown extra fields are stripped, not rejected.
(c) An unknown type, and a payload with no type, give exactly unsupportedHostCommand.
(d) `role` rejects capability 'host'.
(e) expectTypeOf checks on HostCommandResult.
(f) The existing protocol index.test.ts room-message tests still pass after the sub-schema extraction.

## session-core-ipc-client: Move session endpoint paths, live-session discovery and a typed IPC client into @multicode/session-core

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** host-engine:host-command-schema
- **Files:** packages/session-core/src/index.ts, packages/session-core/src/endpoint.ts, packages/session-core/src/endpoint.test.ts, packages/session-core/src/discovery.ts, packages/session-core/src/discovery.test.ts, packages/session-core/src/host-control.ts, packages/session-core/src/host-control.test.ts, packages/session-core/package.json, packages/session-core/tsconfig.json, packages/cli/src/session-commands.ts, packages/cli/src/live-session.ts, packages/cli/src/live-session.test.ts, packages/cli/src/host.ts, packages/cli/src/index.ts, packages/workspace/src/direct-host.ts, packages/workspace/src/git.ts, packages/workspace/src/legacy-cleanup.ts, packages/workspace/src/legacy-fixtures.ts, packages/workspace/package.json, packages/workspace/tsconfig.json

**Rationale.** Verified copies: the pipe and socket path is built in host.ts:408, session-commands.ts:60, live-session.ts:13 and direct-host.ts:247, and `~/.multicode/sessions` is hard-coded in session-commands.ts:53, direct-host.ts:33/106/197, legacy-cleanup.ts:25 and legacy-fixtures.ts. The extension needs the same logic to call IPC directly, and copying it into the extension would bring back the drift this item removes.
Correction to the earlier spec: direct-host.ts:121 is not a Windows bug. Every use of that socketPath is guarded by `process.platform !== 'win32'`. The gain is a single definition, not a fix.
session-core gains a runtime dependency on @multicode/protocol for the timeout and error constants. That is acceptable, because every consumer (CLI, workspace, extension) already bundles protocol. session-core still has no ws or relay code. The module is split into files, so index.ts doesn't become a grab bag.

**Design.** packages/session-core/src:
- endpoint.ts:
  - `sessionsRoot(home = homedir())`
  - `sanitizeSessionId(id)`, moved from workspace/git.ts sanitizeRoomId. workspace re-exports it under the old name.
  - `sessionEndpoint(roomId, {root?, platform?}) → {roomId, directory, socketPath, tokenPath}`. The id is sanitized. The pipe is `\\.\pipe\multicode-<id>` on win32 (pipe names are case-insensitive, so the lower-case id matches the host's upper-case code) and `<directory>/daemon.sock` elsewhere. Later change: on win32 that name is only the start of the pipe's name. The host and its clients add a suffix worked out from the session token, so another user can't guess or claim the name, and every client first asks the host to prove it holds the token before it sends the token or a command.
- discovery.ts: `discoverLiveSession(cwd, {root?, probe?})`, moved verbatim from cli/src/live-session.ts. The probe is `{type:'status'}` with a 500 ms timeout, as today. Later change: on win32, when no room is live but a room's host is from a version without the pipe suffix, discovery says so and to restart that host, rather than that no room is live.
- host-control.ts:
  - `class HostControlClient`, created with `new HostControlClient(endpoint)` or `HostControlClient.forSession(roomId?, cwd?)`.
  - `request<C extends HostCommand>(cmd, timeoutMs = hostCommandTimeoutMs(cmd.type))`. It re-reads the token file on every call, so a restarted host's new token is picked up.
  - `setRole(participant, capability, grant)` sends `role`. Only when the error message equals unsupportedHostCommand does it fall back to status, then an id-or-exact-name lookup that errors on ambiguity, then `capabilities`. The fallback carries a `// legacy: remove with the minimum-host-version gate (protocol-evolution)` comment.
- index.ts keeps LocalIpcServer and requestLocalIpc and re-exports the new modules. One change to requestLocalIpc: if the socket closes or ends before a full response line, it rejects at once with 'The room's host closed the connection' instead of waiting for the timeout. Nothing changes on the wire.
Callers:
- session-commands.ts: delete sessionDirectoryFor and liveSessionRequest, use HostControlClient.forSession, and give exportRoom `sessionEndpoint(...).directory`.
- host.ts: endRoom and reviewerInvite use the client, and the IPC listens on sessionEndpoint(roomId).socketPath. The host keeps passing the upper-case roomId for the pipe, so the name is unchanged.
- live-session.ts and live-session.test.ts are deleted, and the tests move to session-core/src/discovery.test.ts.
- direct-host.ts uses sessionsRoot and sessionEndpoint at :33, :106, :121, :197 and :247.
- legacy-cleanup.ts and legacy-fixtures.ts use sessionsRoot.
- tsconfig: session-core references protocol, and workspace references session-core.

**Compatibility.** Paths, pipe names and the token file format are unchanged, so old and new CLIs and hosts interoperate in both directions. New package edges: session-core → protocol and workspace → session-core. Neither creates a cycle. The VS Code dependency is added in vscode-host-control.

**Tests.** - discovery.test.ts: the moved live-session cases.
- endpoint.test.ts: per-platform expectations with an injected platform and root, checked against the literal strings the old helpers produced, including an upper-case code giving a lower-case directory.
- host-control.test.ts, against a real LocalIpcServer in a temp dir:
  - the right token, and a wrong token ('Unauthorized local IPC request')
  - a timeout
  - a server that closes without replying, which rejects quickly
  - a token rewritten between calls
  - a server that rejects `role` with unsupportedHostCommand, driving the fallback (including the ambiguous-name error)
  - a server that rejects `role` with any other error, which does not fall back
- The existing session-core index.test.ts stays green.

## execute-host-command: One executeHostCommand for IPC, stdin slash commands and CLI subcommands, plus a pure, tested parseSlashCommand

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** host-engine:host-command-schema, host-engine:session-core-ipc-client
- **Files:** packages/cli/src/host-commands.ts, packages/cli/src/host-commands.test.ts, packages/cli/src/host.ts, packages/cli/src/session-commands.ts, packages/cli/src/index.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts

**Rationale.** Verified: the IPC handler (host.ts:382-406) and the stdin dispatcher (host.ts:538-580) implement the same operations twice, with different validation. /grant resolves names in-process, while the IPC path needs a full capability set. One executor and one parser make the three entry points thin adapters, and give host behaviour its first unit tests.
Modifications to the earlier spec:
(1) parseSlashCommand is pure and returns no renderer. The renderer lives in the stdin adapter as a map keyed by command type, so the parser can be table-tested without output.
(2) The parser has no 'local' variants. /usage, /participants, /limit with no argument and /reviewer-invite all map to real commands (usage, status, reviewer-invite with rotate:false) plus a `view` hint for rendering, so every path goes through the executor.
(3) The host-interrupt broadcast becomes a RoomHost method. It broadcasts only while a prompt is active, which mirrors the room path at room-host.ts:505-508, so there is no 'X stopped the turn' line when nothing ran. It ships as its own commit inside this item, kept separate from the behaviour-preserving refactor.

**Design.** packages/cli/src/host-commands.ts:
- `interface HostEngine`, with status(), submitHostPrompt(text, settings), interrupt(), applyWorkspaceAction(action), changeMode(mode), resolveApproval(id, d), resolveInput(id, a), setCapabilities(id, caps), participants(), usageReport(), setPromptLimit(limit), reviewerInvite(rotate), end(), openPullRequest({title?, draft}). Until hosted-room lands, hostRoom builds it as an object literal over its closures.
- `executeHostCommand(engine, cmd)`: an exhaustive switch with a `never` check.
  - workspace.action applies withLastTurn as today.
  - limit returns usageReport after the change.
  - `role` resolves by exact id first, then by exact name. Several name matches throw 'Several participants are named X; use the id from /participants', and no match throws 'Participant not found'. It applies the add or remove to the current set and returns the participant.
- `parseSlashCommand(text): {command: HostCommand; view?: 'participants'|'limit'} | {prompt: string} | {error: string}`.
  - Mappings: /interrupt and /stop → interrupt; /undo → workspace.action undo-turn; /end → end; /reviewer-invite [new] → reviewer-invite; /mode X → mode; /approve ID accept|decline|cancel → approval.resolve (parseApprovalRequestId); /answer → input.resolve (structuredAnswerCommand; a JSON error becomes {error}); /usage → usage; /limit X → limit; /limit → usage with view 'limit'; /pr [title] → pr (draft omitted, so it stays a draft as today); /participants → status with view 'participants'; /grant|/revoke X viewer|prompter|reviewer → role.
  - Everything else, including /compact, unknown /words and /grant with a bad role, is `{prompt}` exactly as today. Keep each regex identical to host.ts:538-580.
- `renderForTerminal(type, result, view)` gives the stderr lines the stdin path prints today: usageLines, pullRequestLines, the reviewer-invite warning on rotate, the participants list, and the limit line. 'Opening a pull request…' is printed before execution, as today.
- IPC: `new LocalIpcServer(token, async (p) => { const r = parseHostCommand(p); if (!r.ok) throw new Error(r.error); return executeHostCommand(engine, r.command); })`.
- stdin: promptInput → parseSlashCommand → executeHostCommand(...).then(render).catch(reportError).
- CLI subcommands in index.ts and session-commands.ts build HostCommand literals and call HostControlClient. grant and revoke use client.setRole. Output text is unchanged.
Separate commit: `RoomHost.noteHostInterrupt()` broadcasts `agent.interrupt.requested` with participantId 'host' and the host name, only if a prompt is active. The engine's interrupt() calls it and then adapter.interrupt(), unconditionally as today.
Deviations to list in the PR:
(1) An ambiguous /grant by name errors instead of picking the first match.
(2) A malformed known IPC command gets a specific error.
(3) A host interrupt during a turn is announced to the room.

**Compatibility.** The IPC wire is unchanged except for the additive `role`. Stdin syntax is unchanged, so the TUI, which writes JSON-encoded slash text to the child, works with old and new hosts. CLI flags and output are unchanged. Deviation 3 uses a room message every client already renders (chat-model.ts:306, session-model.ts:243).

**Tests.** cli/src/host-commands.test.ts:
(a) A table test for parseSlashCommand that lifts every example from host.ts:538-580, including:
  - a multi-line /pr title
  - /limit with no argument
  - '/approve 12 accept', where the id is a number
  - '/answer q1 {bad json' giving {error}
  - '/grant bob host' giving {prompt}
  - '/compact' and '/unknown' passing through as prompts
(b) executeHostCommand against a recording fake engine: each type makes exactly one engine call, and role covers id-before-name precedence, the ambiguous name, not found, and the 'host' capability being rejected by the schema.
(c) A real LocalIpcServer wired to the executor and a fake engine, driven with protocol's host-commands-v1.json fixtures.
(d) room-host.test.ts: noteHostInterrupt broadcasts only while a prompt is active.
The existing ui.test.ts and index.test.ts stay green.

## vscode-host-control: Have VS Code send host actions over the IPC socket instead of spawning the 4.9 MB CLI for each click

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** host-engine:session-core-ipc-client, host-engine:execute-host-command, host-engine:fix-host-prompt-fallback
- **Files:** apps/vscode/src/host-control.ts, apps/vscode/src/host-control.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/approval.ts, apps/vscode/src/approval.test.ts, apps/vscode/src/host-prompt.ts, apps/vscode/package.json, apps/vscode/tsconfig.json

**Rationale.** Verified: in host mode, approve, answer, interrupt, workspace actions, pr, limit, usage, mode, grant/revoke and grantHostReviewer each spawn the bundled CLI (about 0.12 s apiece), and pr and usage scrape the last line of stdout as JSON. Talking to IPC directly works against every host that emits the `workspace` status event, because the endpoint is derived from the sessionId in that event.
Modifications to the earlier spec:
(1) host-control.ts imports nothing from vscode. Error mapping is a pure function, so tests need no vscode mock.
(2) showUsage stays authoritative for the host: host mode sends the IPC `usage` command, which is now cheap. Participants, who previously got 'Only the host can do that', read ChatModel's usage and promptLimit from the welcome and room.usage messages. The earlier 'model with IPC fallback when empty' rule could not tell 'no prompts yet' from 'old host sent no usage'.
(3) Readiness: the `workspace` event for a new room fires before the host's IPC is listening (room-common.ts:60, compared with host.ts:408). Until the `invite` event arrives, ECONNREFUSED or ENOENT is reported as 'The room is still starting', not as a dead host.
(4) There is no fallback to cli.run when the transport fails. A custom executable that runs the host in another namespace (WSL, a container) is already unsupported, because the extension uses the `workspace` path as a local cwd and opens files from it.
(5) The deletion of approval.ts and approval.test.ts moves here, because this item is what makes them dead.

**Design.** apps/vscode/src/host-control.ts (no vscode import):
- `class HostControl`:
  - `constructor(sessionId: string, client = HostControlClient.forSession(sessionId))`
  - `request(cmd)`
  - `setRole(participantIds, capability, grant)`: runs client.setRole in sequence and collects per-participant errors.
  - `markReady()`: called on `invite`.
- `describeHostControlError(error, ready)` maps:
  - unsupportedHostCommand → 'This needs a newer MultiCode CLI than the one set in multicode.executable.'
  - ECONNREFUSED or ENOENT → 'The room is still starting.' before ready, and 'The room's host process is not answering.' after.
  - anything else → its message, unchanged.
extension.ts:
- Create HostControl on the `workspace` event (host mode only) and drop it in clearRoom.
- Replace the call sites:
  - resolveApproval → approval.resolve
  - resolveInput → input.resolve
  - interruptTurn → interrupt
  - workspaceAction → workspace.action. The confirmations stay as they are.
  - openPullRequest → `{type:'pr', title?, draft:true}`, with a typed result and no stdout scrape
  - setPromptLimit → limit
  - showUsage → usage (host) or ChatModel (participant)
  - setAgentMode → mode
  - setRole → HostControl.setRole
  - grantHostReviewer → role {participant: selfId, capability:'reviewer', grant:true}
  - the submitPrompt host fallback from fix-host-prompt-fallback → `{type:'prompt', text, model?, effort?}`
- cli.run is kept only for:
  - `end` of a paused room with no live host (extension.ts:191)
  - `cleanup` of legacy worktrees (extension.ts:920)
  - doctor, which already spawns directly
- Delete approval.ts, approval.test.ts and the hostApprovalCliArgs import. HostControl cannot exist without a sessionId, which keeps the 'only the active room' guarantee.
- Add @multicode/session-core to apps/vscode/package.json dependencies, and a session-core reference in apps/vscode/tsconfig.json. esbuild bundles it.

**Compatibility.** Works with every host that has daemon.sock (or the pipe) and a token file, which is every host that emits the `workspace` status event the extension already relies on. A command an old custom executable lacks (only `role`) falls back automatically. Any other unknown command gets a clear message, where a spawn of the same old binary would have failed with 'unknown command'. Participants, relays and saved state are unaffected. The SecretStorage and globalState keys are unchanged.

**Tests.** apps/vscode/src/host-control.test.ts, with no vscode mock needed. A real LocalIpcServer runs in a temp HOME, wired to a recorder:
(a) Each controller action sends the expected HostCommand, compared against protocol's host-commands-v1.json fixtures.
(b) describeHostControlError covers unsupported, starting, not answering and passthrough.
(c) A multi-line prompt arrives as a single `prompt` command carrying model and effort.
(d) setRole over several ids reports a partial failure.
Manual:
- The ci-release bundle smoke test still passes.
- In a dev host, click through approve, answer, stop, undo, PR, limit, usage, the mode change and the roles.
- The same click-through with multicode.executable pointed at the previous release's CLI, so the `role` fallback is exercised.

## command-permission-table: One descriptive table of which role each room command needs, tested against RoomHost enforcement; the TUI and webview menus read from it

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ui-structure:webview-protocol-subpath
- **Files:** packages/protocol/src/room-commands.ts, packages/protocol/src/room-commands.test.ts, packages/protocol/src/index.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/room/room-host.test.ts, apps/vscode/src/webview/chat.ts

**Rationale.** Verified disagreement:
- The TUI marks /undo hostOnly (session-model.ts:85).
- The webview '/' menu offers undo only to the host (chat.ts:1427), while the changes card offers it to anyone with canApprove (chat.ts:784).
- RoomHost enforces 'reviewer' for workspace.action (room-host.ts:512-513), and the README says reviewers can undo.
- join.ts has no /undo.
RoomHost is the source of truth. The table only describes it, and a generated test keeps the two in step.
Modifications to the earlier spec:
(1) The table goes in its own file, protocol/src/room-commands.ts, not host-command.ts. It is about room UI commands across clients, not the host IPC, and it has no dependency on host-command-schema.
(2) Each entry names the RoomClientMessage type it maps to (if any), so the enforcement test can be generated mechanically.
(3) 'invite' is host-only, as in today's webview (chat.ts:1431). The earlier draft's 'viewer: invite-copy' was an unrequested behaviour change.
(4) The webview edit is a one-line condition change that lands with ui-structure's subpath. The TUI, join.ts and RoomHost-test parts do not wait on it.
Noted but not changed: RoomHost lets any prompter edit or remove anyone's queued prompt (room-host.ts:539-560). The table records that as 'prompter', and the owner may want to revisit it separately.

**Design.** packages/protocol/src/room-commands.ts (pure, exported from the index and from ui-structure's pure subpath):
- `roomCommands: Record<RoomCommandId, {role: 'viewer'|'prompter'|'reviewer'|'host', message?: RoomClientMessage['type']}>`:
  - viewer: usage, participants
  - prompter: prompt (prompt.submit), stop (agent.interrupt.request), compact (prompt.submit), queue-edit (prompt.update, prompt.remove), steer (prompt.steer), settings (agent.settings.update)
  - reviewer: approve (approval.resolve), answer (input.resolve), undo, revert and accept (workspace.action)
  - host (IPC only, with no message): mode, limit, pr, grant, revoke, reviewer-invite, invite, end
- `canRun(id, {host, capabilities})`: the host can run everything; otherwise the participant needs the entry's role.
Consumers:
(1) session-model.ts: availableCommands uses canRun. The hostOnly flag is removed, so /undo appears for reviewers.
(2) join.ts stdin gains /undo. It remembers the latest `workspace.undoable` turnId from received messages and sends `workspace.action {action:'undo-turn', turnId}`. With no undoable turn it prints 'There is no turn left to undo.'
(3) webview roomCommands() (chat.ts:1427): `host && state.undoableTurnId` becomes `(host || state.canApprove) && state.undoableTurnId`. In participant mode the extension already routes workspace actions over the bridge.

**Compatibility.** Display only, with no enforcement change. Old hosts already accept a reviewer's workspace.action, so a new TUI or webview reviewer sending undo to an old host works.

**Tests.** room-host.test.ts: for every entry that has a `message`, a participant lacking the entry's role gets 'You need the <role> role…', and one holding it is not refused on permission. The test is generated from the table, so an entry without matching enforcement fails. It also asserts that every host-only entry has no `message`.
session-model.test.ts: a reviewer's availableCommands includes /undo, and a prompter's does not.
join.test.ts: /undo after a workspace.undoable sends the right workspace.action, and before one it prints the message without sending.

## hosted-room: Break hostRoom() into resume.ts, RoomSaver, CheckpointPublisher and a HostedRoom class, in two phases, with the start and stop invariants written down

- **Decision:** implement_modified
- **Risk:** high
- **Depends on:** host-engine:execute-host-command, compat-harness:resume-e2e, compat-harness:room-state-fixtures
- **Files:** packages/cli/src/host.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts

**Rationale.** Verified: hostRoom (host.ts:158-596) is one closure. It shares about 15 mutable lets, three overlapping lifecycle flags (resumable, resumableReached, shutdownTask) and presentation code, and it has no tests even though it owns pause and resume, the most common pause trigger. P13 keeps the item.
Reading the code showed that the earlier spec would itself have introduced regressions:
(1) `done` must NOT resolve when the agent's event stream ends. Today eventTask deliberately awaits forever after the stream ends (host.ts:461), so the room outlives an exited agent, and only roomLost or a signal ends hostRoom.
(2) The pause path calls process.exit(0) after shutdown(true) (host.ts:588-591), not only the IPC end path. The SIGINT stop path returns normally.
(3) The agent event pump and the relay onResumed and onLost hooks start BEFORE relay.reopen and adapter.start (host.ts:446-468). If moved after, events would be missed.
(4) For a new room, the earlier spec's test 'no prompt reaches the adapter before adapter.start' is false today. RoomHost is ready at construction for new rooms (room-host.ts:158), and the IPC listens before adapter.start, so an IPC prompt in that window reaches an adapter that has not started. This item fixes that deliberately: RoomHost holds dispatch for every room until startDispatch().
The work is also split into two phases, so the low-risk pure extractions land and bake before the lifecycle class.

**Design.** Phase A (its own PR; hostRoom keeps its shape and only calls the extracted pieces):
1. room/resume.ts:
- processAlive, resumeConflict and endPausedRoom, moved verbatim.
- `planResume(store, requested) → {kind:'resume', saved} | {kind:'new', notResumed?} | {kind:'refuse', reason}`, encoding host.ts:161-179. The emitSessionStatus and console calls stay in hostRoom.
- `launchOptions(requested, provider, saved?)`, encoding host.ts:184-195.
2. room/room-saver.ts: `RoomSaver(store, snapshot, warn)` with saveSoon(message?), saveNow(), enable(), close() and the 60 s heartbeat. It holds the urgent-message rule (host.ts:327-328), the 5 s unref'd debounce and the serialized tail. saveSoon is a no-op until enable() and after close().
3. room/checkpoint-publisher.ts: `CheckpointPublisher({authority, room, workspacePath, roomId, baseCommit, key, start})` with publish(force?), sendLatestTo(id) and a `state` getter for {sequence, parent}. It wraps serializeWorkspaceCheckpointPublisher, and a restore starts at saved.sequence + 1000.
Phase B (a separate PR, after compat-harness resume-e2e is green on Phase A):
4. room/host-reporter.ts, `HostReporter`: info, warn, error, status(SessionStatusEvent), agentEvent(e) (wraps printAgentEvent), roomEvent(m) (wraps printRoomMessage), ready(details). The console implementation holds the banner text from host.ts:509-535, and the UI-events one emits hosting and invite. Module-level helpers that log, such as changeAgentMode, are left alone.
5. room/hosted-room.ts, `class HostedRoom implements HostEngine`:
- `static open(plan, options, deps)`, in this order:
  1. transports (relay.open for a new relay room)
  2. code and roomId
  3. hosted workspace: resumeDirectHostedWorkspace plus the `workspace` status event when resuming, or prepareHostedWorkspace
  4. authority, adapter and TurnHistory (with restore)
  5. RoomHost, with restore and `holdDispatch: true`
  6. IPC token and listen
  7. preview watcher and CheckpointPublisher
  8. start pumpAgentEvents()
  9. register relay.onResumed(resync) and onLost
- `start()`, in this order:
  1. if resuming on the relay: store.save(snapshot()), then reopen, with the closed-room error flow as at host.ts:472-484
  2. adapter.start, rememberAgentSession, publishedAgentModes and the display name
  3. publishConfig, then publishUndoTarget if resuming
  4. previewWatcher.start
  5. publish(true)
  6. workspaceWatcher.start
  7. direct.listen
  8. state='running', saver.enable() and saveNow()
  9. reporter.status(invite) and ready
  10. room.startDispatch()
- execute(cmd) → executeHostCommand(this, cmd).
- Lifecycle `state: 'opening'|'running'|'stopping'|'closed'` plus `restored`. pause() and end() reproduce shutdown() exactly:
  - pause saves when restored or running. Otherwise it behaves as end, so a new room that is not yet running is closed on the relay.
  - end forgets unless (restored && state==='opening' && !relay?.connected). An absent relay counts as not connected.
  - Then release(keepOpen), then transport.pause() when keepOpen or close() otherwise, then closeDirectHostedWorkspace. Both are idempotent through one shared promise.
- `done: Promise<'ended'|'paused'|'lost'>` resolves on end(), pause() or relay onLost, and never because the agent's event stream ended.
- end() from IPC or stdin keeps the 50 ms deferral, so the IPC reply flushes first.
6. host.ts hostRoom: ignoreBrokenPipes, planResume, prepareRoom for new rooms, preflight auth, HostedRoom.open, start, stdin through parseSlashCommand and execute, installStopHandlers (SIGINT → end; SIGTERM or SIGHUP → pause then process.exit(0)), the options.prompt submit, then `await done`. On 'ended' from IPC or stdin it calls process.exit(0), as today. 'lost' and the SIGINT end return normally, and the finally block calls end().
The SavedRoom snapshot shape is unchanged and built in one snapshot() method.
Deliberate deviation (listed in the PR): RoomHost gains `holdDispatch` and `startDispatch()`, with resumeQueue kept as an alias. New rooms also hold until adapter.start completes.

**Compatibility.** Nothing changes on the wire, in the IPC, in the CLI flags or status fd, or in the saved-state shape. Version-1 saved rooms resume, which is checked against compat-harness's committed room-state fixtures. VS Code reload (SIGTERM → pause → `--resume --resume-room-only`) must behave identically, which compat-harness's e2e test covers. Each phase ships as its own PR, separate from the loopback work, so a regression can be bisected.

**Tests.** Prerequisite: compat-harness resume-e2e (bundled CLI host, in-process RelayServer, SIGTERM, resume, and a participant that keeps its id, roles and history) runs green before Phase A and again after each phase.
Phase A unit tests:
- resume.test.ts covers:
  - the conflict matrix (provider, local vs relay, relay URL)
  - resumeRoomOnly with no state → refuse
  - a live pid is left alone
  - a dead pid with a relay room calls endPausedRoom
- room-saver.test.ts, with fake timers, covers:
  - each urgent message type saves immediately
  - other messages are debounced to 5 s
  - nothing is saved before enable() or after close()
  - saves are serialized
  - one failed save does not block the next
- checkpoint-publisher.test.ts, on a temp git repo, covers:
  - the +1000 skip-ahead
  - sendLatestTo before any publish throws
  - force publishes an unchanged tree
Phase B, hosted-room.test.ts (temp git repo, in-process RelayServer, the agents cluster's fake adapter or a minimal scripted one):
(a) An IPC prompt sent between open() and the end of start() reaches the adapter only after adapter.start. The same holds for a restored queue.
(b) pause() and then a new HostedRoom with a resume plan restore the queue, roles and transcript, and the turn running at pause gets the synthetic interrupted turn.
(c) end() forgets the state file, while a resumed room whose reopen fails before the relay comes back keeps it.
(d) An IPC `end` resolves done with 'ended'.
(e) Ending the agent's event stream does NOT resolve done.
(f) A table test of the pause and end truth table against today's shutdown(), with restored, state and relay.connected as inputs.

## loopback-transport: Composite transport: the VS Code host UI joins its own room over a gated 127.0.0.1 listener with the existing RoomClient, falling back to the relay; host-only commands stay on IPC

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** host-engine:hosted-room, host-engine:vscode-host-control, host-engine:extension-split
- **Files:** packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/protocol/src/session-status.ts, packages/cli/src/session-status.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/room-process.ts, apps/vscode/src/host-connection.ts, apps/vscode/src/host-connection.test.ts

**Rationale.** Verified: the VS Code host joins its own room through the relay with the reviewer token (extension.ts:725-743), so a relay outage or a network change blinds the host to an agent on the same machine. A loopback RoomClient keeps sealing, history replay on reload and the reviewer channel, all from tested code. P16 and the Conflicts section prefer it to the fd alternative.
Principles kept from the earlier spec:
- Loopback grants no privilege. Connections are authenticated by the same handshake, and the path secret only keeps out unsolicited local connections.
- Host-only commands stay on IPC.
- Relay health comes from a status-fd event.
- TCP on 127.0.0.1 rather than ws+unix.
Modifications:
(1) A relay fallback is part of the design, not just an old-CLI branch. If the loopback RoomClient is not welcomed within 5 s, or fails with a transport error before its first welcome, the extension uses today's relay self-join. This covers VS Code proxy overrides, endpoint-security software and other local interference, which the earlier spec left as 'verify manually'.
(2) The protocol-evolution:close-codes dependency is dropped. DirectTransport already works with RoomClient for --local rooms, and loopback uses no new close semantics.
(3) It now depends on extension-split, because it edits room-process.ts.
(4) Test (d) of the earlier spec could not work. Stopping an in-process RelayServer loses its rooms, so the host gets onLost, not a resume. The test now cuts a TCP proxy between the host and the relay.
(5) The 'no connection ever holds host' assertion from the dropped host-commands-over-room item is folded in here.
(6) Relay state needs a structured hook on RelayTransport. Today it only has a free-text onStatus.
Loopback does not help a host start while the relay is down, because relay.open() still has to succeed. It covers outages after the room is up.

**Design.** CLI:
1. transports.ts, DirectTransport:
- An optional `{pathSecret, loopbackOnly, maxConnections}`. With pathSecret set, verifyClient also requires:
  - a pathname of `/host-ui/<secret>/v3/rooms/<code>`, with the secret segment compared by timingSafeEqual on equal-length buffers
  - no `origin` header
  - a Host header exactly `127.0.0.1:<boundPort>`
- loopbackOnly forces host 127.0.0.1 and port 0. maxConnections defaults to 4.
2. `CompositeTransport implements RoomTransport`, built from `[{origin:'relay'|'direct'|'loopback', transport}]`:
- A global conn counter and two maps, (part, local) → global and global → {part, local}. close deletes from both, and data for an unknown conn is dropped. This is safe with RelayTransport.reconcile's synthetic close and open.
- send and kick route by conn. broadcast fans out the same sealed frame to every part; RelayTransport buffers while it is down.
- `origin(conn)`.
3. RoomHost.resync(only?: (conn) => boolean). HostedRoom passes `c => composite.origin(c) !== 'loopback'`.
4. RelayTransport gains `onConnectionChange(cb: (state: 'connected'|'reconnecting'|'lost') => void)`, fired where onStatus, onResumed and onLost fire today.
5. HostedRoom adds the loopback part only when `process.env[hostUiEnv] === 'loopback'` (hostUiEnv = 'MULTICODE_HOST_UI', exported from protocol/session-status.ts) and the status fd is set. It listens right after RoomHost is constructed. The secret (32 random bytes, base64url) and the port are per process and are never saved or logged.
6. New SessionStatusEvent kinds:
- `{kind:'loopback', url}`, where url is `ws://127.0.0.1:<port>/host-ui/<secret>`, emitted before `invite`
- `{kind:'relay', state}`
- `{kind:'reviewer-invite', reviewerToken}`, emitted on rotation so the host UI can reconnect with the new token
Extension:
7. room-process.ts sets `{[hostUiEnv]:'loopback'}` for host mode. On `loopback` it stores the url. On `invite` it connects the bridge with `parseInvite(event.reviewerToken ?? event.token, loopbackUrl)` and `{mirrorWorkspace:false}`, and starts a 5 s welcome timer. On timeout, or on a pre-welcome transport error, it logs the reason and reconnects to event.relayUrl, today's path. With no `loopback` event (an old executable) it goes straight to the relay.
8. In host mode the status bar and chat banner follow `relay` events ('participants can't reach the room; reconnecting') when on loopback, and bridge status otherwise.
9. The handoff persists event.relayUrl only, never the loopback url.
10. CollaborationBridge.safeRelayLabel and the connection.requested diagnostic print `ws://127.0.0.1:<port>/host-ui/…` for loopback URLs.
11. On `reviewer-invite`, if the bridge is on loopback, reconnect with the new reviewer token. grantHostReviewer (an IPC `role`) stays as the safety net for when the welcome shows no reviewer.

**Compatibility.** Relays are unchanged, and each VS Code-hosted room uses one fewer relay participant slot. Remote participants see the same participant list, with the host UI under the same name and the same reviewer invite.
Old extension with a new custom CLI: the env var is not set, so there is no listener, and new status kinds fail the old schema and are ignored (parseSessionStatusEvent returns undefined).
New extension with an old custom CLI: there is no loopback event, so the extension uses the relay.
Saved room state is untouched. A VS Code reload spawns a new process with a new loopback, and the UI replays history from the restored transcript, as it does over the relay today.

**Tests.** transports.test.ts:
(a) CompositeTransport with a relay part and a loopback part: conn numbers are distinct, send and kick are routed, broadcast reaches both, and relay reconcile closes only relay conns.
(b) The loopback DirectTransport rejects a wrong secret, a same-length wrong secret, any Origin header and a Host header of localhost or another IP, and accepts the RoomClient's request.
room-host.test.ts:
(c) resync(filter) kicks only the filtered conns.
(d) No admitted participant ever holds 'host', on any origin, including after a `capabilities` call that includes 'host'.
hosted-room.test.ts:
(e) The host is wired to the relay through a cuttable TCP proxy, with a loopback RoomClient and a relay RoomClient connected. Cutting the proxy: the loopback client keeps receiving agent events and gets `relay reconnecting`. Restoring it: the relay client is resynced and the loopback client is not kicked.
(f) `loopback` comes before `invite`, and there is no listener without the env var.
session-status.test.ts:
(g) The previous schema, kept as a fixture copy, ignores the new kinds and does not throw.
Extension (pure helper, no vscode):
(h) The connection-choice state machine picks loopback when it is announced, falls back to the relay on a timeout or a pre-welcome error, picks the relay when nothing is announced, and the persisted handoff relay is never a loopback url.
Manual:
- macOS and Windows: no firewall prompt for the 127.0.0.1 bind.
- VS Code with http.proxySupport=override and a configured proxy: either loopback works, or the fallback engages within 5 s.

## host-commands-over-room: Do not add 'host'-capability room messages; host authority stays on the local IPC token

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** Agree with dropping it. A room-message admin path would make host control (including `pr`, which runs git push, and mode changes) depend on origin tagging in CompositeTransport being right. A bug there would turn a relay connection into host control. The IPC socket already authenticates the host with a filesystem boundary (a 0600 token in a 0700 directory, a 0600 socket or the per-room pipe). The CLI subcommands need it anyway, and after vscode-host-control the extension reaches it cheaply. RoomHost.setParticipantCapabilities already strips 'host' (room-host.ts:309). The supporting test moved into loopback-transport (test d), and the decision is recorded in unified-host-engine's doc, so this item has no files of its own.

**Design.** None. The decision is recorded in docs/design/HOST-ENGINE.md (unified-host-engine): 'RoomHost never grants the host capability to any connection; host authority is local IPC only.' It is enforced by loopback-transport test (d).

**Compatibility.** N/A

**Tests.** Covered by loopback-transport test (d).

## tui-host-loopback: Keep the Ink TUI host's room view on its UI-events fd (no loopback)

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** Agree with dropping it. The TUI parent and its host child have the same lifetime (the child is killed with the UI), and the UI-events fd already carries every broadcast through RoomHost onRoomEvent, locally and with no relay. Loopback would add a RoomClient, the room key and a third bootstrap shape to ui.tsx and give users nothing they could see. Host/participant drift is room-reducer's job. The TUI's host commands already go through stdin, which execute-host-command parses into the same HostCommand and executor. The revisit triggers are recorded in unified-host-engine's doc rather than in a code comment:
(a) the TUI needs per-connection messages (welcome with selfId, history replay)
(b) a detached or reattachable host
(c) the shared reducer wants a single input shape, in which case the child should first emit a synthetic welcome on the fd

**Design.** None. The triggers are recorded in docs/design/HOST-ENGINE.md.

**Compatibility.** No change.

**Tests.** Covered by the existing ui.test.ts and execute-host-command's parser tests.

## extension-split: Split MultiCodeController (extension.ts, 984 lines) into room-process, HandoffStore, room-actions and commands

- **Decision:** implement
- **Risk:** medium
- **Depends on:** host-engine:vscode-host-control, host-engine:remove-yjs-vestiges
- **Files:** apps/vscode/src/extension.ts, apps/vscode/src/room-process.ts, apps/vscode/src/room-process.test.ts, apps/vscode/src/room-actions.ts, apps/vscode/src/room-actions.test.ts, apps/vscode/src/commands.ts, apps/vscode/src/workspace-handoff.ts, apps/vscode/src/workspace-handoff.test.ts

**Rationale.** Verified: the controller mixes process lifecycle and status-fd parsing (650-736), handoff persistence (775-836), action routing (277-355, 493-512) and modal UX, and about 12 loose fields have to be reset by hand in clearRoom (898-914). Per P25, the split happens after the HostControl swap (a small diff in place) and before loopback, so the new routing is one tested table and loopback lands in room-process.
Two adjustments to the earlier spec:
(1) Setting hostUiEnv belongs to loopback-transport. room-process only takes an env from its caller.
(2) HandoffStore stops writing the host's reviewer token to SecretStorage for host-mode handoffs. Verified: host-mode restore (resumeHostedRoom) never reads the secret and only needs roomLabel. Storing a reviewer-granting secret where nothing reads it is avoidable exposure, which matters given P9's concern about role-granting secrets at rest.

**Design.** apps/vscode/src:
1. room-process.ts: `class RoomProcess`.
- `start(mode, args, cwd, {credentials, env})`, with the fd-3 spawn, stdout and stderr to the output channel, and the `stopping` flag.
- Events: onStatus(SessionStatusEvent) and onExit({code, signal, stopping}).
- stop(): SIGINT, then SIGKILL after 10 s if it is the same child.
- pause(): SIGTERM after detaching, as dispose does today.
- No vscode UI calls.
2. workspace-handoff.ts: `class HandoffStore(globalState, secrets)` with persist, forget, touch, setProvider and get. The code moves verbatim from 775-836 with the same keys (multicode.workspace-handoffs.v1 and workspaceHandoffSecretKey) and keeps the cap of 20 recent entries.
- persist({mode:'host'}) writes the handoff with an explicit roomLabel and no secret, and deletes any secret left from an earlier version.
- persist for join mode is unchanged.
- get() keeps reading the secret for join handoffs.
3. room-actions.ts: `class RoomActions({getSession: () => {mode, hostControl?, bridge}})`. One routing rule:
- queue, prompt, steer and settings go over the bridge. The host falls back to HostControl `prompt`.
- approve, answer, interrupt and workspace actions go to HostControl in host mode and over the bridge otherwise.
- mode, limit, pr, role, usage (host) and reviewer-invite go through HostControl, and participants get 'Only the host can…'.
- Results are typed, with `{ok:false, reason:'reconnecting'|'not-host'|'error', message}` failures that callers turn into warnings.
4. commands.ts: `registerCommands(context, controller)` with every registerCommand call (953-981), plus the quick picks, input boxes, the PR result notification, workspace-action confirmations, selectClaudeMode and copy invite / copy reviewer invite.
5. extension.ts: composition plus one `RoomSessionState` {mode, roomCode, reviewerToken, workspace, sessionId, ready, relayUrl, pending, active, resumeFailure}. clearRoom becomes `state = idleState()`. It keeps the bridge message hook, chat wiring and activate().
Target: extension.ts under 350 lines and each new module under 250.

**Compatibility.** Extension-internal. Command IDs, settings keys, globalState and secret keys, and webview message names are unchanged, so a reload across the update resumes paused rooms as before.
Old host-mode handoffs, which hold a secret, still restore because the secret is never read for host mode. The first new persist deletes it.
If someone downgrades the extension, an old version restoring a new secret-less host handoff takes the host branch before reading the secret, so it still works.

**Tests.** - room-actions.test.ts: the routing table over every action × {host, participant} × {bridge connected, reconnecting}, with a fake HostControl and a fake bridge.
- room-process.test.ts: spawn a small node script that writes status JSON to fd 3 and exits with given codes. Check that events are parsed and malformed lines ignored, that stop() sends SIGINT and escalates to SIGKILL, that pause() sends SIGTERM, and that the caller's env is passed through.
- workspace-handoff.test.ts: HandoffStore with a fake Memento and SecretStorage covers eviction at 20, forget, touch and setProvider. A host persist stores no secret and removes a stale one, and a join persist stores the token.
- Manual dev-host run: host, reload (auto-resume), join from a second window, stop.

## unified-host-engine: Record the host engine design and its compatibility rules (missed item), realized as HostCommand + executor + HostedRoom + loopback

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** docs/design/HOST-ENGINE.md

**Rationale.** The engine half of the missed item is right, and the items above deliver it. Its channel arithmetic is not. A spawned host still has to tell its parent where the room is before any socket exists, which is the status fd. The TUI keeps its fd stream, as tui-host-loopback explains. The honest end state is one engine with three host-local surfaces, each with one job:
- the status fd for bootstrap and lifecycle
- a room view: loopback RoomClient for VS Code, the UI-events fd for the TUI
- commands: IPC for VS Code and the CLI, stdin slash text for the TUI and the terminal, all parsed into one HostCommand
Modification: the doc is written FIRST, together with host-command-schema, as the contract reviewers check each later PR against, and its status section is updated as the items land. It therefore depends on nothing, whereas the earlier spec made it depend on every item including room-reducer.

**Design.** docs/design/HOST-ENGINE.md:
- The three surfaces and what each carries.
- 'Host authority = the local IPC token only; RoomHost never grants host.'
- Compatibility rules:
  - IPC payloads are a frozen superset, guarded by host-commands-v1.json.
  - Status-fd kinds are additive, and old parsers ignore unknown kinds.
  - Loopback is opt-in through MULTICODE_HOST_UI and always falls back to the relay.
- Legacy branches and their removal conditions: the relay self-join for a CLI that announces no loopback, and the `role` → status+capabilities fallback. Both go once protocol-evolution's minimum CLI version is enforced for multicode.executable.
- Deliberate behaviour deviations: an ambiguous /grant errors, malformed IPC gets a specific error, a host interrupt is announced, new rooms hold dispatch until the agent starts, and host-mode handoffs no longer store the reviewer token.
- The TUI revisit triggers.
- Order:
  1. fix-host-prompt-fallback, remove-yjs-vestiges, host-command-schema (+ this doc)
  2. session-core-ipc-client
  3. execute-host-command
  4. vscode-host-control
  5. extension-split
  6. hosted-room phase A, then phase B, each after compat-harness resume-e2e
  7. loopback-transport
  8. command-permission-table, its webview line with ui-structure

**Compatibility.** As in each item. No relay deploy is needed at any step, nothing changes on the room wire for remote participants, and the saved room-state shape is unchanged throughout.

**Tests.** The union of the items' tests, plus compat-harness's resume e2e test run against the bundled CLI after execute-host-command, after each hosted-room phase, and after loopback-transport.

