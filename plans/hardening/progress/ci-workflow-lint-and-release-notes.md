# ci-workflow-lint-and-release-notes progress
- [x] read specs (ci-release.md items, DECISIONS.md)
- [x] scripts/changelog.mjs + scripts/changelog.test.mjs (10 tests pass), vitest include
- [x] .gitignore lines (release-notes.md, out/)
- [x] workflow: lint job (actionlint 1.7.12, pinned sha256), path filters (.github/workflows/**, scripts/**), Extract release notes after Package, multi-path upload, --notes-file
- [x] workflow: idempotency (cancel-in-progress only on PR, release job concurrency, --skip-duplicate on both stores (verified flags in ovsx 1.4.0 / vsce 4.1.1), GitHub Release last, output shipped)
- [x] workflow: test-macos (gating, in release.needs), test-windows (continue-on-error, not in needs)
- [x] actionlint 1.7.12 locally: 0 findings (website.yml needed no change); negative check (needs.bulid) fails as expected
- note: local shellcheck download was denied; CI runner's preinstalled shellcheck covers run: scripts
needs-followup: none. Bundle-smoke-test task should add `smoke` to release.needs and the `vsce ls` step.
DONE

## Review (independent reviewer)
- All four items checked against ci-release.md and DECISIONS.md. Nothing planned is missing. No GitHub settings changes were made. The branch-protection decision is left to the owner.
- workflow-lint: the job matches the Design: pinned 1.7.12, sha256 checked, and no remote script is run. The pinned linux_amd64 sha matches the release checksums file. The darwin tarball in the scratchpad also matches its entry in that file. actionlint 1.7.12 run locally on the current workflows reports nothing (exit 0). The job is not in release.needs.
- release-notes: the notes are extracted after "Package extension". The upload is multi-path with apps/vscode as the common ancestor, `--notes-file release/release-notes.md` is used, and the gh `release/*.vsix` glob does not attach the notes file. `vitest list --filesOnly` picks up scripts/changelog.test.mjs. Both path filters include scripts/**.
- **Fixed:** the changelog.mjs CLI entry check compared `resolve(argv[1])` with `fileURLToPath(import.meta.url)`. Node realpaths the ESM entry URL but not argv[1]. When the script was run through a symlinked path, the CLI did nothing and exited 0, so CI would write an empty release-notes.md and the "fail if the section is missing" guard would not fire. Reproduced with a symlinked repo path. The check now compares realpathSync of both paths. Added a regression test, skipped on win32 because symlinks need privileges there. `npx vitest run scripts/changelog.test.mjs`: 11/11 pass.
- idempotency: cancel-in-progress is true only for pull_request. The release job has its own concurrency group with cancel-in-progress false. The order is stores first (both with --skip-duplicate), then the GitHub Release last. The explanatory comment is present, and no stale `outputs.exists` references remain.
- cross-os: test-macos gates release (needs: [build, test-macos]). test-windows has continue-on-error, sets autocrlf false before checkout, and is not in needs. `--exclude "apps/relay-worker/**"` is confirmed to drop the relay-worker test file (vitest list).
- .gitignore: `out/` matches no tracked files (`git ls-files`).
- Accepted deviation: the path filter is `.github/workflows/**`, so lint also runs when website.yml changes.
- No tsc-covered files were touched, so no rebuild was needed.
