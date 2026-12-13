# Owner decisions for the hardening work (2026-12-10)

These settle every `needs_user_decision` item in the cluster specs. Implementers follow them as written.

## Decided by the owner

- **accept-session (approvals):** ship it **host-only and pinned**.
  - Only the host or a reviewer can grant it.
  - The grant covers one exact command, not a prefix or pattern, and is announced to the whole room.
  - Never offer it for commands that run repository-defined code: npm/yarn/pnpm scripts and test, make, pytest, cargo test/run, go test, gradle/mvn, or any script under the workspace.
  - Codex `acceptForSession` maps only under the same rules.
- **codex-default-mode (codex-parity-status):** add a fourth, Codex-only mode, **`sandboxed`**, and make it the Codex default. It keeps today's behaviour (on-request approvals plus the workspace-write sandbox) and is labelled honestly in both UIs. `ask`, `auto-edit` and `plan` map to Codex thread policies, and none is looser than the room policy.
- **asymmetric-reviewer-invite (agent-policy):** **implement** asymmetric v2 reviewer invites.
  - The proof is an Ed25519 signature and the channel key comes from X25519, so the host stores only public keys.
  - The three-segment invite encoding stays backward compatible, and existing invites keep working.
  - The change gets wire-compatibility golden tests.
- **claude-bash-sandbox (agent-policy):** **opt-in host setting, off by default.** It uses the SDK `sandbox` option with denyRead for `~/.multicode` and credential paths, `failIfUnavailable: false`, and a clear notice when the sandbox is unavailable on the OS.

## Defaults chosen (no owner action needed now)

- **first-recordings (adapter-tests):** build the recorder script, the scrubber and the fixture-hygiene test. **Do not record or commit real model output**; the owner will run the recorder later. Until then, commit hand-built fixtures derived from the SDK and app-server schemas.
- **live-ci-recording (adapter-tests):** **defer.** It needs GitHub secrets, which is a settings change. If added later, make it `workflow_dispatch` only.
- **main-branch-protection (ci-release):** not done by Claude, because it is a GitHub settings change. When the cluster lands, the owner may add a ruleset that requires the stable CI check names listed in `ci-release.md`, with admin bypass and no required reviews.

## Global rules for implementers

- Nothing is deployed, pushed, or changed in GitHub or Cloudflare settings. No `.env` files are touched.
- Deployed Cloudflare relays and older git-cloned hosts or CLIs must keep working, or fail with a clear upgrade message.
- Saved room state from earlier versions must still resume.

## Code-size rules (owner decision, 2026-12-10; applies from wave 5)

- Do not create a new non-test source file under about 50 lines unless at least two modules import it. Small helpers live in the module that uses them.
- A task that consolidates or replaces logic deletes the old copies in the same task. A compat fallback that must stay is named in a comment.
- Consolidation tasks (marked `consolidate` in the wave plan, `plans/hardening/waves.json`, kept at the git tag `archive/plans`) must reduce non-test source lines in the files they own. Each wave gate reports the wave's net source-line change.
- **Wave 30, final cleanup:** merge tiny single-use files, including those added in waves 1–4 such as `host-prompt.ts`, `redact.ts` and `diagnostics.ts`. Confirm no duplicated room-state, approval or host-command logic remains, and report the net line change for the whole effort.
