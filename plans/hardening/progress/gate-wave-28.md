# gate wave 28 (Session grants)
- [x] build + typecheck: green on first run
- [x] full vitest: 119 files passed (6 skipped), 2269 tests passed
- [x] followups handled (small):
  - index.ts: `multicode approve <id> accept-session` (sends scope "session"), `multicode revoke-grants`, `multicode status` lists sessionGrants
  - room-commands.ts: "revoke-grants" (host) RoomCommandId; session-model slashCommands lists /revoke-grants in TUI /help
  - README thin-client block documents approve accept-session and revoke-grants
- [x] rebuild + typecheck + full suite green after followups (2269 passed)
- [x] net source lines: +396/-65
- [x] commit
Open (not done, owner decision pending): refusing grants in Claude auto-edit (spec q3); Claude Bash grants match on command text only (no cwd in request).
