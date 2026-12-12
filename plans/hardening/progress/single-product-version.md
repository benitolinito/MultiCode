# single-product-version progress
- [x] 1 protocol version.ts + re-export + ./version export
- [x] 2 cli --version + doctor first line
- [x] 3 codex clientInfo.version
- [x] 4 package.json files: private, drop publishConfig/prepack/files; root drop version, add release:prepare; lockfile
- [x] 5 scripts/release-metadata.test.mjs
- [x] 6 scripts/prepare-release.mjs + test
- [x] 7 build + focused tests
- 4: lockfile only drops root 0.4.0 (verified vs npm --package-lock-only in scratch: no diff)
- 2/3: doctor productVersionLine(); tests in cli index.test.ts, codex.test.ts, protocol index.test.ts. next: scripts
- 5/6: scripts/release-metadata.test.mjs, scripts/prepare-release.mjs (+test, real npm e2e in tmp dir). 
- 7: build-locked ok; vitest: cli index/doctor, protocol index, codex, contract, testing, scripts tests pass; oxlint clean on changed files.
## needs-followup
- No bundle smoke test exists yet to assert bundled `--version` == apps/vscode/package.json (spec Tests); belongs to the bundle/CI owner (apps/vscode/scripts or workflow).
- packages/agent-adapters/src/testing/synthetic/codex.ts still records clientInfo.version "0.1.0" (fixture data, informational; not owned).
DONE

## Review
- Checked all of spec Design 1-6 against the diff: version.ts + re-export + ./version subpath; CLI `.version(productVersion)`; doctor first line (bundle via `multicode-cli.mjs` suffix, else source checkout + short sha, silent on git failure); Codex clientInfo fallback; all packages/*/package.json private with no publishConfig/files/prepack (names, 0.1.0 versions, main/exports/bin kept); root version dropped + release:prepare; lockfile only drops root 0.4.0. Implemented as specified.
- prepare-release.mjs: validates everything (x.y.z, greater, Unreleased present/non-empty, no duplicate section, version.ts pattern) before any write; npm spawned without a shell when npm_execpath is npm-cli.js; no commit/tag/push. Tests cover helpers and real-npm e2e (bump, missing, empty, not-greater, usage).
- No caller reads the root package.json version (CI reads apps/vscode/package.json); the extension bundle does not import doctor.ts, so `import.meta.url` is only evaluated in the ESM CLI bundle / tsc build.
- Rebuilt with build-locked.sh; vitest on scripts/{prepare-release,release-metadata,changelog}, cli index + doctor, protocol index, codex: 7 files / 88 tests pass. oxlint clean. `node packages/cli/dist/index.js --version` prints 0.4.18.
- Size rule: version.ts (7 lines) is mandated by the spec (zod-free `./version` subpath) and imported by index.ts; accepted.
- No code changes made in review.
- needs-followup (not owned): packages/cli/src/room/room-state.ts `roomStateWriterVersion = "0.2.0"` is documented as "the same string `multicode --version` prints" and is shown to users in host.ts:152 ("saved by a newer MultiCode (version 0.2.0)"). It is the product version, not the format number (that is currentRoomStateVersion), so it should become `productVersion` (import from @multicode/protocol); writer.version is informational only, so saved state stays resumable. Plus the two follow-ups above (bundle smoke `--version` check; synthetic codex fixture clientInfo).
