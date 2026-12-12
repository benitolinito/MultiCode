# Hardening spec: ci-release

Validated (design + adversarial challenge). Status per item is the decision field.

## workflow-lint: Lint the workflow files with actionlint (and shellcheck) in CI, landed first so every later workflow edit in this cluster is checked

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** .github/workflows/build-vscode-extension.yml, .github/workflows/website.yml

**Rationale.** New item. Almost every item in this cluster edits .github/workflows/build-vscode-extension.yml: new jobs, `needs`, concurrency expressions, matrix expressions, multi-line `run` blocks and the release job, which holds id-token: write. A typo in the release job (a bad `needs` reference, a wrong `steps.x.outputs` name, an unquoted glob) only shows up on the next real version bump, when it either skips publishing or half-publishes. actionlint statically checks expressions, job references, `needs` outputs, matrix keys and runner labels, and runs shellcheck on `run:` scripts. It is the only cheap guard for the part of this cluster that cannot be exercised before a release. Alternative considered: a `dry_run` workflow_dispatch input on the release job (proposed in release-idempotency). Rejected: it adds a second code path to the most privileged job and still does not exercise the real publish commands.

**Design.** 1) In build-vscode-extension.yml, add a job `workflow-lint` (name: "Lint workflows"), ubuntu-latest, timeout 5 min. Steps: checkout (persist-credentials false); download actionlint at a pinned version with its published checksum verified (`bash <(curl ...download-actionlint.bash) <version>` is NOT used because it executes remote code; download the release tarball, `sha256sum -c`, extract); run `./actionlint -color` (it picks up all of .github/workflows and uses the runner's preinstalled shellcheck).
2) Add `.github/workflows/website.yml` to the files actionlint checks automatically (it checks the whole directory); fix any findings it reports in the existing workflows in the same PR. Fixes must be minimal: quoting, not restructuring.
3) Not in `release.needs`: build already gates release, and actionlint findings on main should be visible but a style-only shellcheck warning must not block a release. Use `-ignore` sparingly for shellcheck info-level findings if needed.

**Compatibility.** CI only. Nothing shipped changes.

**Tests.** The job passes on the PR. Negative check before merging: temporarily reference `needs.bulid.outputs.extension-version` in the release job and confirm actionlint fails.

## release-notes-from-changelog: Publish the CHANGELOG section as the GitHub release notes, generated after packaging, and add the shared scripts/ test and CI plumbing

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:workflow-lint
- **Files:** scripts/changelog.mjs, scripts/changelog.test.mjs, vitest.config.ts, .github/workflows/build-vscode-extension.yml, .gitignore

**Rationale.** Valid. `--generate-notes` lists PR titles, while apps/vscode/CHANGELOG.md has good per-version sections (verified: `## Unreleased`, then `## 0.4.18`, `## 0.4.17`... with bare version headings). The spec's approach is better than the reviewer's awk: extraction runs in the build job, the notes travel in the artifact, and the release job keeps no checkout. One correction: the spec generated apps/vscode/release-notes.md 'after tests', i.e. BEFORE `Package extension`, and declared no dependency on the allowlist. While .vscodeignore is still a denylist, that file would be packed into the VSIX and shipped to every user. It must be generated after the Package step. This item also lands first among the scripts/ items, so it owns the shared plumbing: the vitest include and the `scripts/**` CI path filter. Tests are written as .test.mjs, because the root typecheck never covers scripts/ and an un-typechecked .test.ts gives false confidence.

**Design.** 1) New scripts/changelog.mjs (plain Node, no deps) exporting `changelogSection(markdown, version)`: normalize CRLF to LF, find the line that equals `## <version>` after trim (exact match, so 0.4.1 never matches 0.4.18), return the trimmed text up to the next line starting with `## `, or null if missing or empty. CLI form: `node scripts/changelog.mjs section <version> [file]` prints the section to stdout or exits 1 with `CHANGELOG.md has no section for <version>`.
2) Build job, AFTER `Package extension` and before `Upload VSIX`: step `Extract release notes` with `env: EXTENSION_VERSION: ${{ steps.extension-version.outputs.version }}` running `node scripts/changelog.mjs section "$EXTENSION_VERSION" apps/vscode/CHANGELOG.md > apps/vscode/release-notes.md`. Upload-artifact `path` becomes a multi-line list: `apps/vscode/multicode-vscode-*.vsix` and `apps/vscode/release-notes.md` (common ancestor apps/vscode, so both land at the artifact root; keep if-no-files-found: error). Add `apps/vscode/release-notes.md` to .gitignore.
3) Release job: replace `--generate-notes` with `--notes-file release/release-notes.md`.
4) scripts/changelog.test.mjs: section found; last section with no following heading; missing version; prefix collision (0.4.1 vs 0.4.18); CRLF input; heading present but empty body returns null.
5) Shared plumbing: vitest.config.ts include gains "scripts/**/*.test.mjs"; both path filters in build-vscode-extension.yml gain "scripts/**".

**Compatibility.** Release presentation only. Every existing version through 0.4.18 has a section, so no current build fails. The VSIX contents are unchanged because the notes file is created after packaging.

**Tests.** scripts/changelog.test.mjs runs in `npm test`. The build step runs on every PR, so the generated notes can be inspected in the uploaded artifact before any release. After the allowlist lands, `vsce ls` confirms release-notes.md is not packed.

## single-product-version: One product version: a committed `productVersion` constant checked against apps/vscode/package.json by a test, a release:prepare script, and private internal packages

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:release-notes-from-changelog
- **Files:** packages/protocol/src/version.ts, packages/protocol/src/index.ts, packages/protocol/package.json, packages/cli/src/index.ts, packages/cli/src/doctor.ts, packages/agent-adapters/src/codex.ts, scripts/release-metadata.test.mjs, scripts/prepare-release.mjs, scripts/prepare-release.test.mjs, package.json, package-lock.json, packages/agent-adapters/package.json, packages/cli/package.json, packages/relay/package.json, packages/room-client/package.json, packages/session-core/package.json, packages/workspace/package.json

**Rationale.** Confirmed: the CLI hard-codes `.version("0.2.0")` (packages/cli/src/index.ts:27), Codex clientInfo reports 0.1.0 (codex.ts:367), the root package.json says 0.4.0, and all packages say 0.1.0 with publishConfig/prepack/files for an npm publish that never happens. The committed-constant design beats the reviewer's esbuild `--define`, because git-cloned CLIs run the tsc build and would otherwise report a different number, and those lagging hosts are the ones that most need an accurate version in bug reports and, later, in hello clientVersion/hostVersion. Corrections to the spec: (a) it uses scripts/changelog.mjs but declared no dependency on the item that creates it; (b) the test is .test.mjs, matching the shared plumbing; (c) for source checkouts the version alone is ambiguous, because every commit after a release reports that release, so doctor also prints the short commit when it can find one. The private:true assertion is kept minimal (private only), since its only job is to stop publishConfig from creeping back.

**Design.** 1) New packages/protocol/src/version.ts: `export const productVersion = "0.4.18";` with no imports. Re-export it from packages/protocol/src/index.ts. Add the subpath "./version": {"types": "./dist/version.d.ts", "import": "./dist/version.js"} to packages/protocol/package.json exports, following the existing ./pipe pattern, so zod-free consumers (webview, Worker) can import it later.
2) packages/cli/src/index.ts: `.version(productVersion)`. packages/cli/src/doctor.ts: first line `MultiCode <productVersion> (bundled with the VS Code extension | source checkout <short sha>)`. Detect the bundle with `import.meta.url.endsWith("multicode-cli.mjs")`. For a source checkout, run `git -C <dir of this file> rev-parse --short HEAD` and omit the sha silently on any failure.
3) packages/agent-adapters/src/codex.ts:367: clientInfo.version = productVersion.
4) New scripts/release-metadata.test.mjs: read packages/protocol/src/version.ts with a regex (no TS import needed) and assert it equals apps/vscode/package.json version; assert changelogSection(CHANGELOG, version) is non-null (imports scripts/changelog.mjs); assert every packages/*/package.json has private:true and no publishConfig.
5) New scripts/prepare-release.mjs, exposed as root script "release:prepare": "node scripts/prepare-release.mjs" and run as `npm run release:prepare -- 0.4.19`: (a) validate strict x.y.z and that it is greater than the current version; (b) refuse if `## Unreleased` is missing or empty; (c) run `npm version <v> --workspace multicode-vscode --no-git-tag-version` (updates apps/vscode/package.json and package-lock.json), spawned with process.execPath plus npm's CLI path from `process.env.npm_execpath` when present so Windows needs no shell; (d) rewrite version.ts; (e) rename `## Unreleased` to `## <v>` without adding a new empty Unreleased heading (the CHANGELOG ships to the Marketplace); (f) print the changed files and a suggested `git commit -m "release: v<v>"`; never commit, tag or push. Pure helpers (bumpCheck, renameUnreleased) are exported for unit tests.
6) packages/{agent-adapters,cli,protocol,relay,room-client,session-core,workspace}/package.json: add "private": true; remove publishConfig, scripts.prepack and `files`. Keep main, exports, bin and the internal 0.1.0 versions (workspace deps reference them exactly). Root package.json: remove "version"; add the release:prepare script.
7) Hand-off: protocol-evolution uses productVersion for hello clientVersion/hostVersion; relay-deploy-guard does not depend on it.

**Compatibility.** `multicode --version` changes from 0.2.0 to the product version; nothing parses it (doctor only calls --version on git and the agents). Codex clientInfo.version changes; informational only. Git-cloned CLIs pick it up on their next pull and build. private:true only blocks `npm publish`, so `npm link --workspace @multicode/cli` and `setup:cli` keep working. package-lock changes only in the root version and the packages' private flags.

**Tests.** release-metadata.test.mjs in `npm test` (fails when version.ts or the CHANGELOG section is forgotten). scripts/prepare-release.test.mjs runs the pure helpers plus an end-to-end run on a temporary copy of the three files: bump, missing Unreleased, empty Unreleased, non-increasing version. Manually: `npm link --workspace @multicode/cli` with npm_config_prefix set to a scratch dir, then `multicode --version` and `multicode doctor` (shows 'source checkout <sha>'). The bundle smoke test asserts the bundled `--version` equals package.json.

## vsix-allowlist-and-output-dir: Give esbuild sole ownership of apps/vscode/dist, move bundling into a script, and ship an explicit `files` allowlist (delete .vscodeignore)

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/tsconfig.json, apps/vscode/package.json, apps/vscode/scripts/bundle.mjs, apps/vscode/.vscodeignore, .gitignore, .github/workflows/build-vscode-extension.yml

**Rationale.** Verified: the 0.4.18 VSIX contains 11 unused tsc outputs (agent-sign-in.js, cli.js, file-link.js, ... and the stale collaboration-runtime.js), and apps/vscode/tsconfig.json has outDir dist, so tsc and esbuild both write dist/extension.js. Verified in node_modules/@vscode/vsce/out/package.js collectFiles (vsce 3.9.2): `files` is only honoured when no .vscodeignore exists, so .vscodeignore must be deleted. Moving the tsc outDir to out/, rather than moving the bundles, is the right call: main (./dist/extension.js), cli.ts:30 (dist/multicode-cli.mjs), chat-view.ts:235-236 (media/multicode-square.svg, dist/webview/chat.js) and chat-view.test.ts all stay as they are, and nothing reads apps/vscode's tsc output (the webview tsconfig is noEmit; no other project references apps/vscode). Corrections to the spec: (1) running tsc via `node_modules/.bin/tsc(.cmd)` with spawnSync shell:false fails on Windows, because Node refuses to spawn .cmd files without a shell. TS 7 ships bin/tsc as a plain Node ESM shim, and package exports hide it from require.resolve, so spawn `process.execPath` with `<repoRoot>/node_modules/typescript/bin/tsc`. (2) The chat.ts comment needs no change (the path is unchanged), so that file leaves the list. (3) Use a generic `out/` .gitignore entry.

**Design.** 1) apps/vscode/tsconfig.json: outDir "out", tsBuildInfoFile "out/.tsbuildinfo". Root .gitignore: add `out/`.
2) New apps/vscode/scripts/bundle.mjs using only the esbuild JS API. Flags: `--dev` (linked sourcemaps), `--watch` (esbuild context.watch, no clean), `--only <webview|extension|cli>`, `--no-tsc`. Steps: (a) unless `--only webview` or `--no-tsc`, run `spawnSync(process.execPath, [join(repoRoot, 'node_modules/typescript/bin/tsc'), '-b'], {cwd: repoRoot, stdio: 'inherit'})` and exit non-zero on failure. This builds the @multicode/* dist/ that esbuild resolves through package exports, so `npm run package` can no longer bundle stale package code. (b) Unless --watch or --only, `rmSync('dist', {recursive: true, force: true})`, which also clears stale tsc files in existing checkouts. (c) Three builds with today's outputs: webview src/webview/chat.ts → dist/webview/chat.js (iife, target es2022); extension src/extension.ts → dist/extension.js (platform node, cjs, external vscode, target node20, the Node of the VS Code 1.96 extension host at the engines floor); cli ../../packages/cli/src/index.ts → dist/multicode-cli.mjs (platform node, esm, target node22.5 per engines, alias react-devtools-core → absolute path of src/ink-devtools-shim.ts, same createRequire banner). Write each metafile to out/bundle-meta.json (never shipped).
3) apps/vscode/package.json scripts: "build": "tsc -b" (unchanged); "build:webview": "node scripts/bundle.mjs --only webview"; "bundle": "node scripts/bundle.mjs"; "bundle:dev": "node scripts/bundle.mjs --dev"; "package": "npm run bundle && vsce package --no-dependencies" (bundle-smoke-test inserts the smoke step); "clean": "tsc -b --clean && node -e \"require('fs').rmSync('dist',{recursive:true,force:true})\"".
4) apps/vscode/package.json gains "files": ["dist/extension.js", "dist/multicode-cli.mjs", "dist/webview/chat.js", "media/**", "LICENSE", "SUPPORT.md", "CHANGELOG.md"]. vsce always adds package.json and README.md. Explicit file names, rather than dist/**, keep dev sourcemaps out. Delete apps/vscode/.vscodeignore. PRODUCT.md, DESIGN.md, .impeccable, src, scripts, out, e2e and release-notes.md are excluded because they are not listed.
5) Build job: after `Package extension`, add a step `npx vsce ls --no-dependencies` (working-directory apps/vscode) so the packed file list is in the log.

**Compatibility.** Runtime paths are unchanged, so installed extensions, resumed rooms after an update, and `multicode.executable` behave as before. The cli.ts development fallback (../../packages/cli/dist/index.js) is untouched. The VSIX shrinks by the unused tsc files only. Developers who ran F5 against tsc's dist/extension.js must bundle first (stale-docs-and-launch-json adds the preLaunchTask). The target change (esnext → node20 / node22.5) can only lower syntax; esbuild fails the build rather than emit something it cannot lower.

**Tests.** `npx vsce ls --no-dependencies` lists exactly: package.json, README.md, CHANGELOG.md, LICENSE, SUPPORT.md, 3 media files, 3 dist files. Run `npm run package -w multicode-vscode` from a clean clone (no apps/vscode/dist or out) on macOS, and once on Windows if available, to exercise the tsc spawn. Diff dist/extension.js and dist/multicode-cli.mjs sizes against today's (≈1.14 MB / 4.95 MB) to spot accidental bundling changes. Install the VSIX locally, then host and join a room. chat-view.test.ts passes unchanged; the bundle smoke test then guards the allowlist on the extracted VSIX.

## bundle-smoke-test: Smoke-test the shipped artifact: run the bundles extracted from the VSIX on Linux and macOS (gating) and Windows (non-gating), on the minimum and current Node, and gate release on it

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:vsix-allowlist-and-output-dir, ci-release:single-product-version
- **Files:** scripts/smoke-vsix.mjs, scripts/smoke/load-extension.cjs, apps/vscode/package.json, .github/workflows/build-vscode-extension.yml

**Rationale.** Confirmed: CI tests tsc output and the release job publishes the esbuild bundles untested. The spec's design is stronger than the reviewer's `--help` check: it tests files inside the packaged VSIX, exercises the ws/createRequire path via `relay serve` (verified: the Node relay logs a JSON `relay.listening` line on stdout via console.log, and parsePort accepts 0) and `room create --dry-run` (verified: it skips agent auth and returns after git checks), and runs on the user's own Node across OSes. Changes: (1) Instead of a matrix with `continue-on-error` on the Windows leg, Windows becomes a separate job left out of release.needs. How a failing continue-on-error matrix leg propagates to `needs` is easy to get wrong, and a separate job is unambiguous and gives a stable check name for a future ruleset. (2) The script also asserts what must NOT be in the VSIX (*.map, *.ts, *.tsbuildinfo, .env*, out/, scripts/, e2e/, release-notes.md), plus media/multicode-square.svg, which the webview loads (chat-view.ts:235). A missing or extra file then fails here, not in users' editors. (3) It depends on single-product-version so the `--version` assertion is strict from day one, with no temporary branch.

**Design.** 1) New scripts/smoke-vsix.mjs (plain Node, no deps): `node scripts/smoke-vsix.mjs <extensionRoot>`. Each step has a 20 s timeout, FORCE_COLOR=0 and NO_COLOR=1, and a clear message; exit 1 on the first failure. Steps:
   a. Read <root>/package.json. Assert main, icon, dist/multicode-cli.mjs, dist/webview/chat.js and media/multicode-square.svg exist. Walk the tree and fail on any file matching the deny patterns above.
   b. Run `node scripts/smoke/load-extension.cjs <root>/<main>`. It injects a stub `vscode` module through Module._resolveFilename plus require.cache. The stub is a callable, constructible deep Proxy. It requires the bundle and asserts that activate and deactivate are functions.
   c. `node <root>/dist/multicode-cli.mjs --version`: stdout.trim() must equal package.json version.
   d. `--help` and `doctor --help` exit 0 with non-empty output.
   e. Spawn `relay serve --host 127.0.0.1 --port 0`, parse the stdout JSON line with event `relay.listening` for the port, GET /health and expect ok:true, then kill the process and expect exit within 5 s.
   f. In a temp dir: `git init`, then `git -c user.name=smoke -c user.email=smoke@example.invalid commit --allow-empty -m init`. Run `room create --dry-run` with that cwd and HOME/USERPROFILE pointed at another temp dir; expect exit 0. Clean up in finally.
   g. Compile dist/webview/chat.js with `new vm.Script(source)` without running it.
2) apps/vscode `package` script: "npm run bundle && node ../../scripts/smoke-vsix.mjs . && vsce package --no-dependencies". The deny-pattern walk only checks shipped paths when run against `.`: restrict it to the `files` allowlist entries in that mode.
3) Workflow:
   - Job `smoke` (name: "Smoke-test VSIX (${{ matrix.os }}, Node ${{ matrix.node }})"), needs build, fail-fast false, matrix include: ubuntu-latest × [22.5.0, lts/*, current], macos-latest × 22. Steps: checkout with sparse-checkout `scripts` (persist-credentials false); setup-node matrix.node; download-artifact into ./artifact; extract with shell bash `mkdir vsix && unzip -q artifact/*.vsix -d vsix`; `node scripts/smoke-vsix.mjs vsix/extension`.
   - Job `smoke-windows` (name: "Smoke-test VSIX (windows-latest, Node 22)"), needs build, continue-on-error: true, same steps but extract with `7z x -ovsix artifact/*.vsix` (7-Zip is preinstalled on Windows runners). Not in release.needs until it has been green for about 2 weeks; then add it.
   - release.needs: add `smoke`.

**Compatibility.** CI and local packaging only; nothing changes in shipped code. Release gets one more gate. The Windows job is visible but cannot block a release.

**Tests.** Run the script locally against apps/vscode after the allowlist and version items land; all steps pass. Negative checks before merging, each on a scratch branch: remove `dist/webview/chat.js` from `files` (step a fails on the extracted VSIX); drop the createRequire banner (step e fails); add `dist/**` to files with a dev bundle present (deny pattern *.map fails). Confirm all matrix legs and the Windows job run on the PR.

## vscode-activation-e2e: Install the packaged VSIX into real VS Code (1.96.0 and stable) in CI and assert that it activates and registers every contributed command

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** ci-release:vsix-allowlist-and-output-dir
- **Files:** apps/vscode/e2e/run.mjs, apps/vscode/e2e/harness/package.json, apps/vscode/e2e/harness/suite.cjs, apps/vscode/package.json, package-lock.json, .gitignore, .github/workflows/build-vscode-extension.yml

**Rationale.** Valid. A stubbed-vscode require cannot catch activation-time throws, missing command registrations, calls to newer VS Code APIs on the 1.96 floor, or Node-20-only runtime problems in the 1.96 extension host (esbuild's target lowers syntax but not missing runtime APIs). The extension auto-publishes to every user, so this is the right guard. activate() (extension.ts:953) registers commands synchronously and swallows the async restore/migrate errors into warning messages, so asserting registration plus isActive is meaningful. Changes: (1) Drop the assumed conflict risk; the harness depends only on the allowlist (for the artifact), not on the smoke job. (2) Cache the VS Code downloads (.vscode-test) so the job is not dominated by downloads and is less flaky. (3) Assert the activated extension's version equals the VSIX version, so the job is known to test the artifact and not some other install.

**Design.** 1) apps/vscode devDependency @vscode/test-electron (exact version).
2) apps/vscode/e2e/run.mjs <vscodeVersion> <vsixPath>: downloadAndUnzipVSCode(version, {cachePath: '.vscode-test'}); install the VSIX into a temp extensions dir with the CLI from resolveCliArgsFromVSCodeExecutablePath plus `--install-extension <vsix> --extensions-dir <tmp>`; then runTests({vscodeExecutablePath, extensionDevelopmentPath: e2e/harness, extensionTestsPath: e2e/harness/suite.cjs, launchArgs: ['--extensions-dir', tmp, '--user-data-dir', tmpUser, '--disable-workspace-trust', '--skip-welcome', tmpWorkspace]}).
3) e2e/harness/package.json: a minimal manifest (engines ^1.96.0, no activation events, no main). e2e/harness/suite.cjs exports run(): get 'benitolinito1.multicode-vscode', assert packageJSON.version equals process.env.EXPECTED_VERSION, await ext.activate(), assert isActive. Assert every id in packageJSON.contributes.commands is in await vscode.commands.getCommands(true). Execute 'multicode.chatView.focus' and assert it resolves. No room is hosted, so no network is used beyond the VS Code download.
4) Workflow job `vscode-e2e` (name: "VS Code e2e (${{ matrix.vscode }})"): needs build, ubuntu-latest, matrix vscode [1.96.0, stable], continue-on-error: true, NOT in release.needs. Steps: checkout, setup-node 22 with npm cache, npm ci, download the VSIX artifact, actions/cache for apps/vscode/.vscode-test keyed on matrix.vscode (stable keyed by week), then `xvfb-run -a node apps/vscode/e2e/run.mjs ${{ matrix.vscode }} artifact/*.vsix` with EXPECTED_VERSION from needs.build.outputs. Promote it to release.needs after a few weeks of green runs.
5) .gitignore: apps/vscode/.vscode-test/. e2e/ stays out of vitest (no *.test.ts) and out of the VSIX (not in `files`).

**Compatibility.** CI only; e2e/ never ships.

**Tests.** The job is the test. Before merging, on a scratch branch: throw in activate (job fails); remove one registerCommand (command-registration assertion fails); confirm both matrix legs run.

## release-idempotency: Make a release resumable: never cancel a run on main, publish to each store with --skip-duplicate, and create the GitHub Release last as the 'fully shipped' marker

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:release-notes-from-changelog, ci-release:workflow-lint
- **Files:** .github/workflows/build-vscode-extension.yml

**Rationale.** Confirmed bug: workflow concurrency is `vscode-extension-${{ github.ref }}` with cancel-in-progress: true, so a second push to main can cancel the first mid-release. The GitHub Release is created first and is the only idempotency key, so if Open VSX or Marketplace publishing fails or is cancelled afterwards, every rerun sees exists=true and skips both stores forever. The spec's fix is right in shape, but its per-store pre-checks (`vsce show --json` parsing, an Open VSX curl) are a second source of truth that can disagree with the store; the Marketplace gallery query in particular lags after publish. Simpler and authoritative: vsce has `--skip-duplicate` (verified in node_modules/@vscode/vsce/out/publish.js: it checks the gallery's versions and also treats a 409 on upload as already published), and ovsx publish has the same flag. So each store decides for itself, and the only gate kept is 'GitHub Release exists', which, created last, now means everything shipped. The spec's `dry_run` workflow input on the privileged release job is dropped; workflow-lint covers static mistakes.

**Design.** 1) Workflow-level concurrency: keep the group; set `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`. Release job: `concurrency: { group: vscode-release, cancel-in-progress: false }`.
2) Release job steps, in order:
   a. Download artifact (unchanged).
   b. 'Check release state': `gh release view v$V` → output shipped=true|false.
   c. 'Publish to Open VSX' if shipped == 'false': unchanged OVSX_PAT skip logic, then `npx --yes ovsx@1.4.0 publish release/*.vsix --pat "$OVSX_PAT" --skip-duplicate`.
   d. 'Publish to the Visual Studio Marketplace' if shipped == 'false': `npx --yes @vscode/vsce@4.1.1 publish --packagePath release/*.vsix --oidc --skip-duplicate`.
   e. 'Publish GitHub Release' if shipped == 'false': `gh release create` with --target "$GITHUB_SHA", --notes-file (from release-notes-from-changelog) and --latest. It runs last.
3) Add a comment above the steps explaining the order: stores first, GitHub Release last; 'Re-run failed jobs' completes a partial release.

**Compatibility.** CI only. On main, a superseded run now finishes instead of being cancelled; later pushes queue behind it. GitHub keeps only one pending run per group, so if three pushes land quickly the middle one is replaced. If that middle push was a version bump that a later push bumps again, the middle version is never published, which matches today's behaviour of publishing only the latest commit. The Trusted Publishing policy is bound to the repository and workflow file, both unchanged.

**Tests.** Verify locally that both flags exist: `npx ovsx@1.4.0 publish --help` lists --skip-duplicate (if it does not, fall back to a pre-check with `curl -sf https://open-vsx.org/api/benitolinito1/multicode-vscode/$V` for that store only), and `npx @vscode/vsce@4.1.1 publish --help` lists it. actionlint passes. The first real release after merging is the end-to-end check: watch that all three steps run, and that a manual 'Re-run all jobs' afterwards skips everything.

## relay-deploy-guard: Guarded relay deploys: clean inputs, a commit on main, conformance tests, a protocol-acceptance and rollback check against the live /health, and the commit recorded in Cloudflare and /health

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:release-notes-from-changelog
- **Files:** scripts/deploy-relay.mjs, scripts/deploy-relay.test.mjs, package.json, apps/relay-worker/package.json, apps/relay-worker/src/index.ts, apps/relay-worker/README.md, README.md

**Rationale.** Confirmed: root `relay:deploy` is `tsc -b packages/protocol && npm run deploy -w multicode-relay-worker` and the workspace `deploy` is a bare `wrangler deploy`; nothing records the live commit, and the Worker refuses outdated clients (close.outdated 4010). The tree is clean now (dd6aab8), but nothing enforces it. Verified wrangler 4.171.1 supports --message, --tag, --var, --dry-run and --outdir. Verified the remote is `idkbro` and main's upstream is `idkbro/main`, so upstream must be read and never hard-coded. Changes to the spec: (1) The dependency on single-product-version is dropped. The relay is not versioned by the extension, and 'v0.4.18' in a Worker version message is misleading; the message records the sha and the pipe protocol version. (2) Step order is fixed so the protocol and relay packages are built BEFORE the tests and before the protocol check imports @multicode/protocol/pipe from dist. (3) A failed `git fetch` (offline) is a warning, and the check falls back to the local upstream ref, naming it. (4) A rollback warning is added: when live /health reports a `build` that HEAD is a strict ancestor of. (5) Self-hosters run the same `npm run relay:deploy` (README 'On Cloudflare'). The protocol comparison defaults to the public relay, which is meaningless for them, so the output always names the URL it compared against and points to --relay-url / MULTICODE_RELAY_URL; it degrades to a warning when unreachable. (6) The test is .test.mjs.

**Design.** 1) New scripts/deploy-relay.mjs. Flags: --dry-run, --allow-unmerged, --skip-tests, --allow-protocol-change, --relay-url <wss|https URL>. Pure decision logic is exported as `checkDeploy(facts, flags) → {errors[], warnings[]}`. Sequence:
   a. dirty = `git status --porcelain --untracked-files=all -- apps/relay-worker packages/protocol package.json package-lock.json`; any line is an error. Dirty paths elsewhere are a warning.
   b. upstream = `git for-each-ref --format=%(upstream:short) refs/heads/main`. Run `git fetch <remote> main --quiet` (failure is a warning). `git merge-base --is-ancestor HEAD <upstream>`: not an ancestor, or no upstream, is an error unless --allow-unmerged, which downgrades it to a loud warning.
   c. Build: `tsc -b packages/protocol packages/relay` via process.execPath + node_modules/typescript/bin/tsc.
   d. Unless --skip-tests: run vitest (process.execPath + node_modules/vitest/vitest.mjs) `run apps/relay-worker packages/relay`; it must pass.
   e. Protocol: localAccepted = `acceptedPipeProtocolVersions` from @multicode/protocol/pipe if exported (protocol-evolution), else [pipeProtocolVersion] (dynamic import after step c). liveUrl = --relay-url ?? MULTICODE_RELAY_URL ?? publicRelayUrl, with ws(s)→http(s). GET <liveUrl>/health with a 5 s timeout: liveAccepted = body.protocols ?? [body.protocol]. Any live version missing from localAccepted is an error unless --allow-protocol-change; the message points to RELEASING.md. Unreachable is a warning naming the URL. If body.build exists and HEAD is a strict ancestor of it (`git merge-base --is-ancestor HEAD <build>` and not equal), warn that this is a rollback and suggest `wrangler rollback` for emergencies.
   f. sha = `git rev-parse --short=12 HEAD`.
2) Print warnings, then exit 1 on any error. Otherwise, from apps/relay-worker, spawn wrangler (process.execPath + node_modules/wrangler/bin/wrangler.js) `deploy --message "<sha> pipe v<pipeProtocolVersion>" --tag <sha> --var RELAY_BUILD:<sha>`. With --dry-run, use `deploy --dry-run --outdir <tmp>`; every check still runs and nothing is uploaded.
3) apps/relay-worker/src/index.ts: add `RELAY_BUILD?: string` to Env. /health returns `{ ok: true, protocol: pipeProtocolVersion, ...(env.RELAY_BUILD ? { build: env.RELAY_BUILD } : {}) }`. This is additive.
4) Root package.json "relay:deploy": "node scripts/deploy-relay.mjs". apps/relay-worker/package.json "deploy": "node ../../scripts/deploy-relay.mjs". A raw `npx wrangler deploy` remains the documented, deliberate escape hatch; it deploys without RELAY_BUILD, so /health then shows no build, which is itself a visible signal.
5) apps/relay-worker/README.md and the README 'On Cloudflare' block: describe the guard, --dry-run, --relay-url for self-hosters, and `build` on /health.
6) scripts/deploy-relay.test.mjs covers checkDeploy: dirty relay path, dirty unrelated path (warning), unmerged, unmerged with flag, no upstream, protocol dropped, protocol dropped with flag, health unreachable (warning), rollback (warning), all clean.

**Compatibility.** /health gains an optional `build` field. conformance.ts:83 uses toMatchObject({ok: true}) and the worker test only checks readiness, so neither is affected; the Node relay's /health is unchanged. Clients do not read /health. Deploying stays manual. Self-hosters who deploy from a clone of main pass the upstream check unchanged, and can use --allow-unmerged for a fork branch. This guard must land, and be used for one deploy, before relay-behaviour changes from relay-shared/protocol-evolution (close codes, slow-reader policy).

**Tests.** Unit tests for checkDeploy. Locally: `npm run relay:deploy -- --dry-run` on a clean main-ancestor HEAD (passes, uploads nothing); with a modified apps/relay-worker file (refused); on this unmerged branch (refused; passes with --allow-unmerged); with --relay-url pointing at an unreachable host (warning only). Reading the live /health is read-only. No real deploy is part of this work.

## protocol-bump-ordering-doc: Document releases and relay/client rollout (expand, migrate, contract; relay first) in a maintainer RELEASING.md

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:relay-deploy-guard, ci-release:single-product-version, ci-release:release-idempotency
- **Files:** RELEASING.md, README.md

**Rationale.** Correct as revised: the reviewer's order (bump, ship extension, then deploy relay) is backwards for a breaking change, because the protocol version is in the URL path (/v3/host, /v3/rooms/CODE). New clients would hit an old relay that does not route /v4. Relay first with N and N+1, then clients, then contract after a support window. That is the only order that does not lock anyone out, and self-hosted relays lag indefinitely, so clients must also handle an older relay (owned by protocol-evolution). The README's '[!IMPORTANT] Room protocol v3 changed the relay. Update hosts, VS Code clients, and the relay together' (README:287-288) is the lockstep approach this replaces. Adjustments: the doc also covers the resumable release and the release-notes source, so it depends on those items; and the self-hosted Node relay section of the README keeps a short user-facing note about upgrading self-hosted relays, because lockstep advice was serving those users too.

**Design.** New RELEASING.md at the repo root for maintainers (the README stays user-facing). Sections:
(1) Product version: what productVersion is; `npm run release:prepare -- x.y.z`; commit and push to main; what CI does (tests, smoke, release gates); release notes come from the CHANGELOG section; a failed publish is finished with 'Re-run failed jobs' because stores use --skip-duplicate and the GitHub Release is created last.
(2) Relay deploys: `npm run relay:deploy`, each guard check and its override flag, --dry-run, reading `build` on /health, and that raw `npx wrangler deploy` is an unguarded escape hatch.
(3) Compatibility rules: additive changes ship in any order, and clients must tolerate relays and hosts without them. Breaking pipe changes follow expand, migrate, contract: deploy a relay that accepts N and N+1 and verify on /health; release clients; remove N only after a stated window (proposed: no sooner than 3 months and 2 extension releases, because git-cloned CLI hosts lag), deployed with --allow-protocol-change. Never deploy a relay that refuses the protocol of the current Marketplace version or of the last release a git-cloned host could be on. Room-state snapshot changes need a migration and committed fixtures (pointer to the room-reducer/compat-harness work).
(4) A pre-release checklist.
README: replace the [!IMPORTANT] lockstep note (line 287) with one user-facing line ('Self-hosted relays: update the relay before or together with clients; see RELEASING.md for the compatibility policy'), and replace the Development 'Publish a downloadable GitHub Release' block (npm version 0.4.0 ...) with a link to RELEASING.md.

**Compatibility.** Documentation only. It sets the rules protocol-evolution and relay-shared must follow.

**Tests.** Review only. Check every command in the doc against package.json scripts and workflow job names.

## dependabot: Monthly grouped Dependabot for npm and GitHub Actions with a supply-chain cooldown, the Agent SDK and Cloudflare in their own groups, and actions pinned by commit SHA

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:workflow-lint
- **Files:** .github/dependabot.yml, .github/workflows/build-vscode-extension.yml, .github/workflows/website.yml

**Rationale.** Valid. @anthropic-ai/claude-agent-sdk is pinned exactly at 0.3.239 and nothing prompts updates. Monthly grouped PRs suit a solo maintainer; splitting the SDK from tooling keeps behaviour-changing bumps reviewable. The SHA-pinning argument is right: the release job holds id-token: write (Marketplace Trusted Publishing) and contents: write, so a moved tag on download-artifact could publish to every user. Changes: (1) Add a `cooldown` so Dependabot never proposes a version published in the last 7 days. That is the main defence against the hijacked-npm-package pattern, and costs nothing at a monthly cadence. (2) Ignore only minor and major @types/vscode updates. vsce refuses to package when @types/vscode is newer than engines.vscode (^1.96.0), but 1.96.x patches are safe. (3) This config can land independently. Bump PRs are only well-checked once the adapter replay fixtures (adapter-tests cluster) and the bundle smoke test exist, and the smoke test catches esbuild 0.x 'minor' bumps that change output.

**Design.** .github/dependabot.yml, version 2.
npm (directory "/", schedule monthly, open-pull-requests-limit 5, cooldown {default-days: 7}, labels [dependencies], commit-message prefix "deps"):
- groups (first match wins, so order matters): claude-agent-sdk ["@anthropic-ai/claude-agent-sdk"]; cloudflare ["wrangler", "@cloudflare/*"]; dev-tooling (dependency-type development, update-types [minor, patch]); runtime (dependency-type production, update-types [minor, patch]).
- ignore: [{dependency-name: "@types/vscode", update-types: ["version-update:semver-minor", "version-update:semver-major"]}].
Semver-major updates outside the named groups arrive as individual PRs (TypeScript, vitest, ink, vsce).
github-actions (directory "/", monthly, cooldown 7 days): one group for all.
In build-vscode-extension.yml and website.yml, replace every `uses: owner/action@vN` with `owner/action@<40-char sha> # vN`, resolving each SHA from the tag at the time of the change (`git ls-remote https://github.com/<owner>/<action> refs/tags/vN`, dereferenced to the commit). Do this after the other workflow items so new jobs are pinned too, or pin as each job is added.

**Compatibility.** Repository file only; no settings change. Dependabot version updates start when the file exists on the default branch. Dependabot PRs run the existing CI because package-lock.json and the workflow path are in the path filters.

**Tests.** actionlint passes (it validates pinned refs syntactically). Validate dependabot.yml against the published JSON schema in an editor. After merging, check the Dependabot 'Last checked' status. CI must pass on the PR with SHA pins.

## cross-os-tests: Run the unit suite on macOS (gating release) and Windows (separate, non-gating job) on PRs and pushes to main

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:workflow-lint
- **Files:** .github/workflows/build-vscode-extension.yml

**Rationale.** Confirmed that the win32 branches (named pipes, signals in room-common.ts:123, codex.exe in cli.ts:83) never run in CI, and that macOS is the developer's and most hosts' platform. macOS gates release. Running on push to main as well as PRs is right, because most work lands by direct push. Change: instead of one matrix job with `continue-on-error` on the Windows leg, Windows is its own job left out of release.needs. A separate job makes it certain that Windows cannot block a release, gives stable check names for a future ruleset, and keeps the gating macOS job's result clean. The repository appears public (Marketplace listing, GitHub Pages), so the macOS minutes are free; if it is private they bill at 10x, so the owner should know.

**Design.** Two jobs in build-vscode-extension.yml:
1) `test-macos` (name: "Unit tests (macos-latest)"), runs-on macos-latest, timeout 25 min: checkout (persist-credentials false); setup-node 22 with npm cache; npm ci; npm run build; `npx vitest run --exclude "apps/relay-worker/**"` (Linux already runs the 26 s wrangler conformance suite).
2) `test-windows` (name: "Unit tests (windows-latest)"), runs-on windows-latest, continue-on-error: true, timeout 25 min. First step `git config --global core.autocrlf false` (before checkout, so fixtures keep LF), then the same steps.
3) release.needs gains `test-macos` (alongside build and smoke). test-windows is not added until it has been green for a while; the follow-up (node-script fake executables with .cmd shims, or `it.skipIf(process.platform === 'win32')` with a stated reason) is tracked outside this item.

**Compatibility.** CI only. A macOS-only test failure now blocks a release, which is intended.

**Tests.** The first PR shows both jobs. Record the initial Windows failure list in the PR description as the follow-up backlog. Confirm that a failing test-windows still leaves the release job eligible, by checking that release.needs excludes it.

## async-safety-lint: Type-aware no-floating-promises check with oxlint and tsgolint as a CI step; triage findings case by case instead of adding blanket catch handlers

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:cross-os-tests
- **Files:** .oxlintrc.json, package.json, package-lock.json, .github/workflows/build-vscode-extension.yml

**Rationale.** The rule choice is right: one async-safety rule, no formatter. The tool choice is right too. Verified that typescript@7.0.2 exports only ./lib/version.cjs and ./unstable/* with no classic compiler API, so typescript-eslint's type-aware rules cannot run against the repo's compiler. oxlint's type-aware mode (oxlint-tsgolint) is built on typescript-go. Corrections: (1) Type-aware linting resolves @multicode/* through package exports to dist/*.d.ts, so it must run after a build, or cross-package promises type as error/any and are silently not reported. The lint script therefore builds first. (2) The spec's compat claim that adding .catch(log) 'can only stop crashes' hides a real risk. Today an unhandled rejection in the host process crashes it, which VS Code and the TUI surface as 'host stopped'. Swallowing that rejection can leave a host running in a broken state (a dead relay socket, a half-applied checkpoint) that nobody notices. Each finding is therefore triaged: `void` where fire-and-forget is intended AND a crash on rejection is acceptable or impossible; explicit handling, with a test, where the error matters. Behaviour-changing fixes go in their own commits, separate from the mechanical `void` additions. (3) Platform binaries: oxlint and oxlint-tsgolint ship per-platform optional packages, so the lockfile must contain the linux, darwin and win32 entries, or `npm ci` on the macOS/Windows jobs breaks.

**Design.** 1) Root devDependencies, exact versions: oxlint, oxlint-tsgolint.
2) .oxlintrc.json: every category off (correctness, suspicious, pedantic, style, perf, restriction, nursery); rules {"typescript/no-floating-promises": ["error", {"ignoreVoid": true, "ignoreIIFE": false}]}; ignorePatterns ["**/dist/**", "**/out/**", "website/**", "**/*.d.ts", "apps/vscode/e2e/**"]. Test files are linted, because an un-awaited `expect(...).rejects` is a real bug.
3) Root script "lint": "tsc -b && oxlint --type-aware --deny-warnings packages apps". Verify that tsgolint resolves the solution-style root tsconfig, apps/relay-worker/tsconfig.json and apps/vscode/src/webview/tsconfig.json, and that no TS file is reported as outside a project.
4) Initial violations: commit A adds `void` only where intent is fire-and-forget (no behaviour change). Commit B adds real handling (await, or .catch that logs AND drives the existing failure path, such as close/reconnect/stop) only where a test demonstrates the failure; room-host, room-client and relay sockets first. Anything uncertain gets `void` plus a `// TODO(async):` note, not a silent catch.
5) CI build job: 'Lint' step after Type-check (typecheck's `tsc -b` already emits dist). Add .oxlintrc.json to both path filters.
6) Fallback only if tsgolint cannot load this layout: tools/lint with its own package.json and lockfile (eslint, typescript-eslint, typescript@~6), run via `npm ci --prefix tools/lint`. Use it only with the owner's agreement, because it adds a second type checker that can disagree with TS 7.

**Compatibility.** Development and CI only. Commit A changes no behaviour (`void p` still rejects unhandled). Commit B's changes are individually tested. The package-lock gains the linters' platform packages.

**Tests.** `npm run lint` passes on the branch. A deliberate un-voided `promise()` in a scratch file fails it, including a promise imported from another workspace package (proves dist types resolve). The full vitest suite passes after the fixes. `npm ci` succeeds on the macOS and Windows jobs (checks platform binaries in the lockfile).

## stale-docs-and-launch-json: Fix stale README build and dev pointers, add a Development guide, and add .vscode launch.json and tasks.json for F5 extension and CLI debugging

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** ci-release:vsix-allowlist-and-output-dir, ci-release:protocol-bump-ordering-doc
- **Files:** README.md, .vscode/launch.json, .vscode/tasks.json

**Rationale.** Confirmed: README:58 installs multicode-vscode-0.4.14.vsix; README:117 sends extension developers to apps/vscode, whose README is the Marketplace page; there is no launch.json; and cross-package imports resolve through dist/, so `npm run dev` (tsx, cli only) ignores edits in other packages without `tsc -b -w`. Corrections: (1) Drop the .vscode/extensions.json change. Its premise is wrong: in an Extension Development Host, an extension under development takes precedence over an installed extension with the same ID, so recommending the published extension (which dogfoods MultiCode on its own repo) does not conflict with F5 debugging. (2) `$esbuild` is not a built-in problem matcher (it needs a third-party extension), so tasks use `$tsc` only. (3) 'Debug CLI' needs a plain `tsc -b` build task, which the spec referenced but did not define. (4) The Development command list only names scripts that exist when this lands (`lint` only if async-safety-lint has landed).

**Design.** 1) README VS Code section: replace the hard-coded VSIX with `code --install-extension "apps/vscode/multicode-vscode-$(node -p "require('./apps/vscode/package.json').version").vsix"` (old VSIX files pile up locally, so a glob would match several). Add a one-line PowerShell equivalent.
2) README:117: link to `#development` instead of apps/vscode.
3) Rewrite README Development: build, typecheck, test, clean (and lint if present). For live development, run `npx tsc -b -w` in one terminal (packages import each other's dist/), then `npm run dev` for the CLI or F5 'Run MultiCode extension'. The extension spawns dist/multicode-cli.mjs when it exists (cli.ts prefers the bundle), so re-run the dev bundle after CLI changes. Link RELEASING.md for releases and relay deploys.
4) .vscode/tasks.json: 'MultiCode: bundle extension (dev)' runs `npm run bundle:dev -w multicode-vscode` with problemMatcher $tsc; 'MultiCode: build' runs `npx tsc -b` with $tsc; 'MultiCode: tsc watch' runs `npx tsc -b -w`, isBackground, $tsc-watch.
5) .vscode/launch.json: 'Run MultiCode extension' (type extensionHost, args ["--extensionDevelopmentPath=${workspaceFolder}/apps/vscode"], outFiles ["${workspaceFolder}/apps/vscode/dist/**/*.js"], sourceMaps true, preLaunchTask 'MultiCode: bundle extension (dev)'); 'Debug CLI' (type node, program ${workspaceFolder}/packages/cli/dist/index.js, args ["doctor"], console integratedTerminal, sourceMaps true, preLaunchTask 'MultiCode: build').
6) .vscode/extensions.json: unchanged.

**Compatibility.** Documentation and editor configuration only. Note: root .gitignore contains a bare `extensions.json` line (the tracked .vscode/extensions.json was force-added); launch.json and tasks.json are not ignored.

**Tests.** Manual: on a fresh clone after `npm install`, F5 opens an Extension Development Host with the development MultiCode active (even with the Marketplace copy installed), and a breakpoint in extension.ts binds through the dev sourcemaps. 'Debug CLI' stops in doctor.ts. Run the README VSIX install command after `npm run package -w multicode-vscode`.

## main-branch-protection: Protect main with a ruleset that requires CI checks (a GitHub settings change, so it is the owner's decision)

- **Decision:** needs_user_decision
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** Owner question: do you want a main ruleset that requires status checks, with admin bypass and no required reviews? This is a GitHub settings change, which this work may not make. Context: a push to main auto-publishes to the Marketplace when the version changes, and most work, including release commits, is pushed directly. Even without a ruleset, the release gates in this cluster (release.needs = build, smoke, test-macos) already stop a failing commit from publishing. A ruleset would additionally stop it from reaching main, which matters for git-cloned CLI users who pull main directly. If yes, require these stable check names once the cluster lands: 'Test and package VSIX', the 'Smoke-test VSIX (ubuntu-latest, Node 22.5.0)', '(ubuntu-latest, Node lts/*)', '(ubuntu-latest, Node current)' and '(macos-latest, Node 22)' legs, and 'Unit tests (macos-latest)'. Do not require the Windows, e2e or workflow-lint checks. Note: required checks combined with path filters block PRs that touch no filtered path (the checks never report), so either keep admin bypass or remove the path filters on pull_request.

**Design.** Not designed here; it is the owner's decision in GitHub settings.

**Compatibility.** Not applicable.

**Tests.** Not applicable.

