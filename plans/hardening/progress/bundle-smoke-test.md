# bundle-smoke-test progress

- [x] 1. scripts/smoke-vsix.mjs (steps a-g, files-allowlist mode for `.`)
- [x] 2. folded into smoke-vsix.mjs (`--load-extension` self-spawn) per <50-line file rule; no scripts/smoke/ file
- [x] 3. apps/vscode/package.json `package` script inserts smoke step
- [x] 4. workflow: vsce ls step, smoke matrix job, smoke-windows job, e2e bundle leg, release.needs += smoke
- [x] 5. tests at scripts/smoke/smoke-vsix.test.mjs (13 pass); real run passes on apps/vscode and on an extracted VSIX; negatives (missing chat.js, .map/.env, no createRequire banner) fail as expected
- [x] 6. actionlint/shellcheck not installed locally (CI workflow-lint job checks it); YAML parses (js-yaml), jobs/needs verified; vitest scripts/ 65 pass; e2e vs bundle 21 pass (20 s); smoke passes on Node 22.23 and 26.10 (22.5.0 not available locally, CI leg covers it)

needs-followup: none. Build job timeout 20->25 min for the e2e bundle leg.
DONE

## Review

Independent review against ci-release.md#bundle-smoke-test, plan.json and DECISIONS.md.

- All Design items are present: steps a-g, the files-allowlist mode for `.`, the `package` script hook, the `vsce ls` step, the bundled-CLI e2e leg (Linux build job; the harness resolves MULTICODE_E2E_CLI against the repo root), the `smoke` matrix (ubuntu x 22.5.0/lts/current, macOS x 22, fail-fast off), the separate non-gating `smoke-windows` job, and `release.needs: [build, test-macos, smoke]`. The deviations (load-extension folded in per the <50-line rule, the test location, e2e as a build-job step) are reasonable. Shipped code is unchanged, so there is no wire or saved-state impact.
- Re-verified locally: smoke passes on apps/vscode (`.`) and on a VSIX packed to the scratchpad with `vsce package --out` and unzipped. Without the createRequire banner the CLI fails (at step c, since the bundle needs `require` at load time). The YAML parses and the job graph is as intended. oxlint is clean.
- **Fixed (correctness):** the entry-point guard compared `resolve(argv[1])` with `import.meta.url`. Node realpaths the main module, so running the script through a symlinked path (for example a checkout under /tmp on macOS) ran no steps and **exited 0**, a silent false pass for a release gate. The guard now compares realpaths (`isMain()`). Added a regression test that runs the script through a symlinked directory; it is skipped on win32. 14/14 tests pass.
- Not changed (note only): `listFiles` skips node_modules even in unpacked-VSIX mode, so a VSIX packed with dependencies would not have node_modules checked against the deny list. With `--no-dependencies` this cannot happen today.
- Not verifiable locally: Node 22.5.0, the Windows leg, and actionlint. The CI jobs cover these.
