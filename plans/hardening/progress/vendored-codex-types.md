# vendored-codex-types progress
- [x] 1 scripts/codex-types.mjs (generate, closure, rewrite, index, VERSION, --check, --probe)
- [x] 2 generate src/generated/codex (codex 0.157.0 local)
- [x] 3 package.json script codex:types, .gitattributes
- [x] 4 codex.ts type-only: satisfies, NotificationParams, serverRequestRoute, handledNotifications
- [x] 5 generated-types.test.ts (negative type tests, VERSION==testedThrough, handledNotifications coverage)
- [x] 6 build-locked + vitest + lint; --check exit 0 / drift exit 1
- [~] 7 --probe for minimum (record result; versions.ts not owned -> needs-followup)
- done 1+2: script written; 335 files + index.ts + VERSION (0.157.0) generated; --check exit 0, drift exit 1 verified
- done 3: package.json codex:types, .gitattributes
- done 4: codex.ts typed (Loose<T> key-checked reads, Defaulted<> for serde-default fields, serverRequestRoute + serverRequestRouteFor, handledNotifications); tsc --noEmit clean; deliberate typos caught
- next 5: generated-types.test.ts + codex.test.ts additions
- done 5: tests written; tsc noEmit clean; degrade-to-any verified failing. next 6: build-locked + vitest + lint
- done 6: build-locked ok, vitest 39 pass, oxlint clean, dist/codex.js has no generated import. next 7: probe
- 7: --probe implemented (probeDirectory exported, validated locally against 0.157.0 output: all present). Running `--probe <v>` via npx was DENIED by auto-mode classifier -> owner must run it.
- DONE (status complete apart from the owner-run probe).
## needs-followup
- version-contract (W08, owns versions.ts/versions.test.ts): add test VERSION (src/generated/codex/VERSION = 0.157.0) === agentVersionContracts.codex.testedThrough; run `node packages/agent-adapters/scripts/codex-types.mjs --probe <v>` over published versions to find the minimum (npx download was blocked here).
- codex-parity-status: thread/start sends `effort`, but ThreadStartParams (0.157.0) has no `effort` field (spread props escape excess-property checks), so Codex likely ignores it. Routes to hand over: currentTime/read, account/chatgptAuthTokens/refresh, attestation/generate, item/tool/call, item/tool/requestUserInput, applyPatchApproval, execCommandApproval -> -32601 + agent.error.

## Review
Independent review of the diff, the script and the vendored tree against adapter-tests.md#vendored-codex-types and DECISIONS.md.
- Verified: runtime behaviour unchanged. The approval branch (`serverRequestRouteFor(...) === "approval"`) matches the old `endsWith("/requestApproval")` test for every known and unknown method (no known method ending in /requestApproval is routed elsewhere; `Object.hasOwn` stops prototype keys like `toString`). `unsupportedRequestReply` still declines only mcpServer/elicitation/request. dist/codex.js and dist/codex.d.ts reference nothing in generated/, so the VSIX bundle and published typings are unaffected.
- Verified the three `Defaulted<>` fields against `codex app-server generate-json-schema --experimental` (0.157.0): UserInput text `text_elements` default [], InitializeCapabilities `requestAttestation` default false, PermissionsRequestApprovalResponse `scope` default "turn". All three are optional in the wire schema, so omitting them is valid.
- Verified the negative type tests run under tsc -b (src/**/*.ts includes tests), so the `@ts-expect-error` guards are live.
- Fixed: `roomThreadPolicy` now `satisfies Partial<ThreadStartParams> & Partial<ThreadResumeParams>`; its keys arrive through a spread at both call sites, so previously a misspelled policy key would not have failed to compile.
- Fixed: `--check` ignored the per-file version stamp only implicitly, so any Codex version bump reported all ~337 files as changed and buried the real drift. It now compares files without the stamp line and prints `VERSION <old> -> <new>` separately (still exit 1). Checked: exit 0 against local 0.157.0 (direct and `--from`); `--codex-version 0.158.0` prints only the VERSION line, exit 1; a hand-edited copy prints `changed v2/Turn.ts`, exit 1.
- Rebuilt with build-locked.sh (agent-adapters clean; the remaining errors are in packages/e2e/src/host-resume.test.ts, another task's file). `tsc -p packages/agent-adapters --noEmit` clean; vitest codex.test.ts + generated-types.test.ts 39 passed; oxlint clean on packages/agent-adapters.
- Follow-ups stand as recorded above (VERSION === testedThrough test and the `--probe` run belong to version-contract; thread/start `effort` and the unsupported routes belong to codex-parity-status).
