# vsix-allowlist progress
- [ ] read spec + decisions
- [ ] tsconfig outDir -> out/
- [ ] package.json files allowlist
- [ ] bundle.mjs tsc spawn via process.execPath
- [ ] delete .vscodeignore
- [ ] build + vsce ls verify + size compare
- [ ] tests
- baseline 0.4.18 VSIX: extension.js 1140157, multicode-cli.mjs 4946921, webview/chat.js 95195 (24 files incl 11 stray tsc js)
- DONE tsconfig outDir/tsBuildInfoFile -> out/
- DONE scripts/bundle.mjs written
- DONE package.json files allowlist + scripts (build:webview/bundle/bundle:dev/clean)
- DONE deleted .vscodeignore (worktree only; an accidental `git rm --cached` was immediately undone with `git restore --staged`, index == HEAD)
- NEXT: build under lock (sh plans/hardening/build-locked.sh npm run bundle -w multicode-vscode), vsce ls, sizes, chat-view.test.ts
- DONE bundle run: extension.js 1153457 (byte-identical to old CLI flags on same source), cli 4993731 (+437B vs old flags: node22.5 target turns /\p{..}/v regex literals into new RegExp(...), same semantics), chat.js identical. Growth vs 0.4.18 = source changes since.
- DONE verified: vsce ls = exactly 11 files (also with --dev maps in dist); vsce package -o scratch: 13 entries (11 + manifest/content types); --only/--watch/--dev/bad-flag paths; out/bundle-meta.json has 3 keys; chat-view.test.ts 4/4; CLI --version/--help run; extension.js requires with stub vscode (activate/deactivate fns); webview typecheck ok
- parallel chat-webview.dom.test.ts / src/test-fixtures not shipped (src not in files)
- needs-followup: none (root .gitignore out/ owned by CI task; vsce ls workflow step owned by bundle-smoke-test). Windows tsc spawn untested (no Windows host).
- STATUS: complete

## Review (independent reviewer)
- Verdict: good, no changes needed. All Design steps 1-4 present (step 5 workflow `vsce ls` and root `.gitignore out/` deferred per task instructions; the `out/` line is already in the working tree from the CI task).
- Checked: tsconfig outDir/tsBuildInfoFile -> out; bundle.mjs flags, tsc spawn via process.execPath + node_modules/typescript/bin/tsc (TS 7.0.2 bin is a plain ESM shim), dist cleaned only on full one-shot builds, outputs/formats/targets/alias/banner match the spec; `files` allowlist exact; scripts match the spec; .vscodeignore deleted in the worktree only; git index clean.
- Callers: root `npm run build` still calls `build:webview` (now `--only webview`, no tsc); cli.ts, chat-view.ts and chat-view.test.ts paths unchanged; nothing reads apps/vscode tsc output; vitest include is *.test.ts so out/*.test.js is not collected.
- Re-verified: `node scripts/bundle.mjs --no-tsc` under the build lock (full `build-locked.sh` currently fails on another agent's in-progress agent-adapters TS errors, unrelated); dist holds only the 3 bundles; `--only extension --dev` leaves a .map and `vsce ls --no-dependencies` still lists exactly the 11 spec files; bundle-meta.json keeps all 3 keys; bad flags exit 1; chat-view.test.ts 4/4; CLI bundle `--version` runs; extension.js loads with a stub vscode (activate/deactivate). Sizes now 1,153,516 / 5,001,697 / 95,385 (drift from concurrent source edits).
- Note for later tasks: ui-structure's webview split (entry rename to src/webview/main.ts) must change the webview entryPoint in scripts/bundle.mjs, not a package.json esbuild command.
