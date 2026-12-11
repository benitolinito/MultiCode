# codex-permission-profile progress
- [x] 1 read code. Verified live codex 0.157: -c profile flags on `app-server`, permissionProfile/list, command/exec{permissionProfile}, thread/start{permissions}->activePermissionProfile all work. Bad config => exit 1 'Error: invalid type ... in `permissions`'.
  DESIGN: profile only when `policy` option given (scripted fakes w/o policy stay legacy). Walk lives in agent-adapters policy.ts (scanWorkspaceSensitivePaths) and runs in adapter start: workspace/index.ts + agent-adapters/index.ts not owned, so CLI cannot import new helpers. Enforcement via adapter.sandboxStatus() (AgentConfig.policy is policy-statement's). doctor uses static CodexAppServerAdapter.checkSandbox.
- [x] 2 policy.ts (codexRoomProfile async, tomlString, scanWorkspaceSensitivePaths, AgentPolicy.screenPath/isWithin/extraProtectedFiles, summary extra warnings); policy.test.ts +7 tests (33 pass)
- [~] 3 walk moved into policy.ts (see DESIGN); control-files.ts untouched
- [x] 4 codex.ts (launch/connect/retry/profileListed/selfTest/degrade/screenApproval/sandboxStatus/static checkSandbox): options object, flags spawn, respawn, probe, permissions, self-test, approval pre-screen; enforcement via sandboxStatus()
- [x] 5 factory.ts passthrough
- [x] 6 codex.test.ts tests (13 new, 39 pass)
- [x] 7 doctor.ts codexSandboxCheck + test in agent.test.ts; agent.test stderr test updated for retry; agent.ts unchanged (scan in adapter)
- [x] 8 live test written (gated MULTICODE_BINARY_TESTS|MULTICODE_LIVE_SANDBOX), 16 pass live
- [x] 9 build-locked ok; focused vitest (codex, policy, claude, testing, cli agent, e2e host-resume) pass; live test passes with MULTICODE_LIVE_SANDBOX=1 vs codex 0.157 and skips otherwise; oxlint --type-aware clean. Real doctor check -> 'MultiCode profile enforced'. COMPLETE.
## needs-followup
- policy-statement: AgentConfig has no `policy` field yet, so enforcement is exposed as `CodexAppServerAdapter.sandboxStatus()` ({enforcement, cause, reason, warnings}); summary(provider, mode, enforcement, warnings) takes the scan-truncation warning.
- Optional: export codexRoomProfile/scanWorkspaceSensitivePaths/CodexSandboxStatus from packages/agent-adapters/src/index.ts (not owned). If a workspace-package helper is wanted, move the walk to control-files.ts and export it from packages/workspace/src/index.ts (not owned).

## Review
Checked the diff against agent-policy.md#codex-permission-profile and DECISIONS.md (nothing there overrides this item). Every Design point is in place: the profile builder uses absolute paths and globs only for 'none', the walk is bounded, the respawn without flags works, the probe and the activePermissionProfile check are done, the self-test runs, approvals are screened, doctor reports, and the live test is opt-in. Accepted deviations: the walk runs in the adapter rather than the CLI, and enforcement is read through sandboxStatus() (policy-statement, a later wave, owns codex.ts and wires it up). Compatibility holds. With no `policy` the adapter behaves as before. The e2e fake Codex answers `{}` to the probe and so runs in legacy mode, and host-resume passes. I checked live against codex 0.157 that a legacy `sandbox: workspace-write` thread/start still works when the `-c` profile flags are on the process, which is the fallback after a probe or self-test failure.

Fixes made:
- The self-test canary now has a random name and is created with `wx`. With the fixed name `sandbox-canary`, a second host self-testing at the same time could delete the file in the middle of the first host's `cat`. The read would then fail and a broken sandbox would pass as 'full'.
- The write probe also checks whether the probe file exists, so a missing or odd exitCode can no longer hide a successful write into .git.
- `permissionProfile/list` and the self-test's `command/exec` now give up after `sandboxProbeTimeoutMs` (20 s by default) and fall back to partial. Before, a Codex that never answered either one hung host start forever.
- `CodexAppServerAdapter.checkSandbox` has an overall timeout (60 s), so `multicode doctor` cannot hang on a Codex that never answers initialize.
- Tests: the canary name assertion was updated, and two codex.test.ts cases were added: a probe that never answers gives 'unsupported', and an exec that never answers gives 'self-test' partial with the canary removed.

Verified: build-locked passes. Focused vitest passes for codex, policy, the testing folder, cli agent and e2e host-resume. The live test passes with MULTICODE_LIVE_SANDBOX=1 and skips without it. oxlint --type-aware is clean.
