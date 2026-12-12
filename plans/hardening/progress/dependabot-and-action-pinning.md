# dependabot-and-action-pinning progress
- [x] read spec ci-release.md#dependabot + DECISIONS.md
- [x] resolve action SHAs
- [x] pin actions in all workflows (27 uses, checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2, download-artifact v8.0.2, cache v6.1.0, configure-pages v6.0.0, upload-pages-artifact v5.0.0, deploy-pages v5.0.1)
- [x] write .github/dependabot.yml
- [~] validation: js-yaml parse OK for all 4 files; every step `uses:` is owner/repo@<40-hex sha> (27 total). actionlint NOT run: downloading the actionlint binary was denied by the auto-mode permission check; not installed locally (no go/brew pkg).

needs-followup: run `actionlint` on .github/workflows (owner to install or allow download); validate dependabot.yml against schemastore schema in an editor.

## Review
- Scope: diff limited to the 3 owned workflows (ref swaps only, 27 `uses:`) plus new .github/dependabot.yml. No other files touched by this task.
- Pins re-verified independently with `git ls-remote` (tag and `^{}`): all 8 SHAs match their named patch tags, and each also equals the current floating major tag (checkout v7, setup-node v7, upload-artifact v7, download-artifact v8, cache v6, configure-pages v6, upload-pages-artifact v5, deploy-pages v5), so CI behaviour is unchanged. `grep` confirms no unpinned `uses:` remain under .github/.
- dependabot.yml matches the spec design (npm: monthly, limit 5, cooldown 7, label, `deps` prefix, group order claude-agent-sdk > cloudflare > dev-tooling > runtime, @types/vscode minor/major ignored; github-actions: monthly, cooldown 7, single group). Extra `labels`/`ci` prefix on the actions entry are harmless.
- Schema check done: validated .github/dependabot.yml with ajv 8 against the schemastore dependabot-2.0 schema -> VALID; a negative control (misspelt `default-days`) is rejected, so the check is meaningful.
- actionlint: still not run locally (not installed; download previously denied, not retried by another route). The `workflow-lint` job in build-vscode-extension.yml runs pinned actionlint 1.7.12 on every PR touching .github/workflows/**, so the PR's CI enforces it. Edits are ref-string swaps to 40-hex SHAs, which actionlint accepts.
- File-size/duplication rules: n/a (config only). No fixes needed.

## Retry check (2026-12-12)
- Re-verified diff intact: 27 `uses:` all SHA-pinned with version comments; dependabot.yml matches spec. actionlint still unavailable locally (none on PATH / node_modules); left to CI workflow-lint job. Task complete.

## Review (independent, wave 29)
- Diff is limited to the 3 owned workflows (ref-string swaps only) plus the new .github/dependabot.yml; no other workflows exist under .github/workflows, and `grep` finds no `uses:` without a 40-hex SHA.
- Re-ran `git ls-remote` (tag plus `^{}` deref) for all 8 actions: every SHA matches its commented patch tag.
- dependabot.yml checked line by line against ci-release.md#dependabot Design: npm monthly, limit 5, cooldown 7, label, `deps` prefix, groups in order claude-agent-sdk > cloudflare > dev-tooling > runtime, @types/vscode minor/major ignored; github-actions monthly, cooldown 7, one `*` group. DECISIONS.md has nothing that overrides this item.
- Dependabot PRs trigger CI: package-lock.json and .github/workflows/** are in both path filters, so the workflow-lint job (pinned actionlint 1.7.12 with sha256 check) runs on action-bump PRs.
- Still not run locally: actionlint (not installed; not retried). Post-merge "Last checked" status and PR CI remain owner-side checks per spec.
- Size/duplication rules: not applicable (config only). No fixes needed.
