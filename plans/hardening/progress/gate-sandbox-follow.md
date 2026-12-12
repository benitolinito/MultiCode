# Gate: sandbox-follow-conversation

Task: sandbox-follow-conversation (reported done; reviewer verdict pass, 3 nits).

## Checks (combined working tree, before committing)

- `npm run build`: pass
- `npm run typecheck`: pass
- `npm run lint` (tsc -b + oxlint --type-aware --deny-warnings): pass
- `npx vitest run` (full suite): 125 files passed, 6 skipped; 2425 tests passed,
  1 expected fail, 60 skipped, 1 todo. No failures. The hosted-room.test.ts timeouts the
  implementer saw in an 11-file run did not occur.
- After the gate fix below: build, typecheck and lint pass again;
  host-options.test.ts and index.test.ts 17/17.
- `git status`: no build output, .vsix, secrets or stray files.

## Gate fix

- Took the reviewer's help-text nit (packages/cli/src/host-options.ts): `--no-claude-sandbox`
  now reads "with --resume: turn off the Claude sandbox the paused room or continued
  conversation was started with", `--claude-sandbox` ends "--resume keeps it", and the
  hostOptions doc comment mentions the continued conversation. The new notice tells users
  to pass --no-claude-sandbox in that case, so --help now says the flag applies there.

## Not done (optional review nits)

- The hidden `multicode room create` command accepts --resume and so picks up a recorded
  sandbox, but does not declare --no-claude-sandbox; the notice's "or pass
  --no-claude-sandbox" fails there as an unknown option. Fail-closed, internal command.
- No adapterFor-level test that a Codex host with --resume ignores a sandboxed Claude
  record (agent-session.test.ts covers the Codex record; adapterFor's Codex branch skips
  keptClaudeSandbox).

## Commits

The two parts separate by file:

1. Claude sandbox: --resume keeps it for the continued conversation (part A: agent-session,
   agent, room/resume, room/hosted-room, room/room-state-schema, host-options, their tests,
   README.md, apps/vscode/CHANGELOG.md, progress/sandbox-follow-conversation.md, which also
   notes part B)
2. VS Code: name the Claude executable setting when Claude is missing (part B:
   apps/vscode/src/agent-sign-in.ts and its test, packages/cli/src/agent-login.test.ts,
   this log)

The suite ran on the combined tree; the first commit was not built on its own. Nothing pushed.
