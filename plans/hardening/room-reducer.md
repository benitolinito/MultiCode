# Hardening spec: room-reducer

Validated (design + adversarial challenge). Status per item is the decision field.

## reducer-subpath-scaffold: Create a pure @multicode/protocol/room-reducer subpath (types, createRoomView, a reducer that passes messages through) with no behaviour change, and prove it is browser-safe by bundling it

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:bundle-smoke-test
- **Files:** packages/protocol/package.json, packages/protocol/src/room-reducer/index.ts, packages/protocol/src/room-reducer/types.ts, packages/protocol/src/room-reducer/reduce.ts, packages/protocol/src/room-reducer/selectors.ts, packages/protocol/src/room-reducer/copy.ts, packages/protocol/src/room-reducer/reduce.test.ts, packages/protocol/src/agent-config.ts, packages/protocol/src/index.ts, apps/vscode/src/protocol-browser-bundle.test.ts

**Rationale.** Location and name stand. A protocol subpath follows the ./pipe precedent (apps/relay-worker/src/index.ts:14). room-client would pull in ws. `RoomView` avoids confusion with the persisted room-state.json. Checking the original against the code turned up three things to change.

(1) The original reduceRoom recursed into room.history internally and returned only semantic facts. During a family-by-family migration this breaks both clients. Today each client recurses history itself: session-model.ts:175 and chat-model.ts:229-232, using entry.at as the clock. Once the reducer owns the recursion, a client handler for a family that has not moved yet (streams, tools, diffs, room.error) never sees the replayed entries. It also loses their timestamps. The fix: for every message, top-level or inside history, the reducer first emits a `received {message}` fact with `at` and `replayed`, then that message's semantic facts. Projections handle the types they still own from `received`, in order and with the right time. Migration then becomes a series of switch-case moves, never a change in data flow.

(2) The purity guard was a regex over the emitted JS. It is the wrong check and is easy to defeat (re-exports, dynamic import). It also has to read dist/ that a bare `vitest` run may not have rebuilt. The real failure mode is esbuild bundling this entry for a browser. So test exactly that: bundle the subpath with platform=browser and inspect the metafile. Put the test in apps/vscode, which owns esbuild and is the browser consumer. Resolving through the package name also proves the exports map works, and the bundle smoke test cannot do that, because no client imports the subpath yet.

(3) localRole cannot be a fixed input. The VS Code host UI receives a room.welcome, because it joins its own room through the relay (extension.ts:725), and must stay 'host'. The CLI only learns its role from `hosting` or welcome and shows 'Starting the room…' until then (ui.tsx:982). So localRole is optional, and welcome sets it only when it is unset.

I also dropped re-exporting the reducer from the main entry. Clients import the subpath. That way the CLI and extension bundles exercise it, and the ci-release smoke test covers its resolution under esbuild.

**Design.** Files: packages/protocol/src/room-reducer/{index.ts, types.ts, reduce.ts, selectors.ts, copy.ts}. Pure helpers that the main entry also re-exports: packages/protocol/src/{agent-config.ts, approval-view.ts, decisions.ts, workspace-text.ts}.

- package.json exports: add "./room-reducer": { types: "./dist/room-reducer/index.d.ts", import: "./dist/room-reducer/index.js" }. rootDir stays src.
- Move canCompactAgent into agent-config.ts. index.ts re-exports it, so the public surface is unchanged.
- room-reducer/index.ts also re-exports the pure helpers the webview will need: usage.ts (formatTokens, describeUsage, usageTotals, promptCount, formatCost), reasoning.ts (reasoningHeadline) and canCompactAgent. This gives ui-structure (P23) one browser-safe entry instead of a second ./usage subpath. Coordinate with that cluster.
- Import rule:
  - room-reducer files import values only from ./*, ../usage.js, ../reasoning.js, ../pipe.js (canonicalRoomCode), ../agent-config.js, ../approval-view.js, ../decisions.js and ../workspace-text.js.
  - From ../index.js they use `import type` only. Type-only imports from index.d.ts reach zod's types. That is acceptable because the webview tsconfig has skipLibCheck.
- types.ts:
  - RoomView is JSON-serializable, built from arrays and records with no Maps. Fields:
    - identity: localRole?: 'host'|'participant'; selfId?; roomId?; roomCode?; epoch?
    - membership and usage: participants; usage; promptLimit: number|null
    - prompts: queue; activePrompt: QueuedPrompt|null; activePromptStartedAt?
    - turns: activeTurns: Array<{turnId; startedAt}>; lastCompletedTurnId?
    - agent: agentConfig?; context?
    - streaming and tools: plan?; streams; tools
    - decisions: approvals; questions; expiredDecisionKeys: string[]
    - workspace: undoTarget?; undoneTurnIds; acceptedFiles
    - replay?: { authority: {activePrompt; startedAt?}; startedPromptIds: string[]; priorActivePromptId?: string }
  - Each field is populated by the family that owns it.
  - RoomFact = { at: number; replayed: boolean } & union on `kind`. The scaffold defines only `received { message: RoomServerMessage }`.
- reduce.ts:
  - Signature: `reduceRoom(view, message, now): { view; facts }`.
  - Pure: it never calls Date.now() and never mutates its inputs. It returns the identical view object when nothing changed.
  - For room.history it emits `received` for the history message itself, then recurses each entry with entry.at and replayed: true. Every entry yields its own `received` followed by its semantic facts.
  - It is total: unknown types give only `received`, and optional fields are read with `?? []` / `?? null`, because messages are cast, not validated (session.ts:400/403).
- Also export createRoomView(init?: { localRole? }) and hostingView(view, { self, roomCode, agentConfig? }), for the CLI's `hosting` UiEvent. The host TUI never receives a welcome.
- Module doc comment: record the rejected alternatives (see the drop item).
- No client changes in this step.

**Compatibility.** - No wire change.
- Additive exports. The moved function is re-exported.
- pipe.ts is untouched, so the relay-worker bundle is unchanged and needs no redeploy.
- Nothing is persisted.

**Tests.** - apps/vscode/src/protocol-browser-bundle.test.ts:
  - esbuild.build({ entryPoints: [require.resolve('@multicode/protocol/room-reducer')] (or a stdin import of the package name), bundle: true, platform: 'browser', format: 'iife', write: false, metafile: true }) must succeed.
  - No metafile input may be under packages/protocol/dist/{index,session,session-status}.js, zod or @noble, or start with node:.
  - This also proves the exports-map entry resolves.
- packages/protocol/src/room-reducer/reduce.test.ts:
  - An unknown message gives exactly one `received` fact and returns the identical view.
  - A deep-frozen view and message do not throw.
  - room.history with two entries gives received(history), received(e1, at = e1.at, replayed), received(e2, …), in order.
  - createRoomView output survives structuredClone.
  - A welcome does not overwrite localRole 'host'.
- npm test and npm run typecheck stay green. ci-release's bundle smoke test covers the CLI and extension bundles once clients import the subpath.

## approval-view-and-decision-lifecycle: One pure approvalView() and one decisionTransition() rule, adopted by both clients, alerts.ts, the host transcript and the host's digest map (fixes the array-command drift)

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** room-reducer:reducer-subpath-scaffold
- **Files:** packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/protocol/src/decisions.ts, packages/protocol/src/decisions.test.ts, packages/protocol/src/index.ts, packages/protocol/src/room-reducer/index.ts, packages/protocol/src/alerts.ts, packages/protocol/src/alerts.test.ts, packages/cli/src/room/transcript.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** The drift is real.
- session-model.ts:396 joins an array command.
- chat-model.ts:761 does not, and does not trim either.
- alerts.ts:55 reads only a string.
- The webview checks ExitPlanMode a third time.

I found three things to change.

(1) The decision open/close rule has five copies, not four. room-host.ts:611-617 trackDecision keeps the decisionDigests map with the same open/close/clear-on-turn-end rule, and it is the authority: once a turn ends, the host rejects any answer. The clients' expiry (pending-decisions) only makes sense because it mirrors that. Adopting decisionTransition there too ties host acceptance and client display to one function. The doc comment must say this function defines which decisions the host still accepts, and a room-host test pins it, so a later UI-motivated edit cannot loosen host checks unnoticed.

(2) Joining an array with ' ' and silently dropping non-string parts is a review-integrity hazard. ['bash','-lc','rm -rf x; ls'] would render as `bash -lc rm -rf x; ls`, which misstates the argument boundaries a reviewer is approving. Dropping a non-string element hides part of the request. Instead, POSIX-quote any element that contains whitespace or shell metacharacters, and render non-string elements as JSON. The digest is over the raw event either way, so this only makes the display faithful.

(3) The original said to read `event.request` and `request.truncated`, but those fields do not exist yet, so the code cannot reference them. The approvals cluster (P4/P15) extends approvalView when it adds them. If this lands first, it reads only `details.truncated` when that is a boolean.

I also moved decisions.ts to the protocol root, next to approval-view.ts, because it is imported by host code that has nothing to do with the reducer.

**Design.** packages/protocol/src/approval-view.ts, exported from the main entry and re-exported by room-reducer:
- `interface ApprovalView { kind: string; heading: string; title?: string; command?: string; cwd?: string; reason?: string; summary?: string; toolName?: string; plan?: string; isPlan: boolean; truncated?: boolean }`.
- `approvalView(event, agentName = 'The agent')`. Rules:
  - text() trims and drops empty values.
  - An array command is joined after POSIX-quoting the parts that need it. Non-string parts are JSON.stringify'd, not dropped.
  - command falls back to input.command only when toolName === 'Bash'. Today alerts.ts reads input.command for any tool; Claude puts a command there only for Bash, so the difference is negligible.
  - isPlan = toolName === 'ExitPlanMode', and plan = input.plan.
  - heading = 'Approve this plan?' | 'Run this command?' | details.title | `${agentName} wants to continue`.
  - title = trimmed details.title.
  - summary is dropped when there is a command or when it equals the heading.
  - reason = details.reason ?? details.description.
  - truncated = details.truncated === true.
- `approvalText(view): string` builds VS Code's multi-line text, moved from chat-model with the same output for string inputs.

packages/protocol/src/decisions.ts, exported from the main entry and re-exported by room-reducer:
- `type DecisionKey = `a:${string}` | `i:${string}``.
- `decisionKey(event)`.
- `decisionTransition(event): { open?: DecisionKey; close?: DecisionKey; closeAll?: true } | undefined`.
- closeAll fires on turn.completed (any status) and on agent.exited, exactly as room-host.ts:616, transcript.ts:203 and alerts.ts:88 do today.

Adopt it in:
- alerts.ts: roomAlert uses approvalView(event).command, and openDecisionAlert uses decisionTransition.
- room/transcript.ts: the decision half of trackDecision uses it. The openTurns tracking stays, and the snapshot shape is unchanged.
- room/room-host.ts: trackDecision uses it for the decisionDigests map.
- session-model.ts: approvalFrom = approvalView plus requestId. PendingApproval keeps its current shape (title = heading).
- chat-model.ts: approvalDetails and approvalText call approvalView and approvalText. TimelineItem.approval gains the optional `isPlan` and `truncated`. Dropping the webview's own ExitPlanMode check is ui-structure's job.

**Compatibility.** - No wire change.
- decisionDigest is computed by RoomClient over the raw event, so the digests reviewers send are unchanged.
- RoomTranscript snapshot and restore are unchanged, so no saved-state migration is needed.
- room-host's accept/reject behaviour is unchanged; a test pins it.
- Visible changes:
  - VS Code now trims approval fields and shows array commands.
  - Array commands now show shell quoting in both clients.
- The webview ships in the same VSIX as chat-model, so there is no skew.

**Tests.** - approval-view.test.ts, table-driven:
  - ['npm','test'] gives 'npm test'.
  - ['bash','-lc','rm -rf x; ls'] gives `bash -lc 'rm -rf x; ls'`.
  - A non-string part renders as JSON.
  - A Bash input.command fallback, and no fallback for a non-Bash tool.
  - ExitPlanMode gives isPlan and plan.
  - Whitespace-only fields are dropped, and a summary equal to the heading is dropped.
  - description is the reason fallback.
  - details.truncated is passed through.
- decisions.test.ts covers every AgentEvent type.
- room-host.test.ts: a digest for an approval opened before a turn.completed is rejected after it, and accepted before it. This pins host behaviour through the shared helper.
- alerts.test.ts: an array-command approval produces 'Approval needed to run: npm test'.
- chat-model.test.ts: an array-command approval shows 'Command: npm test'.
- session-model.test.ts: an array command is shell-quoted.
- Existing transcript.test.ts, room-host.test.ts and approval tests stay green unchanged.

## identity-replay-membership-usage: Family 1: welcome, history replay settlement, participants and roles, usage and prompt limit, agent config and context, with shared notice text; both clients switch to driving from facts

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** room-reducer:reducer-subpath-scaffold
- **Files:** packages/protocol/src/room-reducer/reduce.ts, packages/protocol/src/room-reducer/types.ts, packages/protocol/src/room-reducer/copy.ts, packages/protocol/src/room-reducer/reduce.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/output.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** The duplication is confirmed:
- session-model.ts:172-207 and chat-model.ts:227-253/343-352 (welcome and replay settlement);
- :254 and :259 (the prompt-limit text);
- :292 and :556 (context clamping).
The fix (a) premise is also confirmed. RoomTranscript.trim (transcript.ts:216-226) keeps the open turn.started and open approvals but not prompt.started, so truncated history can lose the running prompt. VS Code re-adds it, and the CLI does not.

I found three defects in the original.

(1) promptShown = startedPromptIds.includes(id) is wrong on reconnect. RoomClient asks for incremental history ({epoch, after: seq}; room-client index.ts:164). The replay after a reconnect therefore usually does not contain the running prompt's prompt.started, even though the CLI already showed it. VS Code is safe, because addPrompt deduplicates by timeline id. The CLI's append-only transcript would print the prompt a second time on every reconnect. The fix is to record priorActivePromptId (the view's activePrompt before the welcome overwrote it), so that promptShown = startedPromptIds.includes(id) || priorActivePromptId === id.

(2) The original deleted VS Code's private clock in this family. Unmigrated handlers (streams, tools, reasoning durations) still call this.now() during replay. Instead, they now run from `received` facts, so the clock is set from fact.at around the legacy handler. It is deleted in streams-and-tools, when nothing uses it.

(3) Wording for plain mode (output.ts) belongs here, once. The separate plain-text item duplicated it.

**Design.** Reducer cases:
- room.welcome, room.history, participant.joined/left/capabilities/synced/syncing, room.usage, agent.config, and agent.event context.usage.
- A welcome:
  - sets localRole ??= 'participant';
  - stores replay = { authority, startedPromptIds: [], priorActivePromptId: view.activePrompt?.promptId } when history is true;
  - settles immediately when history is falsy (old hosts).

Facts (each after `received`):
- joined { roomCode; selfId; others; reconnect }, where reconnect is true when selfId was already set.
- historyTruncated.
- replaySettled { activePrompt; promptShown; abandonedTurnIds }.
- promptLimit { limit; initial }.
- participantJoined { participant; firstConnection }.
- participantLeft { participantId; name; lastConnection }.
- roleChanged { participant; self }.
- agentModeChanged { from; to }.

sameName uses localeCompare with sensitivity 'accent'.

Settling a replay:
- activePrompt = authority.activePrompt.
- activePromptStartedAt = the replayed start when it is the same prompt, else the authority's start.
- With no authority prompt, activeTurns is cleared and those ids go into abandonedTurnIds.

copy.ts holds promptLimitNotice, welcomeLimitNotice, roleName (moved from session-model) and historyTruncatedNotice.

CLI:
- SessionState gains `room: RoomView`. The participants, role, selfId, roomCode, agent, usage, promptLimit and context fields move under it, and their ~11 readers in ui.tsx are updated.
- applyUiEvent:
  - sanitizes first (CLI-only);
  - reduces;
  - folds facts into TranscriptItems with today's wording;
  - routes `received` facts for unmigrated types to the existing switch, passing fact.at as now. applyRoomMessage no longer recurses history itself.
- On replaySettled with !promptShown and an activePrompt, append the prompt item.
- `hosting` uses hostingView.

VS Code:
- `private room = createRoomView({ localRole: mode === 'host' ? 'host' : 'participant' })` in start, stopped and reset.
- handle(): reduce, then for each fact set this.clock = fact.replayed ? fact.at : undefined and apply it. `received` goes to the legacy switch for unmigrated types. replayAuthority is deleted.
- snapshot() reads participants, usage, promptLimit, agentConfig and context from this.room.
- replaceStartingLine and removeTrailingLeftMessage are kept, driven by joined and participantJoined (when firstConnection).

output.ts: both prompt-limit lines use promptLimitNotice and welcomeLimitNotice. The module-level announcedPromptLimit stays: it is reset on each welcome, and one process joins one room.

**Compatibility.** - No wire change.
- Old hosts (no epoch, history, usage or promptLimit) are handled, and a welcome without history settles at once.
- Intended visible changes:
  - the CLI shows the running prompt after a truncated first replay, but not again on reconnect;
  - plain mode's limit text gains the exemption clause.
- Nothing is persisted.
- Land the CLI and VS Code halves in one PR.

**Tests.** reduce.test.ts:
- Port 'trusts the welcome over a replayed turn that never finished' from both suites.
- The first join with truncated history gives promptShown = false.
- A reconnect (welcome with the same activePrompt, empty incremental history) gives promptShown = true.
- A welcome without history settles immediately.
- firstConnection and lastConnection with two connections, including the accent-insensitive match.
- roleChanged for self and for others.
- The promptLimit fact fires only on a change.
- context.usage: windowTokens 0 is ignored, and a negative usedTokens is clamped.
- History facts carry replayed and the entry's `at`.

session-model.test.ts (field paths updated):
- New: a truncated replay shows the running prompt once.
- New: a reconnect does not duplicate it.

chat-model.test.ts: unchanged, plus a replayed command's timestamps still come from entry.at. This guards the clock-via-received path.

ui.test.ts stays green.

## queue-prompts-turn-lifecycle: Family 2: queue, prompt start and steer, interrupts and turn lifecycle (fixes the CLI leaving a dead turn 'working' after agent exit)

- **Decision:** implement
- **Risk:** medium
- **Depends on:** room-reducer:identity-replay-membership-usage
- **Files:** packages/protocol/src/room-reducer/reduce.ts, packages/protocol/src/room-reducer/selectors.ts, packages/protocol/src/room-reducer/reduce.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** Verified. The CLI's agent.exited case (session-model.ts:330-332) only logs, and the working flag (ui.tsx:654) includes activePrompt, so it stays on. The room stays open after the agent dies: host.ts's event loop just awaits forever, and room-host.ts:257 clears activePrompt. VS Code (chat-model.ts:660-672) and the host already clear the turn.

Two clarifications.

(1) Until families 3 and 5 land, the CLI's turnEnded handler must still do its local stream and tool flush and its approval clear (today's code at session-model.ts:335-344) before appending the turn line. The fact order is designed so this hybrid state is well defined.

(2) Mirror the host on status 'pending-conflict': room-host.ts:254 does not clear activePrompt for it. Nothing emits that status today, so this changes nothing, but the reducer should agree with the authority.

**Design.** Reducer cases:
- prompt.queued (deduplicated against the queue and activePrompt), prompt.updated, prompt.removed, prompt.steered, prompt.started and agent.interrupt.requested;
- agent.event turn.started, turn.completed and agent.exited.

State:
- activePrompt and activePromptStartedAt (= at on prompt.started).
- activeTurns: turn.started pushes {turnId, startedAt: at} and sets activePromptStartedAt ??= at.
- lastCompletedTurnId.

Facts:
- promptStarted { prompt; self }.
- promptSteered { prompt; self }.
- interruptRequested { participantId; name; self }.
- turnStarted { turnId }.
- turnEnded { turnId; status?; durationMs? }, where durationMs = at - (activePromptStartedAt ?? turn.startedAt).
- agentExited { exitCode; signal; abandonedTurnIds }.

On turn end, activePrompt is cleared (except for pending-conflict) and the turn is removed. On agent exit, activePrompt, its start and all activeTurns are cleared.

Selectors: isTurnRunning, activeTurnIds, isWorking.

CLI:
- Remove activePrompt, queue and turnStartedAt from SessionState.
- working = isWorking(room) || the CLI-local streams, tools and thinking (until family 5).
- ui.tsx finish() replaces room with { ...room, activePrompt: null, activeTurns: [] }.
- Transcript wording is unchanged.

VS Code:
- Remove queue, activePrompt, activePromptStartedAt and the turnStartedAt Map.
- activeTurnIds and the ISO startedAt come from room.activeTurns.
- addPrompt is driven by the promptStarted and promptSteered facts, deduplicated by id.
- The interrupt notice keeps the name.

**Compatibility.** - No wire change.
- The only visible change: the CLI stops showing 'working' after the agent dies mid-turn.

**Tests.** reduce.test.ts:
- queued then started removes the prompt from the queue;
- a duplicate queued for the active prompt is ignored;
- steer removes the prompt and sets self;
- turn.started without a prompt sets the start time;
- turnEnded.durationMs uses the prompt start;
- pending-conflict keeps activePrompt;
- agent.exited mid-turn clears everything and lists the abandoned turns.

session-model.test.ts: new test that after an agent exits mid-turn, room.activePrompt is null and activeTurns is empty.

ui.test.ts: new test that no spinner shows after agent.exited.

chat-model's queue and steer tests stay unchanged.

## pending-decisions: Family 3: pending approvals and questions in the reducer, expired on any turn end or agent exit as the host does, with late resolutions flagged rather than swallowed (fixes VS Code leaving approvals pending forever)

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** room-reducer:approval-view-and-decision-lifecycle, room-reducer:queue-prompts-turn-lifecycle
- **Files:** packages/protocol/src/room-reducer/reduce.ts, packages/protocol/src/room-reducer/types.ts, packages/protocol/src/room-reducer/reduce.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/chat.ts

**Rationale.** The bug is confirmed. VS Code never settles pending decisions on turn end (chat-model.ts:631-639), so the card stays clickable while the host has already cleared every digest (room-host.ts:616). Any answer is then rejected with 'That request is no longer open'. Client-side expiry on any turn.completed or agent.exited (closeAll) is correct because it mirrors exactly what the host accepts. It is still needed after the approvals cluster's P3 fix, because already-deployed and git-clone hosts lag.

I changed one thing. The original swallowed a resolution whose key was already settled. That throws away true information. When a fixed host sends approval.resolved(cancel) after turn.completed, VS Code should show the real outcome ('Stopped') rather than the guess 'Expired'. The reducer should report and the projection decide. So the reducer tracks only expired keys (FIFO, 200) and emits the resolution fact with afterExpiry: true. The CLI suppresses those lines, which keeps today's silent clear. VS Code upserts the real status. Normally settled keys need no tracking, because incremental replay ({after: seq}) does not re-deliver resolutions.

**Design.** State:
- approvals: PendingApproval[] = { requestId; approvalKind; view: ApprovalView; event; turnId?; requestedAt }.
- questions: PendingQuestion[] = { requestId; questions; turnId?; requestedAt }.
- turnId is set only when exactly one turn is running, for VS Code's placement of inputs.
- expiredDecisionKeys: a FIFO capped at 200.

Transitions come from decisionTransition.

Facts:
- approvalRequested { approval }. Upserted, and emitted again on re-request. A re-request also removes its key from the expired set.
- approvalResolved { requestId; decision; approval?; afterExpiry }.
- questionAsked { question }.
- questionAnswered { requestId; answers; question?; afterExpiry }.
- questionCancelled { requestId; reason?; question?; afterExpiry }.
- decisionsExpired { approvals; questions; reason: 'turn-ended'|'agent-exited' }. Emitted only when something was pending, and before turnEnded/agentExited.
- A resolution for a key never seen (trimmed from history) emits with approval undefined and afterExpiry false.

CLI:
- Remove SessionState.approvals and questions. ui.tsx uses room.approvals[0] and room.questions[0], and reads view.* fields.
- decisionsExpired appends nothing.
- Resolution facts with afterExpiry are not printed. Others print today's 'decision' lines.
- finish() clears room.approvals and room.questions.
- sentDecisions is unchanged.

VS Code:
- The approval and input items are driven by facts.
- decisionsExpired sets status 'expired' on each pending item.
- An afterExpiry resolution upserts its real status.
- approvalFailed only reopens an item whose status is 'resolving', which is already the case.
- Webview stateLabels gain expired: 'Expired'. This is a one-line change in the same VSIX; coordinate with ui-structure's split.

**Compatibility.** - No wire change.
- Works against every host:
  - old hosts: client-side expiry;
  - fixed hosts: the resolution arrives first and settles the item, or arrives after and corrects the expired label.
- Matches the host's digest clearing, the transcript and alerts, which all use decisionTransition.
- Nothing is persisted.

**Tests.** reduce.test.ts:
- request then resolve;
- request then turn.completed gives decisionsExpired before turnEnded;
- request, turn.completed, then a late approval.resolved(cancel) gives approvalResolved with afterExpiry: true;
- request, approval.resolved, then turn.completed gives no expiry;
- an unknown resolve emits with afterExpiry false;
- agent.exited expires both kinds;
- the FIFO is capped at 200;
- a re-request after expiry is live again;
- in replay, an approval opened and resolved inside the history leaves none pending.

chat-model.test.ts:
- New: a pending approval becomes 'expired' when its turn ends, and approvalFailed does not reopen it.
- New: a late cancel turns 'expired' into 'cancelled'.

session-model.test.ts:
- The existing approvals test passes with updated paths.
- New: a late cancel prints no line.

ui.test.ts: 'answers an approval with a single key' stays green.

## plan-undo-workspace-actions: Family 4: plan, undo target, workspace actions and diff attribution, plus reviewer /undo in the CLI (TUI and plain join), resolved from the reducer's undo target

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** room-reducer:queue-prompts-turn-lifecycle
- **Files:** packages/protocol/src/room-reducer/reduce.ts, packages/protocol/src/room-reducer/selectors.ts, packages/protocol/src/room-reducer/copy.ts, packages/protocol/src/workspace-text.ts, packages/protocol/src/room-reducer/reduce.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/host.ts, packages/cli/src/output.ts, packages/cli/src/workspace-actions.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** Verified:
- The host accepts workspace.action from reviewers (room-host.ts:512-515).
- The schema requires a turnId (index.ts:149).
- The host refuses anything but the current undo target, and refuses during a running turn (workspace-actions.ts:137-141).
- The TUI marks /undo hostOnly (session-model.ts:85), and join.ts has no /undo.

A CLI reviewer therefore cannot undo, even though the README says reviewers can. A participant can only send a valid request if it knows the target turnId, which is exactly what the shared undoTarget provides.

I made four changes.

(1) I folded the separate plain-text item into this one. The only thing join.ts needs a RoomView for is resolving `/undo` with no id. That case is real for plain `multicode join` users, who never see turn ids.

(2) The join stdin parsing moves into a pure, exported participantCommand(text, view) function. It is unit-testable today only through a live stdin.

(3) The host TUI also sends `/undo <turnId>`, and host.ts accepts an optional id. The undo then targets the turn the user saw. If a new turn finished in between, the host's order check refuses it rather than silently undoing a different turn. The TUI child is the same binary, so there is no version skew.

(4) The claim that 'viewers never get a stdin loop' is imprecise. join.ts:72 keys the loop on the --viewer flag, not on capabilities. The behaviour is unchanged and the doc wording is corrected.

Hidden coupling: host-engine P12 replaces host.ts's stdin regexes with parseSlashCommand and adds one permission table. Whichever lands second ports `/undo [id]` and the `requires` field into the other.

**Design.** Reducer cases: plan.updated, workspace.undoable, workspace.action.applied and workspace.diff.

State:
- plan = { turnId; items; explanation? }, copied.
- undoTarget.
- undoneTurnIds: undo-turn adds event.turnId.
- acceptedFiles: accept-file adds paths, revert-file removes them, and turn.started clears them.

Facts:
- workspaceAction { event }.
- diff { diff; turnId?; files }. turnId is matched among activeTurns by revision === id or startsWith(id + ':'). files = diff.files ?? filesFromPatch(diff.text); filesFromPatch moves to protocol/workspace-text.ts.
- turnEnded gains plan?, set when the plan belongs to the ending turn.

Selectors:
- planView: VS Code's rule.
- livePlan: shown only while the plan's turn runs.
- undoableTurnId: undoTarget.turnId, else lastCompletedTurnId unless already undone. Undefined while any turn runs.
- undoAuthor.

copy.ts: workspaceActionText(event), using the CLI wording. VS Code's '· restored…' line changes to it.

CLI:
- SlashCommand gains `requires?: 'prompter'|'reviewer'|'host'`, and hostOnly maps to 'host'. /undo requires 'reviewer'. availableCommands checks can(room, requires).
- runCommand('/undo'): with no undoableTurnId(room), notice 'Nothing to undo'. Otherwise send `/undo <turnId>` and notice 'Undoing the turn <author> prompted…'.
- join.ts:
  - `let view = createRoomView()`, updated with reduceRoom on every message;
  - setActiveAgentDisplayName reads view.agentConfig;
  - the stdin handler delegates to exported participantCommand(text, view): RoomClientMessage | { error } | { prompt }, which handles /approve, /stop, /interrupt, /answer and `/^\/undo(?:\s+(\S+))?$/`;
  - /undo with no id uses undoableTurnId(view), else errors 'No turn to undo'.
  - No default `/approve` without an id: approving 'whatever is first' in plain mode is a review-integrity risk.
- host.ts stdin: `/^\/undo(?:\s+(\S+))?$/` passes the id to withLastTurn, which already keeps an explicit id.

VS Code:
- Remove undoTarget, undoneTurnIds, acceptedFiles, lastCompletedTurnId and plan. Use the selectors.
- handleWorkspaceDiff keeps its placement logic and takes turnId and files from the fact. It gains per-file counts from patch text when the host sends no `files`.

**Compatibility.** - No wire change. Participants have always been able to send workspace.action, and the host checks reviewer.
- Hosts that predate workspace.undoable fall back to lastCompletedTurnId, as VS Code does today.
- `/undo <id>` and the new join parsing are only ever sent by the same binary (TUI to its child) or typed by a person.
- Visible changes:
  - the CLI offers /undo to reviewers;
  - VS Code's undo line wording changes;
  - VS Code shows per-file counts for old hosts.

**Tests.** reduce.test.ts:
- plan replaced whole;
- planView visibility;
- the undo target, the fallback, undone, and gating while a turn runs;
- accepted files;
- diff turn attribution;
- the files fallback from the patch.

session-model and ui tests:
- a reviewer participant sees /undo in /help and suggestions, and sending it writes `/undo <turnId>`;
- a prompter without reviewer does not see it;
- no target gives 'Nothing to undo'.

join.test.ts: participantCommand unit tests:
- `/undo abc` sends undo-turn with abc;
- `/undo` resolves from a view that has seen workspace.undoable;
- `/undo` with no target gives an error;
- the existing /approve and /answer parses are unchanged.

host: `/undo <id>` keeps the explicit id (withLastTurn already has a unit test; add the id case).

chat-model's undo, checklist and diff tests stay unchanged.

## streams-and-tools: Family 5: streamed message and reasoning text and running tools in the reducer, settled on turn end (VS Code command and tool items stop spinning after an interrupt); remove VS Code's replay clock

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** room-reducer:pending-decisions
- **Files:** packages/protocol/src/room-reducer/reduce.ts, packages/protocol/src/room-reducer/types.ts, packages/protocol/src/workspace-text.ts, packages/protocol/src/room-reducer/reduce.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** Verified:
- VS Code's turn.completed (chat-model.ts:631-639) settles only reasoning.
- Command and tool items stay 'running'.
- The webview treats any 'running' step as live (chat.ts:1190), so an interrupted turn's group keeps spinning.
- The CLI flushes streams and tools (session-model.ts:337-340).

One change from the original. For command.exited with exitCode null, the original made the status 'completed' everywhere. That would change VS Code from 'exit unknown', which the webview renders as a failure, to a success label. Codex sends null whenever it reports no exit code (codex.ts:272), which includes declined and killed commands, so 'completed' can misreport. The fact therefore carries exitCode, and its status is 'completed' for 0, 'failed' for non-zero, and 'unknown' for null. Each projection keeps today's label for null: the CLI shows completed, VS Code shows 'exit unknown'. Unifying that is a separate UX call, not a refactor side effect.

This is the last family, so VS Code's private clock is deleted here: every handler is fact-driven by now.

**Design.** Reducer cases: agent.message.delta/completed, agent.reasoning.delta/completed, command.started/output/exited, tool.started/output/completed, agent.started and agent.error.

State:
- streams: {itemId; turnId; stream; text; startedAt}[].
- tools: RunningTool = {itemId; turnId; kind; name; detail; cwd?; startedAt}.
- Output is not kept in the view.

Facts:
- streamDelta { stream; itemId; turnId; chunk }.
- streamCompleted { stream; itemId; turnId; text (event.text || buffered); startedAt; interrupted }.
- toolStarted { tool }, ignored for a duplicate itemId.
- toolOutput { itemId; turnId; chunk }.
- toolFinished { tool?; itemId; turnId; kind; name; status: 'completed'|'failed'|'interrupted'|'unknown'; exitCode?; output?; durationMs? }, where durationMs = event.durationMs ?? at - startedAt.
- agentStarted.
- agentError { message }.

Order on turn.completed, then likewise for all turns on agent.exited:
1. streamCompleted (interrupted) for that turn's streams;
2. toolFinished for every running tool, 'interrupted' if the turn status is interrupted, else 'completed';
3. decisionsExpired;
4. turnEnded.

CLI:
- Remove streaming, thinking and tools from SessionState.
- The live region reads room.streams (the latest reasoning stream is the thinking line) and room.tools.
- A local outputs Map keeps the 8k tail.
- Transcript items are built from facts with today's wording. A null exitCode renders as completed.
- shellCommand moves to protocol/workspace-text.ts.

VS Code:
- reasoningItems and renderReasoning are fed from facts.
- Messages upsert from streamDelta and streamCompleted.
- Commands and tools upsert from the tool facts, labelled 'exit N' or 'exit unknown' from exitCode.
- Items finished by a turn end become 'interrupted' or 'completed'.
- Delete `clock`. Timestamps come from fact.at.

**Compatibility.** - No wire change.
- Host transcript compaction already folds unfinished deltas on turn end, so replay and live agree.
- The visible change is VS Code items settling on turn end.
- Memory: in-flight text only.

**Tests.** reduce.test.ts:
- delta accumulation;
- the empty-text fallback;
- interleaved items across turns;
- an interrupted turn flushes in the documented fact order;
- exitCode null gives status 'unknown';
- the tool's own durationMs wins;
- a duplicate tool.started is ignored;
- replay durations come from entry.at.

The existing CLI and VS Code streaming, reasoning-grouping and thinking-label tests stay green unchanged, including VS Code's 'exit unknown' label.

New chat-model test: an interrupted turn leaves no item with status 'running'.

ui.test.ts thinking test stays green.

## selectors-and-test-consolidation: Shared selectors (can, self usage, participant groups, prompt allowance, alert context) replace the remaining client copies; add reducer-level tests and a golden conversation fixture without deleting client tests

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** room-reducer:streams-and-tools, room-reducer:plan-undo-workspace-actions
- **Files:** packages/protocol/src/room-reducer/selectors.ts, packages/protocol/src/room-reducer/selectors.test.ts, packages/protocol/src/room-reducer/fixtures/conversation.json, packages/protocol/src/room-reducer/reduce.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** The selectors are right:
- can() exists in the CLI as session-model.ts:126, and VS Code's canApprove/canManageQueue (chat-model.ts:431-432) ignore the 'host' capability.
- Alert context is built twice (ui.tsx:733-738 and chat-model.ts:365-374).
- Usage stays keyed by lowercased name, per the critic.

One change from the original. 'Move' the shared client test cases into the reducer suite becomes 'add'. The client suites are the only end-to-end check that facts are projected correctly: wording, placement, deduplication. Deleting them in a refactor series removes the safety net the critic relied on ('behind both existing test suites'), and the duplication costs only CI seconds. Prune duplicates later, and only where a client test asserts nothing about the projection.

**Design.** selectors.ts:
- self(view).
- can(view, 'prompter'|'reviewer'|'host'): true when localRole is host, or when self has the capability or the 'host' capability.
- selfUsage.
- participantGroups: VS Code's merge, without the formatted string.
- promptAllowance: { limited, used, limit, left, warn }, with warn at max(1, floor(limit/5)).
- alertContext(view): the AlertContext roomAlert takes, built from the pre-message view.
- canCompact.
- contextView, with percentUsed clamped.

CLI: remove can, self and ownUsage from session-model and update the internal callers and tests. These are CLI-internal and have no external consumers. ui.tsx builds roomAlert's context with alertContext(state.room).

VS Code:
- snapshot() is built from the selectors.
- alertFor = roomAlert(message, alertContext(this.room), now).
- canApprove = can(room, 'reviewer') and canManageQueue = can(room, 'prompter').

Tests:
- Add selectors.test.ts.
- Add fixtures/conversation.json: RoomServerMessage[] with `now`, covering welcome+history, a queue, an approval, an interrupt, an undo and an agent exit. Snapshot the facts it produces.
- When the compat harness's N-1 frames exist, feed them through the same test.
- Client suites are kept intact.

**Compatibility.** - No wire change.
- canApprove also honours a bare 'host' capability, which the host always pairs with reviewer, so nothing changes in practice.
- Nothing is persisted.

**Tests.** Selector tests:
- host by localRole;
- a participant with the host capability;
- a reviewer;
- a viewer;
- the allowance warn threshold;
- participantGroups merges duplicate names and marks self;
- alertContext equals today's fields for the same state, checked against both clients' old construction.

Golden facts snapshot.

All existing client tests stay green, and none are deleted in this series.

## plain-text-projection-and-join-state: Separate plain-text (output.ts) reducer projection: folded into other items, not done separately

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** The useful parts are covered elsewhere:
- join.ts keeping a RoomView for `/undo` with no id is now in plan-undo-workspace-actions, with a testable participantCommand parser.
- The unified prompt-limit wording in output.ts is in identity-replay-membership-usage.

The rest does not hold up against the code.
- The 'leaks across rooms in one process' premise is false. A CLI process hosts or joins exactly one room, and announcedPromptLimit is reset on every welcome (output.ts:143).
- Threading facts through printRoomMessage would change the onRoomEvent signature host.ts uses (host.ts:363) for no behavioural gain.
- A RoomView in host.ts plain mode is unnecessary: host stdin `/undo` uses the authoritative turns.lastTurnId.
- Defaulting `/approve` to the first pending approval in plain mode is a review-integrity risk (approving something the person may not have identified), so it is not added.

**Design.** No separate work. See plan-undo-workspace-actions (join.ts view and participantCommand) and identity-replay-membership-usage (output.ts copy).

**Compatibility.** None.

**Tests.** None beyond those items.

## no-unified-transcript-or-room-client-home: Do not unify the two transcripts, do not home the reducer in room-client, and do not key usage by participant ID

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** Each alternative was checked against the code and rejected.
- Unifying TranscriptItem and TimelineItem: Ink's <Static> needs append-only items, while the webview upserts and reorders (diff placement at chat-model.ts:508-522, reasoning grouping, the 300-item cap, join/leave suppression). LIVE-SESSIONS-PLAN.md:35 makes this deliberate, and facts serve both.
- room-client as the home: it would drag ws in, and the webview could not import it.
- Keying usage by participant ID: rejoin keys are per process (room-client index.ts:94), so a reload would reset quotas.
- Posting RoomView straight to the webview: possible later, since the view is JSON-safe, but that belongs to ui-structure.
- Letting the reducer own history recursion without passing messages through: rejected in the scaffold, because it breaks unmigrated handlers during the migration.

**Design.** No work. Record these decisions in the room-reducer/index.ts module doc comment, as part of the scaffold item.

**Compatibility.** None.

**Tests.** None.

