# Gate: windows-polish + claude-sandbox-network
- [x] 1 full run: build-locked, typecheck, lint, vitest (caffeinate -i)
- [x] 2 fix failures / small leftovers
- [x] 3 split working tree into two commits

## Log
- Full run on the combined tree (caffeinate -i: build-locked && typecheck && lint && vitest --reporter=dot): exit 0. 123 files passed, 6 skipped; 2348 tests passed, 1 expected fail, 60 skipped, 1 todo. No failures, so nothing to rerun alone.
- Leftover fixed (claude-sandbox-network): README's shell-sandbox bullet now says that with --claude-project-settings the repository's .claude/settings.json can add domains (sandbox.network.allowedDomains, WebFetch(domain:...) rules) that the statement does not list. policy-readme.test still passes (table untouched).
- Split: both tasks touched README.md, policy.ts, policy.test.ts, claude.ts, claude.test.ts, cli agent.ts, agent.test.ts and agent-adapters index.ts. The Windows commit stages only its hunks (git apply --cached --unidiff-zero of filtered zero-context patches; mixed import/export lines and the claude.ts hunk that held both claudeSandboxSettings and claudeCodeExecutable were edited to keep only the Windows part). The Claude sandbox commit then stages the rest of each file as in the working tree.
- Left open (not small): VS Code readClaudeAuthStatus plain spawn (needs bundling windows-spawn or asking the CLI); SDK-side tree kill; Windows round trips await windows-latest CI; approximate 8191 check; domain check accepts public-suffix wildcards and IP literals (host-only list, shown to the room); Linux/WSL2 network enforcement not checked live; whether the allowlist and --claude-sandbox should be saved with the room is the owner's call.

## Resumed run (second gate session)
- Found the Windows hunks already staged but no commits made; rerunning the full check before committing.
- Full run again on the combined tree (caffeinate -i: build-locked && typecheck && lint && vitest --reporter=dot): exit 0. 123 files passed, 6 skipped; 2348 tests passed, 1 expected fail, 60 skipped, 1 todo.
- Found a bug in the earlier split: the zero-context hunks had put claudeCodeExecutable inside executableOnPath's body (claude.ts) and the CodexSandboxCause/codexPartialWarnings block inside agentPolicySummary's returned object (policy.ts), so the Windows commit alone would not parse. Restaged both files with the blocks where the working tree has them (after claudeSandboxSettings; after secretApprovals).
- Checked the Windows-only index in a temporary worktree (HEAD + staged diff, node_modules linked to the worktree's own packages): tsc -b ok; vitest packages/agent-adapters packages/cli apps/vscode/src/chat-model.test.ts: 59 files passed, 5 skipped; 1141 passed, 1 expected fail, 48 skipped; oxlint --type-aware --deny-warnings on its .ts files: exit 0. Worktree removed.
- Committed "Windows: ..." (staged hunks + windows-polish.md), then "Claude sandbox: ..." (the rest + claude-sandbox-network.md + this log). plans/hardening/ci/ left unstaged. Not pushed.
