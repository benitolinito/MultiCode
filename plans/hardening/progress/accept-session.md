# accept-session progress
Design: grants live in cli/src/session-grants.ts (eligibility + registry + SessionGrantFlow wiring); HostedRoom (hosted-room.ts, not host.ts) wires it.
Announce = non-transient agent.status kind "session-grant" tone warning (old clients render it as a system line).
Decorator appends {accept 'Allow'} (if no accept option) then accept-session option, so old clients' label(find decision=accept) stays 'Allow'.
- [x] read spec + decisions + code survey
- [x] protocol: scope on approval.resolve (client msg + HostCommand, schema in host-command.ts), approval.resolved scope/subject, approvalView.sessionOption (filtered out of options), approvalOutcome session/subject, sessionGrantText, revoke-grants HostCommand ({revoked}), HostStatus.sessionGrants; tests pass
- [x] cli: session-grants.ts + tests (runsRepositoryCode, sessionGrantSubject, SessionGrants flow)
- [x] cli: room-host.ts offered flag + scope check + wiring test in room-host.test.ts
- [x] cli: hosted-room.ts wiring, host-commands.ts (/approve accept-session, /revoke-grants), join.ts + tests
- [x] codex: comment + test acceptForSession never forwarded
- [x] TUI decisions/app (4th option, accept-session) + session-model rendering + tests (decisions, ui, session-model)
- [x] vscode: webview button (+ new webview/decisions.test.ts), webview-protocol scope, chat-view ApproveOptions, room-actions, collaboration, chat-model session rendering + tests
- [x] README (Allow for this session section + host controls)
- [x] build-locked + focused tests (protocol, cli room/*, session-grants, host-commands, join, tui, ui, session-model, codex, vscode chat-model/chat-view/room-actions/collaboration/webview, chat-webview.dom), webview typecheck, oxlint: all pass. DONE.
needs-followup: packages/cli/src/index.ts (not owned): `multicode approve <id> accept-session`, `multicode revoke-grants`, print status.sessionGrants in `multicode status`.
needs-followup (cont.): protocol room-commands.ts / session-model slashCommands could list /revoke-grants for TUI /help (needs a RoomCommandId; not owned).
Not done by owner decision silence: refusing grants in Claude auto-edit (spec question 3 undecided in DECISIONS.md).

## Review (wave 28, independent reviewer)
Checked: plan items, DECISIONS.md (host/reviewer only, exact {command, cwd}, announced grants/revokes, never for repo code / files / permissions / plans / network / writeStdin / additionalPermissions / networkApprovalContext / AgentPolicy-flagged), additive wire (scope stripped by old hosts' z.object; revoke-grants answers unsupported on old hosts), grants never saved (v1 state unchanged), truncated-ack applies to scoped accepts, Codex never sends acceptForSession, file-size rule (session-grants.ts ~190 lines, used by hosted-room + tests).
Fixed:
- runsRepositoryCode bypasses: `git -C dir commit` / `git --git-dir x push` / `go -C dir test` (the subcommand was taken as the first non-dash word, i.e. the option's value), and wrapper arguments hiding the program (`sudo -u bob npm test`, `timeout -s KILL 5 make`). Git/go now refuse when any later word is a hook/run subcommand; after a wrapper every later word is checked as a possible program. Added git bisect/filter-branch/difftool/mergetool/worktree/gc/send-email and tools that load repo config as code (vite, eslint, prettier, webpack, docker, terraform, bazel, zig, ...) plus command-running programs (flock, script, strace, gdb, su, tmux, open, ...).
- Claude Bash with dangerouslyDisableSandbox is now a separate grant key, so a grant made inside the sandbox never auto-allows the same command outside it (list() still reports only {command, cwd, actorName}).
- Mode-change revocation moved from HostedRoom (untested field) into SessionGrants.modeChanged, with the spec-required "cleared on mode change" test.
- README exclusions mention config-loading tools.
Verified: build-locked.sh clean; focused vitest (18 files, 652 tests) pass; webview tsc (both configs) and oxlint clean.
Residual (not fixed, noted): Claude's Bash request carries no cwd, so a Claude grant is keyed on the command only and its shell's current directory (persistent across Bash calls) is not part of the match. Git commands can still run code via .git/config (aliases, fsmonitor, filters); .git is AgentPolicy-protected and the config tripwire watches it, so left allowed for plain read-only git. Follow-ups outside owned files stand as listed above (multicode approve/revoke-grants/status in index.ts; /revoke-grants in TUI /help).
