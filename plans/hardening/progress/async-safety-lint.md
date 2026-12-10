# async-safety-lint progress

- [x] 1. Installed oxlint@1.97.0 + oxlint-tsgolint@7.0.2009 exact devDeps; lockfile additive only, has darwin/linux/win32 binaries for both
- [x] 2. .oxlintrc.json (all categories off, typescript/no-floating-promises error, ignoreVoid true, ignoreIIFE false)
- [x] 3. root "lint": "tsc -b && oxlint --type-aware --deny-warnings packages apps"
- [x] 4. CI Lint step after Type-check (npm run lint) + .oxlintrc.json in push/PR path filters
- [x] 5. Probes in packages/cli (.ts/.tsx), apps/vscode/src, apps/vscode/src/webview, apps/relay-worker/src and /test all reported -> every tsconfig resolves
- [x] 6. Triage: 0 findings on branch (code already voids fire-and-forget calls); no source edits needed
- [x] 7. Cross-package probe (inspectRepository from @multicode/workspace, in cli and vscode) reported; probes removed; lint exit 0
- [x] 8. No TS changed -> no vitest/typecheck impact; YAML/JSON validated

DONE.

## needs-followup
(none)

## Review

Independent review: no changes needed.

- Design items 1-5 check out against ci-release.md#async-safety-lint. The devDeps are pinned exactly. The .oxlintrc.json categories, rule options and ignorePatterns match the spec word for word. The lint script builds first. The CI Lint step comes after Type-check, and .oxlintrc.json is in both path filters. Item 6 (the fallback) was not needed.
- The lockfile diff only adds entries (one changed line, the hunk header context). `npm ls` resolves oxlint 1.97.0 and oxlint-tsgolint 7.0.2009 (deduped). The peers oxlint-tsgolint and vite-plus are optional. Platform binaries for darwin, linux and win32 are present for both tools, so `npm ci` should work on the macOS and Windows jobs. oxlint's engines field (^20.19 || >=22.12) only produces an npm warning on the Node 22.5.0 smoke legs, and lint runs only in the build job (Node 22).
- I rebuilt with build-locked.sh, then ran `oxlint --type-aware --deny-warnings packages apps`. It exited 0. The JSON report showed 134 files, which equals the git-tracked lintable files under packages/ and apps/ (excluding .d.ts and e2e), with 1 rule and 0 diagnostics.
- My own probes were all reported:
  - an un-awaited `expect(p).resolves` in a session-core test file
  - a cross-package `discardFileChanges` from @multicode/workspace, called in room-client
  - a non-voided async IIFE and a `.then` with no rejection handler in apps/vscode/src/webview
  - floating promises in apps/relay-worker/src, apps/relay-worker/test, and a cli .tsx file
  All probes are removed, and the final lint exits 0.
- DECISIONS.md has no entry for this item. No TS sources changed, so runtime, wire format and saved state are unaffected.
