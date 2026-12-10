# Hardening implementation plan

Waves run in order. Tasks within a wave run in parallel and own disjoint files. Owner decisions in DECISIONS.md override anything here.

## Wave 1: W01 Safety nets and low-risk groundwork

Land CI lint/release plumbing, the VSIX allowlist, the webview DOM harness, the adapter test seams (with origin stamp and stderr-to-host-log), the TUI split, deterministic mirror commits and two small VS Code fixes, before any risky refactor.

### ci-workflow-lint-and-release-notes

- Items: ci-release:workflow-lint, ci-release:release-notes-from-changelog, ci-release:release-idempotency, ci-release:cross-os-tests
- Owned files: .github/workflows/build-vscode-extension.yml, .github/workflows/website.yml, vitest.config.ts, .gitignore, scripts/changelog.mjs, scripts/changelog.test.mjs

Spec: ci-release.md#workflow-lint, ci-release.md#release-notes-from-changelog, ci-release.md#release-idempotency, ci-release.md#cross-os-tests (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Do the four items in this order inside the one task: (1) workflow-lint: an actionlint (+shellcheck) job/step covering every file in .github/workflows, fix any findings in build-vscode-extension.yml and website.yml. (2) release-notes-from-changelog: scripts/changelog.mjs extracts the apps/vscode/CHANGELOG.md section for the packaged version; generate apps/vscode/release-notes.md AFTER the 'Package extension' step (never before, or it could be packed); upload it with the artifact; the release job uses it as the GitHub release notes; fail the build if the section is missing. Shared plumbing you own: add "scripts/**/*.test.mjs" to the root vitest.config.ts include and "scripts/**" to both path filters. Tests as .test.mjs. (3) release-idempotency: never cancel an in-progress run on main (cancel-in-progress only for pull_request), publish to each store with --skip-duplicate, create the GitHub Release last as the 'fully shipped' marker so a re-run resumes safely. (4) cross-os-tests: add 'Unit tests (macos-latest)' (gating the release job) and a separate non-gating Windows job (continue-on-error) per the spec; exclude apps/relay-worker on those legs. Root .gitignore: add apps/vscode/release-notes.md AND a generic 'out/' line (the vsix-allowlist task running in parallel moves tsc output to apps/vscode/out and relies on you for this line). Do NOT touch apps/vscode/* files and do not add the 'vsce ls' step (the bundle-smoke-test task adds it later). No GitHub settings changes (branch protection is the owner's call).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vsix-allowlist

- Items: ci-release:vsix-allowlist-and-output-dir
- Owned files: apps/vscode/tsconfig.json, apps/vscode/package.json, apps/vscode/scripts/bundle.mjs, apps/vscode/.vscodeignore

Spec: ci-release.md#vsix-allowlist-and-output-dir (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Implement everything in the spec EXCEPT: (a) the build-workflow step 'npx vsce ls --no-dependencies' (added later by the bundle-smoke-test task, which owns the workflow then), and (b) the root .gitignore 'out/' line (added by the parallel CI task in this wave). Delete apps/vscode/.vscodeignore (vsce only honours 'files' when it is absent). Spawn tsc as process.execPath + <repoRoot>/node_modules/typescript/bin/tsc (never the .cmd shim). Keep runtime paths dist/extension.js, dist/multicode-cli.mjs and dist/webview/chat.js unchanged. A parallel task adds apps/vscode/src/chat-webview.dom.test.ts and src/test-fixtures/**: confirm they are not shipped (not in 'files'). Verify with 'npx vsce ls --no-dependencies' in apps/vscode (exact list in the spec) and compare bundle sizes with today's.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### webview-dom-harness

- Items: ui-structure:webview-dom-harness
- Owned files: apps/vscode/src/chat-webview.dom.test.ts, apps/vscode/src/test-fixtures/**, package.json, package-lock.json

Spec: ui-structure.md#webview-dom-harness (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Do NOT edit apps/vscode/.vscodeignore: the vsix-allowlist task in this same wave deletes it and replaces it with a 'files' allowlist that already excludes test files and fixtures. Root package.json gets only the happy-dom devDependency; commit the matching package-lock.json change (CI runs git diff --exit-code on the lockfile). The harness must pass against today's unmodified webview/chat.ts. Export WEBVIEW_ENTRY so the later webview split changes only that line.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### cli-tui-split

- Items: ui-structure:cli-tui-split
- Owned files: packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, packages/cli/src/index.ts, packages/cli/src/index.test.ts

Spec: ui-structure.md#cli-tui-split (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Mechanical move with no behaviour change. Keep packages/cli/src/ui.tsx as a thin compatibility entry that re-exports what index.ts and ui.test.ts import, or update index.ts imports; ui.test.ts must keep passing with at most import-path changes. Later tasks edit packages/cli/src/tui/* for TUI work, so give the modules the names in the spec (text, launcher, transcript, live, decisions, composer, session-process, app).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### adapter-seams-origin-stderr

- Items: adapter-tests:transport-seams, adapter-tests:stamp-human-origin, codex-parity-status:claude-origin-stamp, codex-parity-status:codex-stderr-host-log, agent-policy:codex-stderr
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/index.ts, packages/agent-adapters/src/testing/fake-codex.ts, packages/agent-adapters/src/testing/fake-claude.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/doctor.ts, packages/agent-adapters/src/redact.ts, packages/agent-adapters/src/redact.test.ts, packages/cli/src/agent-log.ts, packages/cli/src/agent-log.test.ts

Spec: adapter-tests.md#transport-seams, adapter-tests.md#stamp-human-origin, codex-parity-status.md#claude-origin-stamp, codex-parity-status.md#codex-stderr-host-log, agent-policy.md#codex-stderr (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
This task merges five items that all edit codex.ts, claude.ts and factory.ts: transport-seams, stamp-human-origin (= claude-origin-stamp, same change), codex-stderr-host-log and agent-policy:codex-stderr. Use ONE Codex adapter options object (CodexAppServerAdapterOptions) that carries the injectable process seam (an adapter object, not a structural ChildProcess type) and the host-local log sink. Claude: hand-declared ClaudeQuery seam with SDK-typed options; stamp origin {kind:'human'} on every SDKUserMessage the adapter sends (prompts and steers) with a comment documenting the trust statement. Stderr: never broadcast agent stderr or non-JSON stdout to the room as agent.error; route it to a redacted host-local log (packages/cli/src/agent-log.ts, redaction helpers in agent-adapters/src/redact.ts) with an in-memory ring-buffer tail; when start() fails before thread/start, include the last 10 buffered lines in the thrown (host-local) error; strip the stderr tail from Claude's room-bound exit errors. Wire the sink in host.ts and show the log path in 'multicode doctor'. Do not touch packages/protocol. Existing codex.test.ts/claude.test.ts reach into private fields with 'as unknown as': convert them to the new seams (testing/fake-codex.ts, testing/fake-claude.ts) so no test touches private members.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### checkpoint-no-bundle-deterministic-mirror

- Items: workspace-perf:host-checkpoint-no-bundle, workspace-perf:deterministic-mirror-commits
- Owned files: packages/workspace/src/checkpoints.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/workspace/src/types.ts

Spec: workspace-perf.md#host-checkpoint-no-bundle, workspace-perf.md#deterministic-mirror-commits (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two workspace-perf items on checkpoints.ts. (1) host-checkpoint-no-bundle: stop building the unused host-chain bundle in createWorkspaceCheckpoint and make mirror/size failures non-fatal for hosting and prompts. (2) deterministic-mirror-commits: deterministic mirror base and mirror commits (fixed author/committer dates and identity), split commit creation from bundling, and add an egress-filter hook (an optional filterTree callback, no-op by default). The agent-policy egress task plugs a real filter into this hook later, so keep its signature as specified. Participants must still apply mirrors produced by today's hosts and vice versa: test applyPortableWorkspaceCheckpoint with both.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vscode-host-prompt-and-yjs-cleanup

- Items: host-engine:fix-host-prompt-fallback, host-engine:remove-yjs-vestiges
- Owned files: apps/vscode/src/extension.ts, apps/vscode/src/host-prompt.ts, apps/vscode/src/host-prompt.test.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts

Spec: host-engine.md#fix-host-prompt-fallback, host-engine.md#remove-yjs-vestiges (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two small host-engine items in extension.ts/collaboration.ts: fix-host-prompt-fallback (the VS Code host's prompt fallback must never write raw text to the host's stdin; route through a tested host-prompt.ts helper) and remove-yjs-vestiges (delete dead Yjs-era code such as setWorkspaceRoot/_captureLocalText in CollaborationBridge and rename the workspace-owner flag clearly). No behaviour change beyond the prompt fix.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 2: W02 Async-safety lint

Add the type-aware no-floating-promises lint and triage findings while nothing else is editing code, so every later wave is linted.

### async-safety-lint

- Items: ci-release:async-safety-lint
- Owned files: package.json, package-lock.json, .github/workflows/build-vscode-extension.yml, .oxlintrc.json, packages/**/*.ts, apps/**/*.ts, packages/**/*.tsx

Spec: ci-release.md#async-safety-lint (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
This task runs ALONE in its wave because fixing findings may touch any .ts file. Add oxlint with the type-aware tsgolint no-floating-promises (and closely related async-safety rules only, no formatter/style rules): .oxlintrc.json, a root 'lint' script, devDependencies + package-lock.json, and a CI step in build-vscode-extension.yml after build. Triage each finding case by case: await it, return it, or mark it 'void' with a short reason when fire-and-forget is intended; never add blanket .catch(() => {}) handlers. No behaviour changes beyond making intended async handling explicit; list any real bugs found in your report. Verify that a deliberately un-voided promise from another workspace package fails the lint (proves dist types resolve), then remove the probe.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 3: W03 Resume e2e, adapter replay foundations, policy core

Add the process-level resume e2e (with the resume race fix), vendored Codex types, replay core, the provider-neutral AgentPolicy, relay close-reason/conformance fixes, the fake-model harness, and the snapshot type move.

### resume-wait-and-e2e

- Items: compat-harness:resume-waits-for-pausing-host, compat-harness:host-resume-e2e
- Owned files: packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/e2e/package.json, packages/e2e/tsconfig.json, packages/e2e/vitest.config.ts, packages/e2e/src/harness/**, packages/e2e/src/host-resume.test.ts, vitest.config.ts, tsconfig.json, package-lock.json

Spec: compat-harness.md#resume-waits-for-pausing-host, compat-harness.md#host-resume-e2e (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two compat-harness items that must land together: resume-waits-for-pausing-host (the resume path loads the paused room only after the old host process has finished its pause save; fix in host.ts with host.test.ts coverage) and host-resume-e2e (new private workspace packages/e2e with the fake codex app-server, harness and scenarios 1-8). Leave scenario 9 (room-state-schema) and scenario 10 (approvals) as it.todo. Root changes you own: tsconfig.json reference to packages/e2e after cli; vitest.config.ts so e2e files run sequentially (fileParallelism false, 60 s timeout) and are skipped on win32; package-lock.json for the new workspace. fake-codex.mjs needs a shebang and git mode 100755 (git update-index --chmod=+x is NOT allowed here since you must not modify the index; set the file mode with chmod and mention it in your report). Support MULTICODE_E2E_CLI to point the harness at apps/vscode/dist/multicode-cli.mjs. Acceptance: scenario 1 passes 20 times in a row with --repeat.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### chat-snapshot-types

- Items: ui-structure:chat-snapshot-types
- Owned files: apps/vscode/src/chat-snapshot.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview-protocol.ts

Spec: ui-structure.md#chat-snapshot-types (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Ignore the spec's .vscodeignore edit (the file is gone; the 'files' allowlist governs packaging now). Type-only move; the webview bundle must be byte-identical (compare dist/webview/chat.js before and after) and the DOM harness must pass unchanged.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vendored-codex-types

- Items: adapter-tests:vendored-codex-types
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/package.json, packages/agent-adapters/scripts/codex-types.mjs, packages/agent-adapters/src/generated/**, packages/agent-adapters/src/generated-types.test.ts, .gitattributes

Spec: adapter-tests.md#vendored-codex-types (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Vendor generated Codex app-server types as type-only .ts under packages/agent-adapters/src/generated/codex with a VERSION file and a regeneration script; mark generated files in .gitattributes; check outbound shapes and method names at compile time in codex.ts and require an explicit route for every server request method. Do not change runtime behaviour. If generating needs the codex binary and it is unavailable, use the schemas already produced in the spec's evidence and document regeneration in the script header.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### replay-core

- Items: adapter-tests:replay-core
- Owned files: packages/agent-adapters/src/testing/timeline.ts, packages/agent-adapters/src/testing/codex-player.ts, packages/agent-adapters/src/testing/claude-player.ts, packages/agent-adapters/src/testing/scenarios.ts, packages/agent-adapters/src/testing/invariants.ts, packages/agent-adapters/src/testing/testing.test.ts

Spec: adapter-tests.md#replay-core (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Create only the new files listed (timeline format, per-provider replay players, scenario driver, event-stream invariants and their tests). Build on the seams from wave 1 (testing/fake-codex.ts and testing/fake-claude.ts are read-only for you). Do not edit codex.ts or claude.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### policy-core

- Items: agent-policy:policy-core
- Owned files: packages/protocol/src/policy.ts, packages/protocol/src/policy.test.ts, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/protocol/package.json, packages/workspace/src/control-files.ts, packages/workspace/src/control-files.test.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/policy.test.ts, packages/agent-adapters/src/index.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/factory.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, apps/vscode/src/cli.ts, packages/protocol/src/file-policy.test.ts

Spec: agent-policy.md#policy-core (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
One provider-neutral AgentPolicy: path classification by file identity plus normalized names, verdicts, egress rules and host-control paths, with protocol/src/policy.ts as the pure core (exported from index.ts and as a subpath if the spec says so), workspace control-files, and agent-adapters/src/policy.ts as the adapter-facing layer. Read-deny ~/.multicode (room-state.json holds reviewerSecret) and credential paths. The claude.ts change here is limited to what the spec lists for policy-core (shared classification and containment); the stricter PreToolUse enforcement is a separate later task (claude-enforcement). isSensitiveWorkspacePath must keep its exported name and behaviour for existing callers.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### relay-close-reason-and-conformance

- Items: compat-harness:relay-close-reason-bytes, compat-harness:relay-conformance-resume-cases, workspace-perf:relay-slow-reader-conformance
- Owned files: packages/protocol/src/pipe.ts, packages/protocol/src/pipe.test.ts, packages/relay/src/server.ts, packages/relay/src/server.test.ts, apps/relay-worker/src/index.ts, apps/relay-worker/test/worker.test.ts, packages/relay/src/conformance.ts

Spec: compat-harness.md#relay-close-reason-bytes, compat-harness.md#relay-conformance-resume-cases, workspace-perf.md#relay-slow-reader-conformance (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Three relay items: relay-close-reason-bytes (truncate close reasons by UTF-8 bytes, at most 123 bytes, in BOTH relays so a long kick reason cannot crash the Node relay), relay-conformance-resume-cases (pause 4020, resume, stale-host replacement, post-resume kicks in the shared conformance suite), and relay-slow-reader-conformance (pin one slow-reader contract in the suite; documentation and tests only, no relay behaviour change). Put new protocol tests in packages/protocol/src/pipe.test.ts instead of index.test.ts (not yours). The conformance suite must pass against the Node relay (server.test.ts) and the Worker under wrangler dev (apps/relay-worker/test/worker.test.ts). Do not deploy the Worker.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### fake-model-binary-harness

- Items: codex-parity-status:fake-model-binary-harness
- Owned files: packages/agent-adapters/src/test-support/**, packages/agent-adapters/src/codex.binary.test.ts, packages/agent-adapters/src/claude.binary.test.ts

Spec: codex-parity-status.md#fake-model-binary-harness (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Opt-in harness that drives the real claude and codex binaries against local fake model APIs with no credentials. Tests must skip cleanly (not fail) when the binaries are absent or an opt-in env var is not set, so CI stays green. Only the files listed; codex.binary.test.ts and claude.binary.test.ts start with basic smoke cases that later tasks extend.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 4: W04 Compat fixtures and contract suite

Validate saved room state with a schema, capture N-1 wire golden fixtures, land the adapter contract suite, the Codex read-deny profile, handoff validation, mirror receiver extraction and the derived webview flags.

### room-state-schema

- Items: compat-harness:room-state-schema
- Owned files: packages/cli/src/room/room-state-schema.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/workspace-actions.ts, packages/cli/src/workspace-actions.test.ts, packages/cli/package.json, package-lock.json, packages/e2e/src/host-resume.test.ts

Spec: compat-harness.md#room-state-schema (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Zod schema with tolerant parsing for saved room state, classified load results (none | expired | ok with warnings/migratedFrom | newer | unreadable) and a migration chain. Saved state keeps version 1 and every existing v1 file must load. 'newer' state must not be deleted or overwritten by an older CLI path; 'unreadable' is reported clearly. Update host.ts, room-host.ts and workspace-actions.ts callers. Add scenario 9 to packages/e2e/src/host-resume.test.ts (replace its it.todo). Add zod to packages/cli/package.json if needed and update package-lock.json.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### wire-golden-fixtures

- Items: compat-harness:wire-golden-fixtures
- Owned files: compat-fixtures/wire/**, packages/e2e/package.json, packages/e2e/tsconfig.json, packages/e2e/vitest.config.ts, packages/e2e/src/harness/**, package.json, compat-fixtures/README.md, packages/e2e/src/compat/capture-wire.ts, packages/e2e/src/compat/recording-proxy.ts, packages/e2e/src/compat/scenario.ts, packages/e2e/src/compat/old-client.ts, packages/e2e/src/compat/wire-freshness.test.ts, packages/protocol/src/compat.test.ts, packages/cli/src/room/room-host.compat.test.ts, packages/cli/src/session-model.compat.test.ts, apps/vscode/src/chat-model.compat.test.ts, packages/room-client/src/compat.test.ts

Spec: compat-harness.md#wire-golden-fixtures (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Capture golden wire fixtures (sealed frames plus plaintext) from the real N-1 release (0.4.18; build it from its git tag/commit in a temporary worktree outside the repo or another isolated way that does not touch this working tree). Commit compat-fixtures/wire/manifest.json and compat-fixtures/wire/0.4.18/. Tests: the new host accepts old hellos and messages; new clients (session-model, ChatModel, RoomClient) render old frames; a freshness test checks the manifest. Write the compat-fixtures/README.md section for wire fixtures (the room-state fixtures task adds its own section in a later wave). You own packages/e2e harness files for capture helpers; do not edit packages/e2e/src/host-resume.test.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### webview-derived-flags

- Items: ui-structure:webview-derived-flags
- Owned files: apps/vscode/src/chat-snapshot.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**, apps/vscode/src/webview-bundle.test.ts, apps/vscode/src/chat-webview.dom.test.ts, apps/vscode/src/test-fixtures/**, packages/protocol/src/usage.ts, packages/protocol/src/alerts.ts, packages/protocol/src/alerts.test.ts

Spec: ui-structure.md#webview-derived-flags (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Compute canCompact and the token text in ChatModel's snapshot (use protocol canCompactAgent and formatTokens) instead of in the webview. This intentionally changes context-chip text ('2k' -> '1.5k'); update only the one named context-text test in chat-webview.dom.test.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### contract-suite

- Items: adapter-tests:contract-suite
- Owned files: packages/agent-adapters/src/testing/contract.ts, packages/agent-adapters/src/testing/synthetic/**, packages/agent-adapters/src/contract.test.ts

Spec: adapter-tests.md#contract-suite (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
New files only: a shared describeAdapterContract suite run against both adapters on schema-typed synthetic timelines that always round-trip through JSONL. If an adapter fails a contract case because of a real bug, mark that case it.fails/it.todo with a comment naming the bug instead of editing the adapter (adapters are owned by other tasks).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### codex-permission-profile

- Items: agent-policy:codex-permission-profile
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/policy.test.ts, packages/agent-adapters/src/factory.ts, packages/workspace/src/control-files.ts, packages/workspace/src/control-files.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/doctor.ts, packages/agent-adapters/src/codex-sandbox.live.test.ts

Spec: agent-policy.md#codex-permission-profile (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Kernel-enforce read-deny of host secrets and credentials and read-only protected paths through a MultiCode Codex permission profile using absolute paths; self-test it at start and degrade visibly (host-local warning plus the partial status) when unsupported. The live sandbox test is opt-in and must skip when codex is absent.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vscode-handoff-validation

- Items: compat-harness:vscode-handoff-validation
- Owned files: apps/vscode/src/workspace-handoff.ts, apps/vscode/src/workspace-handoff.test.ts, apps/vscode/src/extension.ts, compat-fixtures/vscode-handoff/**

Spec: compat-harness.md#vscode-handoff-validation (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
apps/vscode/src/workspace-handoff.ts and its test already exist (WorkspaceHandoff interface, workspaceHandoffId, workspaceHandoffSecretKey; globalState key 'multicode.workspace-handoffs.v1'). Extend them with the validator, replace the cast in extension.ts (around line 209) with validation, keep the storage key and format unchanged, and add the fixture compat-fixtures/vscode-handoff/v1/0.4.18.json.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### mirror-receiver-extraction

- Items: workspace-perf:mirror-receiver-extraction
- Owned files: packages/workspace/src/mirror-receiver.ts, packages/workspace/src/mirror-receiver.test.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, packages/cli/src/room/mirror-sync.test.ts

Spec: workspace-perf.md#mirror-receiver-extraction (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Behaviour-preserving move of the participant-side checkpoint receive state machine out of VS Code collaboration.ts into packages/workspace/src/mirror-receiver.ts (MirrorReceiver) with unit tests, plus packages/cli/src/room/mirror-sync.test.ts integration coverage. No wire change.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 5: W05 Fixtures, strict webview types, first behaviour fixes

Commit v1 saved-room fixtures, turn on webview strictNullChecks/noImplicitAny, emit self-cancel resolutions, add the close-code registry, git hardening plus egress filtering, machine-scoped executables and the recorder.

### room-state-fixtures

- Items: compat-harness:room-state-fixtures
- Owned files: compat-fixtures/room-state/**, compat-fixtures/README.md, packages/e2e/src/saved-room-resume.test.ts, package.json, packages/cli/src/room/compat-fixtures.ts, packages/cli/src/room/room-state.compat.test.ts, packages/e2e/src/compat/capture-room-state.ts

Spec: compat-harness.md#room-state-fixtures (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Commit templated v1 saved-room fixtures (state, pointer, session marker, lease) under compat-fixtures/room-state/v1/, a loader (packages/cli/src/room/compat-fixtures.ts), room-state.compat.test.ts that every build must pass, the capture script, the e2e saved-room-resume test, a schema-driven freshness gate, and a root package.json script. Add the room-state section to compat-fixtures/README.md (the wire section already exists).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### webview-strict-types

- Items: ui-structure:webview-strict-null-checks, ui-structure:webview-no-implicit-any
- Owned files: apps/vscode/src/webview/**

Spec: ui-structure.md#webview-strict-null-checks, ui-structure.md#webview-no-implicit-any (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two ui-structure items, done in order as two separate, reviewable steps: (1) strictNullChecks in apps/vscode/src/webview (about 51 errors), (2) noImplicitAny. Each step must be types-only: the esbuild webview bundle (dist/webview/chat.js) must be byte-identical before and after (prove it with a hash), and the DOM harness must pass unchanged.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### adapter-self-cancel

- Items: approvals:adapter-self-cancel
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/output.ts, packages/cli/src/room/room-host.self-cancel.test.ts, packages/cli/src/room/transcript.self-cancel.test.ts

Spec: approvals.md#adapter-self-cancel (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Adapters emit approval.resolved / input.cancelled, explicitly marked withdrawn (additive optional fields), for every request they abandon themselves (steer, interrupt, turn completion, exit, abort); Codex handles serverRequest/resolved. Put the RoomHost and transcript integration tests in NEW files packages/cli/src/room/room-host.self-cancel.test.ts and transcript.self-cancel.test.ts (room-host.test.ts and transcript.test.ts are owned by other tasks). Add contract-suite cases if they fit, but do not edit testing/contract.ts; use the adapter test files.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### close-code-registry

- Items: protocol-evolution:close-code-registry
- Owned files: packages/protocol/src/pipe.ts, packages/protocol/src/pipe.test.ts

Spec: protocol-evolution.md#close-code-registry (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
pipe.ts only: one close-code table plus two pure decision functions (for controls and for closes) exported via @multicode/protocol/pipe, keeping today's regexes verbatim as the legacy path for undeployed relays.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vscode-machine-scoped-executables

- Items: agent-policy:vscode-machine-scoped-executables
- Owned files: apps/vscode/package.json, apps/vscode/src/extension.ts, apps/vscode/src/cli.ts

Spec: agent-policy.md#vscode-machine-scoped-executables (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Make multicode.executable and the Codex/Claude executable settings machine-scoped so a mirrored .vscode/settings.json cannot choose an executable. Do not edit apps/vscode/CHANGELOG.md (a final task consolidates notes); include the proposed note in your report.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### git-hardening-and-egress-policy

- Items: agent-policy:git-hardening, agent-policy:egress-policy
- Owned files: packages/workspace/src/git.ts, packages/workspace/src/checkpoints.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/cli/src/room-workspace.ts, packages/cli/src/room-workspace.test.ts, packages/cli/src/room-common.ts, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, packages/cli/src/pull-request.ts, packages/cli/src/pull-request.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/doctor.ts, packages/protocol/src/policy.ts, packages/protocol/src/policy.test.ts, packages/cli/src/workspace-actions.ts, packages/cli/src/workspace-actions.test.ts, packages/workspace/src/config-guard.ts, packages/workspace/src/config-guard.test.ts

Spec: agent-policy.md#git-hardening, agent-policy.md#egress-policy (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two agent-policy items, git-hardening first: harden every MultiCode git call (-c core.fsmonitor= -c core.hooksPath=/dev/null, --no-textconv, and the other flags in the spec) through one helper in packages/workspace/src/git.ts, and gate host-side git work on the local-config tripwire (config-guard.ts). Then egress-policy: apply the policy-core egress rule where data leaves the host: plug the filter into the filterTree hook that checkpoints.ts already exposes (added in wave 1), list-then-diff previews, symlink-safe mentions, and keep PRs free of sensitive files; consent set computed in host.ts at start/resume. Mirrors must still apply on old participants; test applyPortableWorkspaceCheckpoint against a filtered tree.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### recorder-and-fixture-hygiene

- Items: adapter-tests:recorder, adapter-tests:first-recordings
- Owned files: packages/agent-adapters/package.json, packages/agent-adapters/src/testing/recorders.ts, packages/agent-adapters/src/testing/scrub.ts, packages/agent-adapters/src/testing/record.ts, packages/agent-adapters/src/testing/testing.test.ts, packages/agent-adapters/src/replay.test.ts, packages/agent-adapters/src/fixtures.test.ts, packages/agent-adapters/fixtures/**

Spec: adapter-tests.md#recorder, adapter-tests.md#first-recordings (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Implements adapter-tests:recorder and the code part of adapter-tests:first-recordings. Owner decision (DECISIONS.md): build the recorder tees, the reversible-placeholder scrubber, the fixtures:record CLI, and the replay and fixture-hygiene test runners, but DO NOT record or commit real model output. Instead commit small hand-built fixtures derived from the SDK and app-server schemas under packages/agent-adapters/fixtures/ (codex/<version>/, claude/<version>/), clearly labelled synthetic in a README there, and make the hygiene test pass on them. The owner will run the recorder later.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 6: W06 Webview split and close handling

Split the webview into modules, adopt close codes in RoomClient and host, enforce Claude policy, define the HostCommand schema and record the host engine design.

### webview-split

- Items: ui-structure:webview-split
- Owned files: apps/vscode/src/webview/**, apps/vscode/src/webview-bundle.test.ts, apps/vscode/src/chat-webview.dom.test.ts, apps/vscode/src/test-fixtures/**, apps/vscode/src/webview-protocol.ts, apps/vscode/package.json, package.json, apps/vscode/scripts/bundle.mjs

Spec: ui-structure.md#webview-split (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Split webview/chat.ts into the layered modules in the spec with no listeners or timers registered at import (main.ts owns startup). Change only the WEBVIEW_ENTRY line in chat-webview.dom.test.ts. Update the webview entry in apps/vscode/scripts/bundle.mjs (and any apps/vscode/package.json script that names it). The listener-count and id-coverage tests in the DOM harness must pass unchanged. Keep the command menu in its own module (webview/command-menu.ts) because a later task wires it to a shared permission table.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### client-close-handling

- Items: protocol-evolution:client-close-handling
- Owned files: packages/room-client/src/index.ts, packages/room-client/src/index.test.ts, packages/room-client/src/test-host.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts

Spec: protocol-evolution.md#client-close-handling (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
RoomClient decides each control and each close with the pure functions from @multicode/protocol/pipe (close-code registry), decides a close only after earlier frames are processed, and gives the UIs a structured 'outdated' fatal. Keep the legacy regex path for relays that have not been redeployed.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### host-close-handling

- Items: protocol-evolution:host-close-handling
- Owned files: packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts

Spec: protocol-evolution.md#host-close-handling (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Host side: kicks carry a KickKind, transports map it to codes from the registry, and the resume loop and host.ts share one isRoomGoneClose helper. Legacy close reasons from undeployed relays must still be recognised.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### claude-enforcement

- Items: agent-policy:claude-enforcement
- Owned files: packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/claude.live.test.ts

Spec: agent-policy.md#claude-enforcement (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Enforce AgentPolicy in Claude's PreToolUse hook: ask for protected writes, sensitive reads and risky commands in every mode, and stop blind Read/Glob/Grep auto-allow (boundary + policy check). Add contract-suite style cases in claude.test.ts; the live test is opt-in and skips without credentials.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### host-command-schema

- Items: host-engine:host-command-schema
- Owned files: packages/protocol/src/host-command.ts, packages/protocol/src/host-command.test.ts, packages/protocol/src/fixtures/host-commands-v1.json, packages/protocol/src/usage.ts, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/cli/src/pull-request.ts, packages/cli/src/pull-request.test.ts

Spec: host-engine.md#host-command-schema (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Define the host command set once as a typed zod union in @multicode/protocol (host-command.ts) that matches today's IPC payloads exactly; commit packages/protocol/src/fixtures/host-commands-v1.json captured from today's senders and test that every fixture parses. Adjust usage.ts and pull-request.ts only as the spec says.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### host-engine-design-doc

- Items: host-engine:unified-host-engine
- Owned files: plans/HOST-ENGINE.md

Spec: host-engine.md#unified-host-engine (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Write plans/HOST-ENGINE.md. Record the unified host engine: HostCommand schema + one executeHostCommand + HostedRoom + loopback transport, which collapses the four host-local channels (in-process print, TUI fd 3, status fd 3, daemon.sock) to two (loopback RoomClient for the room view, typed IPC for host-only commands). Write down the compatibility rules (IPC stays local and token-gated; no 'host' capability room messages; the Ink TUI host keeps its UI-events fd) and record why host-engine:host-commands-over-room and host-engine:tui-host-loopback were dropped. Documentation only.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 7: W07 Version and workspace performance

One product version, base strictness for the webview, untrusted-workspace support, and the persistent snapshot index with watcher reconcile.

### webview-base-strictness

- Items: ui-structure:webview-base-strictness
- Owned files: apps/vscode/src/webview/**, apps/vscode/src/webview-protocol.ts

Spec: ui-structure.md#webview-base-strictness (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
After the split, make apps/vscode/src/webview/tsconfig.json extend tsconfig.base.json (adds noUncheckedIndexedAccess and exactOptionalPropertyTypes) and fix the resulting errors in webview modules and webview-protocol.ts. Keep the DOM harness green; behaviour must not change.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### single-product-version

- Items: ci-release:single-product-version
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/protocol/package.json, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/cli/src/doctor.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, package.json, package-lock.json, packages/agent-adapters/package.json, packages/cli/package.json, packages/protocol/src/version.ts, scripts/release-metadata.test.mjs, scripts/prepare-release.mjs, scripts/prepare-release.test.mjs, packages/relay/package.json, packages/room-client/package.json, packages/session-core/package.json, packages/workspace/package.json

Spec: ci-release.md#single-product-version (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
One product version: committed productVersion constant (packages/protocol/src/version.ts) checked against apps/vscode/package.json by a test, a release:prepare script, and internal packages marked private (drop publishConfig/prepack). The bundled CLI must print the extension version (today it prints 0.2.0) and Codex clientInfo must report the real version. Keep package names unchanged.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vscode-untrusted-workspaces

- Items: agent-policy:vscode-untrusted-workspaces
- Owned files: apps/vscode/package.json, apps/vscode/src/extension.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, apps/vscode/src/workspace-trust.ts, apps/vscode/src/workspace-trust.test.ts, README.md

Spec: agent-policy.md#vscode-untrusted-workspaces (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Declare limited untrusted-workspace support, require trust to host, and warn when a trusted mirror's control files (.vscode/, .devcontainer/, .envrc, etc. from policy-core) change. README section accordingly.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### snapshot-index-and-watcher

- Items: workspace-perf:persistent-snapshot-index, workspace-perf:watcher-reconcile
- Owned files: packages/workspace/src/snapshotter.ts, packages/workspace/src/snapshotter.test.ts, packages/workspace/src/checkpoints.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/cli/src/workspace-actions.ts, packages/cli/src/workspace-actions.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room-workspace.ts, packages/cli/src/room-workspace.test.ts

Spec: workspace-perf.md#persistent-snapshot-index, workspace-perf.md#watcher-reconcile (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two workspace-perf items: persistent-snapshot-index (one persistent per-room private index with stat cache shared by checkpoints and turn history, re-read when HEAD moves) then watcher-reconcile (one shared fs.watch with an error handler, 30 s reconcile, capped debounce, coalesced agent nudges, no ignoring of possibly-tracked build dirs). Keep the egress filter and git hardening already present in checkpoints.ts and git.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 8: W08 Shipped-artifact smoke test and version contract

Smoke-test the real VSIX bundles in CI, surface agent version skew, validate server messages in clients, and guard relay deploys.

### bundle-smoke-test

- Items: ci-release:bundle-smoke-test
- Owned files: apps/vscode/package.json, .github/workflows/build-vscode-extension.yml, scripts/smoke-vsix.mjs, scripts/smoke/**

Spec: ci-release.md#bundle-smoke-test (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Smoke-test the shipped artifact: extract the VSIX, run dist/multicode-cli.mjs --version (must equal the product version), --help and doctor --help, and require dist/extension.js with a stubbed vscode module; Linux and macOS gating, Windows non-gating; minimum and current Node; the release job depends on it. Also add, from vsix-allowlist, the 'npx vsce ls --no-dependencies' step after Package, and, as requested by compat-harness, a leg that runs the e2e package against the bundle (MULTICODE_E2E_CLI=apps/vscode/dist/multicode-cli.mjs npx vitest run packages/e2e) on Linux.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### version-contract

- Items: adapter-tests:version-contract
- Owned files: packages/agent-adapters/src/index.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/doctor.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/protocol/src/session-status.ts, packages/protocol/src/session-status.test.ts, apps/vscode/src/extension.ts, packages/agent-adapters/src/versions.ts, packages/agent-adapters/src/versions.test.ts

Spec: adapter-tests.md#version-contract (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Per-provider version contract (SDK tripwire, evidence-based minimum, testedThrough) with actionable skew warnings in doctor and at host start (started in parallel with preflight, never delaying adapter.start), a new additive session-status kind 'agent-version', and VS Code showing the warning. Warnings only; nothing new blocks hosting.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### server-message-validation

- Items: protocol-evolution:server-message-validation
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/room-client/src/index.ts, packages/room-client/src/index.test.ts, packages/room-client/src/test-host.ts, packages/protocol/src/server-messages.ts, packages/protocol/src/server-messages.test.ts, apps/vscode/src/chat-model.validation.test.ts, packages/cli/src/session-model.validation.test.ts

Spec: protocol-evolution.md#server-message-validation (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Validate host-to-participant messages in RoomClient with loose, non-transforming per-type guards that require only fields every pipe-v3 host sends; drop invalid messages and history entries without touching originals. Put client-level tests in NEW files apps/vscode/src/chat-model.validation.test.ts and packages/cli/src/session-model.validation.test.ts (chat-model.test.ts and session-model.test.ts belong to other tasks). Must accept every frame in compat-fixtures/wire.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### relay-deploy-guard

- Items: ci-release:relay-deploy-guard
- Owned files: package.json, apps/relay-worker/src/index.ts, README.md, scripts/deploy-relay.mjs, scripts/deploy-relay.test.mjs, apps/relay-worker/package.json, apps/relay-worker/README.md

Spec: ci-release.md#relay-deploy-guard (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
scripts/deploy-relay.mjs with clean-tree, on-main and conformance checks, a protocol-acceptance and rollback check against the live /health, and the commit recorded in Cloudflare (--message) and /health; root 'relay:deploy' calls it. Tests mock every external call. NEVER run the deploy or wrangler against Cloudflare; no .env files.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 9: W09 Reducer scaffold, IPC client, relay codes, cross-version CI

Create the pure room-reducer subpath, show Codex tool items, move the IPC client to session-core, adopt close codes in both relays, add the drift job, cross-version e2e and release/dev docs.

### reducer-subpath-scaffold

- Items: room-reducer:reducer-subpath-scaffold
- Owned files: packages/protocol/package.json, packages/protocol/src/room-reducer/**, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/protocol/src/agent-config.ts, apps/vscode/src/protocol-browser-bundle.test.ts

Spec: room-reducer.md#reducer-subpath-scaffold (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Create the pure @multicode/protocol/room-reducer subpath (types, createRoomView, pass-through reducer, selectors, copy) with no behaviour change, extract agent-config.ts as the spec says, and prove it is browser-safe by bundling it in apps/vscode/src/protocol-browser-bundle.test.ts (no node: imports, no zod/noble pulled in unexpectedly).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### codex-tool-items

- Items: codex-parity-status:codex-tool-items
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/tools.ts, packages/agent-adapters/src/index.ts, apps/vscode/src/webview/**

Spec: codex-parity-status.md#codex-tool-items (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Show Codex fileChange, mcpToolCall, webSearch, dynamicToolCall, imageView and plan items as room steps via the shared tools.ts normalizer, and give file-change approvals their paths. Webview: render the new step kinds in the split modules (apps/vscode/src/webview/*). Use vendored codex types.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### session-core-ipc-client

- Items: host-engine:session-core-ipc-client
- Owned files: packages/session-core/**, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/workspace/src/git.ts, packages/cli/src/live-session.ts, packages/cli/src/live-session.test.ts, packages/workspace/src/direct-host.ts, packages/workspace/src/legacy-cleanup.ts, packages/workspace/src/legacy-fixtures.ts, packages/workspace/package.json, packages/workspace/tsconfig.json

Spec: host-engine.md#session-core-ipc-client (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Move session endpoint paths, live-session discovery and a typed IPC client (using the HostCommand schema) into @multicode/session-core; CLI and workspace call sites switch to it. IPC remains local-only and token-gated; payloads unchanged.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### relay-close-codes

- Items: protocol-evolution:relay-close-codes
- Owned files: packages/relay/src/server.ts, packages/relay/src/server.test.ts, packages/relay/src/conformance.ts, apps/relay-worker/src/index.ts

Spec: protocol-evolution.md#relay-close-codes (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Both relays adopt the close-code table: distinct codes, 'code' on every error control that precedes a close, host-chosen kick codes from an allowlist, rate-limit/too-large/slow become plain reconnect closes, and reason strings stay frozen for old clients. Extend the conformance suite. The relay deploy guard exists; do not deploy.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### agent-drift-job

- Items: adapter-tests:drift-job
- Owned files: .github/workflows/agent-drift.yml

Spec: adapter-tests.md#drift-job (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
New .github/workflows/agent-drift.yml: weekly schedule plus workflow_dispatch, no secrets; Codex schema diff against the vendored types, typecheck and tests against the latest Agent SDK, a latest-version report, and one rolling issue (permissions: issues: write in the workflow only). Must pass actionlint. Live credentialed recording is deferred (owner decision).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### cross-version-e2e

- Items: compat-harness:cross-version-e2e
- Owned files: apps/relay-worker/test/worker.test.ts, .github/workflows/build-vscode-extension.yml, package.json, packages/e2e/src/compat/cross-version.test.ts, packages/e2e/src/harness/worker.ts

Spec: compat-harness.md#cross-version-e2e (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
CI cross-version job: new host binary vs the N-1 RoomClient, and N-1 host binary vs the new RoomClient, over a real relay (Node relay, plus the Worker harness where cheap). Build N-1 from its tag in an isolated directory. Add the job to build-vscode-extension.yml (non-gating at first is acceptable if the spec allows; otherwise gating).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### release-and-dev-docs

- Items: ci-release:protocol-bump-ordering-doc, ci-release:stale-docs-and-launch-json
- Owned files: README.md, RELEASING.md, .vscode/launch.json, .vscode/tasks.json

Spec: ci-release.md#protocol-bump-ordering-doc, ci-release.md#stale-docs-and-launch-json (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two ci-release doc items: protocol-bump-ordering-doc (RELEASING.md: releases; relay/client rollout as expand, migrate, contract; relay first; auto-publish on merge to main; the protocol rules: additive optional fields, frozen /v3/ paths, no pipeProtocolVersion bump) and stale-docs-and-launch-json (fix stale README build/dev pointers and VSIX version, add a Development guide, add .vscode/launch.json and tasks.json for F5 extension and CLI debugging with a preLaunchTask that runs 'npm run bundle:dev -w multicode-vscode'). Docs and editor config only.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 10: W10 Approval view and shared relay pieces

One approvalView and decision lifecycle across clients and host, Claude steering behind a flag, shared room code and limits, and the VS Code activation e2e.

### approval-view-and-decision-lifecycle

- Items: approvals:approval-view, room-reducer:approval-view-and-decision-lifecycle, protocol-evolution:remove-leftover-fields
- Owned files: packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/protocol/src/decisions.ts, packages/protocol/src/decisions.test.ts, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/protocol/src/alerts.ts, packages/protocol/src/alerts.test.ts, packages/cli/src/room/transcript.ts, packages/cli/src/room/transcript.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/output.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**, packages/protocol/src/room-reducer/**

Spec: approvals.md#approval-view, room-reducer.md#approval-view-and-decision-lifecycle, protocol-evolution.md#remove-leftover-fields (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Merges approvals:approval-view, room-reducer:approval-view-and-decision-lifecycle and protocol-evolution:remove-leftover-fields. Create one pure approvalView()/approvalOutcome() (protocol/src/approval-view.ts; reads a typed 'request' field when present, falls back to 'details'; fixes the array-command join drift) and one decisionTransition() open/close rule (protocol/src/decisions.ts; closeAll on turn.completed and agent.exited), exported from @multicode/protocol and re-exported from the room-reducer subpath. Adopt them in alerts.ts, transcript.ts, room-host.ts trackDecision (the decisionDigests map), session-model.ts, output.ts, chat-model.ts and the webview (ExitPlanMode check in the split webview modules). Then remove the superseded leftovers (CollaborationEvent transactionId/partIndex/partCount, 'pending-conflict' checks) as the spec says. No wire change for approvalView; all three wire-fixture tests must still pass.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### claude-steering-priority

- Items: codex-parity-status:claude-steering-priority
- Owned files: packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/claude.binary.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts

Spec: codex-parity-status.md#claude-steering-priority (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Claude in-loop steering with SDKUserMessage priority 'next' behind capability gating, keeping interrupt-and-resend as the fallback; OFF by default until the binary harness validates it. Gate on the version contract.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### relay-shared-room-code-limits

- Items: relay-shared:shared-room-code, relay-shared:shared-limits-module, relay-shared:direct-transport-byte-limit
- Owned files: packages/protocol/src/pipe.ts, packages/protocol/src/pipe.test.ts, packages/relay/src/server.ts, packages/relay/src/server.test.ts, apps/relay-worker/src/index.ts, packages/cli/src/room-common.ts, packages/protocol/src/limits.ts, packages/protocol/src/limits.test.ts, packages/protocol/package.json, packages/relay/src/index.ts, packages/relay/src/rate-limit.ts, packages/relay/src/rate-limit.test.ts, packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts

Spec: relay-shared.md#shared-room-code, relay-shared.md#shared-limits-module, relay-shared.md#direct-transport-byte-limit (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Three relay-shared items: shared-room-code (roomCodeAlphabet, roomCodeFromBytes, generateRoomCode in pipe.ts; Worker and Node relay import it), shared-limits-module (TokenBucket and the relay budgets/defaults in packages/protocol/src/limits.ts exported ONLY as the new subpath @multicode/protocol/limits via packages/protocol/package.json; do not edit packages/protocol/src/index.ts), and direct-transport-byte-limit (DirectTransport gets the same per-participant byte budget and sealed-payload size cap). Deviation from the spec: do NOT edit packages/cli/src/host.ts (owned elsewhere); keep 'export const localInviteCode = generateRoomCode' in room-common.ts as a deprecated alias with a comment; a later host task removes it. No wire change; identical code distribution.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vscode-activation-e2e

- Items: ci-release:vscode-activation-e2e
- Owned files: apps/vscode/package.json, package-lock.json, .gitignore, .github/workflows/build-vscode-extension.yml, apps/vscode/e2e/**

Spec: ci-release.md#vscode-activation-e2e (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Install the packaged VSIX into real VS Code (1.96.0 and stable) in CI with @vscode/test-electron, assert activation and that every contributed command is registered. apps/vscode/e2e is not shipped (not in 'files') and not run by vitest.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 11: W11 Coordinated wire release

Open-ended feature negotiation plus the security floor in one bump, the client settle backstop, and relay trust-proxy/IPv6 limits.

### feature-negotiation-and-security-floor

- Items: protocol-evolution:feature-negotiation, protocol-evolution:coordinated-bump, protocol-evolution:security-floor
- Owned files: packages/protocol/src/features.ts, packages/protocol/src/session.ts, packages/protocol/src/session.test.ts, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/room-client/src/index.ts, packages/room-client/src/index.test.ts, packages/room-client/src/test-host.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts

Spec: protocol-evolution.md#feature-negotiation, protocol-evolution.md#coordinated-bump, protocol-evolution.md#security-floor (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Merges protocol-evolution:feature-negotiation, coordinated-bump and security-floor into one coordinated wire release (as the review required). feature-negotiation: strippable hello.client {version, features} (old hosts strip unknown keys), per-field tolerant parsing on new hosts, welcome.host {version, features}, RoomParticipant.version, minimal feature registry in packages/protocol/src/features.ts whose header documents the version policy (coordinated-bump: what bumps, what never bumps, and the rollout order given auto-publish on merge). security-floor: refuse hellos without rejoin+history with a coded 'outdated' refusal, require digests on every remote answer, and warn the host when granting review to a client that cannot send them. Never change hello.capabilities' existing values, pipeProtocolVersion, SessionChallenge.version or crypto labels. Use productVersion for version fields. Do not edit apps/vscode/CHANGELOG.md; put the release note in your report.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### client-settle-backstop

- Items: approvals:client-settle-backstop
- Owned files: apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**, apps/vscode/src/chat-view-styles.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**

Spec: approvals.md#client-settle-backstop (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Clients settle still-open approvals and questions on turn.completed and agent.exited as a visible 'expired' state in both ChatModel/webview and session-model/TUI (packages/cli/src/tui/*). Use decisionTransition from @multicode/protocol. The later room-reducer pending-decisions task ports this into the reducer, so keep it small and tested.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### relay-trust-proxy-ipv6

- Items: relay-shared:trust-proxy-opt-in, relay-shared:ipv6-network-key
- Owned files: packages/relay/src/client-ip.ts, packages/relay/src/client-ip.test.ts, packages/relay/src/server.ts, packages/relay/src/server.test.ts, packages/relay/src/index.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, README.md, packages/protocol/src/limits.ts, packages/protocol/src/limits.test.ts, apps/relay-worker/src/index.ts

Spec: relay-shared.md#trust-proxy-opt-in, relay-shared.md#ipv6-network-key (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Two relay-shared items: trust-proxy-opt-in (MULTICODE_TRUST_PROXY = none | cloudflare | N hops with rightmost-XFF in client-ip.ts; legacy behaviour stays the default) and ipv6-network-key (per-IP room limits keyed per IPv6 /64 via a shared networkKey helper in @multicode/protocol/limits on both relays). README documents the option. Do not deploy.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 12: W12 agent.status event

Add and render the additive agent.status event.

### agent-status-event

- Items: codex-parity-status:agent-status-event
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/room/transcript.ts, packages/cli/src/room/transcript.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, packages/cli/src/output.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**, apps/vscode/src/chat-view-styles.ts

Spec: codex-parity-status.md#agent-status-event (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Add the additive agent.status event for retries, rate limits, reroutes and warnings (and classified Codex warnings now that stderr goes to the host log), show Claude compaction as a step, persist the current status for joiners, and render it in the CLI (output.ts, tui/*) and VS Code (ChatModel and webview modules). Old clients ignore unknown event types; verify against compat-fixtures/wire.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 13: W13 Provider-neutral adapter modes

Put provider and setPermissionMode on AgentAdapter and make saved mode state provider-neutral.

### adapter-provider-and-modes

- Items: codex-parity-status:adapter-provider-and-modes-interface
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/index.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/cli/src/room/room-state-schema.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, compat-fixtures/room-state/**

Spec: codex-parity-status.md#adapter-provider-and-modes-interface (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Add 'provider' and optional setPermissionMode to AgentAdapter, remove the instanceof checks in agent.ts, and make the mode flag and saved state provider-neutral. Saved state: add the optional provider-neutral permissionMode while still reading the legacy agent.mode/claudeMode; update room-state-schema.ts and add a fixture under compat-fixtures/room-state/ for the new field; every existing v1 fixture must still resume. Old CLIs ignore the new field.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 14: W14 Byte-fit and truncated approvals; Codex questions

Fit every event into one frame, mark truncated approvals and require acknowledgement; route Codex requestUserInput to the room.

### byte-fit-and-truncated-approvals

- Items: approvals:byte-fit-events, approvals:truncated-approval-integrity
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/transcript.ts, packages/cli/src/room/transcript.test.ts, packages/cli/src/room-workspace.ts, packages/cli/src/room-workspace.test.ts, packages/protocol/src/alerts.ts, packages/protocol/src/alerts.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**, apps/vscode/src/chat-view-styles.ts, apps/vscode/src/webview-protocol.ts, apps/vscode/src/chat-view.ts, apps/vscode/src/chat-view.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, packages/protocol/src/fit.ts, packages/protocol/src/fit.test.ts

Spec: approvals.md#byte-fit-events, approvals.md#truncated-approval-integrity (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Merges approvals:byte-fit-events and approvals:truncated-approval-integrity. Byte-budget fitter (protocol/src/fit.ts) so every agent event, live and replayed, fits one sealed frame; host fails closed on a remote accept of a truncated approval; loud drops for the rest. Then truncated approvals are clearly marked in every UI and a remote accept needs an explicit 'allow without seeing all' acknowledgement (additive optional field; old clients cannot send it, so old clients get a clear refusal for truncated approvals only), also closing the TUI's own display cut. Webview edits go in the split modules.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### codex-request-user-input

- Items: codex-parity-status:codex-request-user-input
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts

Spec: codex-parity-status.md#codex-request-user-input (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Route Codex item/tool/requestUserInput to the room as input.requested and decline secret (isSecret) questions. Deviation from the spec: do NOT edit packages/cli/src/host.ts; make denyUnsupportedStructuredInput in agent.ts take an optional agentName that defaults from the adapter's configuration().displayName (or the provider) so today's host.ts call site keeps compiling and gets the right name.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 15: W15 Typed approval requests and attribution

Typed approval request payloads and actorName attribution.

### typed-approval-request-and-attribution

- Items: approvals:decision-attribution, approvals:typed-approval-request
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/protocol/src/decisions.ts, packages/protocol/src/decisions.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/output.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/chat-view.ts, apps/vscode/src/chat-view.test.ts, apps/vscode/src/webview/**, apps/vscode/src/chat-view-styles.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**

Spec: approvals.md#decision-attribution, approvals.md#typed-approval-request (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Merges approvals:typed-approval-request and approvals:decision-attribution. typed request: optional typed 'request' on approval.requested filled by both adapters, including file contents and diffs reviewers never see today; approvalView prefers it. attribution: approval.resolved and input answers carry actorName, stamped race-free by the adapter call that succeeds (host.ts passes it). Additive optional fields only; old clients keep using details. Must respect the byte-fit budget and truncation marking.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 16: W16 Policy statement

Publish and document what each provider runs without approval.

### policy-statement

- Items: agent-policy:policy-statement
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/policy.test.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**, README.md, packages/agent-adapters/src/policy-readme.test.ts

Spec: agent-policy.md#policy-statement (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Per-provider statement of what runs without approval, published in AgentConfig (additive optional field), printed by host.ts at room start, shown in the room (session-model, ChatModel, webview modules) and documented truthfully in README, with a README-sync test.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 17: W17 Reducer family 1 and executeHostCommand

Drive identity, replay, membership and usage from the reducer; one host command executor.

### reducer-identity-replay-membership-usage

- Items: room-reducer:identity-replay-membership-usage
- Owned files: packages/protocol/src/room-reducer/**, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, packages/cli/src/output.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

Spec: room-reducer.md#identity-replay-membership-usage (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Room-reducer family 1: welcome, history replay settlement, participants and roles, usage and prompt limit, agent config and context, with shared notice text; both clients switch to driving these from reducer facts. Keep both client test suites green (add new tests, do not delete client tests).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### execute-host-command

- Items: host-engine:execute-host-command
- Owned files: packages/cli/src/host-commands.ts, packages/cli/src/host-commands.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts

Spec: host-engine.md#execute-host-command (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
One executeHostCommand for IPC, stdin slash commands and CLI subcommands, plus a pure, tested parseSlashCommand (packages/cli/src/host-commands.ts). IPC payloads must keep matching packages/protocol/src/fixtures/host-commands-v1.json.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 18: W18 Reducer family 2, HostedRoom phase A, VS Code host control

Queue and turn lifecycle in the reducer, pure hostRoom extractions, and IPC-based VS Code host actions.

### reducer-queue-turn-lifecycle

- Items: room-reducer:queue-prompts-turn-lifecycle
- Owned files: packages/protocol/src/room-reducer/**, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

Spec: room-reducer.md#queue-prompts-turn-lifecycle (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Room-reducer family 2: queue, prompt start and steer, interrupts and turn lifecycle; fixes the CLI leaving a dead turn 'working' after agent exit.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### hosted-room-phase-a

- Items: host-engine:hosted-room
- Owned files: packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room-common.ts

Spec: host-engine.md#hosted-room (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
host-engine:hosted-room PHASE A only (its own reviewable change): pure extractions (resume.ts, RoomSaver, CheckpointPublisher, host-reporter) while hostRoom keeps its shape and only calls the extracted pieces; write down the start/stop invariants. Also replace host.ts's localInviteCode call with generateRoomCode from @multicode/protocol and delete the deprecated alias in room-common.ts if it is still there. The packages/e2e host-resume suite and room-state compat fixtures must pass before and after. No wire, IPC, flag, status-fd or saved-state change.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### vscode-host-control

- Items: host-engine:vscode-host-control
- Owned files: apps/vscode/src/host-control.ts, apps/vscode/src/host-control.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/approval.ts, apps/vscode/src/approval.test.ts, apps/vscode/src/host-prompt.ts, apps/vscode/src/host-prompt.test.ts, apps/vscode/package.json, apps/vscode/tsconfig.json

Spec: host-engine.md#vscode-host-control (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
VS Code sends host actions over the IPC socket using @multicode/session-core's typed client instead of spawning the bundled CLI per click; keep a spawn fallback for an external multicode.executable that predates the IPC commands. Approval and host-prompt paths move to host-control.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 19: W19 Reducer family 3, HostedRoom phase B, extension split

Pending decisions in the reducer, the HostedRoom class, and the MultiCodeController split.

### reducer-pending-decisions

- Items: room-reducer:pending-decisions
- Owned files: packages/protocol/src/room-reducer/**, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/**

Spec: room-reducer.md#pending-decisions (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Room-reducer family 3: pending approvals and questions in the reducer, expired on any turn end or agent exit as the host does, with late resolutions flagged rather than swallowed. Port the client-settle-backstop behaviour into the reducer and remove the duplicated client code.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### hosted-room-phase-b

- Items: host-engine:hosted-room
- Owned files: packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts

Spec: host-engine.md#hosted-room (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
host-engine:hosted-room PHASE B only: the HostedRoom lifecycle class with hosted-room.test.ts, after Phase A is green. Same invariants and compatibility rules as Phase A; e2e host-resume suite must pass.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### extension-split

- Items: host-engine:extension-split
- Owned files: apps/vscode/src/extension.ts, apps/vscode/src/room-process.ts, apps/vscode/src/room-process.test.ts, apps/vscode/src/room-actions.ts, apps/vscode/src/room-actions.test.ts, apps/vscode/src/commands.ts, apps/vscode/src/workspace-handoff.ts, apps/vscode/src/workspace-handoff.test.ts

Spec: host-engine.md#extension-split (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Split MultiCodeController (extension.ts) into room-process, HandoffStore, room-actions and commands. HandoffStore must build on the existing workspace-handoff.ts validator (do not fork the format; key 'multicode.workspace-handoffs.v1'). Behaviour-neutral.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 20: W20 Reducer family 4 and Claude bash sandbox

Plan/undo/workspace actions in the reducer (reviewer /undo) and the opt-in Claude bash sandbox.

### reducer-plan-undo-workspace-actions

- Items: room-reducer:plan-undo-workspace-actions
- Owned files: packages/protocol/src/room-reducer/**, packages/protocol/src/workspace-text.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/output.ts, packages/cli/src/workspace-actions.ts, packages/cli/src/workspace-actions.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

Spec: room-reducer.md#plan-undo-workspace-actions (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Room-reducer family 4: plan, undo target, workspace actions and diff attribution, plus reviewer /undo in the CLI (TUI and plain join) resolved from the reducer's undo target (README already says reviewers can undo; host enforcement in host.ts must agree).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### claude-bash-sandbox

- Items: agent-policy:claude-bash-sandbox
- Owned files: packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/policy.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/index.ts, packages/cli/src/index.test.ts, apps/vscode/package.json, apps/vscode/src/extension.ts, apps/vscode/src/room-process.ts, apps/vscode/src/room-process.test.ts, apps/vscode/src/room-actions.ts, apps/vscode/src/room-actions.test.ts, apps/vscode/src/commands.ts

Spec: agent-policy.md#claude-bash-sandbox (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Owner decision: implement as an opt-in host setting, OFF by default. Host flag --claude-sandbox and machine-scoped setting multicode.claudeSandbox passed from extension code to the CLI to adapterFor. When on, pass the SDK sandbox option {enabled: true, failIfUnavailable: false, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true, filesystem: {denyRead: [dataDirectory, ...hostControlPaths, ...credentialPaths]}}; do not add network restrictions (open question for the owner). When the sandbox is unavailable on the OS, show a clear host notice and report 'partial' in the policy statement. Unit test the flag-to-options mapping; gated live test as in the spec.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 21: W21 Reducer family 5 and superseded host

Streams and tools in the reducer; stop resume ping-pong after a 4000 close.

### reducer-streams-and-tools

- Items: room-reducer:streams-and-tools
- Owned files: packages/protocol/src/room-reducer/**, packages/protocol/src/workspace-text.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

Spec: room-reducer.md#streams-and-tools (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Room-reducer family 5: streamed message and reasoning text and running tools in the reducer, settled on turn end (VS Code command and tool items stop spinning after an interrupt); remove VS Code's replay clock.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### superseded-host

- Items: protocol-evolution:superseded-host
- Owned files: packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/room/room-host.superseded.test.ts

Spec: protocol-evolution.md#superseded-host (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
A hosted relay socket closed with 4000 (another host resumed this room) stops auto-resuming instead of ping-ponging and leaves room-state alone. Implement in the HostedRoom/resume code; tests in the new file packages/cli/src/room/room-host.superseded.test.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 22: W22 Reducer selectors, loopback transport, compat matrix

Shared selectors, the VS Code host joining over loopback, and version-skew matrix tests.

### reducer-selectors-and-tests

- Items: room-reducer:selectors-and-test-consolidation
- Owned files: packages/protocol/src/room-reducer/**, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts

Spec: room-reducer.md#selectors-and-test-consolidation (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Shared selectors (can, self usage, participant groups, prompt allowance, alert context) replace the remaining client copies; add reducer-level tests and a golden conversation fixture without deleting client tests.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### loopback-transport

- Items: host-engine:loopback-transport
- Owned files: packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/protocol/src/session-status.ts, packages/protocol/src/session-status.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/room-process.ts, apps/vscode/src/room-process.test.ts, apps/vscode/src/room-actions.ts, apps/vscode/src/room-actions.test.ts, apps/vscode/src/commands.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, apps/vscode/src/host-connection.ts, apps/vscode/src/host-connection.test.ts, packages/cli/src/session-status.test.ts

Spec: host-engine.md#loopback-transport (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Composite transport: the VS Code host UI joins its own room over a gated 127.0.0.1 listener with the existing RoomClient, falling back to the relay; host-only commands stay on IPC. A VS Code reload restarts the host, and the UI gets replay from the RoomClient path. The Ink TUI host keeps its fd (dropped alternative).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### compat-matrix-tests

- Items: protocol-evolution:compat-matrix-tests
- Owned files: packages/relay/src/conformance.ts, packages/protocol/src/compat.matrix.test.ts, packages/room-client/src/compat.matrix.test.ts, packages/cli/src/room/compat.test.ts

Spec: protocol-evolution.md#compat-matrix-tests (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Version-skew tests for the bump: old relays, hosts and clients simulated from the recorded wire fixtures and frozen decision logic, in both directions. Use NEW test files (packages/protocol/src/compat.matrix.test.ts, packages/room-client/src/compat.matrix.test.ts, packages/cli/src/room/compat.test.ts) so the existing compat tests stay untouched; extend the conformance suite.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 23: W23 Codex permission modes

Codex ask/auto-edit/plan plus the new default 'sandboxed' mode.

### codex-permission-modes

- Items: codex-parity-status:codex-permission-modes, codex-parity-status:codex-default-mode
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/codex.binary.test.ts, packages/cli/src/agent.ts, packages/cli/src/agent.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, apps/vscode/src/extension.ts, apps/vscode/src/room-process.ts, apps/vscode/src/room-process.test.ts, apps/vscode/src/room-actions.ts, apps/vscode/src/room-actions.test.ts, apps/vscode/src/commands.ts, apps/vscode/package.json, README.md, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, apps/vscode/src/webview/**, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**

Spec: codex-parity-status.md#codex-permission-modes, codex-parity-status.md#codex-default-mode (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Merges codex-permission-modes and codex-default-mode. Owner decision: add a fourth, Codex-only mode 'sandboxed' and make it the Codex default; it keeps today's behaviour (on-request approvals + workspace-write sandbox) and is labelled honestly in both UIs. ask, auto-edit and plan map to Codex per-turn thread policies with adapter enforcement, none looser than the room policy. Add 'sandboxed' to AgentPermissionMode/agentPermissionModes and optional AgentConfig.permissionModes so pickers list what the agent supports; Claude rejects 'sandboxed'; webview and TUI render unknown modes by label (older webviews may show a blank picker for 'sandboxed', which is acceptable because only new hosts emit it). defaultAgentMode(provider) in agent.ts: Claude 'ask', Codex 'sandboxed', kept in sync with the multicode.codexMode package.json default by a test. Fail closed on dangerFullAccess/externalSandbox and overridden approvalPolicy. Binary harness checks gate enabling. README mode section with the honest Codex limits (known-safe reads run without asking; reads are not sandboxed).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 24: W24 Codex plan approval and paced transfer

Reviewer approval of Codex plans; paced, windowed checkpoint transfer.

### codex-plan-approval

- Items: codex-parity-status:codex-plan-approval
- Owned files: packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/cli/src/room/room-host.codex-plan.test.ts

Spec: codex-parity-status.md#codex-plan-approval (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Let a reviewer approve a Codex plan-mode plan, continuing the same room turn the way Claude's ExitPlanMode does. Room-host integration test in the new file packages/cli/src/room/room-host.codex-plan.test.ts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### paced-windowed-transfer

- Items: workspace-perf:paced-windowed-transfer
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts, packages/cli/src/room/mirror-sync.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/workspace/src/mirror-receiver.ts, packages/workspace/src/mirror-receiver.test.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, packages/cli/src/room/checkpoint-sender.ts, packages/cli/src/room/checkpoint-sender.test.ts

Spec: workspace-perf.md#paced-windowed-transfer (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Pace checkpoint chunk sending: end-to-end window acks for new clients (gated by the feature registry from feature negotiation), backpressure and rate pacing for old ones, a host-side shadow of the relay's host bucket, and no supersede starvation. Additive optional wire fields; old participants and hosts must interoperate (wire fixtures).
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 25: W25 Demand-gated bundles

Build full mirror bundles only when someone mirrors.

### demand-gated-lazy-bundles

- Items: workspace-perf:demand-gated-lazy-bundles
- Owned files: packages/cli/src/room/mirror-publisher.ts, packages/cli/src/room/mirror-publisher.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/mirror-sync.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/cli/src/checkpoint-transfer.ts

Spec: workspace-perf.md#demand-gated-lazy-bundles (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Bundle only when someone mirrors: cheap incremental 'announce' bundle eagerly, full bundle lazily, cached per sequence; mirror failures stay out of prompts and startup.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 26: W26 Thin bundles and asymmetric reviewer invites

Incremental bundles on the filtered tree; v2 reviewer invites with public-key-only host state.

### thin-bundles-have

- Items: workspace-perf:thin-bundles-have
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/workspace/src/checkpoints.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/workspace/src/mirror-receiver.ts, packages/workspace/src/mirror-receiver.test.ts, packages/cli/src/room/mirror-publisher.ts, packages/cli/src/room/mirror-publisher.test.ts, packages/cli/src/room/mirror-sync.test.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts

Spec: workspace-perf.md#thin-bundles-have (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Incremental (thin) bundles against a base the client declares (built on the egress-filtered tree), skip transfers when the commit is unchanged, and fall back to a full bundle. Old clients that do not declare a base get full bundles.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### asymmetric-reviewer-invite

- Items: agent-policy:asymmetric-reviewer-invite
- Owned files: packages/protocol/src/session.ts, packages/protocol/src/session.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/room-client/src/index.ts, packages/room-client/src/index.test.ts, packages/room-client/src/test-host.ts, apps/vscode/src/invite.ts, README.md, compat-fixtures/room-state/**

Spec: agent-policy.md#asymmetric-reviewer-invite (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Owner decision: implement asymmetric v2 reviewer invites. Ed25519 proof and X25519-derived channel key so the host stores only public keys (SavedRoom.reviewerKeys; never persist the seed). Third invite segment base64url(0x02||seed32) (44 chars) keeps the three-segment encoding; existing v1 invites keep working for resumed rooms until '--new'; new rooms mint v2 unless --legacy-reviewer-invite. Old clients with a v2 invite join as participants with the 'refused' notice; v2 clients against old hosts are admitted as participants. Add wire-compatibility golden tests and a saved-room-state fixture with reviewerKeys; v1 fixtures still resume. README documents rotation and the reprint limit.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 27: W27 Command permission table

One role table for room commands used by host enforcement, TUI and webview.

### command-permission-table

- Items: host-engine:command-permission-table
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, apps/vscode/src/webview/**, packages/protocol/src/room-commands.ts, packages/protocol/src/room-commands.test.ts, packages/cli/src/room/room-host.permissions.test.ts

Spec: host-engine.md#command-permission-table (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
One descriptive table of which role each room command needs (packages/protocol/src/room-commands.ts), tested against RoomHost enforcement in the NEW file packages/cli/src/room/room-host.permissions.test.ts; the TUI/plain join and the webview command menu (apps/vscode/src/webview/command-menu.ts) read from it. Reviewer /undo matches the reducer task's behaviour. Availability uses the reducer's can() selector.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 28: W28 Session grants

Host-managed, exact-command 'Allow for this session'.

### accept-session

- Items: approvals:accept-session
- Owned files: packages/protocol/src/index.ts, packages/protocol/src/index.test.ts, packages/protocol/src/approval-view.ts, packages/protocol/src/approval-view.test.ts, packages/protocol/src/decisions.ts, packages/protocol/src/decisions.test.ts, packages/cli/src/session-grants.ts, packages/cli/src/session-grants.test.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-host.test.ts, packages/cli/src/host.ts, packages/cli/src/host.test.ts, packages/cli/src/room/hosted-room.ts, packages/cli/src/room/hosted-room.test.ts, packages/cli/src/room/resume.ts, packages/cli/src/room/resume.test.ts, packages/cli/src/room/room-saver.ts, packages/cli/src/room/room-saver.test.ts, packages/cli/src/room/checkpoint-publisher.ts, packages/cli/src/room/checkpoint-publisher.test.ts, packages/cli/src/room/host-reporter.ts, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, packages/cli/src/join.ts, packages/cli/src/join.test.ts, packages/cli/src/ui.tsx, packages/cli/src/ui.test.ts, packages/cli/src/tui/**, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, apps/vscode/src/approval.ts, apps/vscode/src/approval.test.ts, apps/vscode/src/webview/**, apps/vscode/src/webview-protocol.ts, apps/vscode/src/chat-view.ts, apps/vscode/src/chat-view.test.ts, apps/vscode/src/extension.ts, apps/vscode/src/room-process.ts, apps/vscode/src/room-process.test.ts, apps/vscode/src/room-actions.ts, apps/vscode/src/room-actions.test.ts, apps/vscode/src/commands.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, README.md, packages/cli/src/host-commands.ts, packages/cli/src/host-commands.test.ts, packages/protocol/src/host-command.ts, packages/protocol/src/host-command.test.ts, packages/protocol/src/fixtures/host-commands-v1.json, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts

Spec: approvals.md#accept-session (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Owner decision (DECISIONS.md): ship 'Allow this command for the session' host-managed and pinned. Only the host or a reviewer can grant; one exact command (canonical {command, cwd}), never a prefix or pattern; every grant and revoke is announced to the whole room. Never offer it for commands that run repository-defined code (npm/yarn/pnpm scripts and test, make, pytest, cargo test/run, go test, gradle/mvn, or any script under the workspace), for file changes, permissions, plans, network, writeStdin, additionalPermissions/networkApprovalContext, or anything AgentPolicy marks protected/sensitive. Use the host-managed exact-match registry (packages/cli/src/session-grants.ts): MultiCode answers matching requests itself with a plain 'accept'; never write agent settings; Codex acceptForSession is never forwarded (map it to the registry only under these rules). Clear grants on mode change, adapter restart/resume and a new '/revoke-grants' HostCommand (add it to host-command.ts and executeHostCommand). Wire: approval.resolve gains optional scope 'session'; old hosts strip it and do a plain accept. Truncated-approval acknowledgement rules apply to scoped accepts.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

## Wave 29: W29 Dependency automation and release notes

Dependabot with SHA-pinned actions, and the consolidated changelog for the series.

### dependabot-and-action-pinning

- Items: ci-release:dependabot
- Owned files: .github/workflows/build-vscode-extension.yml, .github/workflows/website.yml, .github/workflows/agent-drift.yml, .github/dependabot.yml

Spec: ci-release.md#dependabot (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Monthly grouped Dependabot for npm and GitHub Actions with a supply-chain cooldown, the Agent SDK and Cloudflare in their own groups; pin every action by commit SHA (with a version comment) in ALL workflows, including agent-drift.yml. Must pass actionlint. No GitHub settings changes.
Rules: edit only owned_files (new task-specific files OK; report other needed edits); no git index/branch changes; no deploy, publish, push, settings or .env; additive wire only, v1 saved state must resume; no CHANGELOG edits; verify with tsc -b, vitest, typecheck, lint.

### changelog-consolidation

- Items: protocol-evolution:coordinated-bump
- Owned files: apps/vscode/CHANGELOG.md

Spec: protocol-evolution.md#coordinated-bump (plans/hardening/, plus DECISIONS.md): implement Design, Compatibility and Tests fully.
Final docs task (completes protocol-evolution:coordinated-bump's release-note part). Write the apps/vscode/CHANGELOG.md 'Unreleased' entries for every user-visible change in this hardening series (collect them from git log of this branch and the plans/hardening specs): Codex 'sandboxed' default mode and new modes, stderr no longer broadcast, agent.status, truncated-approval acknowledgement, session grants, machine-scoped executable settings, untrusted-workspace support, v2 reviewer invites, loopback host view, relay close codes, etc. State the rollout order from RELEASING.md (relay first). Do not bump versions.
Rules: this is the one task allowed to edit apps/vscode/CHANGELOG.md; otherwise edit only owned_files; no git index/branch changes; no deploy, publish, push, settings or .env; verify that release-notes extraction (scripts/changelog.mjs) still finds the section.

## User decisions (see DECISIONS.md)
- ci-release:main-branch-protection (owner action, GitHub settings): once the CI waves (W01, W08, W10) are on main, do you want a ruleset on main that requires the stable checks (actionlint, Test and package VSIX, Unit tests (macos-latest), the VSIX bundle smoke test) with admin bypass and no required reviews? Claude will not change GitHub settings. Caveat: the build workflow is path-filtered, so docs-only PRs would wait on required checks unless the ruleset or the workflow accounts for that.
- adapter-tests:first-recordings (owner action): the recorder, scrubber and hygiene test land in W05 with synthetic fixtures only. When will you run the fixtures:record CLI with your own credentials (Codex 0.157.0, current Claude Code, and the Claude minimum) and review the scrubbed output before committing it?
- adapter-tests:live-ci-recording (deferred): do you want a workflow_dispatch-only credentialed re-recording job later? It needs repository secrets, which is a GitHub settings change only you can make.
- agent-policy:claude-bash-sandbox (follow-up to your opt-in decision): the plan passes only filesystem denyRead and leaves network unrestricted. Should the opt-in sandbox also route network through the sandbox proxy with an allowed-domain list (some builds and package installs would then prompt or fail)?
- Relay rollout (owner action): relay source changes land in W03 (close-reason byte truncation), W09 (close codes), W10 (shared room code and limits) and W11 (trust-proxy and IPv6 keys). Following expand-migrate-contract, the Cloudflare relay should be deployed with the new guarded relay:deploy script (W08) before an extension release that relies on the new close codes. When do you want to deploy? Claude will not deploy.
- Merge cadence: pushes to main auto-publish the extension. Should this series stay on architecture-hardening until it is complete, or be merged in batches (suggested checkpoints: after W08 once the smoke test is in place, after W11 together with the relay deploy for the coordinated wire release, and after W29)?

## Dropped
- adapter-tests:bundled-claude-binary: dropped by the spec. Keep the external PATH claude binary chosen in CLAUDE_SUPPORT_PLAN so CLI and VSIX hosts behave the same; version-contract surfaces skew instead.
- agent-policy:host-signed-broadcasts: dropped by the spec (not now), because participants already trust the host. The spec records the compatible encoding for later.
- approvals:session-fragmentation: deferred by the spec. byte-fit-events plus the truncated-approval acknowledgement cover the risk without a session-layer protocol change.
- host-engine:host-commands-over-room: dropped by design. Host authority stays on the local token-gated IPC, with no host-capability room messages (recorded in plans/HOST-ENGINE.md).
- host-engine:tui-host-loopback: dropped by design. The Ink TUI host keeps its UI-events fd; only the VS Code host moves to loopback.
- protocol-evolution:drop-version-number-bumps: a no-op decision (do not bump pipeProtocolVersion, SessionChallenge.version or the crypto labels). Every task's rules enforce it instead.
- relay-shared:trust-proxy-default-flip: deferred by the spec. The legacy default stays until the opt-in setting has been used in practice.
- room-reducer:plain-text-projection-and-join-state: folded into the reducer family tasks, so there is no separate work.
- room-reducer:no-unified-transcript-or-room-client-home: a no-op decision (keep both transcripts, home the reducer in @multicode/protocol, do not key usage by participant ID). The reducer tasks follow it.
- ui-structure:protocol-subpath-exports-for-webview: dropped by the spec. The webview gets derived flags from the ChatModel snapshot, and the pure room-reducer subpath covers shared helpers.
- ui-structure:sequencing: has no code of its own and is carried out by the wave order: DOM harness, then snapshot types, derived flags, strict types, split and base strictness, with later webview edits made in the split modules.
- Merged duplicates, implemented elsewhere: codex-parity-status:claude-origin-stamp and adapter-tests:stamp-human-origin, plus agent-policy:codex-stderr and codex-parity-status:codex-stderr-host-log, are all in adapter-seams-origin-stderr (W01). protocol-evolution:coordinated-bump is split between feature-negotiation-and-security-floor (policy in features.ts, W11) and changelog-consolidation (W29). codex-parity-status:codex-default-mode is in codex-permission-modes (W23).
