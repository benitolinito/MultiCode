# Hardening spec: adapter-tests

Validated (design + adversarial challenge). Status per item is the decision field.

## transport-seams: Injectable Codex process seam (an adapter object, not a structural ChildProcess type) and a hand-declared ClaudeQuery with SDK-typed options, so tests never reach into private fields

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/index.ts, packages/agent-adapters/src/testing/fake-codex.ts, packages/agent-adapters/src/testing/fake-claude.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/claude.test.ts

**Rationale.** Verified: codex.test.ts reaches into private state through `as unknown as` in six tests (approval, permissions, unsupported request, per-turn overrides, steer, compact), and claude.test.ts casts `query as unknown as Query` 13 times. An injectable spawn is better than a `{write, lines}` pair, because it keeps the EPIPE handler, the exit handler, stderr routing and kill-on-stop testable. I changed three things in the original design. (1) The original CodexProcess was a structural copy of ChildProcess with overloaded `on`. Whether ChildProcessWithoutNullStreams is assignable to that depends on how @types/node types its events; the repo is on @types/node ^26, and recent versions type events through event maps. If assignability breaks, an upgrade of @types/node turns into a compile error in production code. Instead, `defaultCodexSpawn` adapts the child into a small callback object (`onExit`/`onError`). That object is trivial to fake and does not depend on @types/node internals. (2) The original ClaudeQuery was `Pick<Query, ...>`, which inherits SDK return types the adapter ignores. For example, `interrupt(): Promise<SDKControlInterruptResponse | undefined>` rejects a fake `async () => {}` that returns Promise<void>, so fakes would need casts again. I declare the interface by hand: parameter types come from the SDK, and return types are only what the adapter reads. A compile-time assignment `const _sdkQueryFits: ClaudeQueryFactory = query` proves the real SDK still fits. (3) The factory's `options` are typed as the SDK's `Options`, not `Record<string, unknown>`. This removes the `as ClaudeQueryFactory` cast at claude.ts:421, and an SDK bump that renames an option such as `settingSources`, `canUseTool` or `pathToClaudeCodeExecutable` becomes a compile error. Today such a rename silently falls back to SDK defaults, and some of those defaults (loading user settings) would bypass room approvals. (4) cachedCodexModels() reads `process.env.CODEX_HOME` and `homedir()`, not the adapter's environment. Tests and replays whose model/list comes back empty therefore read the developer's real ~/.codex/models_cache.json. It will read from the adapter's environment, falling back to process.env. I dropped the proposed grep-for-casts test: some casts are legitimate (inside the fake's push, `options.canUseTool`), and a test that reads source files is brittle. It becomes a review checklist item.

**Design.** codex.ts:
- `export interface CodexProcess { readonly stdin: Writable; readonly stdout: Readable; readonly stderr: Readable; kill(signal?: NodeJS.Signals): void; onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void; onError(listener: (error: Error) => void): void }`
- `export type CodexSpawn = (command: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => CodexProcess`
- `export const defaultCodexSpawn: CodexSpawn`: calls child_process.spawn with `stdio: ['pipe','pipe','pipe']` exactly as today and returns `{ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: (s) => { child.kill(s); }, onExit: (l) => { child.on('exit', l); }, onError: (l) => { child.on('error', l); } }`.
- `export interface CodexAppServerAdapterOptions { executable?: string; environment?: NodeJS.ProcessEnv; resumeThreadId?: string; spawnProcess?: CodexSpawn; clientVersion?: string }`. The constructor becomes `constructor(private readonly options: CodexAppServerAdapterOptions = {})`, with `private process: CodexProcess | undefined`. start() swaps `this.process.on('exit'|'error')` for onExit/onError; there is no other runtime change. `clientVersion` defaults to '0.1.0'; version-contract sets it.
- cachedCodexModels(environment) uses `environment?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || path.join(environment?.HOME ?? homedir(), '.codex')`.
factory.ts:
- `new CodexAppServerAdapter({ executable: options.executablePath ?? 'codex', ...(options.environment ? { environment: options.environment } : {}), ...options.codex })`.
- `CreateAgentAdapterOptions.codex` becomes `Pick<CodexAppServerAdapterOptions, 'resumeThreadId'|'spawnProcess'|'clientVersion'>`, mirroring the existing `claude` Pick. index.ts exports the types CodexSpawn, CodexProcess and CodexAppServerAdapterOptions (not defaultCodexSpawn).
claude.ts:
- `export interface ClaudeQuery extends AsyncIterable<SDKMessage> { supportedModels(): Promise<ModelInfo[]>; setModel(model?: string): Promise<void>; applyFlagSettings(settings: Parameters<Query['applyFlagSettings']>[0]): Promise<unknown>; setPermissionMode(mode: PermissionMode): Promise<void>; interrupt(): Promise<unknown>; close(): void; getContextUsage?(): Promise<Pick<SDKControlGetContextUsageResponse, 'totalTokens'|'maxTokens'|'rawMaxTokens'>> }`
- `export type ClaudeQueryFactory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery`
- Build the options object as a typed `Options` literal. Remove the `as ClaudeQueryFactory` cast and the `this.query as Query` cast in consume().
- Add a type-only assertion in claude.ts: `import { type query as sdkQuery } ...; const _sdkQueryFits = null as unknown as typeof sdkQuery satisfies ClaudeQueryFactory`, or an equivalent check that it is assignable.
New src/testing/fake-codex.ts (not exported from index.ts): `scriptedCodex()` returns `{ spawn: CodexSpawn, written(): JsonRpcMessage[], nextWrite(): Promise<JsonRpcMessage>, send(msg), stderr(text), exit(code, signal), stdinError(err), killed: NodeJS.Signals[] }`, built on PassThrough streams. kill() records the signal and then emits exit(null, signal). Add `startScripted(fake, opts)`, which answers initialize, model/list (with a non-empty model list) and thread/start.
src/testing/fake-claude.ts: FakeQuery moves here, implementing ClaudeQuery. `push(frame: unknown)` is the single place that casts to SDKMessage.
Rewrite the six private-field tests in codex.test.ts on the seam with identical assertions. Keep the real-spawn temp `codex` script test; it now also covers defaultCodexSpawn. Remove every `as unknown as Query` from claude.test.ts.

**Compatibility.** Internal API only. The package is unpublished, and the only production constructor call is in factory.ts (cli/src/agent.ts goes through createAgentAdapter). There is no wire, relay, room-state or VSIX behaviour change. Typing the factory options as SDK `Options` may surface real mismatches when it is first compiled; fix them in the same PR, because each one is a latent bug. Land this first, because the approvals, codex-parity-status and agent-policy clusters all edit codex.ts and claude.ts. Rebasing onto a small constructor change is cheaper than the reverse.

**Tests.** Existing cases rewritten with the same assertions. New Codex tests:
- A stdin error (fake.stdinError(EPIPE)) pushes agent.error 'Codex input closed' and rejects in-flight requests.
- An exit while turn/start is pending rejects it with 'Codex exited with code 1', and the events iterator then ends.
- stop() calls kill('SIGTERM') exactly once, a second stop() is a no-op, and agent.exited is emitted.
- With environment {CODEX_HOME: tmp containing models_cache.json} and an empty model/list, configuration().models comes from tmp.
Typecheck: the real SDK `query` is assignable to ClaudeQueryFactory. Review checklist item: no `as unknown as` against adapter internals in the tests.

## stamp-human-origin: Stamp origin {kind:'human'} on every user message the Claude adapter sends, as a documented trust statement

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts

**Rationale.** Verified: sdk.d.ts:4337 says a host wrapping keyboard input must stamp {kind:'human'}, and that an absent origin is treated as unattributed and fails closed at strict isHuman() trust gates. pushUserMessage (claude.ts:563) is the only place a user message is built, and it sets no origin. Both sendPrompt and the steer continuation use it. 'channel' marks untrusted content from an MCP bridge, and 'peer' marks another agent session; neither fits invite-only room members. I examined one risk the original spec did not. The gates are closed-source: the 2.1.341 binary only exposes names like isHumanTypedPrompt and localStdinOrigin. So stamping 'human' relaxes unknown gates for remote prompters, not only for the host. That is acceptable, because MultiCode never relies on Claude's provenance gates for room security: canUseTool, the PreToolUse workspace guard, `settingSources: []` and the absence of bypass mode do the enforcing, and none of them reads origin. One case does warrant a follow-up outside this cluster. Prompt text is forwarded verbatim (only Codex special-cases '/compact'), so a prompter can already send any slash command, and a future human-only command gate would let them through. A per-role slash-command allowlist belongs in the agent-policy cluster, independent of origin. Revised later: pushUserMessage now sets `client_composed: true`, so Claude Code dispatches no slash command and expands no `@path` from room text (checked on 2.1.337 and 2.1.347); only a prompt that is exactly `/compact` is sent without it. Claude Code before 2.1.248 ignores the field (sdk.d.ts), so when the initialize answer reports an older version or none, sendPrompt and steer refuse text that starts with `/` or holds an `@` after whitespace, and the host is told at start. The steering-via-priority spike stays out of scope.

**Design.** claude.ts:
- `const humanOrigin = { kind: 'human' } as const satisfies SDKMessageOrigin` (SDKMessageOrigin is exported from sdk.d.ts).
- In pushUserMessage, build the message as `{ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, origin: humanOrigin, session_id: ..., uuid: ... } satisfies SDKUserMessage`.
- Add a comment citing the SDK contract. It should say that every pushed message is text a room member typed, that room trust is enforced by canUseTool, the hooks and settingSources (not by provenance), and why the value is 'human' and not 'channel' or 'peer'. Any future synthetic or automated text must go through a separate helper that does not set a human origin.

**Compatibility.** Optional field in the pinned SDK 0.3.239 (built against Claude Code 2.1.239), so every CLI version in the supported range parses it. No MultiCode wire, relay or room-state change. Older or newer CLIs that ignore the field behave exactly as today. The recordings at both ends of the supported range (first-recordings) confirm live behaviour, including '/compact'.

**Tests.** claude.test.ts:
- In 'starts with a fake SDK transport', assert that the first prompt's `value.origin` equals {kind:'human'}.
- In 'steers by interrupting', assert that the continuation message carries it too.
- Add a case for sendPrompt('/compact'), which also carries it.
The Claude player compares `origin` on 'prompt' entries, so recorded fixtures keep it covered.

## vendored-codex-types: Vendor the generated Codex app-server types as type-only .ts files, check outbound shapes and method names at compile time, and require an explicit route for every server request

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** adapter-tests:transport-seams
- **Files:** packages/agent-adapters/scripts/codex-types.mjs, packages/agent-adapters/src/generated/codex/**/*.ts, packages/agent-adapters/src/generated/codex/VERSION, packages/agent-adapters/src/generated-types.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/package.json, .gitattributes

**Rationale.** Verified: `codex app-server generate-ts --experimental` (codex-cli 0.157.0) emits 881 files and 3.6 MB. The import closure of ServerRequest and ServerNotification alone is 288 files and 146 KB. With the outbound param and response roots added, it is 332 files and 178 KB, which is acceptable to vendor. I changed three things in the original design. (1) Vendor them as `.ts` files that contain only types, not `.d.ts`. tsconfig.base sets `skipLibCheck: true`, so declaration files are not checked. A mistake in rewriting imports (ts-rs emits extensionless `./X` specifiers, which NodeNext rejects) would silently degrade every vendored type to `any`, and every `satisfies` check would then pass without checking anything. tsc also never copies `.d.ts` sources into dist. If any exported declaration, such as the testing builders or a future typed approval, referenced them, dist/*.d.ts would import a module that does not exist. With `.ts` files, imports are checked strictly and the files are emitted into dist (as empty JS modules plus .d.ts). Because codex.ts uses only `import type`, esbuild never pulls them into the VSIX. (2) Only ServerRequest gets an exhaustive `Record` routing table. Its 11 methods matter because an unanswered request blocks the turn. ServerNotification has 85 methods and Codex adds more often. An exhaustive notification table would make the weekly drift typecheck fail almost every week and add churn to each regeneration, which dilutes the signal. Handled notification names are instead checked with `satisfies readonly ServerNotification['method'][]`, which catches renames and typos. New notification methods are listed by the `--check` drift summary. (3) Add a negative type test, because silent `any` is the failure mode that matters here. Also add InitializeParams to the roots; the original spec named only InitializeResponse, but the outbound call needs the params type. Rejected alternatives are unchanged: vendoring the full output, runtime validation with ajv, and hand-written interfaces. Runtime guards stay, because older binaries within the supported range must still parse.

**Design.** 1) packages/agent-adapters/scripts/codex-types.mjs (plain Node ESM, no dependencies). Usage: `[--codex <cmd> | --from <dir>] [--check] [--probe <version>] [--out src/generated/codex]`.
- Runs `<codex> app-server generate-ts --experimental --out <tmp>`.
- Takes the import closure from these ROOTS:
  - top level: ServerRequest, ServerNotification, InitializeParams, InitializeResponse
  - v2/: ThreadStartParams, ThreadStartResponse, ThreadResumeParams, ThreadResumeResponse, TurnStartParams, TurnStartResponse, TurnSteerParams, TurnSteerResponse, TurnInterruptParams, ThreadCompactStartParams, ModelListResponse, CommandExecutionRequestApprovalResponse, FileChangeRequestApprovalResponse, PermissionsRequestApprovalResponse, ToolRequestUserInputResponse, ServerRequestResolvedNotification
- Writes `.ts` files: rewrites relative specifiers to `./X.js`; maps `bigint` to `number`; keeps the GENERATED header and adds `// codex-cli <version>; regenerate with npm run codex:types -w @multicode/agent-adapters`.
- Writes its own `index.ts` (export type re-exports of the roots) and `VERSION`.
- `--check`: regenerates into a temp dir and diffs against the committed copy. It prints added and removed ServerRequest and ServerNotification method names and the changed files, and exits 1 on drift.
- `--probe <v>`: runs `npx -y @openai/codex@<v> app-server generate-ts --experimental` and reports whether the methods and fields MultiCode sends are present: turn/steer, thread/compact/start, ThreadResumeParams.excludeTurns, approvalsReviewer, item/permissions/requestApproval, model/list.
- package.json gets the script `codex:types`. .gitattributes gets `packages/agent-adapters/src/generated/** linguist-generated=true`.
2) codex.ts, type-only (no runtime change; every import is `import type`):
(a) `satisfies` on every outbound object: InitializeParams; ThreadStartParams and ThreadResumeParams including the roomThreadPolicy spread; TurnStartParams, with a commented `effort as ReasoningEffort`; TurnSteerParams; TurnInterruptParams; ThreadCompactStartParams. approvalResponse() returns `CommandExecutionRequestApprovalResponse | FileChangeRequestApprovalResponse | PermissionsRequestApprovalResponse`.
(b) `type NotificationParams<M extends ServerNotification['method']> = Extract<ServerNotification, { method: M }>['params']`. Each normalizer branch reads `const p = params as Partial<NotificationParams<'turn/started'>>` (and so on), so a renamed key fails to compile while values still go through string() and object().
(c) `const serverRequestRoute = { 'item/commandExecution/requestApproval': 'approval', ..., 'currentTime/read': 'unsupported', ... } as const satisfies Record<ServerRequest['method'], 'approval' | 'decline' | 'unsupported'>`. handleLine and unsupportedRequestReply consult it. Unknown runtime methods keep today's fallback (-32601). `const handledNotifications = [...] as const satisfies readonly ServerNotification['method'][]`.
3) Run `--probe` once against published versions to find the Codex minimum, and record the result in versions.ts (version-contract). No credentials are needed.

**Compatibility.** Type-only. The emitted JS files in dist/generated are empty modules that nothing imports at runtime. The VSIX bundle is unchanged, because esbuild follows only value imports. The types describe the newest schema; older binaries in range are still handled by the unchanged runtime guards. The routing table makes one existing behaviour explicit without changing it: currentTime/read, account/chatgptAuthTokens/refresh, attestation/generate and item/tool/call are answered with -32601 and broadcast as agent.error. Hand that to codex-parity-status. Coordinate with that cluster, which will flip 'unsupported' entries (requestUserInput) and extend handledNotifications.

**Tests.** - `npm run typecheck` is the main test.
- src/generated-types.test.ts holds the negative type tests: `// @ts-expect-error` on `const m: ServerNotification['method'] = 'not/a/method'` and on a TurnStartParams literal with a misspelled key. If the vendored types ever degrade to `any`, the unused @ts-expect-error fails typecheck.
- A unit test asserts that `src/generated/codex/VERSION` equals `agentVersionContracts.codex.testedThrough`.
- A unit test checks that every method normalizeCodexMessage handles appears in handledNotifications. It feeds each listed method through the normalizer with a minimal params object and expects no throw.
- Locally, `codex-types.mjs --check` exits 0 against codex 0.157.0, and exits 1 with a readable summary after a vendored file is deliberately edited.

## replay-core: Timeline format, per-provider replay players, a shared scenario driver and event-stream invariants (split out of replay-harness so the contract suite can land first)

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** adapter-tests:transport-seams
- **Files:** packages/agent-adapters/src/testing/timeline.ts, packages/agent-adapters/src/testing/codex-player.ts, packages/agent-adapters/src/testing/claude-player.ts, packages/agent-adapters/src/testing/scenarios.ts, packages/agent-adapters/src/testing/invariants.ts, packages/agent-adapters/src/testing/testing.test.ts

**Rationale.** The original replay-harness item bundled two things with different value timelines. One is the playback machinery, which the contract suite needs immediately. The other is the live recorder and scrubber, which is only useful once the owner records. Splitting them halves the review burden of each PR, and the contract suite can land and serve the approvals and agent-policy clusters without waiting on recorder review. I kept the substance of the design: one scenario definition drives recording, replay and contract cases; Codex is captured at the JSON-RPC stdio boundary; Claude is captured at the SDK boundary, not the CLI wire (which would carry account data and SDK-internal handshake order); players verify outbound answers; and every replay runs provider-neutral invariants. I fixed four defects. (1) Path placeholders must be reversible. The original scrubber turned the workspace into a literal '/workspace'. But the Claude adapter's canUseTool and PreToolUse hook call assertToolPathsWithinWorkspace (claude.ts:365) against the replay's real temp cwd, so a recorded Read or Edit of '/workspace/x' would be denied at replay and fail against the recorded 'allow'. Fixtures therefore store `{{workspace}}` and `{{home}}` tokens, and players expand them to the replay's realpath'd temp workspace. (2) The JSONL round-trip test moves to contract-suite. The original placed it here while also depending on contract-suite's synthetic builders, which was a cycle. (3) The invariant 'no agent.error' would fail every live Codex fixture today, because each stderr chunk becomes agent.error (codex.ts:358). Until codex-parity-status reroutes stderr, invariants accept agent.error events that the player can attribute to a recorded 'stderr' entry, and nothing else. (4) The original dependency on stamp-human-origin was dropped: the player compares whatever origin is recorded.

**Design.** All files live under packages/agent-adapters/src/testing/. They are compiled and type-checked by tsc but never imported by index.ts.
1) timeline.ts
- JSONL format. The first line is `{k:'meta', provider, agentVersion, sdkVersion?, scenario, recordedAt, model, scrubbed: boolean, scrubberVersion?}`.
- Codex entries: `{k:'out', msg}`, `{k:'in', msg}`, `{k:'stderr', text}`, `{k:'exit', code, signal}`.
- Claude entries:
  - `{k:'frame', frame}`
  - `{k:'prompt', message}` (with uuid and session_id removed)
  - `{k:'permission', id, toolName, input, options}` and `{k:'permission.result', id, result}`
  - `{k:'hook', id, input}` and `{k:'hook.result', id, result}`
  - `{k:'abort', id}`
  - `{k:'call', method, args?, result?}`. Calls are ordered for interrupt, setModel, applyFlagSettings, setPermissionMode and close. They are unordered for supportedModels and getContextUsage, which are answered from the next recorded result for that method.
- Placeholder tokens `{{workspace}}`, `{{home}}` and `{{tmp}}` are allowed in any string value.
- `expandPlaceholders(value, { workspace, home, tmp })`, `readTimeline`, `writeTimeline`.
- `normalizeEvents(events)`: replaces threadId, turnId, itemId, requestId, toolUseId and promptId values with placeholders like `<turn#1>` in order of first appearance, drops durationMs, and rounds costUsd to 6 decimal places.
2) codex-player.ts: `playCodex(timeline, { workspace }): { spawn: CodexSpawn, assertConsumed() }`. Built on fake-codex.ts.
- 'out' entries are delivered in order via setImmediate.
- An 'in' entry waits for a matching adapter write: the same method for requests and notifications, or a response to a server-request id. Recorded request ids are mapped to live ids.
- Responses to server requests must deep-equal the recorded result.
- On a mismatch it throws `Timeline mismatch at entry N: adapter sent X, expected Y`, with the last 5 entries as context.
- kill() emits exit.
3) claude-player.ts: `playClaude(timeline, { workspace }): { queryFactory: ClaudeQueryFactory, assertConsumed() }`. Implements ClaudeQuery and captures options.canUseTool and options.hooks.
- A 'permission' entry invokes canUseTool with a fresh AbortController and the expanded input, without awaiting it.
- 'permission.result' waits for that promise to settle and asserts `behavior` (and `interrupt` when recorded). 'hook' and 'hook.result' work the same way.
- 'prompt' waits for a pushed user message with equal text and origin.
- Ordered 'call' entries wait for the matching invocation.
- The replay cwd is a mkdtemp'd directory, passed through realpath.
4) scenarios.ts
- `interface Scenario { name; providers; requires?: Array<keyof AgentCapabilities>; prompts; steps: Step[]; expect(events): void }`.
- `Step` is one of: start | prompt | steer | interrupt | approve(decision) | answer(firstOption|null) | waitFor(type, predicate?) | stop.
- `runScenario(adapter, scenario, { provider, waitTimeoutMs })` returns AgentEvent[]. On a timeout it reports the step, the player cursor and the last 10 events.
- Scenario definitions, used by the recorder later: reply, command-approved, command-declined, interrupt-running-command, steer, approval-then-interrupt, compact, question (Claude only), and resume.
- Each scenario's workspace is `<tempRoot>/workspace`, so an escalation target such as `../multicode-fixture-outside` stays inside the temp root.
5) invariants.ts: `assertEventInvariants(events, { allowErrors?, stderrErrors?: string[] })`.
- At most one open turn at a time.
- Every turn.completed matches an open turn.started.
- Deltas precede their completed item with the same itemId.
- Every approval.resolved and input.answered or input.cancelled refers to a requested id, exactly once.
- No events after agent.exited.
- No agent.error, except those whose message matches a recorded stderr text (temporary, until codex-parity-status) or when allowErrors is set.
- Usage values are ≥ 0, and context used ≤ window.
6) src/testing/testing.test.ts holds self-tests on tiny hand-built timelines:
- A mismatched write throws with the entry index.
- A wrong approval answer fails.
- getContextUsage is answered out of order.
- `{{workspace}}` expands so that a recorded Edit of `{{workspace}}/a.txt` is allowed by the real workspace guard.
- One failing stream per invariant rule.

**Compatibility.** Test-only code. No runtime, wire, relay or room-state effect. The dist/testing output is never bundled (the VSIX is an esbuild bundle of the CLI and extension entry points). The ci-release cluster's VSIX allowlist should still exclude dist/testing, as belt-and-braces protection. Players use setImmediate and no real timers.

**Tests.** testing.test.ts as described. The contract suite (next item) is the main consumer and exercises both players end to end.

## contract-suite: A shared describeAdapterContract suite, run against both adapters on schema-typed synthetic timelines that always round-trip through JSONL

- **Decision:** implement
- **Risk:** low
- **Depends on:** adapter-tests:transport-seams, adapter-tests:vendored-codex-types, adapter-tests:replay-core
- **Files:** packages/agent-adapters/src/testing/contract.ts, packages/agent-adapters/src/testing/synthetic/codex.ts, packages/agent-adapters/src/testing/synthetic/claude.ts, packages/agent-adapters/src/contract.test.ts

**Rationale.** CLAUDE_SUPPORT_PLAN.txt:202 asked for a shared adapter contract suite, and none exists. Reading the code confirms the adapters already diverge. When Codex exits mid-turn, it emits agent.exited with no turn.completed (codex.ts exit handler), while Claude emits turn.completed('process-exited'). Neither adapter emits a resolution when the agent cancels a pending approval: Claude's cancelPending is silent for permissions, and Codex ignores serverRequest/resolved. Known gaps run as `it.fails`, so the suite turns red when a gap is fixed and the marker must be removed. That lets the suite land before the fixes owned by the approvals and codex-parity-status clusters. Synthetic timelines are built with typed builders that `satisfies` the vendored Codex types and the SDK's SDKMessage, so they are schema-derived, unlike today's free-form frames. One change from the original: every harness writes its timeline to JSONL and reads it back before playing it. That serializes the format from day one and removes the cycle with replay-core.

**Design.** 1) src/testing/synthetic/codex.ts: builders `codexHandshake({ threadId, models })` (always a non-empty model list), `turnStarted`, `agentDelta`, `itemCompleted(agentMessage)`, `commandApprovalRequest(id, params)`, `turnCompleted(status)` and `serverRequestResolved(id)`. Each returns timeline entries whose msg `satisfies` ServerNotification, ServerRequest or the matching Response type. The matching 'in' entries satisfy TurnStartParams and so on.
2) src/testing/synthetic/claude.ts: builders `claudeInit`, `streamText`, `assistantText`, `assistantToolUse`, `toolResult`, `result(subtype, usage)` and `permission(toolName, input, requestId)`. Each `satisfies SDKMessage`, with helpers filling required BetaMessage fields. Paths use `{{workspace}}`.
3) src/testing/contract.ts: `describeAdapterContract(harness)`, with `interface AdapterContractHarness { provider; create(timeline, ctx): { adapter: AgentAdapter; player }; timelines: { reply; approval(decision); approvalThenInterrupt; interrupt; steer?; exitMidTurn; question?; compact? }; knownGaps?: ReadonlySet<ContractCase> }`. create() first writes the timeline with writeTimeline to a temp file and reads it back with readTimeline. Each case runs runScenario and assertEventInvariants. Cases:
(1) start: threadId is returned; there is exactly one agent.started; the provider is correct; all capability keys are present.
(2) reply: turn.started, then the message, then turn.completed('completed') with the same turnId; deltas share the completed itemId.
(3) One active turn: a second sendPrompt rejects; it succeeds after the turn completes.
(4) Approval accept and decline: the event is resolved, the provider-correct answer reaches the transport, and a second resolve rejects /no longer pending/.
(5) Approval cancelled by interrupt: every requested approval is resolved before turn.completed. knownGap for both providers until the approvals cluster lands.
(6) Interrupt: status 'interrupted', and no agent.error.
(7) Steer (only if capabilities.steering): returns the active turnId; exactly one turn.completed; steer with no active turn rejects.
(8) Exit mid-turn: the open turn completes before agent.exited, the iterator ends, and a later sendPrompt rejects. knownGap for codex.
(9) Stop: resolves, ends the iterator, and is idempotent.
(10) Question (only if structuredQuestions).
(11) Compact (only if compaction): sendPrompt('/compact') returns a turnId that completes.
4) src/contract.test.ts runs `describeAdapterContract(codexHarness)` and `describeAdapterContract(claudeHarness)`, both built from the players. Existing provider-specific unit tests stay.

**Compatibility.** Test-only, with no behaviour change. knownGaps documents current behaviour. Fixes belong to other clusters: approvals owns case 5, and codex-parity-status or host-engine owns the Codex exit in case 8. Whoever fixes a gap removes the marker in the same PR, and `it.fails` enforces that. Whichever lands second also has to add the agent-policy cluster's guard cases (.git writes, ~/.multicode reads) here.

**Tests.** The suite itself. It must run in under about 2 s in CI: players use setImmediate, and the only real timer is the Claude initialization timeout, which never fires.

## recorder: Recorder tees, a reversible-placeholder scrubber, the fixtures:record CLI, and the replay and fixture-hygiene test runners (the second half of replay-harness)

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** adapter-tests:replay-core
- **Files:** packages/agent-adapters/src/testing/recorders.ts, packages/agent-adapters/src/testing/scrub.ts, packages/agent-adapters/src/testing/record.ts, packages/agent-adapters/src/testing/testing.test.ts, packages/agent-adapters/src/replay.test.ts, packages/agent-adapters/src/fixtures.test.ts, packages/agent-adapters/fixtures/.gitkeep, packages/agent-adapters/package.json

**Rationale.** Recording real sessions is what catches agent-side behaviour changes that synthetic timelines cannot imagine. Examples are per-block assistant frames versus streamed indices, the interrupt diagnostic error, and the order of Codex compaction turns. I split this from replay-core so it can be reviewed on its own merits; its main risk is privacy, not correctness. I changed four things from the original. (1) The scrubber emits placeholder tokens (`{{workspace}}`, `{{home}}`, `{{tmp}}`) instead of literal fake paths, so replays work with the Claude workspace guard (see replay-core). (2) The temporary CODEX_HOME holding a copy of the user's auth.json is created with mkdtemp at mode 0700 and the file at mode 0600, removed in a `finally`, and never read by the tee. (3) The fixture-hygiene test cannot know the recording machine's username in CI, so it scans for generic home-path shapes (/Users/<x>/, /home/<x>/, C:\Users\) that are not placeholders, in addition to secret patterns. (4) The replay runner moved here from replay-core, because it has nothing to run until recordings exist.

**Design.** Under packages/agent-adapters/src/testing/:
1) recorders.ts: `teeCodexSpawn(real, sink)` records out, in, stderr and exit. `teeClaudeQueryFactory(real, sink)` wraps the iterator, canUseTool, the hooks and the ClaudeQuery methods.
2) scrub.ts: `scrubEntry(entry, ctx)`.
- Literal replacements, longest first: the workspace realpath and its non-realpath form become {{workspace}}; tmpdir becomes {{tmp}}; homedir becomes {{home}}; os.userInfo().username becomes `user`; os.hostname() becomes `host`.
- Regexes: emails (except example.com), `sk-ant-…`, `sk-…`, `Bearer …` and JWT shapes become [REDACTED].
- Structural: Codex account/* params and rate-limit payloads become {}; initialize.result.codexHome becomes {{home}}/.codex; the OS part of the userAgent is reduced; MCP server names become mcp-N.
- Claude system/init fields MultiCode never reads (mcp_servers, plugins, skills, slash_commands, agents, apiKeySource, memory paths) become neutral values.
- `scrubberVersion` is written to meta.
3) record.ts, a CLI: `npm run fixtures:record -w @multicode/agent-adapters -- --provider codex|claude [--scenario name|all] [--executable p] [--model m] [--effort e] [--max-budget-usd 0.50] [--attempts 3] [--force]`.
- Creates `<mkdtemp root>/workspace` as a git repo with seed files.
- Codex: uses a temp CODEX_HOME (0700) containing only auth.json (0600), or `codex login --with-api-key` from OPENAI_API_KEY, so the user's config.toml, MCP servers and AGENTS.md cannot leak in. It is removed in finally.
- Claude: uses the adapter's own `settingSources: []` and passes `maxBudgetUsd`.
- Runs each scenario live with 120 s waits and checks `scenario.expect`, retrying on model variance.
- Scrubs the entries, then reads the agent version from the handshake (Codex initialize userAgent; Claude system/init claude_code_version).
- Writes `packages/agent-adapters/fixtures/<provider>/<agentVersion>/<scenario>.jsonl`, refusing to overwrite without --force. Warns above 256 KB, and prints the next steps (`npx vitest run packages/agent-adapters -u`, then review the git diff).
- package.json script: `fixtures:record: tsc -b && node dist/testing/record.js`.
4) src/replay.test.ts globs `fixtures/*/*/*.jsonl`. For each fixture it builds the adapter from the matching player, then runs runScenario, assertConsumed, assertEventInvariants, and `toMatchFileSnapshot(<scenario>.events.json)`. With zero fixtures it registers one skipped placeholder.
5) src/fixtures.test.ts checks that every fixture:
- has meta.scrubbed === true
- has no secret patterns and no non-placeholder home-path shapes
- has a version directory within [minimum, testedThrough] of agentVersionContracts, once version-contract has landed; until then the check is skipped
Keep at most two recorded versions per provider: the minimum and testedThrough.

**Compatibility.** Test-only code plus committed data. Fixtures live outside src. The package's `files` field is dist-only, and the VSIX bundles only esbuild outputs, so nothing reaches users. The recorder runs only on the owner's machine with their credentials, and nothing in CI invokes it.

**Tests.** Scrubber unit tests in testing.test.ts: a fabricated entry containing the following comes out clean, with paths turned into placeholders:
- a home path and the workspace realpath
- an email
- sk-ant and sk- keys
- a JWT
- an account/updated notification
- a system/init containing mcp_servers
In addition, a scrubbed Claude permission entry for an Edit inside the workspace replays as 'allow' through the real adapter (end-to-end proof that the placeholders round-trip). Recorder logic is exercised by running it against the fake-codex spawn and the fake Claude query (no network), which produces a timeline that replays cleanly.

## version-contract: Per-provider version contract (an SDK tripwire, an evidence-based minimum, and testedThrough), with actionable skew warnings and a real Codex clientInfo version

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** adapter-tests:transport-seams, adapter-tests:vendored-codex-types
- **Files:** packages/agent-adapters/src/versions.ts, packages/agent-adapters/src/versions.test.ts, packages/agent-adapters/src/index.ts, packages/cli/src/agent.ts, packages/cli/src/doctor.ts, packages/cli/src/host.ts, packages/cli/src/index.test.ts, packages/protocol/src/session-status.ts, packages/protocol/src/session-status.test.ts, apps/vscode/src/extension.ts

**Rationale.** The external PATH binary decision stays (CLAUDE_SUPPORT_PLAN; the critic dropped option b). I changed four things from the original. (1) Two concepts were conflated. The original forced `claude.minimum` to equal the SDK's `claudeCodeVersion`, so every monthly SDK bump would raise the user-facing minimum and warn everyone on an older but compatible CLI. Now `builtAgainst` must equal the SDK's claudeCodeVersion; it is the tripwire that makes an SDK bump PR fail until someone updates it deliberately. `minimum` must be ≤ builtAgainst and is backed by a recording at that version. (2) The test cannot read the SDK manifest the way the original proposed. The SDK's `exports` map has no './package.json' entry, so `createRequire().resolve('@anthropic-ai/claude-agent-sdk/package.json')` throws ERR_PACKAGE_PATH_NOT_EXPORTED. The test resolves the package entry and reads package.json beside it. (3) 'Newer than tested' is no longer printed at host start. Claude Code ships almost daily (2.1.239 to 2.1.341 on this machine), so the line would appear on nearly every start and the user cannot act on it. It appears only in doctor, for bug reports. 'Older than minimum' warns at host start, in a VS Code toast and in doctor. (4) The Codex update hint must name the binary that actually runs. apps/vscode/src/cli.ts prepends the ChatGPT extension's Codex directory to PATH, so for VS Code users `npm i -g` changes nothing. The message names the resolved executable path and suggests updating the ChatGPT extension when the path is inside it. The check runs `<executable> --version` in the host's own environment, concurrently with preflightAgentAuthentication. Handshake versions are still written into fixtures.

**Design.** 1) packages/agent-adapters/src/versions.ts, exported from index.ts:
- `agentVersionContracts = { claude: { builtAgainst: '2.1.239', minimum: '2.1.239', testedThrough: '2.1.341', update: 'claude update' }, codex: { minimum: <from the vendored-codex-types probe>, testedThrough: '0.157.0', update: 'npm i -g @openai/codex@latest' } } as const`.
- A comment explains that MultiCode runs the user's PATH binary on purpose (CLAUDE_SUPPORT_PLAN, 'External-binary MVP') and that the contract exists for that reason.
- `parseAgentVersion(output)` takes the first /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/ match.
- `compareVersions(a, b)` compares numerically; a prerelease sorts before its release.
- `checkAgentVersion(provider, output, executablePath?)` returns `{ status: 'ok'|'older'|'newer'|'unknown', version?, message? }`. Messages are fixed text. For Codex, when the path contains 'openai.chatgpt', the message says to update the ChatGPT extension.
2) packages/cli: move versionOf from doctor.ts into a shared helper with a 5 s timeout, and add `agentVersionCheck(provider, executable)` in agent.ts.
- host.ts starts it in parallel with preflightAgentAuthentication and awaits it with a short cap after the room is up, so a slow check never delays adapter.start.
- On 'older': one `err.warning` line and `emitSessionStatus({ kind: 'agent-version', ... })`.
- 'newer', 'unknown' and not-found produce nothing here (adapter.start already reports a missing binary).
- Keep it to one helper call, so the modules cluster's HostedRoom extraction can move it unchanged.
3) doctor.ts: checks gain `level: 'ok'|'warn'|'fail'`. The agent line shows the version plus a yellow 'older than supported (min X)' or a muted 'newer than tested (≤ Y)'. A warning never sets exitCode.
4) packages/protocol/src/session-status.ts adds `z.object({ kind: z.literal('agent-version'), provider: z.enum(['codex','claude']), version: z.string(), status: z.literal('older'), message: z.string() })`.
5) apps/vscode/src/extension.ts: on 'agent-version', call showWarningMessage(message, 'Run doctor') once per provider and version, remembered in globalState.
6) Codex clientInfo.version comes from the `clientVersion` option, set by adapterFor from the MultiCode version constant once the ci-release cluster provides it. Until then, use the CLI package version.

**Compatibility.** Warnings only; nothing new blocks hosting. The new session-status kind is safe in both directions: parseSessionStatusEvent drops unknown kinds (verified, because safeParse on the discriminated union fails), so an older extension ignores it. The extension bundles its own CLI, so the two update together. Git-cloned CLIs just print the stderr line. The clientInfo version only changes the client identification sent to Codex. No room protocol, relay or room-state change. Coupling: extension.ts and host.ts are being split by the modules cluster, so keep the additions to single call sites.

**Tests.** - versions.test.ts: parsing '2.1.341 (Claude Code)', 'codex-cli 0.157.0', a prerelease, and garbage (which gives undefined); compareVersions ordering; checkAgentVersion statuses at, below and above the bounds; the ChatGPT-extension path variant of the Codex message.
- The tripwire test resolves the SDK entry, reads package.json next to it, asserts `claudeCodeVersion === builtAgainst` and `minimum <= builtAgainst`, and its failure message says to update versions.ts and re-record.
- A doctor test uses a temp fake executable printing 'codex-cli 0.1.0': the warning appears and process.exitCode stays unset.
- session-status tests: the new kind parses, and an unknown kind is still dropped.
- A host helper test: 'older' emits exactly one status event and one stderr line; 'newer' emits nothing.

## first-recordings: Owner records and commits the first real fixtures (Codex 0.157.0, current Claude Code, and the Claude minimum), after reading the scrubbed output

- **Decision:** needs_user_decision
- **Risk:** low
- **Depends on:** adapter-tests:recorder, adapter-tests:version-contract, adapter-tests:stamp-human-origin
- **Files:** packages/agent-adapters/fixtures/codex/0.157.0/*.jsonl, packages/agent-adapters/fixtures/codex/0.157.0/*.events.json, packages/agent-adapters/fixtures/claude/<version>/*.jsonl, packages/agent-adapters/fixtures/claude/<version>/*.events.json

**Rationale.** Questions for the owner:
(a) Are you willing to commit recorded model output and agent metadata to github.com/benitolinito/MultiCode? The repository is MIT-licensed and may be public. The scrubber and the hygiene test reduce the risk but do not replace a human reading the diff.
(b) Will you record with API-key auth? That means ANTHROPIC_API_KEY, and OPENAI_API_KEY or `codex login --with-api-key`, rather than personal plans, so no plan or account metadata is captured. The spend is a few cents per run with --max-budget-usd.
Recommended default: yes to both. Record one set per provider now (Codex 0.157.0 and Claude Code 2.1.341), plus a Claude set at the minimum (2.1.239, via `--executable` pointing at that version). The minimum set checks that origin stamping and the SDK control requests work at the oldest supported CLI. stamp-human-origin must land first; otherwise recorded prompts will not match once it lands.

**Design.** Once the recorder and version-contract have landed:
1) `npm run fixtures:record -w @multicode/agent-adapters -- --provider codex --scenario all --model <cheapest codex model> --effort low`
2) Run the same for `--provider claude --model <haiku-class> --max-budget-usd 0.50`, then once more with `--executable <claude 2.1.239>`.
3) `npx vitest run packages/agent-adapters -u`
4) The owner reads every .jsonl and .events.json file and confirms that testedThrough and minimum in versions.ts match the recorded versions.
5) Commit them in a dedicated PR, 'Record adapter fixtures for codex X / claude Y'.
On every later SDK or agent bump, re-record; reviewing the .events.json diff is the upgrade checklist.

**Compatibility.** Data only.

**Tests.** replay.test.ts and fixtures.test.ts run against the recordings, and all invariants must hold.

## drift-job: Weekly scheduled drift workflow with no secrets: Codex schema diff, typecheck and tests against the latest Agent SDK, a latest-version report, and one rolling issue

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** adapter-tests:vendored-codex-types, adapter-tests:version-contract, adapter-tests:contract-suite
- **Files:** .github/workflows/agent-drift.yml

**Rationale.** Both agents change weekly outside this repository, and every check here needs no credentials: Codex generate-ts, a no-save SDK install with tsc and tests, and `npm view`. It needs no settings change and costs no API spend. It complements the ci-release cluster's Dependabot by covering Codex (nothing to bump) and the CLI binaries users actually run. I fixed four operational details. (1) Under a newer SDK, the builtAgainst tripwire is expected to fail. Running the whole suite would report that as 'broken' every month, so the job checks the tripwire in its own step and runs vitest with versions.test.ts excluded. (2) `gh issue create --label agent-drift` fails when the label does not exist, so the job creates it idempotently (`gh label create --force`). (3) `gh` needs `GH_TOKEN: ${{ github.token }}`. (4) The typecheck (`tsc -b`) must run before vitest, because packages resolve each other through dist. Scheduled workflows run only from the default branch, so the cron starts only after this is merged to main. That needs no settings change, and nothing is pushed as part of this work.

**Design.** .github/workflows/agent-drift.yml
- Trigger: `on: schedule ('0 6 * * 1')` plus workflow_dispatch.
- `permissions: { contents: read, issues: write }`, ubuntu-latest, Node 22, `npm ci`, timeout 20 minutes.
- Codex steps:
  - `latest=$(npm view @openai/codex version)`
  - `npx -y @openai/codex@$latest app-server generate-ts --experimental --out $RUNNER_TEMP/codex-ts`
  - `node packages/agent-adapters/scripts/codex-types.mjs --from $RUNNER_TEMP/codex-ts --check > codex-drift.txt` (continue on error)
  - Regenerate in place, run `npm run typecheck`, then run `npx vitest run packages/agent-adapters --exclude '**/versions.test.ts'`.
  - Restore with `git checkout -- packages/agent-adapters/src/generated`.
- Claude steps:
  - `sdk=$(npm view @anthropic-ai/claude-agent-sdk version)`. If it differs from the pin: `npm i --no-save @anthropic-ai/claude-agent-sdk@$sdk -w @multicode/agent-adapters`, then typecheck and the adapter tests with versions.test excluded.
  - A node one-liner reads the new SDK's claudeCodeVersion and reports 'update builtAgainst to X'.
  - `npm view @anthropic-ai/claude-code version` is compared against testedThrough, and the latest @openai/codex against the Codex testedThrough.
- Report: a markdown table (ok / drift / broken per check) written to $GITHUB_STEP_SUMMARY.
  - When anything drifts: run `gh label create agent-drift --force --color BFD4F2`, then `gh issue list --label agent-drift --state open --json number`, then either `gh issue edit <n> --body-file report.md` or `gh issue create --title 'Agent drift report' --label agent-drift --body-file report.md`. There is only ever one rolling issue.
  - When nothing drifts, the job leaves the issue alone; closing it is manual.
- The job never commits or pushes.

**Compatibility.** Workflow file only; no product effect. It adds no secrets, and issues:write is granted per workflow. If the repository is private, each run uses about 5 Actions minutes a week. Coordinate the file with the ci-release cluster, which owns the other workflows and Dependabot. By design, a Dependabot SDK bump PR fails on the tripwire until versions.ts is updated.

**Tests.** Run it with workflow_dispatch from a branch before relying on the cron (workflow_dispatch works on non-default branches through the API or UI). Locally, the codex-types.mjs --check behaviour is covered by vendored-codex-types.

## live-ci-recording: Optional credentialed CI job that re-records fixtures with the latest agents and uploads them as an artifact

- **Decision:** needs_user_decision
- **Risk:** medium
- **Depends on:** adapter-tests:drift-job, adapter-tests:first-recordings
- **Files:** .github/workflows/agent-drift.yml, packages/agent-adapters/src/testing/record.ts

**Rationale.** Questions for the owner:
(a) Will you add ANTHROPIC_API_KEY and OPENAI_API_KEY as GitHub secrets? That is a settings change, which this work may not make.
(b) Do you accept a small recurring spend?
(c) If the repository is private, required reviewers on environments need a paid GitHub plan. Without them, anyone with write access could dispatch the job.
Recommendation: defer. Local recording through first-recordings delivers most of the value. If you want it later, make it workflow_dispatch-only and never trigger it on a cron or a pull_request, so secrets never reach PR code.

**Design.** If approved, add a `record` job to agent-drift.yml.
- It runs only on `workflow_dispatch` with input `record: true` and uses `environment: agent-recording`, which holds the secrets and has required reviewers.
- It installs the latest codex and claude-code and runs `npm run fixtures:record -- --provider <p> --scenario all --max-budget-usd 0.50 --out $RUNNER_TEMP/fixtures`, so record.ts needs an `--out` flag.
- It uploads the result as an artifact and never commits it. The owner reviews and commits through the first-recordings procedure.

**Compatibility.** No product effect.

**Tests.** Run it manually once after the secrets are configured.

## bundled-claude-binary: Leave pathToClaudeCodeExecutable unset for npm CLI installs so the SDK's matched bundled binary is used (agents lens option b)

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** This contradicts CLAUDE_SUPPORT_PLAN's external-binary decision. It would also split behaviour: VSIX hosts ship with --no-dependencies and cannot carry the platform binary, while npm and git-cloned hosts would run a different Claude, so the same room would behave differently depending on how the host installed MultiCode. It would also bypass the user's own Claude login and update channel. The critic and the Conflicts section both reject it. The underlying skew risk is handled by version-contract (the builtAgainst tripwire and the minimum warning), by recordings at both ends of the supported range, and by drift-job.

**Design.** No change. agentExecutable() stays as it is. version-contract adds the explanatory comment in versions.ts.

**Compatibility.** None.

**Tests.** None.

