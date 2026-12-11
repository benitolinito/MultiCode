# vscode-untrusted-workspaces progress
- [x] 1. package.json capabilities (untrustedWorkspaces limited + restrictedConfigurations, virtualWorkspaces false)
- [x] 2. workspace-trust.ts (controlFileChanges, mirrorChangeWarning dedupe per sequence) + test
- [x] 3. collaboration.ts (code done: marker read before complete, gitRaw diff in mirrorApplied, SynchronizedWorkspace.controlFilesNote): diff after checkpoint apply -> warning; first-mirror info message; tests
- [x] 4. extension.ts: trustedToHost gate in host() + resumeHostedRoom; tooltip note; one-time modal mirror notice before openFolder
- [x] 5. manifest + host-command (activate, untrusted -> no spawn) tests in workspace-trust.test.ts; collaboration tests (trusted warn once/seq, review diff, untrusted note) pass
- [x] 6. README "Workspace Trust" paragraph in VS Code extension section
- [x] 7. build-locked OK, oxlint clean, vitest workspace-trust+collaboration+cli 34 pass

DONE.
needs-followup: apps/vscode/CHANGELOG.md entry (not owned; plan says no CHANGELOG edits): "Hosting now requires a trusted folder; joining works in Restricted Mode; warnings when a trusted mirror's control files change."

## Review (independent reviewer, wave 7)
- Checked against agent-policy.md#vscode-untrusted-workspaces and DECISIONS.md: manifest capabilities (limited, spec description, five restrictedConfigurations, virtualWorkspaces false), trust gate on both host paths (`host()`, `resumeHostedRoom()`; the only `startSession("host", ...)` callers), join/view unchanged, controlFileChanges on policy's isWorkspaceControlPath, trusted-mirror warning with Review Changes / Manage Workspace Trust, untrusted tooltip note, per-room-and-sequence dedupe, one-time mirror notice, README section. All present.
- Diff uses gitRaw + gitDiffArgs (hardened args, --no-ext-diff/--no-textconv, -z). Marker is only read; missing/invalid marker skips the check; errors are diagnostics and never block sync. No protocol or saved-state change.
- Size rule: workspace-trust.ts is 78 lines and imported by collaboration.ts and extension.ts. Not a consolidation task.
- Fixed: the trusted-mirror check compared the VS Code folder path with the realpath'd mirror root case-sensitively; on Windows Uri.fsPath lowercases the drive letter, so a trusted mirror would only get the note instead of the warning. Now compared case-insensitively on win32.
- Still open (not owned, plan forbids CHANGELOG edits): apps/vscode/CHANGELOG.md note that hosting now requires a trusted folder.
- Verified: build-locked OK; `npx vitest run` workspace-trust + collaboration + cli tests pass (34 before the fix, 27/27 for the two files after it); type-aware oxlint is clean on the changed files.
