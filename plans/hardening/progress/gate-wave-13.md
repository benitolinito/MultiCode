# Gate wave 13: Provider-neutral adapter modes

- Applied follow-ups: contract.ts instrument() passes provider and setPermissionMode; capture-room-state.ts maximal uses savedAgentModeFields; compat-fixtures README notes agent.permissionMode.
- Next: build + typecheck, full suite.
- Full suite run 1: 1 failure in apps/vscode/src/collaboration.test.ts (waitFor timeout, unrelated to wave; passes alone 15/15). Rerunning.
- Build + typecheck: green. Full suite run 2: Test Files 97 passed | 5 skipped; Tests 1618 passed | 1 expected fail | 49 skipped | 1 todo (1669).
- Net source lines: +153/-49.
- git status checked: no build output, .vsix or secrets. Committing.
