# Releasing MultiCode

This guide is for maintainers. It covers product releases, relay deploys, and
the compatibility rules that let them ship in any order without locking anyone
out. The [README](README.md) is the user-facing guide.

Three things ship separately and are upgraded on their own schedules:

- **Clients and hosts.** The VS Code extension (Marketplace and Open VSX) and
  the CLI (npm, as `@benitolinito/multicode`). Many CLI hosts are global npm
  installs or git clones that are updated only when their owner runs
  `npm i -g` or pulls, so they can run months behind.
- **The public relay** on Cloudflare (`apps/relay-worker`), deployed by hand.
- **Self-hosted relays.** Node relays (`packages/relay`) and forks of the
  Worker run by other people. They can stay behind indefinitely.

## 1. Product releases

MultiCode has one product version, `productVersion`. The extension, the CLI
(`multicode --version`, `multicode doctor`) and the agent adapters all report
it. It is stored in two places that must match, which
`scripts/release-metadata.test.mjs` checks:

- `apps/vscode/package.json` `version`
- `packages/protocol/src/version.ts` `productVersion`

The npm package's version is not stored anywhere: `npm run pack:cli`
(`scripts/pack-cli.mjs`) writes its `package.json` from `productVersion`.

To release:

1. Make sure `apps/vscode/CHANGELOG.md` has a `## Unreleased` section that
   describes the release for users. It becomes the release notes and the
   Marketplace changelog.
2. Run `npm run release:prepare -- x.y.z`. It refuses a version that is not a
   plain `x.y.z` or is not greater than the current one. It sets the version in
   `apps/vscode/package.json`, `package-lock.json` and
   `packages/protocol/src/version.ts`, and renames `## Unreleased` to
   `## x.y.z`. It never commits, tags or pushes.
3. Add a wire capture for the new version (see the checklist below) and
   review the diff. Stage everything, including the new, untracked capture
   directory under `compat-fixtures/` (`git commit -a` would leave it out):
   `git add -A && git commit -m "release: vx.y.z"`, then push to `main`.

A push to `main` runs the **Build VS Code extension** workflow
(`.github/workflows/build-vscode-extension.yml`). The release commit changes
`apps/vscode/package.json`, which is in the workflow's path filters, so the
workflow runs. Its jobs:

- **Package VSIX** (`build`): type-check, lint, the packaged-bundle smoke
  test, the npm package (`npm run pack:cli`), the e2e tests against the
  bundled CLI, and the release notes. Extracting the notes
  (`node scripts/changelog.mjs section <version> apps/vscode/CHANGELOG.md`)
  fails the build when the CHANGELOG has no section for the version.
- **Smoke-test VSIX** (`smoke`): unpacks the VSIX and runs it on Linux and
  macOS across several Node versions, then installs the npm tarball with
  `npm i -g` into a temporary prefix and runs `multicode --version`, `--help`
  and `doctor` (`scripts/smoke-npm.mjs`). The Windows job does the same.
- **Unit tests (ubuntu-latest, 1/2 and 2/2)** (`test-linux`): the whole suite
  in two shards, split by `scripts/test-durations.json` (see
  `vitest.config.ts`).
- **Unit tests (macos-latest, 1/3 to 3/3)** (`test-macos`): the same, in three
  shards.
- **Publish GitHub Release** (`release`): runs only on a push to `main`, in
  the `release` environment, and needs `build`, `test-linux`, `test-macos` and
  `smoke`. The Windows jobs (**Smoke-test VSIX (windows-latest, Node 22)**,
  **Unit tests (windows-latest, 1/3 to 3/3)**), **VS Code e2e (1.96.0 /
  stable)**, which installs the VSIX in real VS Code,
  **Cross-version compatibility (N-1)**, which runs only when room protocol
  code changed (or there is no earlier commit to compare with), and **Lint
  workflows** run, but do not gate a release.

Every run keeps the VSIX and its release notes as the Actions artifact
`multicode-<run_number>`, and the npm tarball
(`benitolinito-multicode-x.y.z.tgz`) as `multicode-npm-<run_number>`, for 14
days.

The release job publishes to the Visual Studio Marketplace first (Trusted
Publishing, no stored token), then Open VSX (with the `OVSX_PAT` secret of the
`release` environment, a token of a member of the `benitolinito` namespace; the step skips
itself if the secret is ever removed), then npm (Trusted Publishing, no stored
token; see [npm](#npm)), and creates the GitHub Release `vx.y.z` with the VSIX
last. The Marketplace goes first because it is the store most likely to
refuse a version; when it does, nothing is published anywhere. The GitHub
Release is the "fully shipped" marker: when it exists, the release job skips
every step, so further commits at the same version publish nothing and only
produce Actions artifacts. A manual `workflow_dispatch` run never publishes.

**A failed publish.** If a store fails, the GitHub Release is not created. Fix
the cause (an expired token, an outage) and use **Re-run failed jobs** on that
workflow run. Both stores publish with `--skip-duplicate`, so a store that
already has the version is a no-op, and the re-run finishes the partial
release. Do not bump the version to retry. The npm step does the same by
checking `npm view @benitolinito/multicode@x.y.z` first.

**Publishing tools.** The release job publishes with the `vsce` and `ovsx`
pinned in `.github/release-tools/package.json`, installed with
`npm ci --ignore-scripts` from that directory's `package-lock.json`, so every
package they load is a locked version with an integrity hash rather than
whatever npm resolves on the day. The build job installs them the same way, so
a pull request that breaks that lockfile fails before it can reach a release.
Dependabot updates them in their own monthly pull request with the same 7-day
cooldown as the root lockfile. This `vsce` can be a different version from the
one in the root `package-lock.json` that packages the VSIX; publishing only
uploads the packaged file. Prefer letting Dependabot change these versions. To
change one by hand, edit `.github/release-tools/package.json` and run this in
that directory, which resolves every new dependency to a version at least a
week old, as the cooldown would:

```bash
# macOS; on Linux use --before="$(date -u -d '7 days ago' +%FT%TZ)"
npm install --package-lock-only --ignore-scripts --before="$(date -u -v-7d +%FT%TZ)"
```

### npm

The CLI is published to npm as
[`@benitolinito/multicode`](https://www.npmjs.com/package/@benitolinito/multicode),
installed with `npm i -g @benitolinito/multicode`. The unscoped `multicode`
package on npm is an unrelated project. The workspace packages
(`@multicode/*`) stay private: `npm run pack:cli` builds a separate package in
`packages/cli/npm/package/` (git-ignored) with a generated `package.json`, the
CLI as one esbuild bundle (`bin/multicode.mjs`, built with the same options as
the VSIX's `dist/multicode-cli.mjs`, so it has no runtime dependencies),
`packages/cli/README.md` (the npm page) and `packages/cli/LICENSE`, and packs
it into `packages/cli/npm/benitolinito-multicode-x.y.z.tgz`. Claude Code is not
bundled; the CLI runs the user's `claude` and `codex` from `PATH`.

To try a package locally without publishing:

```bash
npm run pack:cli
node scripts/smoke-npm.mjs packages/cli/npm    # npm i -g into a temporary prefix, then multicode --version, --help, doctor
```

The release job publishes with npm Trusted Publishing: npm 11.5.1 or newer
exchanges the job's GitHub OIDC token (`id-token: write`) for a short-lived
publish token, so no npm token is stored, and adds a provenance statement.
`repository.url` in the generated `package.json` must name this repository
(`git+https://github.com/benitolinito/MultiCode.git`) for npm to accept it. The
step skips a version npm already has. A Trusted Publisher can only be added to
a package that exists, so **while the package is not on npm, the step skips
with a warning** and the release goes on without npm.

**One-time setup: the first publish, by hand.** Do it right after the change
that added the npm package is merged, at the version `main` is on (0.5.1),
not at the next release: the README and the CHANGELOG already give
`npm i -g @benitolinito/multicode`, which fails with a 404 until the package
exists, and a release run before then skips npm.

1. Take the tarball of any `main` build run whose version is not on npm yet,
   such as the run of the merge commit: download its `multicode-npm-<run_number>`
   artifact (it passed the smoke tests), or check out that commit and run
   `npm run pack:cli` followed by `node scripts/smoke-npm.mjs packages/cli/npm`.
   A version that already has a GitHub Release (like 0.5.1) is fine: the
   release job skips released versions, so CI will not try to publish it
   again.
2. Publish it from an npm account that will own the package, signed in with
   `npm login`:

   ```bash
   npm publish benitolinito-multicode-x.y.z.tgz --access public --provenance=false
   ```

   `--provenance=false` overrides the package's `publishConfig`, because a
   laptop cannot produce a provenance statement; only CI can.
   The `@benitolinito` scope must be the account's username or an npm
   organization it belongs to.
3. On npmjs.com, open the package's **Settings**, and under **Trusted
   Publisher** choose **GitHub Actions** with owner `benitolinito`,
   repository `MultiCode`, workflow filename `build-vscode-extension.yml`, and
   environment `release`.
4. Optionally, under **Publishing access**, choose **Require two-factor
   authentication and disallow tokens**. Trusted Publishing keeps working, and
   no token can publish the package.

From the next release on, the release job publishes to npm by itself. If it
fails with a 404 or an authentication error, check the Trusted Publisher
settings against the workflow (owner, repository, file name, environment); the
package must exist and the job must run on `main` of `benitolinito/MultiCode`.

### The `release` environment

The release job runs in the GitHub environment `release`, whose deployment
branch policy allows only `main` (**Settings → Environments → release**). The
environment's name is in the job's OIDC token, so binding a store's trusted
publisher to it means a token minted by a workflow on any other branch is
refused, even one that edits `build-vscode-extension.yml`. Keep it bound:

- npm: Trusted Publisher environment `release` (above), or
  `npm trust github @benitolinito/multicode --repo benitolinito/MultiCode --file build-vscode-extension.yml --env release`.
- Visual Studio Marketplace: if the publisher's Trusted Publishing policy can
  name an environment, set it to `release`.
- Open VSX: keep `OVSX_PAT` as a secret of the `release` environment, not of
  the repository, so only jobs in that environment, and so only `main`, can
  read it.

### Store accounts

The extension ID is `benitolinito.multicode`: the `publisher` and `name` in
`apps/vscode/package.json`, with the display name "MultiCode — Multiplayer Codex & Claude Code". It replaces
`benitolinito1.multicode-vscode` ("MultiCode — Shared Codex & Claude
Sessions"), which VS Code treats as a different extension and which gets no
further releases. `apps/vscode/src/old-publisher.ts` still handles machines
that have the old extension installed.

**Names are unique across the whole Marketplace.** VS Code's publishing docs
say an extension's `name`, and its `displayName`, must be unique for every
extension, not just within one publisher, and that removing an extension
reserves its name permanently, even for its own publisher. That is why the
new listing uses a new `name` and `displayName` instead of the old ones.

Done:

- **Visual Studio Marketplace.** The `benitolinito` publisher has a Trusted
  Publishing policy for the repository `benitolinito/MultiCode` and the
  workflow `build-vscode-extension.yml`. The release job publishes with
  `vsce publish --oidc`, and no token is stored. 0.5.0 was the first release
  under the new ID and published this way:
  <https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode>.
- **Open VSX.** The [verified `benitolinito` namespace](https://github.com/EclipseFdn/open-vsx.org/issues/17169)
  must match the extension publisher. The release job uses `OVSX_PAT` (a
  secret of the `release` environment) to
  publish [MultiCode on Open VSX](https://open-vsx.org/extension/benitolinito/multicode).
- **The old listing.** `benitolinito1.multicode-vscode` has been removed from
  the Marketplace. Its name stays reserved, which is fine: nothing is
  published under it again.

Still open:

- **A Marketplace deprecation entry** for `benitolinito1.multicode-vscode`,
  pointing to `benitolinito.multicode`
  ([microsoft/vsmarketplace#2384](https://github.com/microsoft/vsmarketplace/issues/2384)),
  so VS Code tells people who still have the old extension to switch.

If the Marketplace ever refuses a publish because a `name` or `displayName`
exists (only possible after changing either), nothing has been published
anywhere, because the Marketplace runs first. Changing them changes the
extension ID everywhere it appears (grep for `benitolinito.multicode`).

## 2. Relay deploys

Deploy the Cloudflare relay with:

```bash
npm run relay:deploy -- --dry-run   # every check and `wrangler deploy --dry-run`; nothing is uploaded
npm run relay:deploy
```

`scripts/deploy-relay.mjs` checks, in order:

| Check | Fails when | Override |
| --- | --- | --- |
| Clean inputs | `apps/relay-worker`, `packages/protocol`, `package.json` or `package-lock.json` has uncommitted or untracked changes. Changes elsewhere only warn. | none: commit or stash |
| Merged | HEAD is not on `main`'s upstream (fetched first), or `main` has no upstream | `--allow-unmerged` (for example a fork's branch) |
| Tests | `packages/protocol` and `packages/relay` do not build, or the relay conformance tests fail | `--skip-tests` |
| Protocol | the live relay's `/health` lists a pipe protocol this build no longer accepts | `--allow-protocol-change`, only after the support window (section 3) |
| Rollback | HEAD is older than the live `build`. This only warns; for an emergency, `npx wrangler rollback` in `apps/relay-worker` is faster. | none needed |

The live relay is the public one unless `--relay-url <wss|https URL>` or
`MULTICODE_RELAY_URL` names another. When `/health` cannot be read (a first
deploy), the protocol and rollback checks are skipped with a warning.

The deploy records the commit in the Worker's version message and tag, and in
`RELAY_BUILD`. After a deploy, read `/health`
(`curl https://multicode-relay.blin97198.workers.dev/health`): `build` is the
deployed commit, and `protocol` (or `protocols`, on a relay that accepts more
than one) is what it accepts. Deploying drops every open connection; a host
can resume its room within `HOST_RESUME_WINDOW_MS` (10 minutes by default),
and participants reconnect.

A raw `npx wrangler deploy` in `apps/relay-worker` is the unguarded escape
hatch. It skips every check above and leaves `build` off `/health`, so use it
only when the guard itself is broken.

## 3. Compatibility rules

Assume that every combination of host, participant and relay versions is in
use: a new extension against last month's git-cloned host, a new host against
a self-hosted relay from last year. Every combination must keep working, or
fail with a clear "Update MultiCode" message (close code `outdated`, 4010).
Saved room state from earlier versions must still resume.

### Additive changes (the default)

Almost every change is additive and ships in any order:

- New wire fields are **optional**. Old peers ignore them, and new code must
  work when they are missing, because the other side may be older.
- New message or event types are ignored by old peers, and new code must
  tolerate peers that never send them.
- The relay paths `/v3/host` and `/v3/rooms/<code>` are **frozen**. Do not
  add, rename or reinterpret them.
- An additive change does **not** bump `pipeProtocolVersion`
  (`packages/protocol/src/pipe.ts`). The version is part of the relay URL, so
  a bump is a breaking change for every relay (see below).
- Clients must also tolerate an older relay: one without a new `/health`
  field, close code or relay control.

### Breaking pipe changes: expand, migrate, contract

A change that old relays or peers cannot handle (a `pipeProtocolVersion`
bump, a new path, a different frame format) goes in three steps. **The relay
always goes first**, because clients on protocol N+1 cannot reach a relay
that only routes N.

1. **Expand.** Deploy a relay that accepts both N and N+1, with
   `npm run relay:deploy`. Check that `/health` lists both. Tell self-hosted
   relay operators to update.
2. **Migrate.** Release clients and hosts that speak N+1, and still fall back
   to N, or say "Update MultiCode", when the relay or the peer is older.
3. **Contract.** Remove N only after the support window: **no sooner than 3
   months and 2 extension releases after the migrate release**, because
   git-cloned CLI hosts lag. Deploy that relay with
   `npm run relay:deploy -- --allow-protocol-change`.

Never deploy a relay that refuses the protocol of the current Marketplace
version, or of the last release a git-cloned host could still be on. Raising
the wire floor (the oldest client a host admits) follows the retention rules
in [`compat-fixtures/README.md`](compat-fixtures/README.md).

### Saved room state

A host saves room state so that `multicode host --resume` and **Resume Room**
can pick a room up again. A change to the snapshot format needs a migration
from every earlier format and committed room-state fixtures, so that state
written by earlier versions still resumes. See the room-state section of
[`compat-fixtures/README.md`](compat-fixtures/README.md) for when to capture
(`npm run compat:capture -- room-state`) and the retention rules. The schema
lives in `packages/cli/src/room/room-state-schema.ts`.

## 4. Pre-release checklist

- [ ] `## Unreleased` in `apps/vscode/CHANGELOG.md` describes every
      user-visible change.
- [ ] Any relay change this release depends on is already deployed, and
      `/health` shows its `build` (section 2).
- [ ] Wire changes are additive, or follow expand, migrate, contract
      (section 3). `pipeProtocolVersion` is unchanged, or the expand relay is
      live.
- [ ] Room-state format changes have a migration and fixtures.
- [ ] `npm run release:prepare -- x.y.z`.
- [ ] `npm run build`, then the wire capture for the new version:
      `npm run compat:capture -- --label x.y.z --host-root . --client-root . --same-as-if-unchanged`.
- [ ] `npm test` passes locally.
- [ ] Commit `release: vx.y.z` (with the new capture files) and push to `main`.
- [ ] The workflow's release job is green, the GitHub Release `vx.y.z` exists,
      and the Marketplace and npm (`npm view @benitolinito/multicode version`)
      list the version. If a store failed, use **Re-run failed jobs**.
