# execute-host-command progress
- [x] 1 read code (host.ts IPC + stdin, session-commands, index, protocol host-command.ts)
- [x] 2 create host-commands.ts (HostEngine, executeHostCommand, parseSlashCommand, renderForTerminal)
- [x] 3 wire host.ts IPC + stdin to it, delete old copies
- [x] 4 (already typed + setRole before this task; move usageLines/pullRequestLines import to host-commands) CLI subcommands (index.ts, session-commands.ts) use HostCommand literals / client.setRole
- [x] 5 RoomHost.noteHostInterrupt + test (room-host.ts, room-host.test.ts)
- [ ] 6 host-commands.test.ts (a)(b)(c)
- [x] 7 build-locked + focused vitest + line count check (rule c)

next: build-locked, write host-commands.test.ts
- [x] 6 host-commands.test.ts written (parse table, executor fake engine, IPC fixture, render)
- rule (c): moved host-control CLI subcommands from session-commands/host.ts into index.ts (control() helper), shared hostOptions/joinCommand option helpers, endUnresumed helper in host.ts; HostEngine.room = Pick<RoomHost,...>. net ~ -5 lines
DONE: build ok for owned files (unrelated errors in session-model.compat.test.ts from another task), 8 focused test files 177 pass, oxlint clean. Non-test lines: +226/-231.

## Review (independent reviewer)
- Checked against host-engine.md#execute-host-command and DECISIONS.md. Everything is implemented:
  - The HostEngine interface and the exhaustive `executeHostCommand`, with a `never` check.
  - `role`: exact id first, then exact name. An ambiguous name and a missing participant both error, and `host` is rejected by the schema.
  - `limit` returns the usage report after the change.
  - The pure `parseSlashCommand`, with regexes identical to the old stdin code. Unknown words, `/compact` and `/grant x host` still go through as prompts.
  - `renderForTerminal`. "Opening a pull request…" still prints before the PR is opened.
  - IPC is `parseHostCommand` then the executor. `unsupportedHostCommand` is unchanged, so `setRole`'s legacy fallback still works against old hosts.
  - CLI subcommands send typed literals, and grant/revoke use `client.setRole`.
  - `RoomHost.noteHostInterrupt` announces only while a prompt is active. The host's participant id is "host".
- Old copies are gone: the IPC if-chain, the stdin dispatcher, setCapability/rotateReviewerInvite/endTheRoom, and the session-commands live helpers. `usageLines`/`pullRequestLines` moved to host-commands.ts, and the repo-wide grep shows no stale callers.
- Behaviour parity checked:
  - The stdin `/pr` draft default.
  - The `/undo` "no turn" error is still reported.
  - `/limit` output.
  - The participants list.
  - Reviewer-invite lines.
  - CLI help option order (`room host --help` and `join --help` checked against the built CLI).
- Fix: `renderForTerminal` built the reviewer-invite line, calling `out.command(undefined)`, for every result type. It now builds it only for `reviewer-invite`.
- Rule (c): non-test lines in the owned files are +225 / −231 (host-commands.ts is 106 new lines). Net −6.
- Verification:
  - build-locked: the only errors are in another task's session-model.compat.test.ts.
  - vitest on host-commands, room-host, index, host, session-commands, ui and session-core: 10 files, 153 tests, all pass.
  - oxlint is clean.
- Note for the gate: split the `noteHostInterrupt` change into its own commit (room-host.ts, room-host.test.ts, and the engine's `interrupt` line in host.ts), as the spec asks.
