# vscode-machine-scoped-executables progress
- [x] read spec + decisions
- [x] package.json: scope machine on executable, codexExecutable, claudeExecutable
- [x] cli.ts: executableSetting()/agentExecutable() read globalValue/default only; noticeWorkspaceExecutables() one-time warning (globalState)
- [x] extension.ts: all 4 executable reads use agentExecutable(); activation calls noticeWorkspaceExecutables
- [x] tests: apps/vscode/src/cli.test.ts (manifest scope, notice once, workspace value ignored by command()/agentExecutable)
- [x] build-locked OK, vitest cli/collaboration/chat-view pass, oxlint clean
DONE. needs-followup: CHANGELOG note (final task) - "Executable settings (multicode.executable, codexExecutable, claudeExecutable) are now machine-scoped; values in workspace .vscode/settings.json are ignored. Move them to User settings; a one-time notice lists any ignored ones."

## Review
- Verified: all three settings have `"scope": "machine"`; every executable read (cli.ts command()/codexDirectory, extension.ts host, hostArguments, handoff resume, doctor) goes through executableSetting()/agentExecutable(), which takes only globalValue/default. No remaining direct get() of the executable keys. No wire/saved-state change.
- FIXED (bug): the one-time notice checked `inspect(key).workspaceValue/workspaceFolderValue`. VS Code loads workspace and folder settings with scopes [WINDOW, RESOURCE, LANGUAGE_OVERRIDABLE, MACHINE_OVERRIDABLE] (confirmed in the installed workbench bundle: `shouldInclude` filters by scope, and workspace scopes = [4,5,6,7]). It drops MACHINE (2) keys, so once the manifest says machine, inspect() never reports a workspace value and the notice could never fire. The passing test only worked because the mock returned workspaceValue from inspect(). noticeWorkspaceExecutables now reads each folder's .vscode/settings.json and the .code-workspace file through vscode.workspace.fs, ignoring block comments and whole-line comments, and matches the exact `"multicode.<key>":` keys.
- Tests updated: the notice tests now drive settings files (folder settings with a commented-out key, a .code-workspace file with a block-commented key, and a near-miss key `multicode.executableNote` that must not match). cli.test.ts passes 7 of 7, collaboration and chat-view pass 15 of 15, build-locked passes, oxlint is clean.
- CHANGELOG note addition for the final task: in Remote (SSH/WSL/container) windows, machine-scoped values come from Remote settings, not local User settings, so remote users who set these paths in local User settings must set them in Remote settings instead.
- File-size rules: no new non-test source file; not a consolidation task; the four duplicated lookups in extension.ts were removed.
