# relay-deploy-guard progress
- [x] 1 worker /health build field (apps/relay-worker/src/index.ts)
- [x] 2 scripts/deploy-relay.mjs (checkDeploy + gather + wrangler spawn)
- [x] 3 scripts/deploy-relay.test.mjs
- [x] 4 package.json scripts (root + relay-worker)
- [x] 5 READMEs
- [x] 6 build-locked + focused tests

Done. Focused: vitest scripts/deploy-relay.test.mjs (26), apps/relay-worker + packages/relay pass; tsc -p apps/relay-worker ok; oxlint ok.
build-locked.sh fails on packages/cli/src/agent.ts (other task's in-progress edits, not owned).
Not run: real `relay:deploy --dry-run` (would git fetch + build + wrangler); covered by mocked main() tests.
needs-followup: none.

## Review
- Checked against ci-release.md#relay-deploy-guard design steps 1-6 and DECISIONS.md: all implemented. Steps a-f run in the spec's order (build before tests and the protocol import). Upstream is read from git. A failed fetch warns and names the local ref. Protocols come from `protocols ?? [protocol]`. The rollback check uses a strict ancestor. The wrangler args match the spec. Checked them against `wrangler deploy --help` (4.171.1): --message, --tag, --var, --dry-run and --outdir all exist.
- Worker /health: the change only adds a field. `build` appears only when RELAY_BUILD is set. conformance and worker tests are unaffected. relay-worker imports only @multicode/protocol, so the guarded paths are complete.
- Only the relay:deploy hunk changed in root package.json. The relay-worker `deploy` resolves the repo root from import.meta.url, so it works from its own directory. Every main() test mocks git, the network, node and wrangler. vitest picks up scripts/**/*.test.mjs.
- Fix: the `--dry-run` temp outdir was never removed, in real runs and in every test run of the dry-run case. It is now removed in a finally block after wrangler exits.
- File-size and duplication rules: the new script is 300 lines, and this is not a consolidation task.
- Verified: build-locked.sh passes now; vitest on scripts/deploy-relay.test.mjs, apps/relay-worker and packages/relay (62 passed, 1 skipped); `tsc -p apps/relay-worker` passes.
- Not run, by the rules: a real `relay:deploy --dry-run`, because it runs git fetch and wrangler.
