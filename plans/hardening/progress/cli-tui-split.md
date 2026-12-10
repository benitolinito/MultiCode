# cli-tui-split progress
- [x] 1. verbatim move ui.tsx -> tui/{text,launcher,transcript,live,decisions,composer,session-process,app}
- [x] 2. useRoomSession hook in tui/session-process.ts
- [x] 3. pure editDraft (composer) / questionNavigation + questionSubmit (decisions); useInput split into handleLauncherKey/ConsentKey/JoinKey/SessionKey
- [x] 4. index.ts -> ./tui/app.js; ui.test.ts imports -> tui/*; ui.tsx deleted (working tree only, not staged)
- [x] 5. tests: tui/composer.test.ts, tui/decisions.test.ts, ui.test.ts "two arrow keys in one write" case
- [x] 6. build-locked: cli emitted OK; full build fails only in packages/agent-adapters (other task's in-progress edits). vitest ui/index/tui: 34 pass. esbuild CLI bundle smoke (--help) OK.
DONE.
needs-followup: (none)

## Review
Reviewer verdict: good, no changes needed.
- Checked each top-level declaration in HEAD:packages/cli/src/ui.tsx against tui/*. Every component, helper and type was moved word for word. The only differences are the planned ones: useRoomSession replaces the inline session, child and spawn code; editDraft, questionNavigation and questionSubmit are now pure; the inline tools JSX is now LiveTools; useInput is split into handle*Key. Nothing is missing.
- Behaviour: questionSubmit and questionNavigation give the same results as the old Escape, arrow, Space, Enter and number branches. No real key can be both a navigation key and a submit key. Navigation still goes through a functional updater. editDraft hands back the same draft object for a key that changes nothing, as the spec says, and Meta+Enter still does nothing, as before. The hook keeps startSession's setState order and its SIGINT/SIGTERM handling.
- No callers are left on ui.js. index.ts points at ./tui/app.js. The live.tsx <-> transcript.tsx cycle contains only function declarations, so it is safe.
- No protocol, IPC or saved-state change, and DECISIONS.md has nothing that affects this task.
- Verification: build-locked.sh emits the CLI; its only error is packages/agent-adapters/src/factory.ts, which another task owns. `tsc --noEmit -p packages/cli` is clean. vitest on ui.test.ts, index.test.ts and tui/ passes: 4 files, 34 tests. I bundled the CLI with esbuild using the VSIX settings (bundle.mjs "cli") and `--help` works.
- Mutation check: I briefly changed question navigation to use the render-time progress. The new ui.test.ts "two arrow keys in one write" case then fails, so it does guard against that regression. The change is reverted.
- The git index is unchanged; ui.tsx is deleted only in the working tree.
