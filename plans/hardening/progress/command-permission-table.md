# command-permission-table progress
- [x] read spec + decisions. Notes: reducer task already gave TUI /undo requires:'reviewer' and join /undo ("No turn to undo" kept = reducer behaviour).
  Webview cannot import protocol at runtime (webview-bundle.test; subpath dropped) -> type-only link to table + snapshot flags (canApprove = can()).
  canRun(view,id) in room-commands.ts uses room-reducer can().
- [x] room-commands.ts table + canRun + roleRefusal + tests (pass); exported from index.ts
- [x] room-host.permissions.test.ts (it.each over table entries with a message; passes)
- [x] session-model: SlashCommand.command (RoomCommandId) + canRun; requires removed; test added
- [x] join.ts: participantCommand refuses locally via canRun/roleRefusal once self known (commandFor dropped)
- [x] join.test: participantCommand role refusals + joinRoom /undo integration (mocked promptInput/installStopHandlers)
- [x] webview command-menu: allowed(id, role) typed against RoomCommandRole; undo for reviewers
- [x] build-locked ok; focused tests pass (room-commands, index, session-model, join, room-host.permissions; also dom/webview-bundle/ui/reducer); webview typecheck + oxlint clean
- needs-followup: DOM test in apps/vscode/src/chat-webview.dom.test.ts (not owned) that a reviewer participant sees "Undo turn" in the / menu
DONE

## Review (independent reviewer, wave 27)
- Checked against host-engine.md#command-permission-table and DECISIONS.md. Table roles match RoomHost.handle (room-host.ts: interrupt/settings/prompt.update|remove|steer need prompter; workspace.action/approval.resolve/input.resolve need reviewer). Host-only entries have no message. canRun goes through the reducer's can(), so the host and a 'host'-capability holder can run everything.
- Consumers: TUI `requires` removed (no leftover callers; tui/app.tsx only uses availableCommands). /undo shows for reviewers, and /stop now needs prompter, which matches RoomHost. Plain-join /undo uses undoableTurnId(view), and the local refusal fires only once `self(view)` is known, with the host's exact wording. Webview "Undo turn" is shown for host || canApprove, as in the spec. The extension already routes undoTurn through workspaceAction in participant mode. limit/pr/invite stay host-only.
- Deviations accepted: the webview type-only link replaces the dropped protocol subpath (webview-bundle.test forbids runtime imports); queue-edit is split into queue-edit and queue-remove; "No turn to undo" is kept from the reducer task. The local refusal in join is client-side UX only: RoomHost enforcement and the wire are unchanged, and old hosts send the same capabilities and the same refusal.
- Size rules: room-commands.ts is 58 lines and imported by protocol index, session-model, join and the tests. No old copies remain. Not a consolidate task.
- Fix: room-host.permissions.test.ts now closes each RoomHost in cleanup (it was left open; only the relay and transport were closed).
- Verified: build-locked ok. room-commands, index, session-model, join, room-host.permissions, webview-bundle and chat-webview.dom tests pass (114). Webview tsconfig and test tsconfig typecheck clean, and oxlint is clean on the changed files.
- Follow-ups (files not owned): (1) room-host.ts builds the refusal text inline; it could call protocol's roleRefusal. The permissions test keeps the two in step for now. (2) A DOM test in apps/vscode/src/chat-webview.dom.test.ts that a reviewer participant sees "Undo turn" in the / menu.
