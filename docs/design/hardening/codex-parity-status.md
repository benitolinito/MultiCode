# Hardening spec: codex-parity-status

Validated (design + adversarial challenge). Status per item is the decision field.

## codex-stderr-host-log: Stop broadcasting agent stderr to the room; send it to a redacted host-local log, and strip the stderr tail from Claude's room-bound exit errors

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/agent-adapters/src/redact.ts, packages/agent-adapters/src/redact.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/index.ts, packages/cli/src/agent-log.ts, packages/cli/src/agent-log.test.ts, packages/cli/src/agent.ts, packages/cli/src/host.ts, packages/cli/src/doctor.ts

**Rationale.** Verified: codex.ts start() turns every stderr chunk into an `agent.error` (`this.process.stderr.on('data', …)`). That error reaches every participant and is recorded in the transcript and room-state.json. The 'Invalid JSON from Codex: <line>' error also echoes raw content. I found two problems with the original design.
(1) The Claude half was incomplete. Adding the SDK `stderr` callback does not stop the leak. The pinned SDK (sdk.mjs) keeps a `stderrTail` and appends `. stderr: <tail>` to its process-exit errors. claude.ts consume() catches those errors and broadcasts them as agent.error, redacting only Anthropic keys.
(2) Echoing raw stderr to the host's own stderr would flood the Ink TUI. ui.tsx:728 turns every child stderr line into a transcript log entry, and Codex/RUST_LOG output can be chatty. The VS Code output channel is fine with it, but the TUI is not.
Revised plan: raw stderr goes to a rotating host log file. Only short, structured host notices (Codex configWarning and deprecationNotice, protocol faults) and the stderr tail after an abnormal exit are printed to the host's stderr. I kept the rejection of keyword classification, because the RUST_LOG format is unstable. This item defines CodexAdapterOptions, so adapter-tests' transport seam should extend it rather than invent its own.

**Design.** 1) New packages/agent-adapters/src/redact.ts: `redactSecrets(text, env = process.env)`. It moves ClaudeAgentAdapter.redact here and adds `sk-[A-Za-z0-9_-]{20,}` (this covers sk-ant- and sk-proj-), `Bearer\s+\S+`, and the values of ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, OPENAI_API_KEY and CODEX_API_KEY, longest value first. claude.ts redact() calls it.
2) The CodexAppServerAdapter constructor becomes `new CodexAppServerAdapter(options: CodexAdapterOptions = {})` with `{ executable?: string; environment?: NodeJS.ProcessEnv; resumeThreadId?: string; onDiagnostic?: (entry: AgentDiagnostic) => void }`. `AgentDiagnostic = { level: 'log' | 'notice'; text: string }` is exported from agent-adapters. factory.ts gets a top-level `onDiagnostic` and passes it to both adapters. Update codex.test.ts call sites (the positional constructor is used at lines 73-285).
3) Codex start(): read stderr with `createInterface({ input: process.stderr })`. Each line goes through redactSecrets, is capped at 2,000 chars, is pushed into a 50-line ring buffer `recentDiagnostics`, and is then passed to onDiagnostic({level:'log'}). No line ever becomes an AgentEvent.
4) Exit before `initialize` resolves: in the 'exit' handler, wait up to 200 ms for the stderr reader to close. 'exit' can fire before stdio drains, and 'close' alone can hang when a grandchild holds the pipe. Then reject pending requests with `Codex exited (code N): <last 5 diagnostic lines>`. That error is thrown out of start() and is seen only on the host. A mid-session exit keeps today's room events (agent.exited plus the generic 'Codex exited with code N') and calls onDiagnostic({level:'notice'}) with the last 10 lines, so the host sees why it died.
5) Invalid JSON from Codex becomes onDiagnostic({level:'notice', text:'Invalid JSON from Codex (N bytes)'}) plus the redacted line at level 'log'. It no longer produces a room event.
6) Claude: pass SDK option `stderr: (data) => lines → onDiagnostic({level:'log'})`. In consume()'s catch, split the error at /\. stderr: /. The room-bound agent.error gets only the head, redacted. The full redacted message goes to onDiagnostic({level:'notice'}). start() failures are thrown to the host unchanged apart from redaction.
7) CLI: new packages/cli/src/agent-log.ts exports `agentDiagnostics(provider, roomId?)`. It returns an onDiagnostic that:
   - appends `ISO-time [provider room] text` to ~/.multicode/logs/agent.log (directory 0700, file 0600; rotates to agent.log.1 at 2 MB; writes are serialized, and an append failure is swallowed);
   - for level 'notice' only, also writes `err.muted('[codex] ' + text)` to stderr, dropping a text identical to one written in the last 30 s.
   adapterFor gains `diagnostics?: { roomId?: string }`. hostRoom and createRoom pass the room id. `multicode doctor` prints the log path.

**Compatibility.** No wire change. Participants stop receiving stderr-derived agent.error lines, which only removes noise and leaks. Older hosts keep broadcasting them, and nothing on the client side changes. Transcripts that older hosts saved may still contain these entries; they replay as before, and rooms are resumable for only about 11 minutes. The Codex constructor is only called from factory.ts and the tests (verified by grep), so changing its signature is internal. The log file is new host-local state and contains no room content.

**Tests.** codex.test.ts: a fake child writes stderr containing an OPENAI_API_KEY value. Expect no agent.error and an onDiagnostic 'log' call with the value redacted. An exit before initialize rejects start() with the stderr tail, including stderr written just before exit. Invalid JSON produces no room event. claude.test.ts: a query that throws `Claude Code process exited with code 1. stderr: /Users/x/secret` yields an agent.error without the stderr part, and onDiagnostic gets the full message. redact.test.ts: each pattern and each env value. agent-log.test.ts (temp HOME): append, rotation at the size cap, file mode 0600, notice deduplication within 30 s, and 'log' lines never reaching stderr.

## adapter-provider-and-modes-interface: Add `provider` and optional `setPermissionMode` to AgentAdapter, remove the instanceof checks, and make the mode flag and saved state provider-neutral

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/index.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/cli/src/host.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/cli/src/session-model.ts

**Rationale.** Verified: agent.ts:76 (rememberAgentSession) and agent.ts:95 (changeAgentMode) branch on `instanceof ClaudeAgentAdapter`. host.ts:191 feeds the saved `agent.mode` back as `claudeMode`, and adapterFor throws '--claude-mode … require --agent claude' for Codex. So once Codex reports a permissionMode, writing it to `mode` would make every saved Codex room fail to resume on an older CLI. The design is sound, with these corrections:
- currentPermissionMode() is not unused. claude.test.ts:197 and :207 call it, so those tests must switch to configuration().permissionMode.
- claudePermissionMode(undefined) returns 'ask' today. The alias has to keep that behaviour, because a strict parser would throw on undefined.
- A saved mode that fails to parse must not stop a room from resuming. Saved state is cast, not validated (see Missed).
- SavedRoom.version must stay 1. room-state.ts:81 drops any other version, which would end every live room at the update.

**Design.** protocol/index.ts:
- `interface AgentAdapter { readonly provider: AgentProvider; …existing…; /** Present when the host can change the approval policy at runtime. */ setPermissionMode?(mode: AgentPermissionMode): Promise<void>; }`
- `parseAgentPermissionMode(value: unknown): AgentPermissionMode` throws 'Mode must be ask, auto-edit, or plan'.
- `isAgentPermissionMode(value): value is AgentPermissionMode`.

claude.ts:
- `readonly provider = 'claude' as const`.
- `claudePermissionMode(value) = value === undefined ? 'ask' : parseAgentPermissionMode(value)`. It stays exported.
- Remove currentPermissionMode() and update its two test uses.

codex.ts: `readonly provider = 'codex' as const`.

factory.ts: top-level `permissionMode?: AgentPermissionMode` is forwarded to Claude. Codex accepts it once codex-permission-modes lands. `claude.permissionMode` is still accepted, and the top-level value wins.

agent.ts:
- rememberAgentSession uses `adapter.provider`.
- changeAgentMode: `if (!adapter.setPermissionMode || !adapter.configuration().permissionMode) throw new Error(`${displayName} does not support approval modes`)`, then parse, set, record publishedAgentModes and publish.
- Drop the concrete class imports.
- AgentLaunchOptions gains `agentMode?: string`. HostRoomOptions inherits it.
- adapterFor: `const mode = resolveAgentMode(options)`. It errors if --agent-mode and --claude-mode are both given and differ. --claude-mode with Codex keeps today's error. Until codex-permission-modes lands, Codex plus --agent-mode errors with 'Codex approval modes are not available in this version'.

index.ts:
- Add `--agent-mode <mode>` to `room create`, `room host` and `host`.
- The --claude-mode help text becomes 'same as --agent-mode, for Claude rooms'.
- The `mode` subcommand drops '(Claude rooms)' and validates with parseAgentPermissionMode.

session-model.ts: the /mode description becomes 'Change the agent's approval mode'.

room-state.ts: `agent: { …; /** Claude only; read by older CLIs as --claude-mode */ mode?: string; permissionMode?: AgentPermissionMode }`. version stays 1.

host.ts:
- snapshot() always writes `permissionMode` when the config has one, and writes `mode` only when provider === 'claude'.
- On resume: `const savedMode = [saved.agent.permissionMode, saved.agent.mode].find(isAgentPermissionMode)`. If a value is present but invalid, print a warning and ignore it. Pass `agentMode: savedMode` unless --agent-mode or --claude-mode was given.

**Compatibility.** AgentAdapter is an in-repo interface with two implementers. grep shows no other `implements AgentAdapter` and no fakes. The new flag is additive.
Saved state stays at version 1 and is downgrade-safe:
- an older CLI resuming a newer Codex room never sees `mode`, so it never passes --claude-mode;
- an older CLI resuming a newer Claude room reads `mode` as before;
- a newer CLI reads legacy Claude `mode`.
The new field should be added to room-reducer/host-engine's planned tolerant zod room-state schema as an optional enum, and an invalid value is dropped rather than rejecting the state.
VS Code keeps passing --claude-mode for Claude, so an older external `multicode.executable` keeps working.

**Tests.** New packages/cli/src/agent.test.ts:
- changeAgentMode on a fake adapter without setPermissionMode throws;
- with setPermissionMode, it is called, publishedAgentModes is updated and publish runs;
- rememberAgentSession records by `provider`;
- resolveAgentMode handles alias equality, the conflict error and the Codex transitional error.
room-state.test.ts:
- round-trip with permissionMode;
- a legacy Claude state with only `mode` resumes that mode;
- a Codex snapshot never contains `mode`;
- an invalid saved mode resumes with a warning instead of failing.
index.test.ts: --agent-mode parsing on all three commands. protocol index.test.ts: parseAgentPermissionMode. claude.test.ts: claudePermissionMode(undefined) is still 'ask'.

## claude-origin-stamp: Mark room prompts and steers as human-authored (`origin: {kind:'human'}`) in the Claude adapter

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts

**Rationale.** Verified: sdk.d.ts (0.3.239) SDKMessageOrigin says a host wrapping keyboard input 'must stamp {kind:"human"} explicitly — absent origin is treated as unattributed and fails closed at strict isHuman() trust gates'. pushUserMessage (claude.ts) sets no origin, and SDKUserMessage already types `origin?`, so this needs no cast. Room prompts are human-authored. Stamping them avoids a silent behaviour change when a future CLI tightens its trust gate.
Stamping does not widen what a prompter can do. Room prompts already reach Claude verbatim, with no slash-command filter in room-host.ts, host.ts or claude.ts. That gap belongs to agent-policy and is not a reason to skip this.
The binary-harness check is useful but should not block a one-line change, so this item keeps no dependencies.

**Design.** claude.ts: pushUserMessage(text, uuid) builds `{ type:'user', message:{ role:'user', content:text }, parent_tool_use_id:null, session_id, uuid, origin:{ kind:'human' } }`. All current callers (sendPrompt and the steering resend in consume()) go through it, and so will claude-steering-priority's inject path. The internal '/compact' path is also a human command typed in the room, so it is stamped too.

**Compatibility.** Host-local. The pinned SDK types the field. The CLI's stream-json input is the SDK's own protocol, and older 2.1.x CLIs ignore unknown keys. When fake-model-binary-harness lands, it adds a case that confirms this on the SDK-bundled floor binary and on the PATH binary. There is no room-protocol impact.

**Tests.** claude.test.ts (fake query factory): the first user message and a steer resend both carry `origin: {kind:'human'}`. Update any exact-shape assertions on pushed messages. Once fake-model-binary-harness exists, a plain prompt completes against the fake Messages API on both the floor and the latest claude.

## agent-status-event: Add an `agent.status` event for retries, rate limits, reroutes and warnings, show Claude compaction as a step, and render both in the CLI and VS Code

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** codex-parity-status:codex-stderr-host-log, compat-harness:golden-frames
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/room/transcript.ts, packages/cli/src/room/transcript.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/agent.ts, packages/cli/src/host.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/output.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/chat.ts, apps/vscode/src/chat-view-styles.ts

**Rationale.** Verified that normalizeClaudeMessage drops system/api_retry, system/status, compact_boundary, rate_limit_event and model_refusal_fallback, and that codex.ts ignores the `error`, `warning`, `guardianWarning`, `model/rerouted`, `configWarning` and `deprecationNotice` notifications. Also verified the compat claim: session-model applyAgentEvent and output.ts writeAgentEvent have `default` branches, chat-model handleAgent's switch silently ignores unknown types, and room-client trackDecisions only matches approval and input events. So an additive event type is safe on N-1 clients.
The overall design is kept: compaction becomes a Compact tool step, transient statuses stay out of the transcript, the adapter owns clearing, and host-only notices go to the diagnostic log.
Corrections:
(1) Codex ErrorNotification is `{error: TurnError, willRetry, threadId, turnId}`, so the text comes from `error.message`, not `message`.
(2) A model_refusal_fallback with scope 'session' swaps the session model. The status line alone would leave the room's displayed model wrong, so the adapter updates config.model and the host republishes the config. agentModeChanged becomes agentConfigChanged.
(3) room-reducer:shared-reducer is a preference, not a hard dependency. Blocking this on a large refactor is not justified. If the shared reducer has landed, the reducer half goes there; otherwise it goes into both models with mirrored tests.
(4) The compat-harness golden-frames dependency stays, per the review's Missed section: wire-compat fixtures come before any protocol addition.

**Design.** PROTOCOL (index.ts) adds this event:
```
| { type:'agent.status'; threadId:string; turnId?:string;
    kind:string;        // open set: 'retrying'|'rate-limited'|'model-rerouted'|'warning'|'notice'; clients must accept unknown kinds
    text:string;        // adapters cap at 500 chars
    transient?:boolean; // working line only; never stored in history; empty text clears
    tone?:'muted'|'warning';
    until?:number }     // epoch ms
```
Pure helper `describeAgentStatus(event, now)`: appends ' · retrying in 12s' or ' · resets 3:40 PM'. Clocks are not synced, so a time already past renders without the suffix. Both UIs use it.

CLAUDE (normalizer state gains statusShown, warnedLimits:Set, compactItemId):
- api_retry → transient 'retrying': `Claude API ${error_status ?? 'connection'} error (attempt ${attempt} of ${max_retries})`, until = now + retry_delay_ms.
- The first stream_event, assistant frame or tool_result seen while statusShown → emit a transient clear first.
- rate_limit_event:
  - 'rejected' → transient rate-limited, 'Claude usage limit reached', tone warning, until = resetsAt (multiply by 1000 when < 1e12).
  - 'allowed_warning' → once per rateLimitType, a persistent warning 'The host's Claude plan is close to its usage limit'. Never include utilization, plan or overage fields.
  - 'allowed' after rejected → clear.
- model_refusal_fallback with scope !== 'local' → persistent model-rerouted `Switched from ${original_model} to ${fallback_model} after the model declined`. The adapter also sets config.model = fallback_model.
- Compaction:
  - system/status 'compacting' → tool.started {itemId:`compact:${uuid}`, toolName:'compact', displayName:'Compact', summary:'Summarizing the conversation to free context'}.
  - compact_boundary, or status null with compact_result → tool.completed (completed, or failed with compact_error). Output `${trigger==='auto'?'Auto-compacted':'Compacted'} · ${formatTokens(pre)} → ${formatTokens(post)} tokens`, omitting post when it is absent.
  - A boundary with no preceding 'compacting' emits the started and completed events together.
  - consume() then calls reportContextUsage().
- Deliberately unmapped, each with a comment: permission_denied, notification, informational, tool_progress.

CODEX (normalizer state gains statusShown and erroredTurns):
- `error` with willRetry → transient retrying `Codex error: ${error.message.slice(0,300)}`.
- `error` without willRetry → agent.error(error.message), and the turn is marked in erroredTurns.
- turn/completed with status 'failed' and turn.error.message on an unmarked turn → agent.error.
- `warning` and `guardianWarning` → persistent warning.
- `model/rerouted` → persistent `Codex switched from ${fromModel} to ${toModel}`. This is per-turn, so config is not changed.
- configWarning and deprecationNotice → onDiagnostic({level:'notice'}) only; they contain host config paths.
- The existing 'Codex asked for X… declined' agent.error becomes a persistent warning status.
- The clear is emitted on the next item/started, agentMessage delta or reasoning delta.

HOST:
- transcript.ts belongsInTranscript keeps agent.status only when !transient.
- RoomHost tracks `currentStatus`:
  - set by a transient status with non-empty text;
  - cleared by an empty one, turn.completed, agent.exited, or any delta, tool or command start;
  - after a joiner's welcome and history replay (room-host.ts ~468), `sendTo(conn, {type:'agent.event', event: currentStatus})`, unsequenced (clients already treat a missing seq as 0).
- agent.ts: agentModeChanged → `agentConfigChanged(adapter)` compares permissionMode and model.
- host.ts calls it on approval.resolved and on agent.status, then publishConfig().

CLI:
- session-model: SessionState gains `status?`.
  - A transient status sets or clears it.
  - A persistent status appends `{kind:'event', tone, text}`.
  - turn.completed and agent.exited clear it.
- ui.tsx WorkingLine shows describeAgentStatus (yellow for warning) in place of 'X is working…'.
- output.ts prints persistent statuses, and transient ones de-duplicated, for the non-TUI host and join.

VS CODE:
- chat-model:
  - adds `agentStatus?: {text, tone, until}` to ChatSnapshot (WebviewState derives from it);
  - persistent statuses become 'system' timeline items, with status 'warning' for warning tone;
  - agentStatus is cleared on turn.completed, agent.exited and welcome.
- webview/chat.ts renderWorking takes its label from agentStatus (live countdown when `until` is set), and agentStatus is part of the render signature.
- chat-view-styles.ts adds a warning style for system items.

**Compatibility.** The event type is additive.
- Current clients ignore it (verified default branches; chat-model's switch silently ignores it).
- Older hosts never emit it.
- Persistent statuses saved in transcripts replay harmlessly through older CLIs and webviews.
- Claude compaction uses existing tool events that old clients already render the same way as Codex's 'Compact' step.
- Relays see only ciphertext.
- The compat-harness golden test asserts that an N-1 session-model and chat-model ignore agent.status, both live and inside room.history.
- A model change republishes agent.config, a message every client already handles.

**Tests.** claude.test.ts:
- api_retry, then a clear on the next stream_event;
- rejected and allowed_warning, each only once, with no utilization in the text;
- refusal fallback (persistent status and config.model updated; scope 'local' ignored);
- compacting → boundary step pair; boundary-only; failed compaction.
codex.test.ts:
- error with and without willRetry (reads error.message);
- a failed turn with no prior error → one agent.error; a failed turn after an error → none;
- warning; guardianWarning; rerouted;
- deprecationNotice and configWarning never reach the event queue, only onDiagnostic.
transcript.test.ts: transient not recorded, persistent recorded.
room-host.test.ts: a late joiner receives the current transient status after history, and nothing after turn.completed.
session-model.test.ts and chat-model.test.ts: set, clear and persistent line. agent.test.ts: agentConfigChanged.
A compat-harness case for N-1 clients.

## codex-tool-items: Show Codex fileChange, mcpToolCall, webSearch, dynamicToolCall, imageView and plan items as room steps, and give file-change approvals their paths

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** adapter-tests:codex-transport-seam
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/tools.ts, packages/agent-adapters/src/index.ts, apps/vscode/src/webview/chat.ts

**Rationale.** Verified: normalizeCodexMessage handles only agentMessage, reasoning, contextCompaction and commandExecution. The generated v2 schema (codex-cli 0.157.0) confirms the item shapes, with some corrections to the original design:
- FileUpdateChange is `{path, kind, diff}`, where kind is an object: `{type:'add'} | {type:'delete'} | {type:'update', move_path}`. It is not a string, and the field is snake_case `move_path`.
- There is an `item/fileChange/patchUpdated` notification whose `changes` can replace those seen at item/started. The original design ignored it, which would leave auto-edit checking stale paths.
- A file-change approval (`item/fileChange/requestApproval`) carries only itemId, reason and grantRoot. Clients render details.title and details.summary (webview renderApproval, session-model approvalFrom), so today a reviewer sees 'Codex wants to continue' with no file. Once Codex has an `ask` mode, every edit becomes an approval, and the reviewer would be approving blind.
Adding `title`, `summary` and `paths` into `details` from the recorded changes fixes this with no wire change. This is the minimum; approvals:typed-approval-request later adds the typed `request` field.
A patch touching many files would also flood the timeline, so the number of per-file steps is capped.

**Design.** Make the Codex normalizer stateful and plural: `normalizeCodexMessage(message, state = createCodexNormalizationState()): AgentEvent[]`. Update handleLine, the index.ts export and the tests.
State:
- `fileChanges: Map<itemId, Array<{path, kind:'add'|'delete'|'update', movePath?}>>` (LRU 200);
- `startedFileSteps: Map<itemId, Set<string>>`;
- `cwd` (set by the adapter after start, used to show workspace-relative paths).
The adapter reads this state for approvals and auto-edit.
parseChanges(raw) maps `kind.type` and `kind.move_path` and drops entries without a path.

fileChange:
- item/started and item/fileChange/patchUpdated replace the recorded changes and emit tool.started for each change not yet started:
  - itemId `${id}:${i}`, toolName 'apply_patch';
  - displayName: add → 'Write file', delete → 'Delete file', update → 'Edit file';
  - summary `${displayName}: ${relative(path)}`, plus ` → ${relative(movePath)}` for a move;
  - preview `{path, kind, movePath}`, with no diff because the turn diff carries content.
- Above 10 changes, emit a single step `${id}:all` instead: 'Edit files', with summary `Edit ${n} files: a, b, c…`.
- item/completed first emits any missing starts, then tool.completed per step:
  - completed → completed;
  - failed → failed;
  - declined → failed with output 'Declined';
  - inProgress → completed.
- item/fileChange/requestApproval: when the item is known, merge `{title: 'Allow Codex to change files?', summary: <first 5 step summaries joined, '…'>, paths: [...]}` into details. The raw params are kept for older parsers. When the item is unknown, add nothing.

mcpToolCall:
- tool.started {itemId:id, toolName:`mcp__${server}__${tool}`, displayName: mcpDisplayName(server, tool) = `${server} · ${tool}`, summary `${displayName}: ${compact JSON of arguments ≤200}`, preview: arguments}.
- item/mcpToolCall/progress → tool.output `${message}\n`.
- Completion → tool.completed {status: failed if status is failed or error is set, else completed; durationMs; output: text parts of result.content joined, or error.message, through safePreview(2000)}.

dynamicToolCall: the same, with `${namespace ?? 'tool'} · ${tool}`, and `success` mapped to status.

webSearch:
- tool.started {toolName:'web_search', displayName:'Web search', summary 'Web search: ' + (query, else the first of queries, else action.url, else action.pattern, else '')}.
- Completed → completed.

imageView: 'View image: ${relative(path)}'.

plan:
- item/plan/delta → agent.message.delta {itemId}.
- Plan item completed → agent.message.completed {text}.

Explicitly unmapped, with a comment: subAgentActivity, collabAgentToolCall, hookPrompt, functionCallOutput, review mode, sleep, imageGeneration, userMessage, and the legacy v1 applyPatchApproval and execCommandApproval.

Shared new packages/agent-adapters/src/tools.ts holds mcpDisplayName and safePreview, which moves from claude.ts. claude.ts toolDisplayName maps `mcp__server__tool` through mcpDisplayName, for parity.

webview/chat.ts toolPresentation adds:
- 'Web search': search glyph; 'Searching the web for X' / 'Searched the web for X'.
- 'Delete file': edit glyph; 'Deleting X' / 'Deleted X', with a file link.
- 'Edit files': edit glyph.
- 'View image': read glyph.
session-model needs no change.

**Compatibility.** Only existing event types are used, so old CLIs and webviews render the new steps through their generic branches. Extra keys in approval `details` are read by current clients (title and summary) and ignored by older ones. The digest is computed over the same fitted event on host and client, so it still matches.
Transcript growth stays small: previews carry no diffs, and fitEvent still caps text and output. Unknown and future item types still produce nothing.
The exported normalizeCodexMessage now returns an array; it is used only in-repo.

**Tests.** codex.test.ts table tests for each item type:
- a multi-file patch with add, delete and move (kind objects parsed);
- patchUpdated adding a file after started;
- more than 10 files → one aggregate step;
- a declined patch; completed without started;
- a file-change approval enriched with title, summary and paths; an approval for an unknown item left unenriched;
- MCP with a text result, with an error, and with progress;
- webSearch with a query, with queries only, and with openPage;
- plan delta and completion;
- unknown item type → [].
claude.test.ts: MCP display name. Fixture replay of a real apply_patch and MCP session once adapter-tests and the harness exist.

## codex-request-user-input: Route Codex item/tool/requestUserInput to the room as input.requested, and decline secret questions

- **Decision:** implement
- **Risk:** low
- **Depends on:** approvals:server-request-resolved, adapter-tests:codex-transport-seam, codex-parity-status:agent-status-event
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/host.ts

**Rationale.** Verified against the 0.157.0 schema:
- Params: ToolRequestUserInputParams {threadId, turnId, itemId, questions, isBlocking, autoResolutionMs (deprecated)}.
- Question: {id, header, question, isOther, isSecret, options: [{label, description}] | null}.
- Response: `{answers: {[id]: {answers: string[]}}}`.
- The method is EXPERIMENTAL; MultiCode already sends experimentalApi.
- `serverRequest/resolved` {threadId, requestId} exists. It covers non-blocking requests that Codex resolves itself.
Today the request is answered with -32601, so Codex plan mode, which relies on these questions, cannot ask the room anything.
Secret questions must never reach the room. input.answered is broadcast, and the transcript and room-state.json persist it. Declining the whole request avoids partial answers.
Two changes from the original:
- Set structuredQuestions to true when this ships. Nothing reads the flag (grep), so gating it on fixtures is ceremony, and leaving it false would be dishonest.
- denyUnsupportedStructuredInput needs the agent name passed in. Today it has no adapter parameter.

**Design.** codex.ts handleLine, method 'item/tool/requestUserInput' with an id:
1) If any question has isSecret → reply `{id, result:{answers:{}}}` and emit a persistent agent.status warning: `Codex asked for a secret (“${header}”). MultiCode doesn't collect secrets in a shared room, so the question was skipped.` Return.
2) Map each question to an AgentQuestion:
   - id: q.id;
   - header: (q.header||'').slice(0,12) || `Question ${n}`;
   - question: q.question;
   - options: (q.options ?? []).slice(0,20).map(o => ({label: o.label, description: o.description ?? ''}));
   - multiSelect: false;
   - allowFreeform: q.isOther || !(q.options?.length).
   Cap at 10 questions and drop those without text. If none are left, reply `{answers:{}}` and emit a warning status.
3) requestId = `codex:${String(id)}`, capped at 128 chars. pendingInputs.set(requestId, {rpcId: id, questions}). Emit `{type:'input.requested', requestId, toolUseId: params.itemId, questions}`.

resolveInput(requestId, answers):
- Unknown request → throw 'no longer pending'.
- answers === null → reply `{answers:{}}`, then emit input.cancelled ('Skipped').
- Otherwise reply with `{answers: Object.fromEntries(questions.flatMap(q => { const a = answers[q.id]; const list = a === undefined ? [] : Array.isArray(a) ? a : [a]; return list.length ? [[q.id, {answers: list}]] : []; }))}`, then emit input.answered.

Settlement:
- In the shared serverRequest/resolved handler owned by approvals, a pending input becomes input.cancelled 'Codex continued without an answer'.
- turn/completed and fail() cancel any remaining inputs, mirroring Claude's cancelPending.

Capabilities: structuredQuestions becomes true.

agent.ts: `denyUnsupportedStructuredInput(event, participants, resolve, agentName)`. The hard-coded "Claude's question" becomes `${agentName}'s question`, and host.ts passes configuration().displayName.

**Compatibility.** input.requested, input.answered and input.cancelled already exist and every current client renders them (Ink handles empty options; the webview handles allowFreeform), so there is no wire change. Decision digests and open-decision tracking work unchanged. Reviewers on old clients without structured-input-v1 get the existing auto-cancel after 1.5 s, which replies `{answers:{}}`. Older Codex app-servers that never send the request are unaffected.

**Tests.** codex.test.ts:
- a request → input.requested with mapped questions (options null → freeform only; isOther → allowFreeform);
- a secret question → an immediate `{answers:{}}` reply plus a warning status, and no input.requested;
- an answer → the exact JSON-RPC reply shape, then input.answered;
- null → empty answers, then input.cancelled;
- serverRequest/resolved → input.cancelled;
- turn/completed cancels pending inputs;
- a stale requestId throws;
- configuration().capabilities.structuredQuestions is true.
agent.test.ts: the cancel message uses the agent name. A contract-suite 'question lifecycle' case runs against both adapters once adapter-tests lands.

## codex-permission-modes: Implement ask, auto-edit and plan for Codex as per-turn thread policies plus adapter enforcement, never looser than the room's stated policy

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** codex-parity-status:adapter-provider-and-modes-interface, codex-parity-status:codex-tool-items, codex-parity-status:agent-status-event, codex-parity-status:fake-model-binary-harness, codex-parity-status:codex-default-mode, agent-policy:protected-paths, adapter-tests:codex-transport-seam
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/codex.binary.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/host.ts, apps/vscode/src/extension.ts, apps/vscode/package.json, README.md

**Rationale.** The core design is confirmed against the schema. AskForApproval includes 'untrusted', and TurnStartParams accepts approvalPolicy, approvalsReviewer, sandboxPolicy and collaborationMode, each 'for this turn and subsequent turns'. Thread start and resume responses return the effective `approvalPolicy` and `sandbox`. collaborationMode/list exists and is EXPERIMENTAL. turn/settings/update cannot change the policy mid-turn, so adapter enforcement is the only mid-turn lever.
A simplification the original missed: ask and auto-edit send the same Codex policy (untrusted plus workspace sandbox) and differ only in what the adapter auto-accepts. Switching between them is therefore fully immediate, even mid-turn. Only entering or leaving plan waits for the next turn.
Corrections:
(1) CollaborationMode.settings.model is a required string, so it cannot be `config.model`, which may be undefined. Use config.model ?? the thread response's required `model`.
(2) Whether `developer_instructions: null` makes Codex use its built-in plan template is unverified. The harness must assert that a plan item is produced; otherwise send the preset's instructions.
(3) The fail-closed rule is narrowed:
    - Refuse to start on dangerFullAccess or externalSandbox. Any prompter would get host code execution.
    - Refuse when the effective approvalPolicy differs from the one requested (managed config), because no mode's promise can then be kept.
    - The error message tells the host how to fix their config.
(4) Do not create a new workspace-boundary.ts. The review assigns path containment to the agent-policy module (the critic rejected the standalone move), so reuse what agent-policy:protected-paths creates.
(5) The legacy-room notice and the plan-mode notice are agent.status events, which were missing from depends_on.
(6) Honest limits for the docs and the owner:
    - Codex's known-safe set (cat, ls, grep, git status/log/diff, sed -n…) runs without asking in every mode.
    - Neither sandbox restricts reads.
    So ask does not close security P9 (reading ~/.multicode/…/room-state.json) for Codex. Only the asymmetric reviewer invite or an AgentPolicy read-deny does.
    - MCP tool calls under untrusted may not ask. The harness verifies this, and the docs say so. Since then, room threads turn off every MCP server Codex's config/read lists, and ChatGPT apps, through the thread's `config`, so this concerns only tools that reach a thread some other way.

**Design.** codex.ts:

start():
- Send `approvalPolicy:'untrusted', approvalsReviewer:'user'` on thread/start and thread/resume, with `sandbox:'workspace-write'`, or 'read-only' when the mode is plan.
- From the response, read `approvalPolicy` and `sandbox`:
  - throw if the sandbox type is dangerFullAccess or externalSandbox;
  - throw if approvalPolicy is present and !== 'untrusted';
  - otherwise keep the workspaceWrite sandbox as `workspaceSandbox`, defaulting to `{type:'workspaceWrite', writableRoots:[], networkAccess:false, excludeTmpdirEnvVar:false, excludeSlashTmp:false}` when the field is missing (old Codex).
- Record `threadModel` = response.model.
- Probe `collaborationMode/list` once: supportsPlanMode = data.some(m => m.mode === 'plan'). Errors → false.

policyFor(mode):
- base = `{approvalPolicy:'untrusted', approvalsReviewer:'user'}`.
- ask and auto-edit: `{...base, sandboxPolicy: workspaceSandbox, ...(supportsPlanMode ? {collaborationMode:{mode:'default', settings:{model, reasoning_effort: effort ?? null, developer_instructions:null}}} : {})}`.
- plan: `{...base, sandboxPolicy:{type:'readOnly', networkAccess:false}, ...(supportsPlanMode ? {collaborationMode:{mode:'plan', settings:{…same}}} : {})}`.
- model = prompt.model ?? config.model ?? threadModel.

sendPrompt spreads policyFor(this.permissionMode) into turn/start and records `turnSandbox` ('readOnly' or 'workspaceWrite').

Enforcement in handleLine, before an approval reaches the room:
- auto-edit plus item/fileChange/requestApproval → auto-accept (reply `{decision:'accept'}`, no room events) only if all of these hold:
  - the item is known in state.fileChanges (latest after patchUpdated);
  - grantRoot is absent;
  - every path and movePath resolves inside the workspace realpath, using agent-policy's shared containment helper (nearest existing realpath);
  - agent-policy's isProtected is false for every path.
  Anything else goes to the room.
- plan:
  - fileChange approvals → `{decision:'decline'}`;
  - permissions approvals → `{permissions:{}}`;
  - both with a persistent agent.status notice 'Plan mode is read-only; Codex was not allowed to change files'.
  - Command approvals reach the room only when turnSandbox is readOnly. Otherwise (switched to plan mid-turn) they are auto-declined with the same notice.
- ask: everything goes to the room, as today.

setPermissionMode(mode):
- parseAgentPermissionMode, then this.permissionMode = mode.
- Enforcement applies at once; plan sandbox and collaboration mode apply from the next turn/start.
- configuration() returns permissionMode.
- The constructor option permissionMode defaults to defaultAgentMode('codex') from codex-default-mode.

CLI:
- Remove the transitional Codex --agent-mode error.
- Resume passes the saved permissionMode.
- A Codex room resumed from state without permissionMode starts in the default mode, and after start the host publishes one persistent agent.status: `Codex now uses ${mode} mode; the host can change it with /mode`.

VS Code:
- New setting `multicode.codexMode` (enum ask, auto-edit, plan; default from codex-default-mode).
- hostArguments passes `--agent-mode` for Codex only when the setting differs from the default, so an older external `multicode.executable` starts with default settings.
- selectClaudeMode becomes selectAgentMode, titled 'MultiCode: Select Agent Approval Mode'. The old command id stays registered as an alias. It updates the setting for the room's provider.

Docs:
- README mode section and package.json enumDescriptions, worded provider-neutrally.
- A Codex note: 'known-safe read-only commands such as ls, cat or git status run without asking; reads are not sandboxed'.
- A release note about the behaviour change.

**Compatibility.** AgentConfig.permissionMode for Codex is additive. Current clients already show the webview picker, the ui.tsx status-line mode and /mode whenever it is present.
turn/start's approvalPolicy, sandboxPolicy and collaborationMode are optional in Codex v2:
- old servers that reject collaborationMode are detected by the list probe;
- the policy fields are verified on the tested floor by the binary harness.
Saved state uses permissionMode (see the interface item), which older CLIs ignore.
Behaviour change: at the auto-update, Codex rooms, including resumed ones, move from today's on-request policy to the chosen default. A room notice and a release note cover it.
The new fail-closed start affects only hosts whose config forces full access or a non-untrusted approval policy. They get an explicit error instead of a room that silently ignores its mode.

**Tests.** codex.test.ts:
- policyFor for each mode, including the model fallback to threadModel and old servers (no sandbox in the response; collaborationMode/list fails → no collaborationMode field);
- fail-closed start on dangerFullAccess, on externalSandbox and on an overridden approvalPolicy;
- auto-edit auto-accepts an in-workspace patch and sends outside paths, symlink escapes, .git and other protected paths, grantRoot and unknown items to the room;
- auto-edit after patchUpdated checks the updated paths;
- plan auto-declines patches and permissions with a notice;
- a command approval after a mid-turn switch to plan is auto-declined;
- switching ask ↔ auto-edit takes effect for the next approval in the same turn;
- setPermissionMode changes the next turn/start params;
- configuration reports the mode.
Opt-in binary harness (fake Responses API) — this gates shipping:
- untrusted + workspaceWrite asks for apply_patch;
- `touch x` asks while `ls` does not;
- an approved command under readOnly cannot write;
- collaborationMode plan is accepted and yields a plan item;
- record whether MCP calls ask.
agent.test.ts: changeAgentMode works for Codex; legacy resume emits the notice once. Extension: args are added only when non-default; the alias command still works.

## codex-default-mode: Choose the default approval mode for Codex rooms (Codex is the CLI's default agent)

- **Decision:** needs_user_decision
- **Risk:** medium
- **Depends on:** none
- **Files:** packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, apps/vscode/package.json, packages/protocol/src/index.ts, apps/vscode/src/webview/chat.ts

**Rationale.** Question for the owner: when Codex rooms get approval modes, which mode should they start in?
Today's Codex policy (on-request plus workspace-write) lets edits and any in-sandbox command run without approval. That matches none of the three modes as the README and UI describe them. Every option therefore either changes how most rooms behave or adds a mode.
(A) ask:
- matches Claude's default and the existing copy ('Every edit and command needs a room approval');
- every Codex edit and every non-known-safe command needs a click (npm test, builds);
- file-change approvals will show paths (codex-tool-items), but not the diff.
(B) auto-edit:
- closest to today for edits, which keep flowing;
- in-sandbox commands such as npm test now need a click; today they don't.
(C) a fourth Codex-only mode, 'sandboxed', set as the Codex default:
- keeps today's experience exactly;
- extends AgentPermissionMode, so old webviews show a blank picker for an unknown value;
- needs protocol-evolution's open mode handling first.
Correction to the earlier framing: none of these options closes security P9 for Codex. Codex's known-safe list (cat, grep, sed -n, git show…) runs without approval in every mode, and neither sandbox restricts reads, so a prompter can always read ~/.multicode/…/room-state.json. C additionally allows arbitrary in-sandbox code without a click, which widens the exposure somewhat (e.g. writing the secret into the mirrored workspace). P9 needs the asymmetric reviewer invite or an AgentPolicy read-deny either way.
Recommendation: B (auto-edit) as the least disruptive honest default. It keeps today's free edits, puts commands, the riskier capability, behind approval, and needs no protocol change. A is the better choice if the owner values Claude/Codex consistency over click count. Revisit C only after P9 ships.

**Design.** Whatever is chosen, add `defaultAgentMode(provider: AgentProvider): AgentPermissionMode` in packages/cli/src/agent.ts: Claude → 'ask'; Codex → the decision. It is used by adapterFor, by the resume fallback for legacy Codex state, and by the `multicode.codexMode` package.json default, with a unit test that keeps the two in sync.
For C only:
- add 'sandboxed' to AgentPermissionMode and agentPermissionModes;
- add optional `AgentConfig.permissionModes?: AgentPermissionMode[]`, so pickers list what the agent supports;
- the webview renders unknown modes by label;
- policyFor('sandboxed') = on-request plus workspace-write;
- Claude rejects the mode.

**Compatibility.** A and B: no wire change. Existing Codex rooms change behaviour at the update, with a room notice and a release note.
C: a protocol enum extension. It must wait for protocol-evolution's tolerant mode handling, because old webviews and session-model would show an empty or invalid mode.

**Tests.** agent.test.ts: the default per provider; resuming a legacy Codex state applies the default and emits the notice; the package.json `multicode.codexMode` default equals defaultAgentMode('codex').
For C: webview picker rendering from a supplied permissionModes list.

## codex-plan-approval: Let a reviewer approve a Codex plan-mode plan, continuing the same room turn the way Claude's ExitPlanMode does

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** codex-parity-status:codex-permission-modes, codex-parity-status:codex-tool-items, adapter-tests:codex-transport-seam, adapter-tests:contract-suite
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/room/room-host.test.ts

**Rationale.** Without this item, a Codex room in plan mode only leaves it through the host's /mode, so 'read-only until someone approves the plan' would be false for Codex.
Codex plan mode ends its turn with a `plan` item. Claude instead raises ExitPlanMode inside the turn.
Holding the room turn open and continuing it in the adapter matches Claude's semantics: one turn, one undo, the author keeps ownership. I kept that design. The alternative (approval after turn.completed plus a host prompt) lets room-host.dispatchNext run the next queued prompt first, and it would split ownership.
Corrections:
(1) Token usage is emitted outside the normalizer (codexTokenUsage in handleLine) and carries the Codex turnId. room-host attributes usage through turnOwners keyed by turnId, so the alias must also apply there, or the continuation's usage goes unattributed.
(2) approvals:typed-approval-request was listed as a hard dependency even though the design treats it as optional ('when it lands, also fill request'). It is now soft, which avoids blocking on another cluster.
(3) Plan detection uses the plan item's completion, which Codex emits only in collaboration mode 'plan'. A plan-mode turn with no plan item completes normally.

**Design.** codex.ts, active only when permissionMode === 'plan' and supportsPlanMode.

Track `latestPlanText` per active Codex turn from the plan item's completion.

On turn/completed with status 'completed' and a plan present:
- Do not push turn.completed. Keep it as `heldCompletion`.
- Emit `approval.requested {requestId:`codex-plan:${roomTurnId}`, approvalKind:'codex.plan', details:{toolName:'ExitPlanMode', displayName:'Plan approval', title:'Approve this plan?', input:{plan}, summary:'Plan approval'}}`. This is the same details shape Claude uses; session-model approvalFrom, chat-model approvalDetails and webview renderApproval already render it as a plan approval.
- If approvals' typed `request` exists by then, also fill `request:{kind:'plan', plan}`.
- Store it in pendingApprovals as kind 'codex.plan'.

resolveApproval for 'codex.plan':
- accept:
  1) setPermissionMode('ask'); host.ts republishes the config through agentConfigChanged on approval.resolved;
  2) emit approval.resolved;
  3) turn/start 'Implement the plan.' with policyFor('ask');
  4) enter continuation mode:
     - `turnAlias` maps the new Codex turnId to roomTurnId;
     - the alias is applied to every normalized event and to turn.usage events from codexTokenUsage;
     - the continuation's turn.started is suppressed;
     - activeTurnId tracks the Codex id, which interrupt and steer use.
- decline: approval.resolved, then release heldCompletion; the mode stays plan.
- cancel: approval.resolved, then release heldCompletion with status 'interrupted'.

While the turn is held:
- interrupt() settles the approval as cancel and releases the turn as interrupted.
- steer() is treated as decline plus a turn/start with the steer text, aliased the same way, still in plan policy.
- fail() releases the turn as 'process-exited'.
- turn/start failure on accept → agent.error, then release the turn as 'failed'.

**Compatibility.** No protocol change. The approval event has the same shape as Claude's ExitPlanMode, which every current client renders as a plan approval. Decision digests and transcript open-decision handling work because the approval comes before turn.completed.
A host restart while the turn is held behaves like Claude: endUnfinishedTurns marks the turn interrupted. When no reviewer is present, the host answers as it does today.

**Tests.** codex.test.ts with the transport seam:
- a plan-mode turn ending in a plan → approval.requested and no turn.completed;
- accept → mode ask, turn/start with the ask policy, continuation events and turn.usage carrying the original turnId, exactly one turn.completed at the end;
- decline → turn.completed, and the mode stays plan;
- interrupt while held → 'interrupted';
- steer while held → aliased continuation;
- a failed turn/start on accept → failed completion;
- no plan item → a normal completion.
room-host.test.ts: usage from the continuation is attributed to the original prompt author.
A contract-suite 'plan approval' case shared with Claude. Binary harness: collaborationMode plan produces a plan item.

## fake-model-binary-harness: Drive the real claude and codex binaries against local fake model APIs, with no credentials, for the steering spike, the Codex policy checks and fixture recording

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** codex-parity-status:codex-stderr-host-log
- **Files:** packages/agent-adapters/src/test-support/fake-models.ts, packages/agent-adapters/src/test-support/fake-models.test.ts, packages/agent-adapters/src/claude.binary.test.ts, packages/agent-adapters/src/codex.binary.test.ts

**Rationale.** Several items depend on what the binaries themselves do, which unit fakes cannot prove:
- whether Claude folds a priority:'next' message into a running loop;
- whether Codex untrusted plus workspaceWrite asks for patches;
- whether collaborationMode plan is accepted and yields a plan item;
- whether origin is tolerated on the floor version.
All of these can be checked with no account. Claude Code honours ANTHROPIC_BASE_URL with any key, and Codex supports a custom model_provider with wire_api 'responses' in a temp CODEX_HOME.
Corrections:
(1) Dependency direction was inverted. The CI job (ci-release) consumes this harness; the harness does not need the CI job. adapter-tests:codex-transport-seam is also unneeded, because the harness spawns real binaries.
(2) packages/agent-adapters/tsconfig has rootDir 'src' and includes src/**/*.ts. A src test that imports ../test-support/ would fail tsc with TS6059, so the helper lives under src/test-support/. The package is not published, and esbuild bundles only reachable code, so it never ships.
(3) There is no per-package vitest config. The root config includes packages/**/*.test.ts, so binary tests gate with describe.skipIf.
(4) Record mode needs adapter-tests' fixture format. Recording is added by adapter-tests on top of this harness rather than defined here.
Both binaries are available locally (claude 2.1.341 on PATH; floor 2.1.239 bundled in node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64; codex-cli 0.157.0).

**Design.** packages/agent-adapters/src/test-support/fake-models.ts: a node:http server on 127.0.0.1:0, never on 0.0.0.0.

Anthropic side:
- POST /v1/messages (ignore the query string, e.g. ?beta=true) streams SSE: message_start, content_block_start/delta/stop, message_delta, message_stop.
- Responses come from a per-test script of turns (text, tool_use Bash/Edit, thinking).
- Every request body is recorded.
- Requests without `tools` (titles, summaries) get a short canned text.
- /v1/messages/count_tokens → {input_tokens}.
- Any other path → 200 `{}`, and the path is logged so unexpected traffic is visible.

OpenAI side:
- POST /v1/responses streams SSE (response.created, response.output_item.added/done for message, function_call/shell and apply_patch custom tool calls, response.completed) from a script, and records requests.
- GET /v1/models → `{data:[]}`.

Launchers:
- `claudeAdapterAgainst(server, opts)` = ClaudeAgentAdapter with environment {ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY:'sk-ant-fake', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1', DISABLE_TELEMETRY:'1', DISABLE_AUTOUPDATER:'1', CLAUDE_CONFIG_DIR:tmp, HOME:tmp}. The executable is MULTICODE_TEST_CLAUDE, else the SDK's platform binary (the floor), else 'claude'.
- `codexAdapterAgainst(server, opts)` = CodexAppServerAdapter({executable: MULTICODE_TEST_CODEX ?? 'codex', environment: {...minimal, CODEX_HOME: tmp, FAKE_OPENAI_KEY:'x'}}). The tmp config.toml is: `model_provider = "fake"`, `[model_providers.fake]` with name, `base_url = "http://127.0.0.1:PORT/v1"`, `wire_api = "responses"`, `env_key = "FAKE_OPENAI_KEY"`, `request_max_retries = 0`, `stream_max_retries = 0`. Workspaces are temp git repos.

Tests are `src/*.binary.test.ts`, wrapped in `describe.skipIf(process.env.MULTICODE_BINARY_TESTS !== '1')`. They cover:
- a smoke test per provider;
- the codex-permission-modes scenarios;
- the claude-steering-priority spike assertions;
- origin on the floor and latest claude.

If a binary needs an endpoint the fake can't satisfy, the test fails with the logged path, and that check stays manual.

**Compatibility.** Test-only code. The helper compiles into dist but is not exported from index.ts or reachable from any bundle, and the package is not published. Binary tests are skipped in normal `npm test`. No secrets or network access beyond loopback.

**Tests.** Self-tests (always run): the SSE framing round-trips through a simple fetch reader for both APIs; unknown paths are logged. Binary smoke tests (opt-in): one plain reply per provider produces agent.started, a message and turn.completed, and the recorded request shows the prompt text.

## claude-steering-priority: Claude in-loop steering with SDKUserMessage priority:'next', behind capability gating, keeping interrupt-and-resend as the fallback; off by default until the harness validates it

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** codex-parity-status:claude-origin-stamp, codex-parity-status:fake-model-binary-harness, adapter-tests:contract-suite, adapter-tests:version-contract
- **Files:** packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/claude.binary.test.ts, packages/cli/src/agent.ts

**Rationale.** Confirmed in the pinned sdk.d.ts:
- SDKUserMessage has `priority?: 'now'|'next'|'later'`.
- `interrupt()` returns `{still_queued}` under the interrupt_receipt_v1 init capability.
- There is an `interrupt_cancel_queued_v1` capability (cancel_queued:true) and a `cancel_async_message` control request.
- But the 0.3.239 Query interface exposes neither: interrupt() takes no arguments, and there is no cancel method.
So in inject mode, Stop can only be made correct with the re-interrupt workaround. That workaround races the CLI's drain loop: the SDK docs say the next queued turn starts immediately.
Decision: keep the workaround only for the env-flagged dogfood phase. Make 'the SDK exposes cancel_queued or cancelAsyncMessage, and the CLI advertises interrupt_cancel_queued_v1' a hard precondition for the phase-2 default flip. Then the workaround can be deleted rather than shipped by default.
Gate on capabilities rather than version strings wherever possible. A version floor is used only for fold behaviour the spike validates and no capability advertises.
The rest of the original plan stands: a spike in the credential-free harness, explicit state, and the interrupt path kept permanently for older CLIs.

**Design.** Spike (fake-model harness):
- Script a Bash call `sleep 2 && echo done`, and push the steer mid-tool with priority 'next'.
- Assert:
  1) the next main-loop /v1/messages request contains the steer text;
  2) there is exactly one result;
  3) the Bash tool_result 'done' is present;
  4) which stdout signal marks a fold (replay-ack timing, a queued_command attachment, a re-emitted system/init);
  5) what happens when the steer arrives during final text generation;
  6) the contents of interrupt() still_queued.
- Record the floor as `claudeInjectSteeringSince`, alongside adapter-tests' version contract.

Adapter (claude.ts):
- Option `steering?: 'interrupt' | 'inject'` (default 'interrupt'). The CLI sets it from env MULTICODE_CLAUDE_STEERING=inject; there is no UI.
- The normalizer records claude_code_version and capabilities from system/init.
- In inject mode, start() adds `extraArgs: {'replay-user-messages': null}`.
- canInject() = steering === 'inject' && capabilities includes 'interrupt_receipt_v1' && version ≥ claudeInjectSteeringSince && !injectDisabled.

steer():
- If !canInject(), use the existing path.
- Otherwise push `{type:'user', message:{role:'user', content:text}, priority:'next', origin:{kind:'human'}, uuid: prompt.promptId, session_id, parent_tool_use_id:null}` and set `injected.set(uuid, 'sent')`.
- Pending approvals stay pending, as with Codex's turn/steer.
- Return the active turnId.

Acknowledgement:
- A replay ack (user frame with isReplay and a known uuid) → 'received'.
- The spike's fold signal → 'folded'.
- No ack within 3 s → injectDisabled, plus a host diagnostic notice. The message is already queued, so it is not resent.

On result:
- If every injected uuid is folded, complete normally.
- Otherwise hold turn.completed and keep the turnId (the existing continuation branch in consume()) for the CLI's follow-up run.
- A 5 s safety timer releases the held completion.

interrupt():
- `const receipt = await query.interrupt()`.
- If the SDK exposes a cancel API (feature-detected at runtime), cancel the injected uuids listed in still_queued.
- Otherwise (dogfood only) mark them cancelOnStart. When their run starts, call interrupt() again, drop that run's events and emit one 'interrupted' completion.

Rollout:
- Phase 0: spike, flag off.
- Phase 1: dogfood via env.
- Phase 2: default 'inject'. It requires all of:
  - an SDK cancel API plus interrupt_cancel_queued_v1;
  - weekly binary tests passing on floor and latest;
  - one live manual check by the owner.
  The re-interrupt workaround is then removed. The interrupt path stays for older CLIs.

**Compatibility.** Entirely host-local. The room protocol is unchanged (prompt.steer and prompt.steered as today), and participants see one turn either way. With the flag off, behaviour is byte-identical to today apart from the origin stamp. Phase 2 is likely to need an SDK bump, which the version-contract and SDK-update work covers.

**Tests.** claude.test.ts with the fake Query:
- inject pushes priority 'next', origin and uuid, and never calls interrupt();
- folded → one turn.completed;
- unfolded → a continuation across two results with one completion;
- the safety timer releases the held completion;
- interrupt with still_queued and no cancel API → a second interrupt and one 'interrupted' completion;
- with a fake cancel API → cancel called and no second interrupt;
- gating falls back for a missing capability, an old version, or no ack.
Binary harness: spike assertions 1-6 on floor and latest claude. The existing steer tests remain for the interrupt path.

