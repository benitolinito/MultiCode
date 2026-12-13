# vsce4 progress
Vet Dependabot PR #8 (@vscode/vsce ^3.6.2 -> ^4.1.1 in apps/vscode). Its CI ran on a base from before the extension was renamed to benitolinito.multicode, so it was re-checked here on top of main (238a418).

- [x] 1 branch vsce4-fix from the Dependabot branch, merge main
- [x] 2 vsce 4.x breaking changes vs. our use
- [x] 3 VSIX with vsce 3.9.2 (main) vs. vsce 4.1.1 (this branch)
- [x] 4 release job publishes with the vsce that packaged the VSIX
- [x] 5 gate

## 1 Merge
- The remote here is `idkbro`, not `origin`. `git merge idkbro/main` had no conflicts, package-lock.json included.
- The merged lockfile is a valid tree. `npm ci` takes it, and `npm ls` gives @vscode/vsce@4.1.1. I compared it with a fresh `npm install --package-lock-only` run on main's lockfile plus the bump. Every package entry matches, apart from `libc`/`peer` metadata, which depends on the npm version (Dependabot runs npm 11, this machine has npm 10.9.9). Two dev-only transitive deps were the exception: the fresh run picked brace-expansion 5.1.4 and marked 18.4.1, which came out after Dependabot resolved 5.1.2 and 18.4.0. I kept the merged lockfile, which is Dependabot's resolution, so the PR does not pull in other updates.

## 2 vsce 4.x changes (release notes for 4.0.0, 4.1.0 and 4.1.1, the PRs behind them, and the src/ diff v3.9.2...v4.1.1)
4.x has no separate breaking-changes list. These are the changes that can break a caller:
- Node baseline raised to 22 (`engines.node >= 22`, #1308). No effect: CI's build, test-macos and release jobs run Node 22, and the repo needs Node >= 22.5. The smoke matrix's Node 22.5.0 leg only runs scripts/smoke-vsix.mjs on the unpacked VSIX, never vsce.
- `glob` swapped for `tinyglobby` when collecting files (#1309). The `files`/.vscodeignore matching still uses minimatch. The PR keeps symlinks as files and the platform case rules. Its listed behaviour changes are all about symlinks (symlinked dependency roots, dangling links, nested links under --follow-symlinks). We have no symlinks under apps/vscode outside node_modules, and we package with `--no-dependencies`. Seen here: the same 11 files, in a different order (see 3).
- README/CHANGELOG processing moved from markdown-it + cheerio to marked + parse5 (relative image links, SVG check). Seen here: extension/readme.md and changelog.md are byte-identical.
- Stored credentials moved from keytar to @napi-rs/keyring, with an offer to migrate old PATs (#1305, #1329). No effect: we never run `vsce login`, and the release uses `--oidc`. Migration is skipped in CI.
- chalk replaced by Node's styleText, so log output looks a bit different (#1314). No effect: nothing parses vsce output. The new release step reads only `vsce --version`, which is plain stdout.
- Publishing: `--oidc` trusted publishing (#1291, #1337), form-data replaced (#1324), and an X-Market-CI-Provider header (#1345). No change for us: the release job already pinned vsce 4.1.1 for publishing. In the 0.5.0 release (run 49034682803, job 150828605342), that pin published "benitolinito.multicode v0.5.0" with `--oidc`, on the runner's own Node (the release job has no setup-node), with no EBADENGINE warning.
- Secretlint tree trimmed (#1313). The no-dotenv rule and the recommended preset are still there. Nothing in the VSIX trips them.
- `vsce ls --no-dependencies` (CI's "List packed files"): the same 11 paths, in a different order.

## 3 VSIX comparison (same commit; only vsce and the lockfile differ)
- vsce 3: a temporary detached worktree of idkbro/main, then `npm ci` (vsce 3.9.2), then `build-locked.sh npm run package -w multicode -- -o <scratch>`. vsce 4: the same on this branch. Smoke (scripts/smoke-vsix.mjs .) passed both times. The temporary worktree has been removed.
- Size: 1,587,825 bytes (3) vs. 1,587,822 (4). Both have 13 entries and 7,278,440 bytes uncompressed.
- File list (`unzip -l`): the same 13 names. extension.vsixmanifest and [Content_Types].xml come first in both. Two harmless differences:
  - Entry order after those two: vsce 3 used glob's order, vsce 4 uses tinyglobby's.
  - Timestamps: both versions store each file's mtime. The two checkouts were made at different times (20:59 vs. 21:01), so LICENSE, SUPPORT.md, package.json and media/* differ. This is not a vsce change.
- Contents (`diff -r` of the unzipped trees): extension.vsixmanifest (Identity Id="multicode" Publisher="benitolinito" Version="0.5.0", engine ^1.96.0, ExtensionKind workspace) and [Content_Types].xml are byte-identical. So are readme.md, changelog.md, LICENSE.txt, SUPPORT.md, dist/* and media/*. The one difference is extension/package.json, at devDependencies `"@vscode/vsce": "^3.6.2"` vs `"^4.1.1"`. That is the bump itself, and it explains the 3-byte gap (package.json compresses to 4,063 vs. 4,060 bytes; every other entry has the same CRC and compressed size).
- File modes: the same in both (multicode-cli.mjs stays 0755).
- Control: this branch's build packaged with vsce 3.9.2 gives a VSIX of exactly 1,587,822 bytes, with every entry's CRC equal to the vsce 4 VSIX. Only the order differs. So vsce 4 changes nothing in the packed bytes.
- `node scripts/smoke-vsix.mjs <unzipped vsce 4 VSIX>/extension`: all 7 steps pass.
- No unintended differences, so nothing needed fixing.

## 4 Release job vsce version
- Before: the build job packaged with the lockfile's vsce (3.9.2 on main), and the release job published with `npx --yes @vscode/vsce@4.1.1`, typed by hand. Dependabot updates the lockfile (minor and patch updates come in the monthly dev-tooling group) but not the npx pin. So the two versions differed on main and would drift again after this PR.
- Change: the build job gets a "Read vsce version" step after packaging. It runs `npx vsce --version` in apps/vscode, checks the result is X.Y.Z, and exposes it as the `vsce-version` job output. The release step passes it through `env` (not inlined into the script) and runs `npx --yes "@vscode/vsce@${VSCE_VERSION:?...}"`, so an empty value fails the step instead of installing the latest vsce.
- Why this, and not checkout + `npm ci` in the release job: that job holds `id-token: write` and `contents: write`. A full install would run every workspace dependency's install scripts there. The job output keeps the release job to vsce and its dependencies, as before.
- Trade-off: the publishing vsce version is no longer written in the workflow file. It now comes from package-lock.json, which is reviewed in PRs and already decides the vsce that builds the VSIX we ship.
- Checked: the YAML parses (js-yaml), with the new output, step and env in place. The step script passes `bash -n`. Run locally with GITHUB_OUTPUT set, it writes `version=4.1.1`. The `:?` guard stops on an empty value. `vsce --version` prints only `4.1.1\n` on stdout, also with GITHUB_ACTIONS=true. Commander exits before vsce's update check.
- Not run locally: actionlint. It is not installed, and downloading it was denied by the auto-mode check, so I did not retry. The workflow-lint job runs actionlint 1.7.12 on this PR.

## 5 Gate
- `sh plans/hardening/build-locked.sh`: ok. `npm run typecheck`: ok. `npm run lint`: ok.
- `npx vitest run --maxWorkers=3`: 126 files passed, 6 skipped; 2467 passed, 1 expected fail, 60 skipped, 1 todo. No timeouts, so no reruns were needed.
- No CHANGELOG entry: the shipped VSIX does not change for users.
- Independent review: no findings.
- Gate rerun at 53d9230 before pushing: build-locked, typecheck and lint ok. Full vitest: the same counts (126 files passed, 6 skipped; 2467 passed). No timeouts.

## Follow-ups
- plans/hardening/ci-release.md still shows the old `@vscode/vsce@4.1.1` command. It is a history of earlier work and was left as written.
- The release job runs vsce on the runner image's Node, with no setup-node step. vsce 4 needs Node >= 22. That works on today's ubuntu-latest (see the 0.5.0 run), and runner images only move Node forward. Adding setup-node with Node 22 there would make it explicit. Not done here: it is outside this bump, and it changes the job that holds the publishing token.
- Not pushed: the push to PR #8's branch was denied by the session's permission check, so the owner decides. To publish: `git push idkbro HEAD:dependabot/npm_and_yarn/vscode/vsce-4.1.1` (a fast-forward of PR #8's branch). After that push, Dependabot stops rebasing #8, so later conflicts must be fixed by hand.
