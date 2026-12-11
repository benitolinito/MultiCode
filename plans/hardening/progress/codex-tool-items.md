# codex-tool-items progress
- [x] read spec + code
- [x] tools.ts (mcpDisplayName, safePreview moved from claude.ts, compactPreview); claude toolDisplayName maps mcp__s__t
- [x] codex.ts: map fileChange/mcpToolCall/webSearch/dynamicToolCall/imageView/plan to steps; approval paths
- [x] webview render new step kinds
- [x] tests (codex.test.ts, webview)
- [x] build-locked + vitest
## needs-followup
- [x] codex.ts normalizer rewritten (stateful, plural); handleLine + screenApproval(paths) + cwd wired; index.ts exports; old tests adapted to arrays
- [x] codex.test.ts: tool-item table tests + adapter/profile tests; 63 pass
- [x] claude.test MCP name; webview format.ts new kinds (Web search, Delete file, Edit files, View image, moves) + format.test
- [x] webview tsc, build-locked, oxlint OK; focused vitest 128 pass + replay/contract/testing 92 pass. tools.ts 24 lines, imported by claude+codex. DONE

## Review (independent reviewer, wave 9)
- Every part of the spec is implemented (codex-parity-status:codex-tool-items, Design and Tests):
  - The normalizer keeps state and returns an array. Patches are kept for up to 200 items, and steps are tracked as started.
  - parseChanges reads the kind object and its snake_case move_path.
  - patchUpdated starts steps for files it adds.
  - A patch of more than 10 files is one "Edit files" step.
  - Completion maps declined to failed with "Declined", and inProgress to completed.
  - A file-change approval gets title, summary and paths when its item is known. An unknown item's approval is left as Codex sent it.
  - mcpToolCall and dynamicToolCall are mapped, and MCP progress becomes tool output.
  - webSearch, imageView, and plan deltas and completions are mapped. The unmapped item types are listed in a comment.
- tools.ts is 24 lines and imported by claude.ts and codex.ts, so rule (a) is met. The old safePreview in claude.ts is deleted, so rule (b) is met; grep finds no other copies. This is not a consolidation task, so rule (c) does not apply.
- The handleLine refactor keeps the old order: requests that are not approvals still get the unsupported reply, and policy deny or ask works as before. screenApproval now also screens each path from the patch (screenPath resolves relative paths against cwd). Compatibility:
  - Only existing event types are used.
  - The raw approval params are kept, and the extra keys sit in details.
  - The only callers of normalizeCodexMessage are in-repo: index, tests, and generated-types.test, which only checks that it does not throw.
- Webview changes are in format.ts (the split replaced chat.ts). `file` is used only to count distinct edits.
  - Nit, left as is: when a turn has no turn diff, the "Edit files" aggregate step counts as one edited file in activitySummary. Codex sends a turn diff with patches, so the turn diff's file count normally wins.
- Spec gap carried forward: the fixture replay of a real apply_patch and MCP session. The spec ties it to the recorded fixture harness, and per DECISIONS no real output is recorded yet.
- Checks I re-ran:
  - build-locked.sh: OK.
  - vitest on codex, claude, format and generated-types: 145 passed.
  - The other adapter tests (contract, fixtures, policy, redact, replay, versions): 150 passed and 1 expected fail.
  - Webview tsc, both configs: clean.
- No code changes were needed. Verdict: good.
