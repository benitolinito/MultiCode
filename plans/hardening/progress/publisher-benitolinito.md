# publisher-benitolinito progress
Move the VS Code extension from publisher benitolinito1 to benitolinito (ID benitolinito.multicode-vscode), on the Marketplace and Open VSX. Owner decision.

- [x] 1 apps/vscode/package.json: publisher benitolinito; badge URLs (shields v/i, itemName links)
- [x] 2 every other reference: README.md (link + `ext install`), apps/vscode/README.md, apps/vscode/src/invite.ts (marketplaceExtensionUrl), packages/cli/src/room/host-reporter.ts (the CLI's VS Code line), .vscode/extensions.json, the Trusted Publishing comment in build-vscode-extension.yml
- [x] 3 old install detection: apps/vscode/src/old-publisher.ts + old-publisher.test.ts; guard at the top of activate() in extension.ts
- [x] 4 Open VSX step: comment says the namespace must be "benitolinito"; no Open VSX install links added (namespace not created yet)
- [x] 5 CHANGELOG Unreleased: one entry, first under "Before you update"
- [x] 6 RELEASING.md section 1 "Store accounts": Trusted Publishing for benitolinito, Open VSX namespace + OVSX_PAT, deprecation request after the first release
- [x] 7 tests, build, tsc, local VSIX package and VS Code runs

## Notes
- Kept old on purpose:
  - `apps/vscode/src/old-publisher.ts` (`oldExtensionId`), the comment in extension.ts, CHANGELOG and RELEASING.md: they describe the move.
  - plans/hardening/ci-release.md (lines 119, 147): history of earlier work, left as written.
  - compat-fixtures/ has no reference to the extension ID, so nothing there changed.
- e2e harness: suite.cjs hard-coded the ID. run.mjs now builds it from apps/vscode/package.json (`publisher.name`) and passes MULTICODE_E2E_EXTENSION_ID; suite.cjs fails clearly when it is unset. The workflow only runs run.mjs on the VSIX built from the same commit, so the ID always matches.
- Smoke tests: scripts/smoke-vsix.mjs and scripts/smoke/ never look the extension up by ID (the stub vscode module only loads the bundle and checks its exports; activate is not called). Nothing to change.
- The guard runs before anything is created, so no output channel, status bar item, command, view provider or room restore exists when the old copy is present. `oldPublisherInstalled` calls getExtension first, so the existing tests' contexts (which have no `extension`) never read `context.extension`. IDs compare case-insensitively, and a build that is itself the old ID never blocks itself.
- Per-extension state that does not carry over (beyond the Claude API key named in the CHANGELOG): globalState (one-time notices, the Claude-auth migration flag, room handoffs) and globalStorage (participants' mirror copies). Effect: one-time notices may show once more; a room paused by the old copy is not picked up automatically by the new one (Resume Room, or a fresh join, still works); participants get a fresh mirror on their next join. Kept out of the CHANGELOG to keep the entry short, as asked.
- Follow-up for the owner (not code): the old extension's "Update MultiCode" button (shown when a room turns away an outdated client) runs workbench.extensions.action.checkForUpdates, which cannot move anyone to the new ID. Until the deprecation of benitolinito1.multicode-vscode is in place, people on 0.4.18 turned away by a newer room must install the new listing themselves; the invite text and the CLI's VS Code line already point at it.

## Verification
- `sh plans/hardening/build-locked.sh` and `npx tsc -b apps/vscode packages/cli`: clean.
- `npx vitest run --project unit apps/vscode scripts packages/cli/src/host.test.ts packages/cli/src/room`: 52 files, 787 passed, 2 skipped. New: old-publisher.test.ts (7 tests: detection, case, dismiss, uninstall + reload, no reload, activate registers nothing and warns once). invite.test.ts now checks that marketplaceExtensionUrl names the manifest's publisher.name.
- oxlint --type-aware --deny-warnings on the changed TypeScript: clean. actionlint is not installed here; the workflow change is comments only.
- VSIX: bundle, `scripts/smoke-vsix.mjs .` (passed), then `vsce package --no-dependencies -o` into the session scratchpad (not apps/vscode, so the existing 0.4.18 VSIX there was not overwritten). unzip: extension/package.json publisher "benitolinito", badges link itemName=benitolinito.multicode-vscode; extension.vsixmanifest `<Identity ... Id="multicode-vscode" Version="0.4.18" Publisher="benitolinito" />`. The only benitolinito1 string in dist/extension.js is oldExtensionId. Not committed.
- Real VS Code 1.150.0 (stable): `node apps/vscode/e2e/run.mjs stable <vsix>` passed: "benitolinito.multicode-vscode@0.4.18 activated with 17 commands registered."
- Real VS Code with both installed (the published 0.4.18 benitolinito1 VSIX plus the new one, scratch harness): both activate without error, every command is registered (by the old copy), multicode.chatView.focus resolves. VS Code logs manifest-level duplicate warnings for the commands, settings and view, which no code can avoid; no runtime "command already exists" error. The downloaded VS Code cache (apps/vscode/.vscode-test, 946 MB) was deleted afterwards.

## Review fixes
- Blocking (Marketplace name uniqueness): confirmed against VS Code's publishing docs: `name` and `displayName` must be unique across the Marketplace, and a removed extension's name stays reserved. The new listing reuses both, so the first Marketplace publish may be refused. The ID is the owner's decision, so it is unchanged here and escalated (see the final report). RELEASING.md "Store accounts" now states the rule (never remove the old listing to free the name), and makes the first Marketplace publish a hand upload before the first release under the new ID is merged; if that upload is refused, the release never starts and nothing reaches Open VSX.
- Should-fix (Trusted Publishing creating a new extension): same hand upload covers it; Trusted Publishing is then only used for an extension the publisher already owns. RELEASING.md also says to add OVSX_PAT only after the Marketplace listing exists, since the release job publishes to Open VSX first. Workflow order unchanged.
- Nit: the activate() error text now covers both steps ("could not finish removing the old version; uninstall it from the Extensions view and reload the window").
DONE

## Gate
- `sh plans/hardening/build-locked.sh`, `npm run typecheck`, `npm run lint`: clean.
- `npx vitest run scripts`: 5 files, 66 passed.
- `npx vitest run` (full suite): 126 files passed, 6 skipped; 2433 passed, 1 expected fail, 60 skipped, 1 todo.
- actionlint not installed; the workflow change is comments only.
- Tree: no VSIX or build output staged (existing VSIX files in apps/vscode are gitignored). Version unchanged at 0.4.18.
