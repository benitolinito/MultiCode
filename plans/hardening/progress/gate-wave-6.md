# Gate wave 6 (W06 Webview split and close handling)

- First `npm run build`: failed in packages/e2e/src/compat/scenario.ts (InMemoryTransport.kick still took `fatal = true`, not the new `kind: KickKind`). Fixed: `kick(conn, reason, kind: KickKind = "removed")`, fatal unless catch-up/reconnect, still closing with 4003 as today's relay does.
- Then build + typecheck pass; full suite green on first run.
- Follow-ups handled here:
  - packages/protocol/src/index.ts: `room.error` gains optional `code?: number` (additive). Removed the workarounds: the narrow cast in room-client, the untyped `full` const in cli room-host.ts, and the cast in room-client index.test.ts.
  - apps/vscode/src/extension.ts: handleFatalRoomError takes `outdated` and skips its own "MultiCode room ended" toast when the bridge already shows the "Update MultiCode" error (no double toast).
- Final: build + typecheck + lint pass; full suite 78 files passed, 4 skipped; 1026 tests passed, 1 expected fail, 33 skipped, 1 todo.
- Net non-test source lines: +2201/-1844.
- Follow-ups left for their owning tasks:
  - Manual Extension Development Host walkthrough of the split webview (scroll anchoring, FLIP/enter animations, smooth scroll, togglePreviewInPlace restore).
  - agent-adapters: delete `assertToolPathsWithinWorkspace` (only tests + index export use it; its symlink tests need moving onto claudeToolAccesses/policy).
  - Contract suite: add the policy cases (Write .git/config asks, Read .env asks, Bash ~/.multicode refused).
  - Approvals cluster: refuse accept-for-session when details.policy.sessionGrantable is false; show details.policy.why.
  - session-core-ipc-client / host engine: cli LiveSessionStatus and RoomHost.usageReport types -> HostStatus/UsageReport; host.ts IPC handler -> parseHostCommand.
  - server-message-validation: validate room.error `code` (type now declares it).
  - CHANGELOG: auto-edit asks before protected edits; Claude asks before reading credential-like files and .git/config; shell commands naming them ask; commands naming MultiCode's data dir are refused; outdated client offers "Update MultiCode".
- git status checked: no build output, .vsix, .env or secrets staged (dist/, .vsix, .wrangler are ignored).
- status: committed
