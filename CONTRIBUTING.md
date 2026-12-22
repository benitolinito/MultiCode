# Contributing to MultiCode

Thanks for helping. Bug reports, fixes, docs and tests are all welcome. For a larger change, open an issue first so we can agree on the approach before you write the code.

## Report a security problem privately

Don't describe a vulnerability in a public issue. [Report it privately](https://github.com/benitolinito/MultiCode/security/advisories/new) instead: only you and the maintainers can see the report. If that form does not work for you, [ask for a private contact](https://github.com/benitolinito/MultiCode/issues/new?template=private_contact.yml), with no details. Never post a full room token in an issue, a log or a screenshot. Anyone who has one can join that room.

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

To run one test file, build first, then run `npx vitest run <file>`. `npm test` includes the end-to-end tests in `packages/e2e`, which are skipped on Windows; run only those with `npx vitest run packages/e2e`. `npm run clean` removes the TypeScript build output.

CI runs `npm run typecheck` and `npm run lint`, then packages the VSIX, while the
suite runs in jobs of its own: two shards on Linux and three each on macOS and
Windows, balanced by `scripts/test-durations.json`. Refresh that file with
`node scripts/test-durations.mjs` after adding or splitting a slow test file.

## Preview the UI

A change to the chat sidebar or the terminal UI is easier to review when you can see it. `npm run preview:ui` renders both in every state the preview tests drive (a busy room, a question, a plan, someone watching, a stopped room and more) and writes the pages to `ui-preview/`, which git ignores:

```bash
npm run preview:ui              # build the webview, capture the states, write ui-preview/index.html
npm run preview:ui -- --serve   # the same, then serve it at http://127.0.0.1:<port>/
```

The index shows each chat state at 300px in VS Code's dark and light themes and at 460px. Each page loads the real webview bundle, so open one on its own and resize it to check another width. The terminal frames are at 100, 64 and 44 columns. The states come from `apps/vscode/src/chat-view.preview.test.ts` and `packages/cli/src/tui/app.preview.test.ts`; add a state there when your change has one. Those files are skipped in the normal test run but still compile with the code they drive.

## Run it from source

The packages import each other through their compiled `dist/` output, so an edit in one package is invisible to the others until it is rebuilt. For live development, keep TypeScript watching in one terminal:

```bash
npx tsc -b -w
```

Then, in another:

- **CLI:** `npm run dev -w packages/cli -- <command> [options]` runs the CLI
  from source with `tsx`, for example
  `npm run dev -w packages/cli -- host --agent claude`. (The shorter
  `npm run dev -- <command>` works only for a command without options: npm
  keeps the options for itself.) In VS Code, the **Debug CLI** launch
  configuration runs `multicode doctor` from `packages/cli/dist` under the
  debugger.
- **VS Code extension:** press <kbd>F5</kbd> (**Run MultiCode extension**). It
  bundles the extension with sourcemaps
  (`npm run bundle:dev -w multicode`) and opens an Extension Development Host in which the
  development build takes precedence over an installed MultiCode. The extension
  runs its bundled CLI, `apps/vscode/dist/multicode-cli.mjs`, when it exists, so
  re-run the dev bundle (or <kbd>F5</kbd> again) after changing CLI code.
- **Relay:** `npm run relay:dev` runs the Cloudflare relay locally (see
  [Run your own relay](docs/self-hosting.md#run-your-own-relay)).

Package the extension as a VSIX in `apps/vscode`:

```bash
npm run package -w multicode
```

To install the CLI you built on your `PATH`, see [From source](docs/cli.md#from-source). To install the extension you built, see [Build from this checkout](docs/vscode.md#build-from-this-checkout).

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
| [`docs`](docs) | The user guides the README links to |
| [`docs/design`](docs/design) | Design records that explain past decisions |
| [`scripts`](scripts) | Release, packaging, relay deploy and smoke-test scripts |

## Keep older versions working

Hosts, clients and relays update on their own schedules. A change to the wire protocol or to saved room state must follow the [compatibility rules](RELEASING.md#3-compatibility-rules). The tests in `compat-fixtures` catch most breaks.

## Pull requests

- Keep each pull request to one change, and explain what it fixes and how you tested it.
- Add or update tests for behavior you change.
- Update the README, the guides in [`docs`](docs) or the website when you change what users see or type.
- For a change users will notice, add a line under `## Unreleased` in [apps/vscode/CHANGELOG.md](apps/vscode/CHANGELOG.md). Create the section if it isn't there.

Maintainers handle releases and relay deploys. See [RELEASING.md](RELEASING.md).

## Code of conduct

Everyone taking part is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
