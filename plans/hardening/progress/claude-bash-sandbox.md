# claude-bash-sandbox progress
- [ ] 1 explore code (claude.ts sandbox/policy, adapterFor, CLI flags, vscode settings)
- [ ] 2 adapter: sandbox option mapping + policy statement 'partial'
- [ ] 3 CLI: --claude-sandbox flag -> adapterFor; host notice when unavailable
- [ ] 4 vscode: multicode.claudeSandbox machine setting -> CLI flag
- [ ] 5 tests (unit mapping, gated live test), build-locked, vitest
- [x] 1 explored. Design: adapter option `sandbox`, host probe (darwin sandbox-exec, linux bwrap+socat, else unavailable) + stderr match; summary 5th param claudeShell
- [x] 2a policy.ts: sandboxDenyRead(), ClaudeShell, claudeSandboxUnavailableWarning, summary sandboxed strings
- [x] 2b claude.ts: claudeSandboxSettings, claudeSandboxUnavailableReason probe, stderr detection, sandboxStatus(), outside-sandbox Bash always asks (no suggestions), summary partial/sandboxed. Flag rides in AgentPolicyOptions.claudeSandbox (factory.ts Pick not owned)
- [x] 3 CLI: AgentLaunchOptions.claudeSandbox, --claude-sandbox on host/room host/room create, resolveAgentMode rejects for codex, adapterFor passes policy.claudeSandbox, publishedKey includes enforcement
- [x] 4 vscode: package.json multicode.claudeSandbox (machine, false), extension.ts pushes --claude-sandbox for claude, room-process.ts upgrade hint on "unknown option" + tests (pass)
- next: claude.test.ts / policy.test.ts / agent.test.ts / index.test.ts unit tests; claude-sandbox.live.test.ts gated live test
- [x] 5a claude.test.ts (6 sandbox tests) + policy.test.ts (summary + sandboxDenyRead) pass
- [x] 5b agent.test.ts (flag->SDK args, codex refusal, enforcement republish) pass; index.test.ts --claude-sandbox test added (needs build)
- next: build-locked, run index.test, live test file claude-sandbox.live.test.ts
- [x] 5c build-locked OK; index.test pass; claude-sandbox.live.test.ts (new, gated MULTICODE_LIVE_CLAUDE=1) run locally against Claude Code 2.1.346: sandbox on blocks workspace-script read of <dataDir>/sandbox-canary, node --version works; off reads it. lint/tsc clean.
- needs-followup: README docs for --claude-sandbox / multicode.claudeSandbox (README not owned); network sandbox rules left at SDK defaults (owner open question)
DONE

## Review
Reviewed against agent-policy.md#claude-bash-sandbox, the plan's instructions and DECISIONS.md (opt-in, off by default, failIfUnavailable:false, clear notice, partial when unavailable). All planned items are present:
- `--claude-sandbox` on host, room host and room create; machine-scoped `multicode.claudeSandbox` setting that adds the flag only for Claude rooms.
- The exact SDK option, with no network rules. denyRead covers the data directory, the host-control paths and the credential paths.
- A host notice and `partial` enforcement when the sandbox is unavailable, detected by the probe or by Claude Code's stderr. I checked the stderr regex against strings in the bundled Claude binary: "sandbox is enabled but …", "Sandbox dependencies not available", "sandbox policy/configuration unavailable".
- Republish on an enforcement change.
- An upgrade hint when an older CLI refuses the flag.
- Unit tests for the flag-to-options mapping, plus a gated live test.

When the flag is off nothing changes, and saved state is unaffected. No new non-test source files.

Fixes made in review:
- claude.ts: the `policyVerdict` JSDoc had been left above `sandboxStatus()`, giving that method two doc comments. Moved it back to `policyVerdict`.
- claude.ts: `outsideSandbox` now applies whenever the host opted in (`sandbox !== "off"`), not only while the state is `on`. Before, a host where the probe said unavailable still passed the sandbox option. If Claude Code then started the sandbox anyway, a read-only Bash call with `dangerouslyDisableSandbox` skipped the room. Added an assertion for this to the unavailable-platform test.

Rebuilt with build-locked.sh. Focused vitest passes: claude, policy, policy-readme, agent, index and room-process, 145 tests. oxlint is clean.

Left as is (minor):
- The RoomProcess hint matches per stderr chunk.
- Windows is treated as unavailable even though newer Claude Code has a gated Windows sandbox. This under-promises, which is safe.
- README docs are still a follow-up because README is not owned.
