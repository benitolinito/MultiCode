# Hardening spec: compat-harness

Validated (design + adversarial challenge). Status per item is the decision field.

## room-state-schema: Validate saved room state with a zod schema, classify every load result, and add a migration chain

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** compat-harness:host-resume-e2e, compat-harness:resume-waits-for-pausing-host
- **Files:** packages/cli/src/room/room-state-schema.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/cli/src/host.ts, packages/cli/src/room/room-host.ts, packages/cli/src/workspace-actions.ts, packages/cli/package.json, package-lock.json, packages/e2e/src/host-resume.test.ts

**Rationale.** The core claims check out. RoomStateStore.load (room-state.ts:72-84) casts with readJson<SavedRoom> and returns undefined for `version !== 1`, so a damaged file, a newer-format file and a missing file all look like 'nothing paused'. hostRoom (host.ts:164) then opens a new room, and the old relay room stays 'away' for 10 minutes. `multicode end` (host.ts:133-139) cannot end such a room either. v1 is not in any VSIX: 485e345 is not an ancestor of v0.4.18, which I checked. The snapshot shape has not changed since 485e345: the diff only touches transcript internals and RoomHost.ready. So this is the cheapest moment to lock the format.

I corrected these points in the spec:
(1) The rationale had the order wrong. RoomHost construction (host.ts:337) and turns.restore (host.ts:278) run BEFORE relay.reopen (host.ts:461), not after it. If either throws today, shutdown(false) keeps the state (saved && !resumableReached && !relay.connected). The room stays paused, every retry, including each VS Code reload, throws the same way, and participants wait out the whole window. The wrap is still right; the reason for it is different.
(2) The envelope used `pid: int (catch → 0)`. That is a bug: process.kill(0, 0) signals the caller's process group and succeeds, so processAlive(0) is true. Every such room would read as 'still running' and could never be ended. A missing pid must mean 'not alive'.
(3) `hostName (1-64)` is stricter than the writer. The CLI's --name has no length limit (index.ts:73), so the schema would refuse rooms the CLI saved legitimately, and with the unreadable→end flow it would END them on upgrade. Rule: no check may be stricter than what the writer guarantees.
(4) A strict two-way Equals guard cannot hold as written. The repo uses exactOptionalPropertyTypes, zod's `.optional()` infers `T | undefined`, and transcript entries carry RoomServerMessage, which a loose object schema cannot infer. It works only with `.exactOptional()` (available in the installed zod 4.4.3) and `z.custom<RoomServerMessage>(predicate)`. A runtime maximal round-trip is added as a backstop.
(5) RoomTranscript.restore → push → trackDecision reads `message.event.type` for agent.event messages. A message that is only 'an object with a string type' can still throw, so agent.event entries also need an object `event` with a string `type`.
(6) Turn tree IDs (before/after) and checkpoint.parent are passed to git as arguments. Validating them as hex is cheap hardening against a tampered file.
(7) The rollout note named 'room-reducer (usage keys)', but the critic REJECTED identity-keyed usage. The SavedRoom change that is coming is the asymmetric reviewer invite (security P9), which replaces reviewerSecret. It must be additive: a new optional field, with reviewerSecret kept optional.
(8) Older builds that cannot read a newer file start a new room and overwrite the workspace pointer. prune() walks only pointers, so the old room-state.json, which holds a transcript and secrets, is orphaned forever. That breaks the module's own promise that a transcript never outlives its room. prune should sweep unreferenced, stale state files.

Alternatives considered:
- Deriving the interfaces with z.infer: rejected, as in the spec, because it ripples into protocol types.
- `.passthrough()`: rejected, because RoomHost rebuilds state from typed fields.
- Bumping to v2 now: not needed.

**Design.** Files: packages/cli/src/room/room-state-schema.ts (new), room-state.ts, room-state.test.ts, host.ts, room/room-host.ts (export the Remembered type), workspace-actions.ts (export the TurnRecord type), packages/cli/package.json (add zod at ^4.0.0, the range @multicode/protocol uses; it is already bundled through protocol), package-lock.json.

1. room-state-schema.ts
- `currentRoomStateVersion = 1`.
- `savedRoomEnvelopeSchema` is frozen forever and documented as such:
  - version: int >= 1
  - roomId: /^[A-Za-z0-9_-]{1,64}$/
  - code: string refined by canonicalRoomCode
  - workspace: string
  - pid: positive int, `.exactOptional().catch(undefined)`. Never 0.
  - transport: discriminated relay{url: string, resumeToken: string min 1} | local{listen: string, port: int 1-65535, publicUrl?: string}
  - writer?: {version: string}, catch undefined. It sits in the envelope so a 'newer' message can name the build that wrote the file.
- Critical fields (a failure makes the file unreadable), with type checks no stricter than the writer:
  - secret: base64url, >= 40 chars
  - baseCommit and checkpoint.parent: /^[0-9a-f]{40}([0-9a-f]{24})?$/
  - agent.provider: enum
  - hostName: non-empty string, no max
  - checkpoint.sequence: int >= 0
  - room.epoch: the hello history epoch regex
  - room.transcript.seq: int >= 0
- Recoverable fields are as in the original spec, each `.catch(default)` and recorded as a warning. Additions:
  - transcript entries: {seq: int, at: number, message: z.custom<RoomServerMessage>(m => isObject(m) && typeof m.type === 'string' && (m.type !== 'agent.event' || (isObject(m.event) && typeof m.event.type === 'string')))}.
  - turns.turns records: before and after must be hex tree IDs, otherwise the record is dropped (restore already skips a record without `before`).
  - queue elements need every required QueuedPrompt field (promptId, participantId, participantName, text, submittedAt); a bad element is dropped.
- `tolerantArray(item, warnings, label)` is z.array(z.unknown()) transformed with a per-item safeParse; it records counts such as 'dropped 2 of 14 queue entries'.
- Optional properties use `.exactOptional()`, so the inferred types match interfaces compiled under exactOptionalPropertyTypes.
- Type guard: `Equals<z.output<...>, X>` for `room` vs RoomHostSnapshot, `turns` vs TurnHistorySnapshot, and the top level vs SavedRoom (SavedRoom gains `writer?`). If zod's inference cannot be made exactly equal at some level, fall back at that level to a recursive SameKeys<A,B> check plus `satisfies`-style assignability. The goal is that 'an interface field missing from the schema' is a compile error.
- Migrations: a `Record<number, (raw) => raw>` registry keyed by source version, and `migrate(raw, registry = migrations)`. A missing step gives unreadable with 'no migration from vN'.
- Module header rules:
  - Additive optional fields need no bump and must use `.exactOptional()`.
  - Renames, removals and meaning changes bump the version and add a migration.
  - Widening an enum in a critical field (a new provider or transport kind) also bumps the version, because v1 readers reject the value.
  - Never reuse a version number.
  - The envelope never changes.

2. RoomStateStore.load returns `{status:'none'} | {status:'expired'} | {status:'ok'; room; aliveAt; warnings; migratedFrom?} | {status:'newer'; version; envelope; aliveAt} | {status:'unreadable'; reason; envelope?; aliveAt}`.
- Order: pointer (its own zod schema) → JSON → envelope → roomId matches the pointer → workspace realpath matches (a mismatch gives 'none', as today) → version compare → migrate → full parse.
- load never deletes a 'newer' or 'unreadable' file; the caller decides.
- save() writes currentRoomStateVersion plus writer.version (the CLI version; informational until ci-release fixes the bundled version string).
- prune() also deletes sessions/*/room-state.json files that no pointer references and whose mtime is older than resumableForMs. It touches only that file, not the session directory.

3. host.ts
- endPausedRoom takes the envelope: pid, workspace, roomId, code, transport. An undefined pid counts as not alive.
- hostRoom:
  - 'newer' with --resume or --resume-room-only: emit resume-failed 'the paused room was saved by a newer MultiCode (<writer.version or format vN>); update MultiCode or run `multicode end`', and return without ending the room.
  - 'newer' without resume: end it through the envelope, keeping today's 'a new room was asked for' semantics.
  - 'unreadable' with an envelope: end it through the envelope, then fall back exactly as for a resumeConflict, emitting resume-failed under --resume-room-only.
  - 'unreadable' without an envelope: delete the file and report.
  - 'ok' with warnings: print each to stderr.
- Wrap new RoomHost({restore}) and turns.restore. A throw there is reported as resume-failed and handled like 'unreadable' with an envelope, so the room is ended instead of staying stuck paused.
- endRoom handles 'ok', 'newer' and 'unreadable' through the envelope.

**Compatibility.** Reader-side only, plus one optional field. New files stay version 1. Every v1 reader already on main reads them, since those readers cast and ignore `writer`. Files from existing v1 builds parse unchanged; the room-state-fixtures item proves this. Downgrade (a VSIX-bundled CLI pauses, then an older git-cloned CLI resumes in the same checkout) keeps working for additive changes.

After a future bump:
- An old reader treats the file as 'none', as today, and orphans it. The new prune sweep cleans it up once a new build runs.
- A new reader refuses a newer file with a clear message and never destroys it under --resume.

The main risk is a validator stricter than the writer, which would end live rooms on upgrade. It is controlled by the 'no stricter than the writer' rule and by the committed fixtures. No protocol or relay change.

Rollout:
- Land after host-resume-e2e and resume-waits-for-pausing-host. Its host.ts behaviour tests live there, and they touch the same lines.
- Land before any cluster changes RoomHostSnapshot, SavedRoom or TurnHistorySnapshot: approvals (typed request in transcript messages, which already pass through the custom message check), security's asymmetric reviewer invite (must be an additive field), and host-engine's hostRoom split.

**Tests.** packages/cli/src/room/room-state.test.ts (extend):
- Maximal round trip. A `maximalSavedRoom` object is typed with a DeepRequired helper, so adding an interface field is a compile error in the test until it is filled in. save → load must return 'ok', deepEqual and zero warnings.
- Each critical field corrupted (table-driven): 'unreadable', the reason names the field, and the envelope is present when the envelope fields are intact.
- Each recoverable field corrupted: 'ok', the element dropped, and the matching warning. Includes an agent.event entry without `event`, and a turn record with a non-hex `before`.
- hostName of 200 characters loads 'ok' (regression guard for over-strict validation).
- A missing pid gives an envelope pid of undefined, and endPausedRoom treats it as not running.
- Truncated JSON: unreadable without an envelope.
- version 2: 'newer' and the file is still on disk.
- An injected v0→v1 migration works; a missing step is reported as unreadable.
- An unknown capability is filtered and 'reviewer' survives.
- prune removes an orphaned stale room-state.json and keeps a referenced one.

Compile-time: the type guard (commented).

host.ts behaviour, as scenarios in packages/e2e/src/host-resume.test.ts:
- An unreadable state ends the relay room at once: participants get the fatal 'The host ended the room'.
- A 'newer' state with --resume-room-only emits resume-failed and the room stays paused: a raw relay resume with the token still succeeds.
- A state whose RoomHost restore throws (injected through a crafted transcript that passes the schema but fails a later invariant, if one exists; otherwise covered by the unit wrap test) is ended, not left stuck.
- `multicode end` works on an unreadable state.

## resume-waits-for-pausing-host: Load the paused room only after the old host process has finished pausing

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/cli/src/host.ts, packages/cli/src/host.test.ts

**Rationale.** I found this race in the reload path while checking the e2e plan.

hostRoom reads room-state.json at host.ts:164, before resumeDirectHostedWorkspace waits for the old host's lease (direct-host.ts:124-131). On a VS Code reload the old host is still inside its SIGTERM handler, and its final saveNow() may not have landed. Changes that were not urgent are saved only by a 5 s timer (saveSoon, host.ts:330-334; `urgent` covers only prompt.started, checkpoints, capabilities and a few agent events). That includes prompts queued since the last save, participants who joined or got rejoin keys, and usage. All of it is lost when the new host reads first.

Worse, the old host's final write can land AFTER the new host's first save (host.ts:460). It overwrites the state with pre-gap seq numbering, so a second restart can reuse seq numbers that clients already saw.

The host-resume-e2e 'relaunch immediately' scenario would hit this intermittently. Fixing it there and then makes that test deterministic. An alternative, re-reading the state after resumeDirectHostedWorkspace, would mean restructuring hostRoom's ordering, which host-engine is about to rewrite. A pid wait in front of the load is local and obviously correct.

**Design.** host.ts, hostRoom and endRoom:
- After the first load, if the saved room's pid is a positive int, not process.pid, and processAlive(pid), poll every 250 ms for up to 15 s (the same budget as the lease wait in resumeDirectHostedWorkspace) until it exits, then call store.load again and use the second result.
- Do this whether or not --resume was given. A new-room request then ends a paused room cleanly instead of failing on the lease.
- If the pid is still alive after 15 s, continue exactly as today: the lease check reports 'still running'.
- Implement it against today's load signature, and port it to the envelope-based result when room-state-schema lands.
- Factor it as `waitForExit(pid, { timeoutMs, isAlive, sleep })` so it can be unit-tested.

**Compatibility.** Local behaviour only. No format, protocol or relay change. In the worst case it adds at most 15 s to a resume while the old host is still exiting; today the lease wait has the same bound.

**Tests.** - Unit test of waitForExit with an injected isAlive and sleep: it returns once the pid dies, and gives up at the timeout.
- e2e (host-resume-e2e scenario 1): a prompt queued less than 5 s before SIGTERM (so only the final pause save holds it), then an immediate relaunch, and the prompt runs after the resume. Repeat the scenario 20 times locally to show it is no longer flaky.

## room-state-fixtures: Commit templated v1 saved-room fixtures (state, pointer, session marker, lease) that every build must load and resume, with a schema-driven freshness gate

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:room-state-schema, compat-harness:host-resume-e2e
- **Files:** compat-fixtures/README.md, compat-fixtures/room-state/v1/, packages/cli/src/room/compat-fixtures.ts, packages/cli/src/room/room-state.compat.test.ts, packages/e2e/src/compat/capture-room-state.ts, packages/e2e/src/saved-room-resume.test.ts, package.json

**Rationale.** This is still the only thing that turns 'don't break saved rooms' into a gate, and covering the pointer, the session marker (checked strictly for version 4 at direct-host.ts:115) and the lease is right. I changed five things.

(1) The labels were false. v1 room state never shipped in 0.4.18, since 485e345 is not an ancestor of the v0.4.18 tag, so labels like '0.4.18-main-…' would claim something that never existed. Label by writer commit and keep the appVersion in metadata.

(2) A fake Codex cannot produce Claude-only fields: usage costUsd, agent.mode, input.requested in the transcript. A process-only capture would therefore never cover them. Add an in-process 'maximal' capture driven through the real RoomHost, TurnHistory and RoomTranscript code.

(3) Freshness should come from the schema, not from running a scenario. Running the full binary scenario inside a unit test is slow and flaky, and it only finds the fields the scenario happens to exercise. The compile-time guard already ties interface to schema. Walking the schema's leaf paths and requiring each one to appear in some committed fixture completes the chain interface → schema → fixture, deterministically.

(4) The tree-ID equality check contradicts the placeholder design. If hashes are placeholders, the materializer just builds the objects and substitutes whatever hashes result. No reproducible-hash machinery is needed.

(5) The materializer was placed in packages/e2e but imported by a packages/cli unit test, which is a backwards package dependency. It belongs in cli as test support. packages/workspace/src/legacy-fixtures.ts is the precedent.

**Design.** Layout:
- compat-fixtures/README.md: what is frozen, how to capture, deletion only below a documented floor with a CHANGELOG note, and that all secrets are throwaway.
- compat-fixtures/room-state/v1/<writerSha>-<scenario>/ contains room-state.json, pointer.json, session-marker.json, lease.json, files.json (a manifest of file contents per placeholder tree or commit, so the materializer can rebuild them) and meta.json {appVersion, writerSha, mode: process|in-process, rejoinIdentities: [{participant, pkcs8}]}.
- Placeholders as in the original spec: {{WORKSPACE}}, {{BASE_COMMIT}}, {{TREE_n}}, {{CODE}}, {{ROOM_ID}}, {{RESUME_TOKEN}}, {{RELAY_URL}}, {{SESSION_DIR}}, {{LEASE_PATH}}, {{PID}}, and so on.

Capture: packages/e2e/src/compat/capture-room-state.ts (`npm run compat:capture -- room-state`).
- Process mode uses the host-resume-e2e harness (real host binary, fake Codex, in-process RelayServer, isolated HOME). Scenarios:
  - minimal-relay
  - local-public-url
  - pause-rich (SIGTERM): reviewer by invite, a revoked reviewer, a queued prompt with model and effort, prompt records with an author, a prompt limit, an undone turn, a turn still running, an open approval, a diff
  - crash-mid-turn (SIGKILL)
- Participants use fixed Ed25519 rejoin identities, injected through RoomClientOptions.hello.rejoin and recorded in meta.json, so a returning participant can be checked later.
- In-process 'maximal' mode builds RoomHost + TurnHistory + RoomTranscript over an in-memory transport. It publishes Claude-only events (turn.usage with costUsd, input.requested and its answer) and assembles the SavedRoom wrapper with agent.mode, model and effort. It covers every optional field.
- First capture on the current tree.

Materializer: packages/cli/src/room/compat-fixtures.ts (test support, not exported).
- Given a fixture, a temporary HOME and a temporary git repo (isolated git config), it creates the commits and trees from files.json and fills placeholders with the resulting hashes.
- {{PID}} gets the pid of a reaped child process, so it is guaranteed dead.
- It writes the files where the CLI and workspace package look for them.

Tests:
(a) packages/cli/src/room/room-state.compat.test.ts, run for each fixture:
- materialize, then load gives 'ok' with no warnings
- new RoomHost({restore}) builds
- snapshot() keeps the epoch, the returning IDs and capabilities, and the queue's promptIds
- lastSeq >= saved seq + restoredSeqGap
- a running turn gives a synthetic interrupted turn.completed in the replay
- TurnHistory.restore succeeds and undoTarget matches the fixture
(b) packages/e2e/src/saved-room-resume.test.ts, run for each process-mode fixture, as in the original spec:
- open a relay room with a raw host socket, terminate it, materialize with that code and token
- spawn `<cli> host … --resume --resume-room-only` with MULTICODE_STATUS_FD=3
- expect invite with resumed:true
- a RoomClient with the fixture's rejoin identity gets its saved ID and roles back
- fake Codex logs thread/resume with the saved threadId
(c) Freshness, inside (a):
- Walk room-state-schema's shape to collect every leaf key path (array indices collapsed; transcript message bodies excluded). Fail with 'room-state format grew: run npm run compat:capture -- room-state' if any path is absent from the union of committed fixtures.
- Fail if currentRoomStateVersion has no fixture directory.
- For the session marker and lease, create a hosted workspace in a temporary repo with the real workspace functions and require their key sets to equal the fixture's.

**Compatibility.** Test-only, plus a README. No runtime change. The fixtures become the contract that approvals, host-engine, protocol-evolution and security's asymmetric reviewer invite must keep. Any change to RoomHostSnapshot, SavedRoom, TurnHistorySnapshot, the session marker or the lease has to resume every committed fixture or ship a migration. Deleting a fixture is an explicit README and CHANGELOG decision.

**Tests.** As in the design: (a) load and restore of every fixture at unit level, (b) end-to-end CLI resume of every process-mode fixture against an in-process relay, (c) schema-driven key-path freshness plus marker and lease key-set equality.

Self-checks while building it:
- Add a dummy optional field to RoomHostSnapshot: the build must fail until the schema has the field, then (c) must fail until a fixture contains it.
- Remove a fixture: (c) must fail.

## vscode-handoff-validation: Validate the VS Code workspace handoff record and pin its format with a fixture

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/src/workspace-handoff.ts, apps/vscode/src/workspace-handoff.test.ts, apps/vscode/src/extension.ts, compat-fixtures/vscode-handoff/v1/0.4.18.json

**Rationale.** Worth doing, but the rationale needed correcting.

The handoff is not written by dispose. dispose() (extension.ts:637) only sends SIGTERM. The record is written when the session connects (persistWorkspaceHandoff, extension.ts:775) and refreshed every 30 s (touchWorkspaceHandoff). The N→N+1 exposure is real all the same: the new extension reads, through a bare cast (extension.ts:209), a record that the old extension wrote. The shape is byte-identical between v0.4.18 and HEAD (checked with git diff and the v0.4.18 builder). A v0.4.18 'host' record already reaches the new extension's resumeHostedRoom path in the field, so a 0.4.18 fixture is genuine.

There are real defects today:
- A missing or non-numeric updatedAt makes `age` NaN. Both `age > 11min` and `age > 90s` are then false, so the extension auto-resumes without asking instead of treating the record as stale.
- A non-string workspace makes path.resolve throw during activation.

I changed the policy from 'drop invalid records' to 'drop a record only when the fields needed to act are unusable, and default the rest'. With the original strict rule, a name longer than 64 characters (nothing enforces that limit) would silently lose a resumable room on reload.

**Design.** apps/vscode/src/workspace-handoff.ts (zod already reaches the extension bundle through @multicode/protocol):
- `workspaceHandoffSchema`:
  - critical: workspace (non-empty string), mode ('host' | 'join'), updatedAt (finite number)
  - critical for join only: relay (non-empty string)
  - recoverable: name (string, catch undefined, so hostArguments uses the configured or default name); role (enum, catch 'viewer', the least privilege); provider (enum, catch undefined); roomLabel (string, catch ''); roomId (string, catch undefined)
- `readWorkspaceHandoffs(raw: unknown): Record<string, WorkspaceHandoff>`: a non-object gives {}; invalid entries are dropped, which matches today's behaviour when there is no handoff.
- `buildWorkspaceHandoff(...)`: a pure helper extracted from persistWorkspaceHandoff (extension.ts:779).
- Module header rule: additive optional fields only; a breaking change gets a `.v2` key and a one-time migration on read from `.v1`.

extension.ts:
- Route all five globalState reads (restoreWorkspaceSession, persist, forget, touch, updateWorkspaceHandoffProvider) through readWorkspaceHandoffs. Writing back then also cleans out invalid records.

Fixture: compat-fixtures/vscode-handoff/v1/0.4.18.json (host and join variants). Build it from the v0.4.18 builder's field list, verified identical to HEAD's, not from HEAD output alone.

**Compatibility.** Read-side validation only; the stored format and key are unchanged. Old records parse. Invalid records degrade to 'no handoff', or to defaults for non-critical fields. Coordinate with ui-structure, which splits MultiCodeController: whichever lands second rebases a few lines.

**Tests.** apps/vscode/src/workspace-handoff.test.ts:
- every fixture parses to the expected object
- an unknown provider is dropped and the rest is kept
- a 200-character name keeps the record, with name undefined
- a missing or NaN updatedAt drops the record (regression test for the NaN auto-resume)
- a join record without relay is dropped
- a non-object value gives {}
- buildWorkspaceHandoff output keys are a subset of the fixture keys, otherwise capture a new fixture

## host-resume-e2e: Process-level e2e: launch the real CLI host the way VS Code does, pause with SIGTERM/SIGHUP, crash with SIGKILL, resume, and check that participants keep their ID, roles and only the history gap

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:resume-waits-for-pausing-host
- **Files:** packages/e2e/package.json, packages/e2e/tsconfig.json, packages/e2e/vitest.config.ts, packages/e2e/src/harness/fake-codex.mjs, packages/e2e/src/harness/harness.ts, packages/e2e/src/host-resume.test.ts, vitest.config.ts, tsconfig.json, package-lock.json

**Rationale.** The seam is right. I verified each part:
- MULTICODE_CODEX_EXECUTABLE is honoured (agent.ts:30, and also at v0.4.18).
- preflight accepts 'Logged in using an API key' without asking for consent.
- The Codex adapter needs only initialize, model/list (optional), thread/start or thread/resume, turn/start and turn/interrupt.
- The extension spawns with fd 3 as a pipe and MULTICODE_STATUS_FD=3 (extension.ts:669-673).

No test covers hostRoom's signal, save, load, lease and resume logic today, and host-engine is about to split it.

Changes:
(1) The 'relaunch immediately' scenario exposes a real load-before-pause-save race. That fix is its own item (resume-waits-for-pausing-host) and must land with or before this test, otherwise the test is flaky by design.
(2) Inheriting process.env leaks the developer's ANTHROPIC_API_KEY, MULTICODE_*, CODEX_HOME and git settings into the host, which makes results machine-dependent. Build the environment from an allowlist.
(3) Codex stderr is broadcast to the room as agent.error (codex.ts:358-361), so the fake must stay silent on stderr unless a script asks for output.
(4) The fake is spawned without a shell, so it needs a shebang and an executable bit committed in git (mode 100755), with chmod only as a fallback.
(5) Add the 'new room ends the paused one' path, which today runs on every VS Code 'Start hosting' in a checkout with a paused room.
(6) CI runners have 2 cores, and worker.test.ts already runs wrangler. Spawning many processes in parallel is the main source of flakiness, so run the e2e files sequentially.
(7) Scenario 9 depends on the approvals fix. It should be an it.todo owned by that cluster, not a gated assertion in this PR.

A separate private package is still the right home.

**Design.** New private workspace: packages/e2e.
- package.json: name @multicode/e2e, private, type module; deps @multicode/protocol, @multicode/relay, @multicode/room-client, ws.
- tsconfig: composite with references, and add it to the root tsconfig.json references after cli.
- vitest: give packages/e2e a vitest project (or config override) with fileParallelism:false and testTimeout 60 s; skip on win32.

Harness (packages/e2e/src/harness/):

fake-codex.mjs: `#!/usr/bin/env node`, committed 100755.
- `login status`: prints 'Logged in using an API key' and exits 0.
- `app-server --stdio`: line-delimited JSON-RPC.
  - initialize returns {}.
  - model/list returns one model.
  - thread/start returns {thread:{id:'thr-<n>'}}; thread/resume echoes the threadId.
  - turn/start returns {turn:{id}}, then runs the script for that prompt text: 'say', 'approve' (server request item/commandExecution/requestApproval) or 'hang'.
  - turn/interrupt completes the turn as interrupted.
- It accepts and acknowledges any other method, so old CLIs can use it in cross-version runs.
- Every inbound message is appended with its pid to FAKE_CODEX_LOG.
- Nothing goes to stderr unless a script asks.
- When adapter-tests lands its recorded sessions, replay them instead of the hand-written frames (soft dependency).

harness.ts:
- `startRelay({hostResumeWindowMs})`: in-process RelayServer on port 0.
- `makeRepo()`: temporary repo with GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL set to an empty temporary file, and fixed GIT_AUTHOR_* and GIT_COMMITTER_*.
- `cliPath()`: MULTICODE_E2E_CLI, or else packages/cli/dist/index.js.
- `spawnHost(args, {home, cwd})`: spawn(process.execPath, [cli, ...args]) with stdio ['pipe','pipe','pipe','pipe'].
  - The environment is built from an allowlist: PATH, plus HOME and USERPROFILE set to `home`, MULTICODE_STATUS_FD=3, MULTICODE_CODEX_EXECUTABLE, FAKE_CODEX_SCRIPT, FAKE_CODEX_LOG, CODEX_HOME (temporary) and the GIT_* values above.
  - Returns a status AsyncQueue (parsed with parseSessionStatusEvent), stdout and stderr buffers, `exited`, and `stdin` for host commands.
- `vscodeHostArgs(provider, name)`: mirrors extension.ts hostArguments; import the real one once ui-structure exports it.
- `participant(invite, name, {rejoin?})`: a real RoomClient that records messages, status and notices, with waitFor(predicate).
- afterEach kills every spawned process and removes temporary directories.

Scenarios (packages/e2e/src/host-resume.test.ts):
1. VS Code reload pauses and resumes the room. As in the original spec, plus: Bob's 'say' is queued less than 5 s before SIGTERM, so only the final pause save holds it. Relaunch without waiting for the old process to exit. The original spec's assertions apply: same token and reviewerToken, thread/resume from the new pid, routine reconnect, unchanged selfIds, Grace keeps reviewer, unchanged epoch, only seqs above the last one seen, a synthetic interrupted turn.completed first, the queued prompt runs on the new process, and checkpoint sequence >= saved + 1000.
2. The same with SIGHUP.
3. SIGKILL, then --resume, from the last periodic save; participants keep their IDs.
4. SIGINT ends the room: participants get the fatal 'The host ended the room', and the state and pointer are deleted.
5. `multicode end` on a paused room.
6. A new room ends the paused one: `host` without --resume while a room is paused, so the old room's participants get the fatal at once and a new invite is emitted.
7. --resume --resume-room-only with nothing paused gives resume-failed, exit 0, and no relay room.
8. Resume after the relay window (500 ms window, wait 700 ms) gives resume-failed and the state is deleted.
9. After room-state-schema lands: unreadable and 'newer' states (see that item).
10. it.todo, owned by the approvals cluster: no pending approval after the resume in ChatModel or session-model.

CI: runs inside `npm test` against the tsc output. The bundle leg (`MULTICODE_E2E_CLI=apps/vscode/dist/multicode-cli.mjs npx vitest run packages/e2e`) and a macOS leg are requested from ci-release.

**Compatibility.** Test-only: a new private workspace package and test helpers. It adds a root tsconfig reference, and the package-lock gets the new workspace entry; commit it together, because CI checks that the build does not change the lockfile. Nothing is deployed.

Land order:
- together with resume-waits-for-pausing-host (scenario 1 depends on it)
- before room-state-schema's host.ts changes, host-engine's hostRoom split and the loopback-transport work, since it is their regression net

**Tests.** This item is the test. Flake controls:
- every wait is event-driven (status-fd lines, RoomClient messages, expect.poll on files at 50 ms with a 10 s timeout); the only fixed sleep is the deliberate window-expiry wait
- ports are always 0
- HOME, CODEX_HOME and git config are isolated per test, and the environment comes from an allowlist
- e2e files run sequentially
- afterEach cleans up processes and temporary directories

Acceptance: the full run takes under about 25 s locally, and scenario 1 passes 20 times in a row (`--repeat`) once resume-waits-for-pausing-host has landed.

## relay-close-reason-bytes: Stop a host from crashing the Node relay with a long kick reason: truncate close reasons by UTF-8 bytes in both relays

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/pipe.ts, packages/protocol/src/index.test.ts, packages/relay/src/server.ts, apps/relay-worker/src/index.ts, packages/relay/src/conformance.ts

**Rationale.** I found and reproduced a crash while checking the conformance cases. Both relays truncate host-supplied kick reasons with `.slice(0, 120)`, which counts UTF-16 code units, not bytes. A WebSocket close reason may be at most 123 UTF-8 bytes.

On the Node relay (server.ts:231-234, refuse at :97-99), ws's close() throws RangeError synchronously inside the host socket's message listener, and nothing catches it. A local probe against packages/relay/dist (create a room, join, host sends {t:'kick', reason:'é'.repeat(119)}) produced an uncaughtException: 'The message must not be greater than 123 bytes'. Any room creator can therefore take down a whole self-hosted relay process, and every room on it.

The Worker's non-fatal path (index.ts:388) calls socket.close without a try, so a similar exception may break its DO handler. The new conformance case will show how the Worker behaves.

RoomHost's own kick reasons are ASCII, so normal operation never hits this; it takes a hostile or buggy host.

**Design.** - packages/protocol/src/pipe.ts: add `closeReason(text: string, maxBytes = 123): string`. It truncates on a code-point boundary using TextEncoder, so it works in both Node and Workers, and it is exported through both `@multicode/protocol` and `@multicode/protocol/pipe`.
- packages/relay/src/server.ts: use it in refuse(), in both kick paths and in Room.close(). Also wrap receiveHostControl and the participant message handler in try/catch, logging 'relay.handler_error', so no host-controlled input can throw out of a ws listener.
- apps/relay-worker/src/index.ts: use it in refuse() and in dropParticipant's non-fatal close, inside the existing try/catch pattern.
- packages/relay/src/conformance.ts: add a case: for fatal true and false, a kick whose reason is 'é'.repeat(119) closes the target with 4003 and a reason that is at most 123 bytes and a prefix of the original. The relay keeps serving: a new create from another socket succeeds and the host socket stays open.

**Compatibility.** No wire change. Clients only ever see reasons up to 123 bytes, which is what the WebSocket spec already guarantees them. Client regex classification is unaffected: every reason RoomHost and the relays generate is ASCII and under 120 characters.

The Node relay fix ships with the CLI (`multicode relay serve`). The Worker fix needs a deploy, which is not done here; it goes through ci-release's reproducible deploy guard. Until then the deployed Worker behaves as it does today. Coordinate with relay-shared, which may move this helper into its shared module.

**Tests.** The new conformance case runs on both relays (server.test.ts and worker.test.ts under wrangler dev). Also a protocol unit test of closeReason: ASCII unchanged; a 4-byte emoji at the boundary is never split; output is always at most 123 bytes.

## relay-conformance-resume-cases: Close the gaps in the shared relay conformance suite for pause (4020), resume, stale-host replacement and post-resume kicks

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:relay-close-reason-bytes
- **Files:** packages/relay/src/conformance.ts

**Rationale.** The coverage gap is real. Today the suite pauses only with terminate() (conformance.ts:125, 158). The production pause is close(4020) (transports.ts:27, 112), and replacing a still-open host (server.ts:133, worker index.ts:298), joins while the host is away, repeated cycles, routine kicks after a resume and endPausedRoom are all untested. Both relays already run the shared suite: worker.test.ts runs it through wrangler dev, and the README says so.

Changes:
(1) Case 6 duplicates the first half of the existing 'closes a room whose host never comes back' test. Extend that test with the refused late resume instead of adding a new one.
(2) worker.test.ts starts one wrangler dev per distinct options object (JSON key), and a dedicated `{maxRoomsPerIp:1}` would add a fourth instance. Case 7 should reuse the existing `{maxRoomsPerIp:1, maxParticipantsPerRoom:1}` object and free its room slot before finishing, as the limits test already does with expect.poll.
(3) Drop the README edit. The README already states that conformance runs under wrangler dev, and 'must pass before relay:deploy' belongs in ci-release's deploy guard, not in prose.
(4) The multibyte kick-reason crash I found is a separate item with its own case.

**Design.** Add the following to packages/relay/src/conformance.ts; both relays run it automatically.
1. 'pauses on the host's restart close code': host.socket.close(4020, 'The host is restarting'). Alice gets {t:'host', status:'away', waitMs > 0}, no error control, and stays open. A resume gives resumed with conns [alice], and Alice gets 'back'.
2. 'hands participants who join while the host is away to the resumed host': after the pause, Bob joins, gets 'away' with waitMs <= the window, and his binary frame gets the 'reconnecting' error. After the resume, conns contains Alice and Bob, and frames flow both ways.
3. 'a resumed host retires inherited connections without ending them': kick Alice with fatal:false and reason 'The host reconnected; catching you up'. Pin no error control, close code 4003 with the exact reason, and the host receiving {t:'close', conn}. protocol-evolution updates the pin in both relays at once.
4. 'replaces a host connection that is still open': with no terminate, a second socket resumes with the token. The first socket closes with 4000 'Host connection replaced'. Participants get no fatal. The first socket's late close does not start the away window: Alice's frame reaches the new host.
5. 'survives repeated pauses with the same token': pause, resume, pause, resume, using 4020 both times.
6. Extend 'closes a room whose host never comes back' (window 50 ms): after Alice's fatal 'The host did not reconnect', a resume with the correct token gets a fatal error matching /closed or the resume credentials/.
7. 'ending a paused room frees it at once' with the SAME options object as the limits test: pause, then a fresh socket resumes and closes 1000. Alice gets the fatal 'The host ended the room', and a new create from the same IP succeeds (expect.poll); end that room before returning.

Notes:
- All close codes are within 3000-4999.
- Keep cases 1-5 on the default options so they share a Worker instance.

**Compatibility.** Test-only. If a case exposes a difference in the Worker, the fix is a relay change that goes through ci-release's deploy guard and must keep the clients' regex fallback (room-client index.ts:60-62). Pinning 4003, 4000 and 4020 documents today's behaviour; protocol-evolution and relay-shared change the pins in the same PR that changes both relays.

**Tests.** Run the new cases against the Node relay (server.test.ts) and the Worker (worker.test.ts). Run both locally before merging, and check that the CI log shows the Worker test count rising by 6 (5 new cases plus the relay-close-reason-bytes case; case 6 extends an existing test), with no new wrangler instance started.

## wire-golden-fixtures: Golden wire fixtures captured from real N-1 binaries (sealed frames plus plaintext): the new host must accept old hellos and messages, and new clients must render old frames

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:host-resume-e2e
- **Files:** compat-fixtures/wire/manifest.json, compat-fixtures/wire/0.4.18/, compat-fixtures/README.md, packages/e2e/src/compat/capture-wire.ts, packages/e2e/src/compat/recording-proxy.ts, packages/e2e/src/compat/scenario.ts, packages/e2e/src/compat/old-client.ts, packages/e2e/src/compat/wire-freshness.test.ts, packages/protocol/src/compat.test.ts, packages/cli/src/room/room-host.compat.test.ts, packages/cli/src/session-model.compat.test.ts, apps/vscode/src/chat-model.compat.test.ts, packages/room-client/src/compat.test.ts, package.json

**Rationale.** The structure is right: a recording proxy, old binaries, and checks at three layers. Decrypting with the room secret is feasible. Frames are AES-GCM under sessionKey(secret, code), and reviewer-channel frames use reviewerChannelKey(secret, challenge, sid, rejoinKey) (session.ts:262), all of which the capture knows. v0.4.18 has the status fd, MULTICODE_CODEX_EXECUTABLE and RoomClient, which I checked.

The canonical scenario cannot run as written against v0.4.18. That version has:
- no pause/resume (no 4020 path)
- no reviewer invites
- no decisionDigest (`git grep decisionDigest v0.4.18` finds nothing)
So the 0.4.18 baseline would yield no digests and no resume-era frames. The scenario must be gated on what each version supports. That gating is valuable in itself: the 0.4.18 capture is exactly the 'approve without a digest, reviewer granted by /grant' case that protocol-evolution's floor will flip to refused-outdated.

I also dropped L2's digest step, which re-emitted the fixture's approval event through publishAgentEvent. In the field, an old client hashes whatever event the NEW host sends, which may carry new fields such as a typed `request`. Re-emitting the OLD event tests a situation that never happens, and it would fail spuriously when the host's event fitting changes. Two things cover the real property:
- L1's algorithm stability: the new decisionDigest of the old event equals the old digest.
- cross-version-e2e (A): the old client approves events from the new host.

Finally, I added a size budget and a retention rule, so fixtures don't grow without bound with the per-release capture.

**Design.** Layout:
- compat-fixtures/wire/manifest.json: {floor:'0.4.18', captures:[{label, appVersion, gitSha, mode:'process'|'in-process', features:['reviewer-invite','digest','pause-resume',…], expect:'accepted'|'refused-outdated'}]}.
- compat-fixtures/wire/<label>/ contains:
  - room.json: code, secret, reviewerSecret? (all throwaway)
  - frames.jsonl: dir, conn, sealed base64, ch, n, plaintext
  - relay.jsonl: text controls and close {code, reason} per side, plus the client's observed outcome (reconnected, fatal or routine)
  - digests.json: only when the capture has the 'digest' feature
  - status.jsonl

Capture tool (packages/e2e/src/compat/capture-wire.ts, with recording-proxy.ts and scenario.ts):
- Uses an in-process RelayServer behind a recording ws proxy that forwards the path and query and records every frame and close in each direction.
- Spawns the host binary with fake Codex (host-resume-e2e harness) and reads the invite from the status fd.
- Imports RoomClient from `<client-root>/packages/room-client/dist/index.js` through a thin version adapter that feature-detects the API.
- Roles are driven through host stdin commands (`/grant <id> reviewer|prompter`), which exist since 0.4.18.
- The scenario runs a step only if every feature it needs is in the version's feature set:
  - always: Bob joins as viewer and is granted prompter; Grace joins and is granted reviewer, or joins with the reviewer invite when 'reviewer-invite' is present; a 'say' turn and an 'approve' turn; Grace approves (with a digest when 'digest' is present); Bob's approval is refused; interrupt; usage and limit; diff and checkpoint; late joiner Carol
  - only with 'pause-resume': a SIGTERM pause and resume
- Uses a tiny repo, so the workspace mirror payload stays small.
- In-process mode (current tree): RoomHost + ParticipantSession over an in-memory transport, publishing every AgentEvent variant, Claude-only ones included.
- Baselines:
  - 0.4.18: `git worktree add <scratch> v0.4.18 && npm ci && npx tsc -b packages/cli packages/room-client` (no webview or VSIX build)
  - HEAD host with the 0.4.18 client root
  - in-process HEAD

Tests:
- L1 (packages/protocol/src/compat.test.ts), per 'accepted' capture:
  - every h2c frame opens (reviewer-channel frames with reviewerChannelKey)
  - the challenge is version 3
  - every c2h hello passes acceptHello(recordedChallenge, sealed, reviewerCredential?) with the recorded reviewer status, and verifiedRejoinKey succeeds
  - c2h non-hello frames open and pass roomClientMessageSchema
  - when digests are present: decisionDigest(event) === the recorded digest
  - 'refused-outdated' captures must be refused once protocol-evolution adds the floor
- L2 (packages/cli/src/room/room-host.compat.test.ts): a new RoomHost over an in-memory transport. Rebuild each old hello from its plaintext (new challenge and sid, rejoin re-signed with a test identity) and assert the admitted capabilities. Replay the old client messages in order and assert prompt.submit is queued, the interrupt is accepted, and a digest-less approval from a granted reviewer follows today's fallback. No digest replay here.
- L3:
  - session-model.compat.test.ts and chat-model.compat.test.ts fold each capture's h2c plaintext per participant and check the scenario invariants that apply to its feature set
  - room-client/src/compat.test.ts: every recorded close and error is classified the way the client classified it at capture time
- Freshness (packages/e2e/src/compat/wire-freshness.test.ts):
  - the in-process HEAD capture's shape set {messageType[/eventType]:keyPath} (free-form subtrees excluded) must be a subset of the union of committed captures
  - the manifest must contain a capture whose appVersion equals apps/vscode/package.json's version (a release bump forces a capture in the same PR)
  - every capture is at most 512 KB
  - a capture whose shape set and hello plaintext add nothing new over the previous one may be recorded as `{sameAs}` instead of new files
- Retention: captures below the floor are deleted when the floor is raised, which is an explicit manifest edit.

**Compatibility.** Test and fixture-only; no wire or relay change. This is the gate that protocol-evolution, approvals (typed `request`), agent-policy (stderr and status), room-reducer, the Codex parity work and relay-shared must pass. Raising the floor flips old captures to refused-outdated and must be paired with the relay's outdated-client message. The captures contain only throwaway secrets from a loopback relay; the README says so.

**Tests.** As in the design: L1 sealed-bytes acceptance and digest-algorithm stability, L2 semantic acceptance by RoomHost, L3 rendering and close classification, and the freshness, size and version gates.

Self-checks:
- Flipping one byte in a sealed fixture fails L1.
- Making hello.history required in the schema fails L1 and L2 on the 0.4.18 capture.
- Removing a field from the in-process scenario still passes freshness (it is a superset check).
- Adding a new AgentEvent variant fails freshness until a capture is made.

## cross-version-e2e: CI cross-version job: the new host binary against the N-1 RoomClient, and the N-1 host binary against the new RoomClient, over a real relay

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** compat-harness:host-resume-e2e, compat-harness:wire-golden-fixtures
- **Files:** packages/e2e/src/compat/cross-version.test.ts, packages/e2e/src/harness/worker.ts, apps/relay-worker/test/worker.test.ts, .github/workflows/build-vscode-extension.yml, package.json

**Rationale.** Golden fixtures cannot show what OLD code does with NEW frames. Examples: old hosts reject unknown protocolCapabilities values, because session.ts:50 is a z.enum, and an old client must hash new approval events correctly. Only running the old build catches these. Git-cloned hosts lag the auto-updated VSIX, so both directions happen in the field.

Corrections:
(1) The scenario needs the same feature gating as wire-golden-fixtures. The current N-1 tag, v0.4.18, has no pause/resume, no reviewer invites and no digests, so '(B) the resume is done by the old host binary' cannot run against it. Reuse the scenario module and the manifest's feature sets.
(2) Build only what the job imports (`npx tsc -b packages/cli packages/room-client`) instead of `npm run build`, which also builds the webview. That cuts CI time and avoids failing on old webview toolchain issues.
(3) Releases are cut when the version changes (the 'exists' check in the release job), not on every push, so the 'latest tag' is a fair N-1 for VSIX users. Git-clone users on arbitrary commits are covered by the fixtures, not by this job.
(4) Run the old RoomClient through the same thin version adapter as the capture tool, so API drift in RoomClientOptions is handled in one place.
(5) The fake Codex accepts unknown methods (host-resume-e2e), so old CLIs that send different requests still start.

**Design.** packages/e2e/src/compat/cross-version.test.ts is skipped unless MULTICODE_COMPAT_OLD_ROOT points at a built checkout. It runs the canonical scenario from scenario.ts twice, with features set to the intersection of the old version's manifest features and HEAD's:
- (A) the HEAD host CLI with the old RoomClient (old-client.ts adapter importing OLD_ROOT/packages/room-client/dist/index.js)
- (B) the OLD_ROOT host CLI (OLD_ROOT/packages/cli/dist/index.js) with the HEAD RoomClient

Assertions:
- admitted with the correct roles; welcome; history replay for the late joiner; the prompt is queued and runs; interrupt
- approval: accepted by digest when both sides have 'digest'; otherwise the fallback path that applies (an old client without a digest is accepted until the floor is raised, after which it gets the outdated refusal per manifest `expect`)
- reviewer invite only when both sides support it
- pause/resume (SIGTERM, then --resume, participant keeps its ID) only when the host side has 'pause-resume'

The old ref is MULTICODE_COMPAT_OLD_REF, or else the newest v* tag that is an ancestor of HEAD and differs from apps/vscode/package.json's version. A local `npm run compat:cross -- <ref>` script sets up a worktree in a temporary directory, runs `npm ci && npx tsc -b packages/cli packages/room-client`, then runs the test.

Optional Worker variant: extract startWorker from worker.test.ts into packages/e2e/src/harness/worker.ts (worker.test.ts imports it) and rerun (A) and (B) against wrangler dev.

CI job 'compat-n-1', requested from ci-release, which owns the workflow file:
- triggers: pull_request and pushes to main touching packages/protocol, room-client, cli/src/room, relay or apps/relay-worker
- checkout with fetch-depth 0 (tags)
- set up the old worktree with the minimal build
- build HEAD
- `MULTICODE_COMPAT_OLD_ROOT=../old npx vitest run packages/e2e/src/compat/cross-version.test.ts`

**Compatibility.** CI-only. Its job is to catch protocol changes that break N-1 in either direction before they ship. When a break is intended (protocol-evolution raising the floor), the manifest's `expect` turns the assertion into the specific outdated-client refusal. Coordinate the workflow edit with ci-release so the job order fits the bundle smoke test and the deploy guard. Nothing is deployed and no GitHub settings change.

**Tests.** The job is the test. Validate it once on a local branch by deliberately breaking compatibility in each direction:
- make hello.history required, which (A) must fail with a readable message
- add an unknown protocolCapabilities value to HEAD's client hello, which (B) must show the old host refusing it, proving the test sees that direction

Then run it against v0.4.18, where it is expected to pass with features [] (no reviewer invite, digest or pause-resume).

