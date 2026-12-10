# Hardening spec: approvals

Validated (design + adversarial challenge). Status per item is the decision field.

## adapter-self-cancel: Adapters emit approval.resolved / input.cancelled, explicitly marked withdrawn, for every request they abandon themselves

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/index.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/output.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/transcript.test.ts

**Rationale.** I checked this against the code and it holds. claude.ts:745 cancelPending denies pending permissions and pushes nothing, while inputs get input.cancelled. It runs on steer (557, 654), interrupt (572), turn completion (661), stop (630) and process exit (680). In the exit path it runs after turn.completed and agent.exited are pushed. The abort handler at 702 settles silently. codex.ts handleLine ignores `serverRequest/resolved` ({threadId, requestId}, confirmed in the generated v2 ServerNotification union from codex-cli 0.157.0). It also clears pendingApprovals only in fail(), and the exit handler pushes agent.exited before fail(). There are two more consequences the spec did not list. RoomTranscript.isStillOpen (transcript.ts) pins every unresolved approval.requested against trimming, so after a Claude steer a stale request stays pinned in replay until the turn ends. And RoomHost.decisionDigests keeps the stale digest. Reusing approval.resolved{decision:'cancel'} is the right compatible choice, because every deployed client already settles it ('Stopped' / 'Denied and stopped'). A new event type would be ignored and leave the cards stale forever. I changed one thing from the spec. Signalling 'nobody decided' by the mere presence of `reason` overloads a free-text field: a future 'deny with comment' feature would be misread as expired. An explicit `withdrawn: true` discriminator costs the same, is unambiguous, and keeps `reason` purely for display. I also dropped the spec's English-string heuristic for input.cancelled, for the same reason the system lens rejects regexes over close reasons.

**Design.** Protocol (packages/protocol/src/index.ts):
- approval.resolved becomes `{ type; requestId; decision: ApprovalDecision; withdrawn?: true; reason?: string }`.
- input.cancelled becomes `{ type; requestId; reason?: string; withdrawn?: true }`.
- Doc comment: `withdrawn` means no person decided; the agent or adapter abandoned the request (turn ended, redirected, interrupted, process exited, agent withdrew it). `decision` is always 'cancel' when withdrawn.

Claude (packages/agent-adapters/src/claude.ts):
1. Add `private emit(event)`, which ignores the push when eventQueue is closed. AsyncPushQueue.push throws after close, and a throw inside an AbortSignal listener surfaces as an uncaught exception that can take the host down. Use it in every path below.
2. Add `private withdrawReason: string | undefined`. Set it in interrupt() BEFORE `await this.query.interrupt()` ('Turn interrupted') and in steer() ('Turn redirected by a collaborator'). Clear it when turn.completed is handled. The SDK may abort the per-request signal while query.interrupt() is in flight, and the abort handler must report the right reason. The interrupt() order itself (interrupt, then cancelPending) is unchanged, so no deny is sent to Claude before the interrupt lands.
3. cancelPending(message): for each permission, call cleanup(), resolve deny, delete the entry, then emit `{type:'approval.resolved', requestId, decision:'cancel', withdrawn:true, reason: message}`. For inputs, emit input.cancelled with `withdrawn:true` added.
4. requestToolPermission / requestStructuredInput: if `options.signal.aborted` is already true after the workspace check, return the deny immediately without registering anything. No request was announced, so no event is emitted, and the `announced` flag is not needed. Otherwise register the handler, push the request, and have the abort handler, after its existing `if (!map.delete(id)) return` guard, emit approval.resolved{cancel, withdrawn:true, reason: this.withdrawReason ?? 'Claude withdrew the request'} (or input.cancelled{withdrawn:true}). Exactly-once delivery still comes from the map delete shared by abort, cancelPending and resolveApproval/resolveInput.
5. consume() finally: call cancelPending('Claude process exited') first, before the synthetic turn.completed{process-exited} and agent.exited. The in-loop turn.completed path already cancels before pushing; keep that.

Codex (packages/agent-adapters/src/codex.ts):
1. Add `private withdrawApprovals(reason, match?: (id, approval) => boolean)`. It deletes each match and pushes approval.resolved{requestId, decision:'cancel', withdrawn:true, reason}. Do not write a JSON-RPC reply. AsyncEventQueue here never throws on push, so no guard is needed.
2. handleLine, before normalizeCodexMessage: on method 'serverRequest/resolved', take params.requestId raw (string|number, the same type as the map key). If it is present in pendingApprovals, call withdrawApprovals('Codex withdrew the request', exact id). Either way, return. When absent, resolveApproval already answered it.
3. turn/completed: before pushing the normalized turn.completed, call withdrawApprovals('Turn ended before the request was answered', a => !a.params.turnId || String(a.params.turnId) === completedTurnId). This is a backstop for builds that do not send serverRequest/resolved.
4. exit handler: withdrawApprovals('Codex exited') before pushing agent.exited. fail(): withdrawApprovals(error.message) replaces pendingApprovals.clear().

RoomHost needs no logic change. trackDecision deletes the digest on approval.resolved, and RoomTranscript.trackDecision unpins it, so a withdrawn request is answered with the existing 'no longer open' error and can be trimmed. output.ts printAgentEvent 'approval.resolved' prints 'withdrawn: <reason>' when withdrawn.

**Compatibility.** The wire change is additive: two optional fields on existing events. Old clients (git-cloned CLI joiners, older VSIX) settle the card as 'Stopped' / 'Denied and stopped'. That is slightly misleading but strictly better than a live stale card. Old hosts are unaffected, because the adapter runs in the host process. Saved transcripts may contain the new fields, and older hosts replay them opaquely. No snapshot change and no migration. Ordering changes only on process exit: resolutions now precede turn.completed/agent.exited, which is the normal order every client already handles.

**Tests.** claude.test.ts:
(1) Pending approval, then steer(): approval.resolved{cancel, withdrawn:true, reason:/redirected/} arrives before any later event, and resolveApproval then rejects /no longer pending/.
(2) interrupt() with a pending approval, where FakeQuery.interrupt aborts the request's signal (as the SDK may): exactly one resolved event, with reason 'Turn interrupted'.
(3) Abort after the request was announced: resolved{withdrawn} with reason 'Claude withdrew the request'. Already aborted at the call: neither requested nor resolved, and a deny result.
(4) The query iterator ends with a pending approval: the order is resolved, turn.completed{process-exited}, agent.exited.
(5) Aborting a pending AskUserQuestion: input.cancelled{withdrawn:true}.
(6) stop() with a pending approval: no throw, and resolved is emitted before the stream ends.
Update 'keeps concurrent approvals distinct' (claude.test.ts:296), which now sees a resolved event after the request-3 abort.
codex.test.ts (internals cast until adapter-tests adds a transport seam):
(7) requestApproval, then serverRequest/resolved: resolved{withdrawn}, and resolveApproval rejects.
(8) resolveApproval, then serverRequest/resolved: exactly one resolved event.
(9) Pending approval at turn/completed: resolved precedes turn.completed.
(10) Process exit: resolved precedes agent.exited.
transcript.test.ts: (11) requested, then resolved{withdrawn}: the request is no longer pinned and is trimmed under byte pressure.
room-host.test.ts: (12) requested, then resolved{withdrawn}: a reviewer's approval.resolve with the old digest gets 'no longer open' and onApproval is not called.
Move (1)/(7) into describeAdapterContract when adapter-tests lands.

## approval-view: Pure approvalView()/approvalOutcome() normalizer in @multicode/protocol, used by every reader of approval events

- **Decision:** implement
- **Risk:** low
- **Depends on:** approvals:adapter-self-cancel
- **Files:** packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/protocol/src/index.ts, packages/protocol/src/alerts.ts, packages/protocol/src/alerts.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/output.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/chat.ts

**Rationale.** I confirmed the drift. session-model.ts:391 joins an array `command`, but chat-model.ts:747 does not. The webview checks `toolName === 'ExitPlanMode'` itself (chat.ts:986). alerts.ts:54 is a fourth parser with no array join. There is also a fifth reader the spec missed: output.ts:91, the headless host's own console, prints only '(approvalKind, request N)'. A host approving with /approve on a headless server therefore never sees the command it is approving. One pure function fixes all five without a wire change. It becomes the single place that later reads the typed `request` and falls back to `details`. I dropped the spec's `./approval-view` subpath export. The webview never imports @multicode/protocol at runtime (webview-protocol.ts is type-only), because chat-model runs in the extension host and hands the webview precomputed fields. So an export now is speculative. The room-reducer cluster adds subpath exports when the webview actually needs runtime selectors. The file is kept free of node:crypto and zod so that stays possible.

**Design.** New file packages/protocol/src/approval-view.ts (pure; no node:crypto or zod), re-exported from index.ts.
```ts
export type ApprovalKind = 'command'|'file-change'|'plan'|'permissions'|'network'|'tool';
export interface ApprovalView {
  requestId: string|number; kind: ApprovalKind; isPlan: boolean;
  title?: string; command?: string; cwd?: string; reason?: string; summary?: string; toolName?: string; plan?: string;
  truncated: boolean; omittedBytes?: number;   // read now; populated once byte-fit-events ships
  // typed-approval-request adds files?; accept-session (if approved) adds sessionOption?
}
export function approvalView(event: Extract<AgentEvent,{type:'approval.requested'}>): ApprovalView;
export interface ApprovalOutcome { outcome: 'approved'|'denied'|'stopped'|'expired'; reason?: string } // decision-attribution adds actorName
export function approvalOutcome(event: Extract<AgentEvent,{type:'approval.resolved'}>): ApprovalOutcome;
export function approvalHeading(view: ApprovalView, pending: boolean, agentName: string): string;
```
Legacy `details` logic, the union of today's parsers:
- command = details.command (a string, or an array of strings joined with ' ') ?? (toolName === 'Bash' ? input.command : undefined).
- isPlan = toolName === 'ExitPlanMode'; plan = input.plan when isPlan.
- kind: plan, then command (or 'network' when details.networkApprovalContext is present), then 'file-change' when approvalKind includes 'fileChange' or toolName is Write/Edit/MultiEdit/NotebookEdit, then 'permissions' when approvalKind includes 'permissions', else 'tool'.
- summary is dropped when command is present or when it equals the title.
- reason = details.reason ?? details.description.
- truncated = event.truncated === true.
- Trim strings, and ignore non-string values (server messages are not schema-validated).
The `request` branch is added by typed-approval-request, so this item does not ship a reader for a field nobody sends yet.
approvalOutcome: accept gives 'approved'; decline gives 'denied'; cancel with withdrawn gives 'expired' (with reason); other cancels give 'stopped'.
approvalHeading reproduces today's strings: 'Approve this plan?'/'Plan', 'Run this command?'/'Command', otherwise title ?? `${agentName} wants to continue`.
Adoption:
- session-model.ts approvalFrom becomes a mapping from ApprovalView. The resolved case uses approvalOutcome.
- chat-model.ts approvalDetails/approvalText use approvalView. TimelineItem.approval gains kind, isPlan, truncated?, omittedBytes?.
- webview renderApproval uses approval.isPlan/approval.kind instead of toolName.
- alerts.ts uses approvalView(event).command.
- output.ts prints the command (or summary), cwd and reason under 'Approval required on the host'. The command is printed whole, since this is the trusted host's own terminal.

**Compatibility.** No wire change. It reads `details` exactly as today against every deployed host, and fixes the array-join drift in VS Code and alerts as a side effect. The TimelineItem shape is internal to the extension, where webview and extension ship in one VSIX.

**Tests.** New packages/protocol/src/approval-view.test.ts, table-driven with real-shaped events: Claude Bash; Claude Write/Edit (summary 'Write file: x'); ExitPlanMode with plan; Codex v2 command with string command and cwd; legacy array command (joined); Codex fileChange (reason only); Codex permissions; Codex command with networkApprovalContext (network); malformed details (numbers or objects where strings are expected give no throw and omitted fields); truncated:true. approvalOutcome covers all four outcomes, including withdrawn giving expired. Replace the per-client parsing assertions in session-model.test.ts and chat-model.test.ts with one equivalence test that feeds the same events to both reducers and compares command/plan/isPlan/kind. alerts.test.ts: an array command gives 'Approval needed to run: …'.

## client-settle-backstop: Clients settle still-open approvals and questions on turn.completed and agent.exited, as a visible 'expired' state

- **Decision:** implement
- **Risk:** low
- **Depends on:** approvals:adapter-self-cancel, approvals:approval-view
- **Files:** apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/chat.ts, apps/vscode/src/chat-view-styles.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts

**Rationale.** This is still needed after adapter-self-cancel. Old hosts (git-cloned CLIs lag the VSIX), replays of transcripts recorded before the fix, and Codex builds without serverRequest/resolved all leave requests unresolved. RoomHost.trackDecision, RoomTranscript.trackDecision and alerts.openDecisionAlert already treat 'the turn ended' as 'every open request is dead'. The client reducers are the odd ones out. chat-model.ts turn.completed (631) and agent.exited (660) never touch approval/input items, and the webview's `status === 'pending'` gates both the live buttons and hiding the working indicator (chat.ts:1200, 1311). session-model clears on turn.completed but not on agent.exited (330). I made two changes from the spec. (1) Settlement keys off the explicit `withdrawn` flag from adapter-self-cancel, not off `reason` presence or English reason strings. (2) The spec put CSS in apps/vscode/media/chat.css, which does not exist. Webview styles live in apps/vscode/src/chat-view-styles.ts (`.decision-state` at :268).

**Design.** apps/vscode/src/chat-model.ts:
- Add `private expireOpenDecisions(reason)`. For every approval/input item whose status is 'pending' or 'resolving', set status 'expired' and set a new optional TimelineItem field `expiredReason`.
- Call it on 'turn.completed' (reason: status 'interrupted' gives 'Turn stopped', anything else 'Turn ended'). This matches RoomHost and the transcript, which clear on every turn.completed. Also call it on 'agent.exited' ('Agent exited').
- 'approval.resolved': use approvalOutcome. 'expired' sets status 'expired' plus expiredReason; other outcomes keep today's mapping.
- 'input.cancelled' with withdrawn sets 'expired'.
- A late resolved event for an already-expired item just re-sets it (idempotent). approvalFailed and inputFailed only revert 'resolving', so they never resurrect an expired item.
apps/vscode/src/webview/chat.ts: in decisionShell, stateLabels gains `expired: 'Expired'`, with expiredReason as the meta line and tooltip. No other webview change, since 'expired' is not 'pending'.
apps/vscode/src/chat-view-styles.ts: `.decision-state.expired` gets the muted style.
packages/cli/src/session-model.ts:
- The decision outcome union gains 'expired'.
- approval.resolved uses approvalOutcome. Expired gets the text `${subject} · ${reason}`.
- input.cancelled with withdrawn gives outcome 'expired'.
- turn.completed and agent.exited first append one 'expired' decision line per approval and question still open, then clear them. agent.exited currently clears neither.
packages/cli/src/ui.tsx: the outcome label map gains `expired: 'Expired'` (dim).

**Compatibility.** Client-only, with no wire change, so host and participant versions may differ freely. Replay of old transcripts now settles correctly. The new status value never reaches an older webview, because webview and chat-model ship in the same bundle.

**Tests.** chat-model.test.ts:
- requested, then turn.completed gives 'expired'.
- requested, then agent.exited gives 'expired'.
- A 'resolving' item, then turn.completed, gives 'expired'; approvalFailed afterwards leaves it 'expired'.
- resolved{withdrawn, reason} gives 'expired' with expiredReason.
- resolved{cancel} without withdrawn still gives 'cancelled'.
- A room.history replay of requested then turn.completed with no resolved: settled after replay.
- input.requested, then agent.exited, gives 'expired'.
session-model.test.ts:
- agent.exited clears approvals and questions and appends expired lines.
- resolved{withdrawn} gives outcome 'expired'.
- turn.completed with an open approval appends one expired decision.
ui.test.ts: 'Expired' label renders.
Port both sets to the shared reducer when room-reducer lands.

## byte-fit-events: Byte-budget fitter so every agent event (live and replayed) fits one sealed frame; host fails closed on remote accept of a truncated approval; loud drops for the rest

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** compat-harness:*
- **Files:** packages/protocol/src/fit.ts, packages/protocol/src/fit.test.ts, packages/protocol/src/index.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/transcript.ts, packages/cli/src/room/transcript.test.ts, packages/cli/src/room-workspace.ts, packages/cli/src/room-workspace.test.ts

**Rationale.** I confirmed the bug. fitEvent (room-host.ts:114) counts UTF-16 characters and trims only text/output. claude.ts:254 (tool.started.preview) and :708 (details.input) carry the raw tool input, and broadcast() (room-host.ts:744) silently drops frames over maxSealedPayloadBytes (256 KiB minus 5). Sealing is binary (nonce + GCM over JSON, no base64), so a 224 KiB event budget leaves ample room for wrappers. The generic largest-strings-first fitter is better than hand-picked field caps: events that fit today are byte-identical, so their digests are unchanged, and it covers every unbounded field.

I changed four things.
(1) Fail-closed gate moved here. Delivering a once-dropped approval in truncated form turns today's fail-closed (the turn hangs) into fail-open for any client that ignores `truncated`, which is every deployed client. So this item must itself make the host refuse a remote `accept` of a truncated approval. truncated-approval-integrity later relaxes that with an explicit acknowledgement. Then no landing order or partial rollout is ever fail-open.
(2) The transcript also builds events that bypass fitEvent. compactFor joins streamed deltas into an agent.message.completed, and foldUnfinishedText does the same, without any cap. A long streamed reply can then make a room.history chunk oversized, and sendTo drops it with only a host warning, so replay silently loses part of the conversation. Those synthesized events must go through the same fitter.
(3) Cut strings get an inline marker instead of being cut silently. Old clients ignore `truncated`, but they do display command/summary/plan text, so a visible '…[N KB not shown]' at the cut is the only truncation signal they can show. It doesn't break digests, since host and client both hash the fitted event.
(4) The room.error drop notice is rate-limited per message type, so a stream of oversized collab previews can't spam the room.
The determinism test is kept but is not load-bearing for digests: clients hash what they received, never a re-fit.

**Design.** New pure module packages/protocol/src/fit.ts (TextEncoder for byte counts; no Node imports), exported from index.ts.
```ts
export const maxAgentEventBytes = 224 * 1024;  // UTF-8 JSON bytes of the event
export const maxToolPreviewBytes = 16 * 1024;
export function fitAgentEvent(event: AgentEvent): AgentEvent; // same reference when nothing was cut
```
Algorithm (deterministic):
1. Apply today's 60_000-char text/output caps, unchanged. For tool.started/tool.completed, fit `preview` alone to maxToolPreviewBytes using steps 3-5. No client reads preview (grep-verified).
2. If utf8Length(JSON.stringify(event)) <= maxAgentEventBytes, return the event.
3. Water-fill: collect the string leaves and never cut one of 256 bytes or less (ids, types, requestId, short paths). Binary-search the largest cap C such that cutting every longer string to C bytes fits, including marker bytes. Cut on a code-point boundary (no lone surrogates) and append the marker `\n…[${n} KB not shown]`.
4. If it still does not fit, cap arrays at 200 elements, deepest first, and repeat step 3.
5. Last resort, a stub that keeps the discriminating scalars: type, threadId, turnId, itemId, requestId, approvalKind, toolName, displayName, status, exitCode, summary cut to 1 KiB. For approvals add `details: {title, summary, toolName}`, plus `request: {kind, title}` when present.
6. Whenever anything was cut, set `truncated: true` and `omittedBytes`. Add both optional fields to the approval.requested variant; for other variants they are optional extras.
RoomHost (packages/cli/src/room/room-host.ts):
- Replace fitEvent with fitAgentEvent; trackDecision keeps using the fitted event.
- Change `decisionDigests: Map<string,string>` to `openDecisions: Map<string, { digest: string; truncated?: true }>`, so the flag lives and dies with the digest on every existing delete path (resolved, answered/cancelled, turn.completed, agent.exited, 500 cap).
- matchesDecision compares `.digest`.
- In 'approval.resolve', after matchesDecision: if decision === 'accept' and the open entry is truncated, fail("Part of this request was too large to send in full, so it can't be allowed from here. Deny it, or allow it on the host.") and return. decline and cancel are never gated.
- Host-local IPC and stdin /approve bypass RoomHost, as today; the host is trusted.
- broadcast(): for an oversized non-agent message, keep forgetting the transcript entry and warning the host, and also broadcast `{type:'room.error', message:`The host couldn't send ${label} because it was too large.`}`. Allow at most one per message type per 60 s, and never for room.error itself. sendTo gets the same per-connection notice instead of only a host warning.
RoomTranscript (packages/cli/src/room/transcript.ts): pass the events synthesized by compactFor and foldUnfinishedText through fitAgentEvent before push().
room-workspace.ts readWorkspaceDiff: replace the 96_000-char cap with a 96 KiB UTF-8 byte cap, cut on a code-point boundary.

**Compatibility.** The wire change is additive: optional truncated/omittedBytes on more event types. Events that fit today are unchanged (same bytes, same digests). Events that were dropped before now arrive truncated with a visible inline marker. Old clients render them as ordinary events and cannot accept truncated approvals, because the host refuses with a room.error, which every client renders. They can still deny or stop. This only affects requests that used to be invisible to them, so nothing regresses. The room.error notice is an existing message type. The relay is untouched, and so are old hosts. Saved transcripts only ever hold fitted events, with no snapshot shape change. openDecisions is runtime-only, like decisionDigests.

**Tests.** New packages/protocol/src/fit.test.ts:
(1) An under-budget event is returned identical (same reference).
(2) A Claude Write approval with 1 MiB content is within budget, requestId/title/summary/approvalKind are intact, truncated:true, omittedBytes is correct, and the cut string ends with the marker.
(3) CJK and emoji content: no lone surrogates, and the byte count is within budget.
(4) A 100k-element array is capped and within budget.
(5) Pathological input (100k keys) yields the stub with requestId kept.
(6) Two runs are deep-equal.
(7) A 200 KiB tool.started preview is cut to 16 KiB or less and everything else is untouched.
(8) A max-size fitted event wrapped in a single-entry room.history and sealed with HostSession is at most maxSealedPayloadBytes.
room-host.test.ts:
(9) A 1 MiB approval reaches a normal participant and a reviewer-invite participant, and the room-client digest equals the host's.
(10) A reviewer accept of that truncated approval gets room.error and onApproval is not called; decline calls onApproval.
(11) A non-truncated approval accepts as before.
(12) An oversized workspace.diff gives participants one room.error and the host warning; a second within 60 s gives no second notice.
transcript.test.ts: (13) 300 KiB of streamed deltas folded on turn.completed give a fitted entry, and every replay chunk seals within the limit.
room-workspace.test.ts: (14) a 96k-character multibyte diff is capped by bytes.

## truncated-approval-integrity: Truncated approvals are clearly marked, and a remote accept needs an explicit 'allow without seeing all' acknowledgement (also closes the TUI's own display cut)

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** approvals:byte-fit-events, approvals:approval-view
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/alerts.ts, packages/protocol/src/alerts.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/session-model.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/webview/chat.ts, apps/vscode/src/chat-view-styles.ts, apps/vscode/src/webview-protocol.ts, apps/vscode/src/chat-view.ts, apps/vscode/src/chat-view.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts

**Rationale.** byte-fit-events now makes the host refuse every remote accept of a truncated approval. That is safe but leaves headless hosts with only deny. This item adds informed consent: the client affirms its user saw a truncation warning, and the host then accepts. I rejected the alternatives. Host-only approval doesn't work for headless servers, and the VS Code host sees only the fitted event anyway. Fetch-on-demand needs fragmentation and capability negotiation the frozen hello can't express. A per-message optional field is the right carrier. Adding a hello capability would break old hosts, whose session.ts z.enum rejects unknown capabilities, while z.object strips an unknown approval.resolve key, so old hosts ignore the field harmlessly.
I found a pre-existing hidden-tail gap the spec missed. The TUI's ApprovalPrompt shows `truncate(approval.command, width * 3)`, about 240 characters on an 80-column terminal, with a trailing '…'. A CLI reviewer therefore already approves commands whose tail they never saw, at any frame size. The same informed-consent UX must apply whenever the TUI's own display cuts the request, not only when the wire did.
Simplifications: in VS Code host mode the approval goes through the host-local `multicode approve` IPC, which bypasses RoomHost and is trusted, so the acknowledgement need not travel through hostApprovalCliArgs or session-commands. The two-step confirm is purely local there. The gate state lives on the openDecisions entry introduced by byte-fit-events, not in a parallel Set that could desync.

**Design.** Protocol: the approval.resolve schema gains `acknowledgeTruncated: z.literal(true).optional()`.
RoomHost: the byte-fit-events gate becomes `if (decision === 'accept' && open?.truncated && message.acknowledgeTruncated !== true) fail("Part of this request was too large to show, so allowing it needs a confirmation. Update MultiCode, or deny it.")`.
VS Code:
- chat-model already carries truncated/omittedBytes from approvalView.
- webview renderApproval shows a warning row: 'Part of this request (≈N KB) was too large to show. You haven't seen all of it.'
- Allow becomes 'Allow without seeing all…'. The first click switches the button to a confirm state (inline, not a modal, and it resets on re-render or after 5 s). The second click posts {type:'approval', requestId, decision:'accept', acknowledgeTruncated:true}.
- webview-protocol.ts gains `acknowledgeTruncated?: boolean` on the approval message.
- chat-view.ts forwards it, and extension.resolveApproval(requestId, decision, options?) passes it to collaboration.resolveApproval(requestId, decision, {acknowledgeTruncated}) in participant mode. In host mode it is ignored, since the IPC is trusted.
- alerts.ts appends ' (too large to show in full)' when truncated.
CLI:
- session-model PendingApproval gains truncated/omittedBytes.
- ui.tsx ApprovalPrompt: while pending, show the command wrapped up to 20 lines instead of cut to width*3. If anything is hidden (wire truncation, or more than 20 lines), show '… N more lines / ≈N KB not shown' and relabel accept as 'Allow without seeing all', which needs a second Enter.
- When the wire truncated the request, the TUI sends `/approve <id> accept --partial`, and join.ts's stdin regex accepts an optional `--partial` and sets acknowledgeTruncated:true.
- The host-side TUI applies the same local two-step confirm but sends no flag.

**Compatibility.** There is one new optional client-to-host field, which old hosts strip. Old hosts never mark anything truncated, so new clients never send it to them. A new host with old clients refuses the accept with an explanatory room.error. This only affects requests old hosts dropped entirely, so it is no regression. The TUI display change is local. Saved room state is unaffected.

**Tests.** room-host.test.ts:
(1) Truncated approval: accept without the acknowledgement gets room.error with no onApproval; accept with it calls onApproval; decline without it calls onApproval.
(2) The same through a reviewer-invite channel (digest required).
(3) A non-truncated accept works without the acknowledgement.
(4) After turn.completed the entry is gone ('no longer open').
join.test.ts: `/approve 7 accept --partial` sends acknowledgeTruncated:true; plain accept does not.
chat-view.test.ts / collaboration.test.ts: the webview approval message with acknowledgeTruncated reaches collaboration.resolveApproval in participant mode and is dropped in host mode.
ui.test.ts:
- A truncated approval needs two Enters before /approve is sent, and the flag is included.
- A 2,000-character untruncated command shows wrapped, and over 20 lines it also needs the second Enter.
- A short command takes one Enter (unchanged).
alerts.test.ts: the truncated suffix.

## session-fragmentation: Generic session-layer fragmentation, and fetch-on-demand of full approval content: defer

- **Decision:** drop
- **Risk:** low
- **Depends on:** protocol-evolution:*, compat-harness:*
- **Files:** 

**Rationale.** I agree with dropping it. Once byte-fit-events lands, every agent event fits, including transcript-synthesized ones, and other oversized broadcasts become visible, rate-limited notices. Checkpoint and history chunking exist for pacing and incremental replay, which fragmentation would not remove. Its costs are real risks. It adds a frame type that old clients silently ignore, which is the same silent loss in a new place. It adds a reassembly-memory DoS surface on every participant. It interacts with the relay's token bucket and the Node relay's 4 MiB slow-reader kick. And it needs capability negotiation, which the frozen hello z.enum cannot express, so protocol-evolution must land open capabilities first. truncated-approval-integrity closes the only concrete security gap with informed consent. Revisit when protocol-evolution and compat-harness exist and there is a concrete product need, such as an 'Open full proposed change' diff editor for approvals over 200 KB.

**Design.** No change now. Record the revisit conditions and the preferred future shape in the protocol-evolution backlog. That shape is a point-to-point `approval.content.request{requestId, digest}` answered by fragmented `approval.content` addressed to one connection ({id, part, parts}, 8 MiB reassembly cap, 30 s timeout). It would be gated by a host feature string and a client capability string, and verified against a `contentSha256` of the full canonical request carried in the fitted approval.

**Compatibility.** Nothing ships.

**Tests.** None now. When revisited: fragment ordering under the relay rate limit, reassembly cap and timeout, and old-client ignore behaviour against compat fixtures.

## typed-approval-request: Optional typed `request` on approval.requested, filled by both adapters, including the file contents and diffs reviewers never see today

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** approvals:approval-view, approvals:byte-fit-events, approvals:truncated-approval-integrity, compat-harness:*
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/chat-view.test.ts, apps/vscode/src/webview/chat.ts, apps/vscode/src/chat-view-styles.ts, packages/cli/src/session-model.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts

**Rationale.** Valid and high value. Codex fileChange approvals carry only itemId/reason/grantRoot ('Codex wants to continue', with no path). Claude Write/Edit approvals show 'Write file: path' because no client renders details.input. Reviewers therefore approve edits they have not seen, at every size, which is a bigger integrity gap than the truncation case. An additive optional field whose presence is the feature flag is the correct compat shape, and rewriting `details` would break deployed parsers.
I changed five things.
(1) NotebookEdit: mapping it to `edit` with an empty oldText misrepresents replace, insert and delete. It gets its own variant.
(2) Codex: every FileUpdateChange becomes one 'patch' variant with an explicit operation instead of a muddled create/delete-with-diff mapping. The cache must also be fed from `item/fileChange/patchUpdated`, which exists in the 0.157.0 notification union and updates the changes after item/started.
(3) Claude's details.summary for Bash is the whole command (toolSummary), so a command is carried three times. Cap details.summary at 1 KiB. Old clients drop summary whenever a command is present, so they lose nothing, and byte-fit stops truncating needlessly.
(4) Forward-compat rule: clients render any unknown `change` value as path-only, so later variants don't need a coordinated release.
(5) Paths are made workspace-relative lexically, without realpath. That shows the path the tool will write to, and assertToolPathsWithinWorkspace has already enforced containment.
This depends on truncated-approval-integrity: large files are exactly where content now gets truncated, and the UI has to show that banner when it first shows content.

**Design.** Protocol (index.ts; TS types only, since server-to-client messages are not zod-validated):
```ts
export type ApprovalFileChange =
  | { path: string; change: 'create'|'overwrite'; content: string }
  | { path: string; change: 'edit'; edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }> }
  | { path: string; change: 'notebook-cell'; cellId?: string; editMode: 'replace'|'insert'|'delete'; source?: string }
  | { path: string; change: 'patch'; operation: 'add'|'delete'|'update'; diff: string; movePath?: string };
export interface ApprovalOption { id: 'accept'|'decline'|'cancel'|(string & {}); decision: ApprovalDecision; label: string; description?: string }
export interface ApprovalRequest {
  kind: ApprovalKind; title: string; toolName?: string;
  command?: string; cwd?: string; reason?: string; plan?: string;
  files?: ApprovalFileChange[]; permissions?: string[];
  options?: ApprovalOption[];   // absent = accept/decline/cancel with default labels
}
// approval.requested gains request?: ApprovalRequest
```
Claude (claude.ts): the request is built by an exported pure `claudeApprovalRequest(cwd, toolName, input, options, exists)`, called from requestToolPermission after the workspace check.
- Bash: kind command, with command and reason (decisionReason ?? description).
- Write: file-change, [{path, change: exists ? 'overwrite' : 'create', content}].
- Edit and MultiEdit: 'edit' with edits[].
- NotebookEdit: 'notebook-cell'.
- ExitPlanMode: kind plan, with options labelled 'Approve plan' / 'Keep planning' / 'Stop turn'.
- WebFetch/WebSearch: network.
- Anything else: tool.
`details` stays for old clients, with two changes: for file tools, the heavy keys (content, old_string, new_string, edits, new_source) are removed from details.input (no client reads them; grep-verified), and details.summary is capped at 1 KiB. The digest covers `request`, so an approval binds to the exact content shown.
Codex (codex.ts):
- A bounded `fileChanges: Map<itemId, FileUpdateChange[]>` (64 entries, cleared on turn/completed), filled from item/started, item/fileChange/patchUpdated and item/completed for fileChange items.
- handleLine adds `request` to approval.requested via an exported pure `codexApprovalRequest(method, params, fileChanges)`.
- commandExecution: kind command, or network when networkApprovalContext is set. writeStdin approvals get title 'Send input to a running command'. Includes command (joined if an array), cwd and reason.
- fileChange: files from the cache as 'patch' entries with operation from kind.type, and movePath. grantRoot is appended to reason as 'Also asks to allow writes under <grantRoot>'. If the item is not cached: files [] and title 'Codex wants to change files'.
- permissions: summary lines.
- `details` remains the raw params.
Clients:
- approvalView prefers a `request` with a known kind and otherwise falls back to details.
- Webview: 'edit' as old/new blocks with the existing diff styling; create/overwrite content collapsed after 40 lines with 'Show all'; 'patch' through the existing diff renderer; 'notebook-cell' as a code block; unknown changes as path only. The truncation banner (truncated-approval-integrity) sits above the files, and the button labels come from options.
- TUI: the file list plus the first 12 lines per file via outputPreview, with the hidden-content confirm rule from truncated-approval-integrity applied when lines are hidden.

**Compatibility.** Additive optional field on an existing event. Old clients ignore `request` and read `details`, which still holds everything they ever displayed. Only never-read heavy keys are removed, and summary is capped where old clients prefer command anyway. Old hosts never send `request`, and approvalView falls back. No hello capability is needed. Digest semantics are unchanged (canonical JSON of the received event on both sides). Saved transcripts gain the field and older hosts replay it opaquely. Add an approval-with-request fixture to the compat-harness golden set and check that an N-1 client renders it from details.

**Tests.** claude.test.ts:
(1) claudeApprovalRequest for Bash; Write create vs overwrite (with a real temp file); Edit; MultiEdit; NotebookEdit; ExitPlanMode; WebFetch; unknown tool.
(2) The emitted Write approval has request.files[0].content, details.input has no `content`, and details.summary is at most 1 KiB.
(3) The emitted event's digest equals its digest after a JSON round trip.
codex.test.ts:
(4) item/started fileChange, then patchUpdated, then requestApproval: request.files reflects the updated diff, path and operation.
(5) An uncached item gives files [] with no throw.
(6) A legacy array command is joined, and writeStdin gets its title.
(7) permissions gives summary lines.
(8) The fileChanges cache is bounded and cleared on turn/completed.
approval-view.test.ts: request-bearing events map one-to-one; an unknown request.kind falls back to details.
chat-model.test.ts: files reach TimelineItem.approval.
chat-view.test.ts: a snapshot of the posted state for each file-change variant, including an unknown one rendered path-only.

## decision-attribution: approval.resolved and input answers say who decided (actorName), stamped race-free by the adapter call that succeeds

- **Decision:** implement
- **Risk:** low
- **Depends on:** approvals:approval-view, approvals:adapter-self-cancel
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/host.ts, packages/cli/src/output.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

**Rationale.** I verified that it is race-free. Claude resolveApproval deletes the pending entry synchronously before any await (claude.ts:579), and so does Codex (codex.ts:494-498). So of two concurrent reviewer resolves exactly one succeeds, and only that one stamps its name. A RoomHost-side requestId-to-actor map would race, and a separate 'approval.decided' message would be invisible to old clients. Display names are self-chosen, but workspace.action.applied already attributes by actorName, and the critic rejected ID-keyed attribution because identities are not stable across reloads, so this stays consistent. I narrowed one thing from the spec: `scope` is removed from this item. It belongs to accept-session, which needs the owner's decision, and the options object stays open for it.

**Design.** Protocol (index.ts):
- `export interface ResolveDecisionOptions { actorName?: string }`.
- AgentAdapter.resolveApproval(requestId, decision, options?: ResolveDecisionOptions) and resolveInput(requestId, answers, options?). The parameter is optional, so existing callers and test fakes compile unchanged.
- approval.resolved, input.answered and input.cancelled gain `actorName?: string`.
Adapters: Claude and Codex add `...(options?.actorName ? { actorName } : {})` to the events they push from resolveApproval/resolveInput. Withdrawn events never carry actorName.
host.ts:
- RoomHost onApproval/onInput pass `{ actorName: participant.name }`; the callbacks already receive the participant.
- The IPC approval.resolve / input.resolve and stdin /approve /answer pass `{ actorName: options.name }` (the host). When host-engine's HostCommand lands, carry actorName in its typed command.
Clients:
- approvalOutcome exposes actorName.
- chat-model's settled card meta reads 'Allowed by Ana', 'Denied by Ben' or 'Stopped by Ana'.
- session-model appends ' · Ana' to decision text.
- output.ts prints the actor.

**Compatibility.** Optional interface parameter and optional event fields, so it is additive. Old clients ignore actorName. The adapter is in-process with the host, so there is no cross-version adapter concern. Saved transcripts gain an opaque optional field.

**Tests.** claude.test.ts / codex.test.ts:
- resolveApproval with actorName yields resolved{actorName}.
- Two concurrent resolveApproval calls on one request: exactly one resolves and stamps its actor, and the other rejects /no longer pending/.
- A withdrawn event has no actorName.
- The resolveInput equivalent.
session-model.test.ts / chat-model.test.ts: the actor is rendered, and its absence (old host) renders as today.

## accept-session: 'Allow this command for the session': whether to ship, who may grant, and a safer host-managed design

- **Decision:** needs_user_decision
- **Risk:** high
- **Depends on:** approvals:typed-approval-request, approvals:decision-attribution, approvals:truncated-approval-integrity, agent-policy:*, adapter-tests:*
- **Files:** packages/protocol/src/index.ts, packages/protocol/src/approval-view.ts, packages/cli/src/session-grants.ts, packages/cli/src/session-grants.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/host.ts, packages/cli/src/session-commands.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/session-model.ts, apps/vscode/src/approval.ts, apps/vscode/src/approval.test.ts, apps/vscode/src/webview/chat.ts, apps/vscode/src/webview-protocol.ts, apps/vscode/src/chat-view.ts, apps/vscode/src/extension.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, README.md

**Rationale.** This needs the owner's call, because the threat model differs from Claude Code's. Claude Code's 'don't ask again' serves one trusted user. In a room, any prompter drives the agent. A session grant for a command that runs repository-defined code (npm test, make, pytest, cargo test) lets the agent change what that command does and then run it with no reviewer.
- Claude in auto-edit mode: edits need no approval and Bash runs unsandboxed on the host.
- Codex: approvals are for commands escalated out of the workspace-write sandbox, while in-sandbox edits never ask. So one acceptForSession on `npm test` lets any prompter run arbitrary code outside the sandbox for the rest of the session.

Questions for the owner:
(1) Ship session grants at all, given that this one-click escalation is inherent?
(2) If yes, may any reviewer grant (recommended: headless hosts have nobody at the host, and reviewers already hold per-request authority), or only the host?
(3) Should grants be refused, or auto-revoked, while Claude is in auto-edit mode? For Codex, the equivalent is always the case.
(4) Exact-command grants only (recommended) or Claude prefix rules like `Bash(npm test:*)`?

If the answer is yes, I recommend a different mechanism from the spec. The spec forwards Claude PermissionUpdates rewritten to destination 'session', and uses Codex acceptForSession. That hands the grant to the agent, where MultiCode can neither list nor revoke it (the spec admits 'no revoke in v1'), it relies on Claude's prefix matcher, and the semantics differ between providers. The better design is a host-managed, exact-match grant registry. MultiCode answers matching future requests itself with a plain 'accept'. Grants are visible, revocable and identical across providers, and the agent's settings are never written. I also corrected two details. The spec gated Codex on `availableDecisions` including 'acceptForSession', which becomes unnecessary because the host only ever sends 'accept'. And Codex `writeStdin` approvals and commands carrying `additionalPermissions` or `networkApprovalContext` must never be grantable, because they widen the sandbox or network scope rather than repeat a command.

**Design.** Only if the owner approves.
Offer:
- Only for kind 'command' requests: Claude Bash; Codex commandExecution with kind 'command', no additionalPermissions, no networkApprovalContext, not writeStdin.
- Never for file changes, permissions, plans, network, or anything agent-policy marks protected/sensitive (`policy.allowsSessionGrant`).
- If the owner says so for question (3), not while Claude is in auto-edit.
- The adapter-neutral `request.options` gets `{id:'accept-session', decision:'accept', label:'Allow for this session', description:'This exact command in <cwd>, until the session ends or the host revokes it'}`. It is added by a host-side decorator in host.ts before publish, not by the adapters.
Registry: new packages/cli/src/session-grants.ts, a pure class SessionGrants.
- Key: canonical JSON of {command (exact string after the approvalView normalization), cwd}.
- `grant(key, actorName)`, `match(view)`, `revokeAll(reason)`, `list()`.
- Cleared on permission-mode change, on adapter restart or resume, and by a new host command '/revoke-grants' (IPC and stdin; included in host-engine's HostCommand when that lands).
- Listed in `multicode status`.
Flow:
- Wire: approval.resolve gains `scope: z.enum(['session']).optional()`.
- RoomHost records on the openDecisions entry whether accept-session was offered. A scoped resolve for a request where it was not offered gets fail("That request can't be allowed for the session."). The truncated-ack rule applies to scoped accepts too. onApproval gains an options arg {scope}.
- host.ts calls adapter.resolveApproval(id, 'accept', {actorName}) and, on success, SessionGrants.grant.
- The adapter's approval.resolved is stamped with `scope:'session'` by host.ts before publish.
- Later adapter approval.requested events that match a grant are not published. host.ts immediately calls resolveApproval(id, 'accept', {actorName: grant.actorName}) and publishes the resulting approval.resolved with `scope:'session'` and a `subject` (the command). This avoids firing reviewer notification alerts for auto-allowed requests.
- New clients render "Ana's session grant allowed `npm test`". Old clients show a generic settled line.
UI:
- Webview: a third button 'Allow for session' when offered, with the description as tooltip, posting {decision:'accept', scope:'session'} through webview-protocol, chat-view, extension and collaboration (participant) or hostApprovalCliArgs 'accept-session' (host).
- TUI: an 'Allow for this session' option, sent as `/approve <id> accept-session`, which join.ts, host.ts stdin and session-commands map to {accept, scope:'session'}.
- A persistent system line when a grant is made or revoked.
- README approvals section: the grant semantics, and the caveat that a grant trusts whatever the command runs.

**Compatibility.** Self-gated: clients offer the option only when request.options includes it, which only new hosts emit. Old hosts strip `scope` and do a plain accept, which is safe. Old clients see ordinary approved events, plus resolved events for requests they never saw (rendered as a generic settled line). The agent's own settings and session state are never written, so nothing outlives the MultiCode session.

**Tests.** session-grants.test.ts: exact-match only (`npm test` vs `npm test -- -u` differ, and so do different cwds), revokeAll, cleared on mode change.
host-level test (room-host.test.ts with a host.ts-style wiring helper):
- A scoped accept on an offered request grants.
- The next identical request is auto-resolved without publishing approval.requested, and the published resolved carries scope, actorName and subject.
- A scoped accept on a request without the offer gets room.error.
- A scoped accept plus truncation without the acknowledgement is refused.
- writeStdin, additionalPermissions and network requests are never offered.
- After '/revoke-grants' the request is published normally.
join.test.ts / ui.test.ts: accept-session sugar.
chat-model.test.ts: rendering of a session-scoped resolution.
When agent-policy's contract suite exists: a protected-path or sensitive command is never offered and never auto-allowed.

