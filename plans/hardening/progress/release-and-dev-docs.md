# release-and-dev-docs progress
- [x] read specs (ci-release.md items, DECISIONS.md); checked scripts, workflow job names, /health fields
- [x] RELEASING.md written (releases, relay deploys, compat rules, checklist); commands checked vs package.json + workflow
- [x] README: VSIX path from package.json (+PowerShell), #development link, lockstep note replaced, Development rewritten (watch, F5, Debug CLI, RELEASING link), package table gains room-client + e2e
- [x] .vscode/launch.json + tasks.json (JSON validated; not gitignored)
- [x] verify: `npm run dev -- doctor` forwards args (fails now only from a concurrent task's in-progress live-session.ts deletion); VSIX path expands to 0.4.18
Done. No needs-followup.

## Review
- Checked both items against ci-release.md Design: RELEASING.md sections 1-4 present; README VSIX line (+PowerShell), #development link, lockstep note replaced with the one-line self-hosted note, old `npm version 0.4.0` block removed, Development rewritten; tasks.json/launch.json match the spec (only $tsc/$tsc-watch); extensions.json untouched.
- Verified doc facts against the tree: root/extension package.json scripts (build, typecheck, lint, test, clean, dev, relay:dev, relay:deploy, release:prepare, compat:capture, bundle:dev, package), workflow job names/ids, release.needs = [build, test-macos, smoke], publish order + --skip-duplicate + OVSX_PAT skip, deploy-relay.mjs flags/checks/guarded paths/health `protocol`/`protocols`/`build`, prepare-release behaviour, version.ts, close code outdated=4010, HOST_RESUME_WINDOW_MS default 600000, room-state-schema.ts path, compat-fixtures README capture flags. `npm run dev -- doctor` forwards `doctor` and now runs. Both JSON files parse and are not gitignored.
- Fixed in RELEASING.md: release step 3 used `git commit -am`, which would drop the new untracked wire-capture directory from the release commit; now `git add -A && git commit -m ...` with a note, and the checklist line says to include the capture files. Also: Merged check also fails when `main` has no upstream; HOST_RESUME_WINDOW_MS wording ("can resume ... 10 minutes by default").
- No source files touched, so file-size/duplication rules do not apply; no tests apply (spec: review only). Manual F5 / Debug CLI breakpoint checks remain manual.
