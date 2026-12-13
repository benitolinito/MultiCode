# cleanup-code (2026-12-12)

Code, config, CI and plans/ cleanup on branch `cleanup-code` (from idkbro/main 238a418).
Each item was re-checked against the current code before it was changed.

## Removed or changed, and why

- plans-plan-txt, plans-missing-features, plans-claude-support, plans-pricing: removed
  plans/PLAN.txt (superseded), MISSING-FEATURES.txt and CLAUDE_SUPPORT_PLAN.txt (shipped), and
  PRICING-MODEL.txt (nothing uses it). They stay in git history, and PRICING-MODEL.txt was already
  public there. versions.ts cited CLAUDE_SUPPORT_PLAN; its comment now gives the reason (the VSIX
  cannot ship the SDK's platform binary, so all hosts run the user's PATH `claude`) and points at
  adapter-tests.md, bundled-claude-binary. The mentions in adapter-tests.md, PLAN.md and plan.json
  are now historical.
- plans-followup-patches / dead-1-b2: removed the two progress/*.followup.patch files. The wave 23
  and 26 gates applied them and the content is on main.
- plans-workflow-script: removed only implement-waves.workflow.js (owner decision). It also
  hardcoded a local checkout path. RUNS.md now says where it is in history (631e0de). waves.json,
  plan.json, the progress logs, the specs and DECISIONS.md are kept.
- plans-host-engine-status: HOST-ENGINE.md section 9 marks host-command-schema and
  command-permission-table as landed (both progress logs are fully checked).
- gitignore-claude-worktrees / gi-1: ignore `.claude/worktrees/` and `.claude/settings.local.json`
  (not all of .claude/) and the impeccable hook state anywhere. `.DS_Store` was already ignored.
- vsix-readme-urls: the package script passes `--baseContentUrl`/`--baseImagesUrl` for
  apps/vscode. vsce 3.9.2 and 4.1.1 (checked in the 4.1.1 tarball, out/main.js and out/package.js)
  both read these flags the same way. In the packaged README, all 6 URLs returned 200 with curl,
  logo and SUPPORT/CHANGELOG links included. Guard: smoke-vsix step h (it runs on an unpacked VSIX,
  as the CI smoke jobs do) fails if a README link points at a shipped file under the repository
  root, or if a relative link was not rewritten. It fails on the released 0.5.0 VSIX and passes
  the new one.
- prepare-release-hint: release:prepare now prints `git add -A && git commit -m "release: vX"` and
  reminds you to add the wire capture first. The RELEASING.md wording belongs to the docs agent
  and was not touched here.
- workflow-ovsx-comment, rename-1-b2: the Open VSX comment no longer says the secret is missing.
  The CI artifact is named `multicode-${{ github.run_number }}` in all five upload and download steps.
- dep-1, dep-2, dep-3, cfg-2: removed the unused @noble/ciphers (protocol), chokidar (workspace)
  and ws (extension). room-client gains devDependency zod ^4.6.7 for compat.matrix.test.ts. The
  lockfile was updated by `npm install` with npm 11, which wrote it before, so only those entries
  changed.
- dead-1..dead-4: removed the unused participantJoined/agentConfigMessage fixtures, the e2e
  harness runCli, readLastAgentSession (tests read readLastAgentConversation directly), and
  chat-model's five unused type re-exports (ChatSnapshot is still re-exported).
- cfg-1: removed vitest's dead coverage block. coverage/ stays in .gitignore.
- rename-1: packages/cli/src/ui.test.ts became tui/app.test.ts (git mv, imports only).
- cli-1: `multicode host` drops `--viewer`/`--bootstrap-only`, which it never read. join keeps
  them, and index.test checks that host --help no longer lists them.

## Not done

- The optional "mark done" note in plans/hardening/workspace-perf.md for chokidar was skipped,
  because the plans are historical.

## Checks

- `sh plans/hardening/build-locked.sh`, `npm run typecheck`, `npm run lint`: pass.
- `npx vitest run --maxWorkers=3`: 126 files passed, 6 skipped; 2471 tests passed, 1 expected fail.
- `npm run package -w multicode` and smoke-vsix on the unpacked VSIX: pass, including step h.
