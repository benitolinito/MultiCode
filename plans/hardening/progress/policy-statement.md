# policy-statement progress

- [x] 1 survey existing summary code (policy.ts agentPolicySummary exists; protocol/policy.ts has AgentPolicySummary)
- [x] 2 protocol: AgentConfig.policy via module augmentation in index.ts (agent-config.ts unowned) + describeAgentPolicy(); tests in index.test.ts
- [x] 3 policy.ts: refine summary (modes incl. codex sandboxed/ask/auto-edit/plan, note), snapshot test (inline) + agentPolicyMarkdown() for README
- [x] 4 claude.ts / codex.ts configuration() fill policy; mode change republishes; tests
- [x] 5 host.ts printPolicyStatement() at room start (non-TUI); test in host.test.ts
- [x] 6a session-model: policyItems() transcript lines + policyNotice() selector; tests
- [x] 6b chat-model setAgentConfig (warning timeline once, policy cloned); webview: header notice (main.ts), People panel statement (people.ts), policyLines in format.ts (+test), warningColor in dom.ts
- [x] 7 README block (markers policy-statement:start/end) from agentPolicyMarkdown() + policy-readme.test.ts; Auto-edit bullet fixed
- [x] 8 build-locked OK, webview tsc OK, oxlint OK on changed files; focused vitest (protocol, agent-adapters, cli session-model/host/tui, vscode incl. DOM harness) all pass

STATUS: complete

## needs-followup
- move `policy?: AgentPolicySummary` into packages/protocol/src/agent-config.ts AgentConfig and drop the `declare module` augmentation in protocol/src/index.ts
- TUI composer.tsx (unowned) should render `policyNotice(state)` persistently in its status line

## Review

Checked against agent-policy.md#policy-statement and DECISIONS.md. Every planned piece is in place: the optional `AgentConfig.policy` (additive; older hosts send none, older clients ignore it), both adapters' `configuration()`, the follow-the-mode republish for Claude, `printPolicyStatement` at room start, the session-model transcript lines and `policyNotice`, the ChatModel copy and one-time warning, the webview header notice and People-panel section, and the generated README block with its sync test. No new non-test source files. The webview's `policyLines` mirrors `describeAgentPolicy` because the layer-0 module cannot import protocol at runtime (same precedent as `agentStatusLabel`), and a test pins the two together.

Fixed in review (policy.ts, policy.test.ts, README.md):
- Truthfulness, Codex full: `neverAllowed` said "Commands reading MultiCode's room secrets or the host's credentials" and "Approvals that would open ...". An approved escalation runs outside the kernel profile, and the approval screen is lexical, so both overclaimed (the same problem the spec fixes for Claude). They now read "Sandboxed commands reading ..." and "Approval requests that name ... (declined without asking)". The "outside the sandbox" ask now says approved ones get that access.
- The protected-edits list omitted `.codex`, `.agents` and `.multicode` for Claude and `.multicode` for Codex, although both hooks ask for them. One string is now built from `codexProtectedPaths` (the same set as `protectedWorkspaceRules`), and a test checks that every rule's names are listed.
- Snapshot updated and README block regenerated from the build. Focused tests pass (policy, policy-readme, codex, claude, session-model, host, chat-model, webview format, protocol index); oxlint is clean.

Left as is / follow-up:
- The partial warning always says "update Codex to restore the read sandbox", as the spec fixes it. When the cause is a failed self-test (such as a workspace under /tmp) or a thread mismatch, updating Codex may not help. A cause-specific room-safe warning would need agentPolicySummary to take the cause.
- The implementer's follow-ups stand: move `policy` into agent-config.ts and drop the `declare module`; render `policyNotice` in the TUI composer.

## Gate (wave 16)
- Resolved: `policy` now declared in agent-config.ts (augmentation removed); TUI StatusLine renders `policyNotice(state)`.
- Still open: cause-specific partial-enforcement warning.
