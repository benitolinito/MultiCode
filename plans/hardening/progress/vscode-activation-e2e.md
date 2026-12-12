# vscode-activation-e2e progress
- [x] 1 devDependency @vscode/test-electron (exact) in apps/vscode/package.json + lockfile
- [x] 2 apps/vscode/e2e/run.mjs
- [x] 3 apps/vscode/e2e/harness/package.json + suite.cjs
- [x] 4 workflow job vscode-e2e
- [x] 5 .gitignore apps/vscode/.vscode-test/
- [x] 6 verify (actionlint if available, vitest excludes e2e, vsix files excludes e2e, local run if feasible)
  - 1 done: @vscode/test-electron 3.1.0 exact; lockfile +ora/jszip deps. next: run.mjs
  - 2,3,5 done (run.mjs, harness/, .gitignore). next: local run on stable, then workflow job
  - 4 done: vscode-e2e job (matrix 1.96.0/stable, continue-on-error, not in release.needs, actions/cache@v6 weekly key for stable); actionlint 1.7.12 clean
  - 6 done: local runs pass on 1.96.0 and stable (1.150.0); negatives fail as expected (wrong EXPECTED_VERSION, extra unregistered command, throw in activate); vsce ls has no e2e files; .vscode-test gitignored, local 1.3G cache deleted
- needs-followup: none required. Optional: vitest.config.ts exclude apps/vscode/.vscode-test/** (vitest globs it locally after a run; no *.test.ts found there)
DONE

## Review
- Every Design item in ci-release.md#vscode-activation-e2e is implemented: an exact devDependency (@vscode/test-electron 3.1.0); run.mjs (download with cachePath .vscode-test, CLI install into a temp extensions dir, runTests with temp user-data and workspace); a harness manifest with no main and no activation events; suite.cjs with the version, activate/isActive, every-contributed-command and chatView.focus checks; the vscode-e2e job (matrix 1.96.0/stable, fail-fast false, continue-on-error, not in release.needs, .vscode-test cache keyed by version with a weekly key for stable, EXPECTED_VERSION from needs.build.outputs); and the .gitignore entry.
- The lockfile is in sync: `npm install --package-lock-only` on a scratch copy of the manifests gives a byte-identical package-lock.json, so `npm ci` and the "lockfile unchanged" check still pass. The only change to an existing entry is util-deprecate losing `optional` (it is now a required dev dependency through jszip). That is correct.
- test-electron 3.1.0 adds its default --extensions-dir and --user-data-dir only when they are absent (getProfileArguments/hasArg), and the CLI uses reuseMachineInstall. So the scratch directories are the ones in use, and the suite's extensionPath check enforces this.
- actions/cache@v6 exists upstream (v6.1.0). actionlint 1.7.12 passes on the workflow. YAML only, no shellcheck: that binary is not available here.
- run.mjs and suite.cjs pass `node --check`. Usage errors and a missing VSIX exit with code 2. `vsce ls` lists no e2e files. The VSIX `files` allowlist leaves out e2e/. oxlint already ignores apps/vscode/e2e/**. vitest matches only *.test.ts, so nothing here runs. tsc includes only src/**. The 17 contributed commands have no `_`-prefixed (internal) ids, which getCommands(true) would hide, and their registration is not gated by platform, so Linux CI should behave the same as the local runs.
- File-size rule: suite.cjs is under 50 lines, but the spec names it and it has to be a separate file because it is VS Code's extensionTestsPath. This is acceptable.
- Not verified, because it needs a push: the scratch-branch CI run of both matrix legs. The implementer's local runs on 1.96.0 and stable, plus the negative cases, stand in for it.
- No changes were needed. Verdict: good.
