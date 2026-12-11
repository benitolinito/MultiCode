# Gate wave 4 (W04 Compat fixtures and contract suite)

- `npm run build && npm run typecheck`: pass
- First full `npx vitest run`: 1 failure, packages/cli/src/agent.test.ts "sends the agent's stderr to the host's agent log": a timing race under load (the log wait stopped at "Sandbox partial" before the restarted Codex's stderr line was flushed). It passed in isolation.
  - Fix: `eventually` now takes a predicate and waits (up to 5 s) for both stderr lines and the Sandbox partial line.
- Follow-ups handled here:
  - packages/e2e/package.json declares `@multicode/cli` 0.1.0 (scenario.ts imports its dist), with the matching package-lock.json workspace entry (wire-golden-fixtures).
  - packages/agent-adapters/package.json `files` excludes `dist/testing/**`, so the runtime vitest import in testing/contract.js is not published (contract-suite).
- Final: build + typecheck pass; full suite 67 files passed, 3 skipped (opt-in live/binary); 768 tests passed, 3 expected fail (known adapter gaps), 27 skipped, 1 todo. `npm run lint`: exit 0.
- Follow-ups left for their owning tasks:
  - Export `codexRoomProfile`, `scanWorkspaceSensitivePaths`, `CodexSandboxStatus` from agent-adapters index; policy-statement should publish `sandboxStatus().enforcement` (codex-permission-profile).
  - Optionally move the workspace sensitive-path walk into packages/workspace control-files.ts.
  - L1 placeholder for refused-outdated captures; protocol-evolution replaces it once the floor exists (wire-golden-fixtures).
  - When later waves change wire shapes, re-run `npm run compat:capture -- --in-process` and commit compat-fixtures/wire/head (freshness test enforces).
  - Known gaps run as `it.fails`: approval not resolved on interrupt (approvals:adapter-self-cancel), Codex exit mid-turn leaves turn open (codex-parity-status / host-engine).
  - No e2e case for a newer saved state under plain --resume (room-state-schema; unit-covered path).
  - Local node_modules lacks the @multicode/e2e workspace link (`npm ls` reports it missing); pre-existing local state, not a repo issue.
- git status checked: no build output, .vsix, .env or secrets staged; compat-fixtures room.json files hold throwaway test secrets only.
- status: committed
