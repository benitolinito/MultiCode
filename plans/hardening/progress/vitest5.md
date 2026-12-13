# vitest5 progress
Dependabot PR #9 (vitest 4.1.11 -> 5.1.2), branch `vitest5-fix` (local, not pushed).

## Why CI failed
- "Test and package VSIX", "Unit tests (macos-latest)" and "Unit tests (windows-latest)" all failed at typecheck with the same error:
  `apps/vscode/src/test-fixtures/happy-dom.ts(12,48): error TS2307: Cannot find module 'vitest/environments'`.
- Vitest 5 removed the deprecated `vitest/environments` entrypoint (migration guide, "Removed Deprecated Entrypoints"). `builtinEnvironments` and `populateGlobal` are now exported from `vitest/runtime`. The `environments.d.ts` file still ships in the package, but `exports` no longer maps it.

## What changed
- Merged main (238a418) into the Dependabot branch. package-lock.json merged without conflicts, and `npm ci` accepts it.
- `installHappyDom` imports `builtinEnvironments` from `vitest/runtime`. Same object, same `setup`/`teardown` contract. That is the only code change.
- No config change. `vitest.config.ts` already sets `extends: true` on the unit project, which is now the default. `packages/e2e/vitest.config.ts` is a referenced file without its own `projects`, so the new nested-projects rule does not apply.
- No CHANGELOG entry. vitest is a dev dependency, so users see no change.

## Migration guide audit (Vitest 4 -> 5)
- Node >= 22.12 and Vite >= 6.4: CI uses Node 22 (latest 22.x) for every job that runs vitest. vite resolves to 8.4.1. Local Node is 22.23.3.
- `clearMocks` now defaults to true. The full suite passes under the new default, so no test relied on call history carrying across tests. I did not set it back to false.
- No uses of `test.sequential`/`describe.sequential`, `toThrow("")`, `VITEST_POOL_ID`/`VITEST_WORKER_ID`, `toHaveTextContent`, `bench`, `Temporal`, or the other removed entrypoints (`vitest/coverage`, `/reporters`, `/snapshot`, `/runners`, `/suite`, `/mocker`). All tests pass, so no `vi.mock` call sits in a nested scope and no async assertion is left unawaited.
- Reporters: no JSON or JUnit reporter or `--outputFile` is used, so the move to `.vitest/` changes nothing. The `coverage.reporter` setting is for coverage reports, not test reporters.
- CLI: the workflows call `npm test`, `npx vitest run`, `npx vitest run packages/e2e` and `npx vitest run --project unit <files>` (agent-drift). `scripts/compat-cross.mjs` and `scripts/deploy-relay.mjs` call `vitest run <paths>`. All of these run from the repo root and use flags that still exist. Config files are no longer looked up from parent directories, but nothing runs vitest from a subdirectory.
- Peers: wrangler's `@cloudflare/workers-utils` declares `vitest: ^4.1.0 || ^5.0.0` and dedupes to 5.1.2. No `@vitest/*` add-on packages (coverage, ui, browser) are installed, so there is nothing else to move to the new major.

## Checks
- `npm ci`: ok.
- `sh plans/hardening/build-locked.sh`: ok.
- `npm run typecheck`: ok (it failed before the fix, as in CI).
- `npm run lint`: ok.
- `npx vitest run --maxWorkers=3`: 126 files passed, 6 skipped; 2467 tests passed, 1 expected fail, 60 skipped, 1 todo. 6 skipped files matches earlier gate runs (live and binary suites).
- `npx vitest run apps/vscode/src/chat-webview.dom.test.ts` (the only user of the fixture): 35 passed.

## Follow-ups
- Root `package.json` still says `engines.node >=22.5`. Running the tests now needs 22.12 (oxlint already did). The published packages keep 22.5, because vitest is dev only. If you want the root to state the dev requirement, bump it to `>=22.12`.
- The Windows job was not run locally. It failed on the same typecheck error, so it should pass now.
- Push `vitest5-fix` to the Dependabot branch, or open a new PR from it, to let CI confirm.
