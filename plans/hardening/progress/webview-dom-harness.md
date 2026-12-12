# webview-dom-harness progress
- [x] 1. add happy-dom (>=20) root devDependency + lockfile
- [x] 2. test-fixtures/room-messages.ts builders
- [x] 3. chat-webview.dom.test.ts harness (esbuild bundle, mount, isolation, stubs, settle)
- [x] 4. scenarios (spec item 6) + listener-count + id-coverage + context-chip test
- [x] 5. focused vitest passes; typecheck (build-locked.sh); lint
- [x] 6. self-check (dup listener -> count test fails), revert
needs-followup:
- .vscodeignore line `dist/test-fixtures/**` NOT added (plan: vsix-allowlist task handles it)
- deviation: `@vitest-environment happy-dom` pragma transforms imports for the browser (vite client env) -> `vscode` mock + node:crypto in chat-view.ts fail to resolve; pragma regex only takes names (no paths). Using test-fixtures/happy-dom.ts: installs vitest's builtin happy-dom env on globals in beforeAll (node env).
- deviation: happy-dom 21 implements animate() but finishes on its own (unfaked) timers -> stub always installed.
- 33 tests pass (~0.5s). self-check done in scratch copy: dup keydown -> count test fails; console.error / thrown listener / message errors fail tests.
- build-locked.sh OK; `tsc -p apps/vscode --noEmit` clean; 33 tests pass. DONE.
- finding (pre-existing, not fixed): chat.ts first render() wipes the saved composer {model, effort} (appliedSharedSettings "" != "\n"), so vscode.getState() never restores on its own; remount test asserts restore via the room config instead.

## Review (independent reviewer)
Verdict: good, with two small corrections.
- Checked against ui-structure.md#webview-dom-harness Design 1-8 and DECISIONS.md: every planned item is in place. That covers happy-dom 21.0.4 as a root devDependency, a lockfile diff that adds only the happy-dom entries, esbuild resolved from apps/vscode (0.25.12), fake timers plus a fixed clock, recorded listeners, JSON round-trip microtask delivery both ways, the page copied without its script, the listener-count and id-coverage tests, the single named context-token test, and the exported WEBVIEW_ENTRY. All scenarios from spec item 6 are present. webview/chat.ts is unmodified.
- The environment deviation (installing Vitest's happy-dom on the globals instead of the pragma) is justified. The vscode mock and node:crypto must resolve the Node way.
- Mutation self-check, re-run independently with a temporary test copy that patched the bundle text (since removed): a duplicate document keydown listener failed only the listener-count test. A throw in the message listener failed 28 tests, a throw in the Host click failed "hosts a room", and a console.error failed all 33. The no-error guards work.
- Verified the reported restore bug: chat.ts line 68 sets appliedSharedSettings = '', and renderModelControls() treats the room settings as '\n'. This is pre-existing and left for follow-up.
- Fixes made:
  1. "lets a reviewer allow a command" mounted as the host. It now mounts as reviewerPerson, as the spec's "pending as reviewer" requires.
  2. resetDocument now also clears <html> attributes (spec 4b says to reset document.documentElement).
  3. Added a comment on the remount test recording the known restore gap.
- After the fixes: build-locked.sh passed, `tsc -p apps/vscode --noEmit` is clean, and 33/33 pass in about 0.5 s.
