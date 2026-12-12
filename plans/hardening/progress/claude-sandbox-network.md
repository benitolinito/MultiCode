# claude-sandbox-network progress
- [ ] 1 explore (claude.ts sandbox, policy.ts, CLI flags, room-state persistence, vscode settings, SDK sandbox->CLI path)
- [ ] 2 adapter: network rules + allowlist + validation
- [ ] 3 CLI flag + persistence
- [ ] 4 vscode setting
- [ ] 5 policy text + README regen + CHANGELOG
- [ ] 6 tests + live test
- [x] 1 explored. SDK 0.3.239 xB(): sandbox option merged into options.settings and passed as CLI --settings <json> (flag settings), which Claude Code honours for strictAllowlist (only project settings are ignored). Sandbox flag is NOT in room-state: it is a launch flag; VS Code re-sends settings on resume (hostArguments). Follow that pattern for the allowlist (no room-state change).
- [x] 2 policy.ts: parseSandboxDomain(s), maxSandboxAllowedDomains=50, AgentPolicyOptions.claudeSandboxAllowedDomains, ClaudeShell object form {allowedDomains}, summary text no network / only listed; README rows added. claude.ts: claudeSandboxSettings(policy, domains) network {allowedDomains, strictAllowlist, allowLocalBinding:false, allowUnixSockets:[], allowAllUnixSockets:false}; constructor validates domains.
- [x] 3 CLI: --claude-sandbox-allow-domain (index.ts, parse-time validation), resolveAgentMode checks claude + requires --claude-sandbox, adapterFor passes claudeSandboxAllowedDomains. No room-state change (flag pattern).
- [x] 4 vscode: multicode.claudeSandboxAllowedDomains (machine, array) + claudeSandboxArguments() in room-process.ts used by extension.ts
- [x] 5 README bullet + CLI example + CHANGELOG (README table regen pending)
- [x] 6 tests: policy/claude/policy-readme/agent/index/room-process pass. Live test (Claude Code 2.1.346, MULTICODE_LIVE_CLAUDE=1) 4/4 pass:
  - default: sandboxed curl https://example.com -> "CONNECT tunnel failed, response 403 ... deny network-outbound example.com:443 (host is not on the allow list)", node fetch -> ENOTFOUND; only the 2 command approvals reach the room.
  - allowlist [example.com]: curl example.com http=200; example.org refused (not on the allow list).
  - Experiment strictAllowlist:false: Claude Code asks canUseTool("SandboxNetworkAccess", {host}) -> before this change the adapter routed it to the room as "Allow Claude to use Sandbox Network Access?" (room approval => http=200). Added adapter refusal of SandboxNetworkAccess while the sandbox is on (fallback for a Claude Code ignoring strictAllowlist); live-verified ("user denied").
  - Probe (raw SDK option, bypassing validation): allowedDomains ["*"] or ["*.com"] via --settings open the WHOLE network (http=200); Claude Code does not reject them there. Our validator rejects both. "localhost"/"127.0.0.1" accepted without opening other hosts.
- [x] lint (tsc -b + oxlint type-aware) clean; focused vitest 335 pass / 4 live skipped by default. DONE

## Independent review (2026-12-12)
- Checked in SDK 0.3.239 source: the `sandbox` option is merged into `settings` and passed as `--settings <json>`. The schema text says strictAllowlist is honoured from CLI (--settings). Confirmed.
- Reran the live test (MULTICODE_LIVE_CLAUDE=1, Claude Code 2.1.346, macOS): 4/4 passed, none skipped.
- Security: settingSources is [] by default, so user settings cannot add allowedDomains or WebFetch(domain:) rules. Those allow rules feed the sandbox allowlist, per the SDK schema text for allowManagedDomainsOnly. The adapter never returns updatedPermissions, so a room approval cannot add one either. With --claude-project-settings, the repo's settings can widen the list. That bypass existed before this change and is documented: hooks and allow rules already skip room approvals. The SandboxNetworkAccess refusal sits at the top of canUseTool and comes before any path to the room. The allowlist is host-only: a CLI flag, or a VS Code setting with machine scope, so a workspace's .vscode/settings.json cannot set it. No room command changes it.
- Compat: the list is not in room state, the same as --claude-sandbox (launchOptions spreads the requested flags into the resumed launch). An older CLI refuses the new flag through RoomProcess's generic unknown-option message. The statement strings render on older clients unchanged.
- Fixed: the description of the VS Code setting multicode.claudeSandbox did not say that sandboxed commands now have no network. It now points to multicode.claudeSandboxAllowedDomains.
- Tests: focused adapter, CLI and VS Code suites pass. The full VS Code suite gives 371 passed. CLI host, session-model and room give 337 passed. oxlint (type-aware, deny warnings) is clean on the touched files.
- Not verified: Linux and WSL2 (bubblewrap) enforcement was not checked live, only macOS Seatbelt. Claude Code versions older than 2.1.346 were not checked either; on those the adapter's SandboxNetworkAccess refusal is the backstop.
