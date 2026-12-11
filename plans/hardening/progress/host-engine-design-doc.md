# host-engine-design-doc progress
- [x] read spec host-engine.md#unified-host-engine + DECISIONS.md
- [x] survey current host-local channels in code (host.ts IPC :519, ui-events.ts, session-status.ts, extension.ts spawn :673)
- [x] write plans/HOST-ENGINE.md (design, compat, tests, dropped items)
- [x] verify: code refs checked (collaboration.ts, room-host.ts:309, extension.ts:725-743, output.ts); docs only, no build/tests needed
Notes: plan summary says "four channels to two"; spec says honest end state is three surfaces. Doc explains both counts.
PLAN.md vscode-host-control summary mentions "spawn fallback"; spec mod (4) says no cli.run fallback. Doc reconciles (role fallback + upgrade message).
DONE. needs-followup: none

## Review
- Checked plans/HOST-ENGINE.md against plan.json instructions, host-engine.md#unified-host-engine (Design, Compatibility, Tests), and DECISIONS.md. Every required element is present: three surfaces (with reconciliation of the plan's "four to two"), host-authority rule, IPC frozen superset via host-commands-v1.json, additive status-fd kinds, opt-in loopback with relay fallback, TUI keeps its fd, legacy branches plus removal condition, five deliberate deviations, both dropped items with rationale and TUI revisit triggers, build order, test union including resume e2e.
- Verified code refs at HEAD 36070f0: host.ts:519 (ipc.listen), room-host.ts:309 (strips 'host'), extension.ts:676 (status fd env) and 725-743 (relay self-join), tui/session-process.ts:35 (UI-events fd), ui-events.ts and session-status.ts kinds. IPC command list in the doc matches host.ts's handler exactly; timeouts, unsupportedHostCommand text and "Invalid <type> command" format match packages/protocol/src/host-command.ts.
- Wave mapping (W01, W03, W05, W06, W09, W17, W18, W19, W22, W27) matches plan.json/PLAN.md.
- Deviations from PLAN.md (three surfaces; no cli.run spawn fallback) follow the spec, which is the validated source; nothing in DECISIONS.md conflicts.
- Documentation only: no source files, so the file-size/duplication rules and builds/tests do not apply. No changes made.
Verdict: good.
