# Gate wave 8 (W08 Shipped-artifact smoke test and version contract)

- First `npm run build && npm run typecheck`: pass.
- First full suite: pass (89 files passed, 4 skipped; 1343 tests passed, 1 expected fail, 33 skipped, 1 todo).
- Follow-ups handled here:
  - packages/protocol/src/session.ts: ParticipantSession.receive no longer throws on a sealed frame whose `m` is null or not an object (both the challenge path and the direct-channel `session.accepted` check). A non-object `m` on a channel is passed on for RoomClient's message check to drop. Regression test added in session.test.ts.
  - Wave 7 follow-up "bundled CLI --version equals apps/vscode/package.json" is now covered by scripts/smoke-vsix.mjs step c.
- Final: build + typecheck + lint pass; full suite 89 files passed, 4 skipped; 1344 tests passed, 1 expected fail, 33 skipped, 1 todo. `node scripts/smoke-vsix.mjs apps/vscode` passes (all 7 steps).
- Net non-test source lines: +1165/-70.
- Follow-ups left open:
  - Owner: run `node packages/agent-adapters/scripts/codex-types.mjs --probe <v>` on older Codex releases and lower agentVersionContracts.codex.minimum (now 0.157.0) if they pass (npx download blocked here).
  - CI only: smoke on Node 22.5.0 and Windows, and actionlint on the new workflow steps.
  - listFiles in smoke-vsix.mjs skips node_modules (harmless while packaging uses --no-dependencies).
  - README links to RELEASING.md, created by the protocol-bump-ordering-doc task.
- git status checked: no build output, .vsix, .env or secrets staged.
- status: committed
