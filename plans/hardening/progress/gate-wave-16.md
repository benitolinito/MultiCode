# gate wave 16 (Policy statement)

- [x] build + typecheck (green)
- [x] full vitest: 99 files passed, 5 skipped; 1689 tests passed, 1 expected fail, 49 skipped, 1 todo
- [x] followups handled:
  - `policy?: AgentPolicySummary` moved into protocol/src/agent-config.ts AgentConfig (type-only import keeps it runtime import-free); `declare module` augmentation removed from protocol/src/index.ts
  - TUI StatusLine (packages/cli/src/tui/composer.tsx) now renders `policyNotice(state)` as a lasting yellow line
- [ ] left open: partial-enforcement warning always advises "update Codex" even when the cause is a failed self-test or thread mismatch (needs cause-specific wording in agentPolicySummary)
- [x] net source lines: +205/-33
- [x] git status checked: no build output, .vsix, or secrets
- [x] commit
