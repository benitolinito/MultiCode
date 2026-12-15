# Contributing to MultiCode

Thanks for helping. Bug reports, fixes, docs and tests are all welcome. For a larger change, open an issue first so we can agree on the approach before you write the code.

## Report a security problem privately

Don't describe a vulnerability in a public issue. [Ask for a private contact](https://github.com/benitolinito/MultiCode/issues/new?template=private_contact.yml) instead, with no details, and the maintainer will reply to arrange a private way to share them. Never post a full room token in an issue, a log or a screenshot. Anyone who has one can join that room.

## Set up

You need Node.js 22.5 or newer, npm and Git. CI uses Node 22. To try hosting, you also need a signed-in Codex CLI or Claude Code. See [Requirements](README.md#requirements).

```bash
git clone https://github.com/benitolinito/MultiCode.git
cd MultiCode
npm ci
npm run build
```

This is an npm workspaces monorepo. Use npm, and commit `package-lock.json` if your change updates it.

## Check your change

Run these before you open a pull request. CI runs the same three.

```bash
npm run typecheck  # TypeScript checks, including the relay Worker and webview
npm run lint       # Build, then oxlint with type-aware rules
npm test           # Build, then run the Vitest suite
```

To run one test file, build first, then run `npx vitest run <file>`. `npm test` includes the end-to-end tests in `packages/e2e`, which are skipped on Windows.

The packages import each other through their compiled `dist/` output. Keep `npx tsc -b -w` running in another terminal so edits in one package reach the others. The README's [Development](README.md#development) section covers running the CLI from source, debugging the VS Code extension with <kbd>F5</kbd> and running the relay locally.

## Where things live

| Directory | What it holds |
| --- | --- |
| [`packages/cli`](packages/cli) | The `multicode` command and the host |
| [`packages/protocol`](packages/protocol) | Shared schemas, event types and the product version |
| [`packages/session-core`](packages/session-core) | The room secret and the local control socket |
| [`packages/workspace`](packages/workspace) | Checkout leases, participant mirrors and checkpoints |
| [`packages/agent-adapters`](packages/agent-adapters) | The Codex and Claude Code integrations |
| [`packages/room-client`](packages/room-client) | The participant's connection to a room |
| [`packages/relay`](packages/relay) | The Node relay |
| [`packages/e2e`](packages/e2e) | End-to-end tests and compatibility capture tools |
| [`apps/vscode`](apps/vscode) | The VS Code extension and its webview |
| [`apps/relay-worker`](apps/relay-worker) | The relay on Cloudflare Workers |
| [`compat-fixtures`](compat-fixtures) | Recorded output of earlier versions, replayed by the tests |
| [`website`](website) | The site at [multicode.party](https://multicode.party/). See [website/README.md](website/README.md) |
| [`docs/design`](docs/design) | Design records that explain past decisions |
| [`scripts`](scripts) | Release, packaging, relay deploy and smoke-test scripts |

## Keep older versions working

Hosts, clients and relays update on their own schedules. A change to the wire protocol or to saved room state must follow the [compatibility rules](RELEASING.md#3-compatibility-rules). The tests in `compat-fixtures` catch most breaks.

## Pull requests

- Keep each pull request to one change, and explain what it fixes and how you tested it.
- Add or update tests for behavior you change.
- Update the README or the website when you change what users see or type.
- For a change users will notice, add a line under `## Unreleased` in [apps/vscode/CHANGELOG.md](apps/vscode/CHANGELOG.md). Create the section if it isn't there.

Maintainers handle releases and relay deploys. See [RELEASING.md](RELEASING.md).

## Code of conduct

Everyone taking part is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
