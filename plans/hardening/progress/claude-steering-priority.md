# claude-steering-priority progress
- [x] read spec + DECISIONS
- [x] spike (scratch file packages/agent-adapters/src/spike-steer.binary.test.ts, DELETE when done) on floor 2.1.239 + latest 2.1.345:
  1-3 ok (steer in next main request, one result, Bash 'done'); 4 fold signal = command_lifecycle 'started' for the steer uuid
  before the run's result (replay isReplay frame arrives at fold time, NOT on receipt; receipt ack = command_lifecycle 'queued',
  capability msg_lifecycle_v1); 5 steer during final text -> not folded, second run after first result; 6 interrupt() ->
  {still_queued:[steer uuid]}. Runtime SDK has untyped query.cancelAsyncMessage(uuid)->boolean: wins race on latest, loses on floor
  (steer already started) -> cancel-on-start fallback still needed.
- [x] claude.ts: steering option, init caps/version in normalizer, inject path, ack (lifecycle queued), hold/release, interrupt cancel/cancel-on-start; existing tests pass
- [x] cli agent.ts wiring (claudeSteering(), constructs ClaudeAgentAdapter directly since factory Pick lacks steering) + agent.test.ts (passing)
- [x] claude.test.ts inject suite (12 cases) passing
- [x] binary test: spike assertions 1-6 (raw SDK) + adapter inject on floor/latest; 15/15 pass with MULTICODE_BINARY_TESTS=1; spike scratch file deleted
- [x] build-locked ok; tsc --noEmit (adapters, cli) ok; oxlint owned files ok; focused vitest: claude/contract/versions/cli agent 99 pass; binary 15 pass
DONE.
## needs-followup (outside owned files)
- factory.ts: add "steering" to CreateAgentAdapterOptions.claude Pick; then cli/agent.ts can go back to createAgentAdapter for Claude.
- versions.ts: move claudeInjectSteeringSince into agentVersionContracts.claude (spec: alongside the version contract).
- testing/fake-claude.ts: let FakeQuery.interrupt() resolve a configurable receipt and offer optional cancelAsyncMessage; then drop ReceiptQuery's cast in claude.test.ts.

## Review (independent reviewer, wave 10)
Checked against codex-parity-status.md#claude-steering-priority and DECISIONS.md.
- Every Design item is implemented:
  - the `steering` option, off by default;
  - the env flag set in the CLI, with no UI;
  - init version and capabilities recorded;
  - `--replay-user-messages` passed only in inject mode;
  - the canInject gate;
  - priority 'next' with origin and uuid, approvals left pending;
  - the 3 s ack check, after which injection turns off and a notice is written;
  - the held completion with its 5 s safety timer;
  - interrupt that reads the receipt, then uses the cancel API when it exists, otherwise cancel-on-start.
- The re-interrupt workaround is named in a comment as dogfood-only.
- The deviations are justified by the spike: the ack is the lifecycle 'queued' frame, and the gate also requires `msg_lifecycle_v1`.
- With the flag off, the path matches the old one. The `finishRun()` refactor keeps the same order (emit, then reportContextUsage), and the room protocol and saved state are untouched.
- No new non-test source files. Not a consolidation task. The spike scratch file is gone.
Fixes applied by the reviewer (claude.ts, claude.test.ts):
1. requestToolPermission now denies while `droppingRun`. Before, the run of a cancelled steer (a re-interrupt that lost the race, or a steer starting after the safety timer released the turn) could raise an approval request, or run a tool, before the second interrupt landed. A test was added to the "re-interrupt without a cancel API" case.
2. A steer that starts when no turn is active is now dropped (interrupted, events suppressed), the same as cancel-on-start. Before, it was silently forgotten, and its run's events would have reached the room under turnId "". This path should be unreachable, but it is now safe.
Verified after the fixes:
- build-locked.sh passes, and so does tsc --noEmit for agent-adapters and cli.
- oxlint is clean.
- Focused vitest (claude, contract, versions, cli agent): 99 pass.
- MULTICODE_BINARY_TESTS=1 claude.binary.test.ts: 15/15 pass on the floor (2.1.239) and latest binaries.
The needs-followup items (factory.ts Pick, moving the floor into versions.ts, the FakeQuery receipt) are still open. They are outside the owned files.
