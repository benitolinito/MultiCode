# MultiCode

**Share one Codex or Claude Code session with your team.** Pair in VS Code, Cursor, Windsurf or the terminal. Everyone sees the same prompts, can follow the agent’s work live, and can review the diff. A teammate can steer an active turn without a repo clone or an agent account.

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/benitolinito.multicode.svg)](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) [![Open VSX](https://img.shields.io/open-vsx/v/benitolinito/multicode?label=Open%20VSX)](https://open-vsx.org/extension/benitolinito/multicode) [![npm](https://img.shields.io/npm/v/@benitolinito/multicode)](https://www.npmjs.com/package/@benitolinito/multicode) [![MIT license](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/benitolinito/MultiCode?style=social)](https://github.com/benitolinito/MultiCode)

[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) · [Open VSX](https://open-vsx.org/extension/benitolinito/multicode) · [CLI on npm](https://www.npmjs.com/package/@benitolinito/multicode) · [Website](https://multicode.party/) · [Join a room](https://multicode.party/join/)

[![Example session. Ben asks Codex to fix duplicate messages. Luis steers it to use message IDs, and all three tests pass.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/website/assets/shared-session.gif)](https://multicode.party/demo/)

Free, MIT licensed and end-to-end encrypted. Claude Code support is experimental. The host’s agent usage rates apply.

[Try in browser](https://multicode.party/demo/) · [Docs](https://multicode.party/docs/) · [Privacy](https://multicode.party/privacy/) · [Status](https://multicode.party/status/) · [Changelog](https://multicode.party/changelog/) · [Discussions](https://github.com/benitolinito/MultiCode/discussions)

**Guides** · [Share Codex](https://multicode.party/guides/share-codex-session/) · [Use Claude Code together](https://multicode.party/guides/share-claude-code-session/) · [Pair in VS Code](https://multicode.party/guides/pair-programming-vs-code/) · [Review AI-generated code](https://multicode.party/guides/review-ai-code/)

## Quick start

**Got a read-only browser link?** Open it directly in your browser.

**Got a room invite?** You don't need a clone of the repository or an agent account. Install the extension, run **MultiCode: Join Room** and paste the invite (older versions take only the room token). Or, in a terminal, run `npx @benitolinito/multicode join` and paste the invite when asked (this needs Node.js 22.5 or newer). The [join page](https://multicode.party/join/) has the details.

1. **Install and host.** Install the extension from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) (or press Ctrl+P, or Cmd+P on Mac, and run `ext install benitolinito.multicode`) or, in Cursor and Windsurf, from [Open VSX](https://open-vsx.org/extension/benitolinito/multicode). Open a Git repository with no uncommitted changes and run **MultiCode: Host Room**. The invite is copied to your clipboard. From a terminal, run `npm i -g @benitolinito/multicode`, then `multicode host` to print the room token (see [the terminal guide](docs/cli.md#install)).
2. **Invite.** Send the invite to your teammates. From VS Code it includes the install link; either way it holds the room token (`XXXXX-XXXXX.<room-secret>`). Anyone who has the token can join, so treat it like a password.
3. **Join.** Teammates install MultiCode, run **MultiCode: Join Room** and paste the invite (older versions take only the room token), or run `npx @benitolinito/multicode join` in a terminal and paste it when asked.

Hosts and CLI users need Node.js 22.5 or newer. Joining from the extension doesn't (0.5.9 and older: it does). The host also needs Git and a signed-in Codex CLI 0.157.0+ or Claude Code 2.1.239+ (experimental). See [Requirements](#requirements). The agent runs on the host's account, so everyone's prompts count against the host's API usage or plan. New joiners can prompt. Only the host, and the people the host makes reviewers, can approve the agent's commands and edits.

Rooms use the public relay at `wss://multicode-relay.blin97198.workers.dev` by default, so there are no accounts or network settings, just the invite. You can also [run your own relay](docs/self-hosting.md#run-your-own-relay).

## Watch in a browser

On a relay that supports browser guests, the host can open **Invite → Watch only**. From a second terminal in the hosted checkout, run `multicode viewer-invite`. Guests open the link directly on desktop or mobile. No installation or sign-in is required.

Anyone with the link can follow new prompts, replies, participant names and activity for up to one hour. Guests cannot prompt, steer, approve or access the workspace. **Invite → Watch with code** or `multicode viewer-invite --patches` also includes the latest shared diff, which can contain earlier edits. Share only with people you trust. Messages and patches may contain secrets.

Choose **Stop sharing** or run `multicode viewer-invite --stop` to revoke the link for everyone. Creating another link replaces the old one. Browser sharing ends when the host exits. See [browser guest setup and privacy](docs/design/BROWSER-GUEST.md) to run it locally.

[![Read-only browser demo showing Luis steering Codex, the change to message IDs and the three passing tests.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/assets/browser-session.png)](https://multicode.party/demo/)

## How it works

```text
Host + Agent ── outbound WSS ──▶ MultiCode relay (Cloudflare) ◀── outbound WSS ── Collaborator
```

- **The host runs the room.** The agent runs on the host's machine, in the host's checkout and on the host's account, and its changes appear there immediately. The room lasts as long as the host does.
- **The relay can't read the room.** Every frame is end-to-end encrypted with the secret in the invite, which never reaches the relay. The relay sees the room locator, connection times, frame sizes and IP addresses, not names, prompts, agent output or code.
- **One queue, one turn at a time.** Everyone's prompts wait in one queue. Anyone who can prompt can edit, remove or steer a queued prompt.
- **The host decides who can do what.** The host chooses who can prompt and who can review. Only the host and reviewers can approve the agent's commands and edits or undo its turns.
- **Your own checkout is never touched.** VS Code participants get the host's files in a separate MultiCode-managed mirror.
- **Rooms survive drops and restarts.** If the host's connection drops or the host restarts, the room pauses for up to 10 minutes instead of ending, and participants reconnect on their own when the host is back.

[How MultiCode works](docs/how-it-works.md) has the details, the Git safety model and the current limitations.

## Requirements

- [Node.js](https://nodejs.org/) 22.5 or newer, on your `PATH`, to host or to use the CLI. Hosting from VS Code needs it too: the extension runs its bundled MultiCode CLI with `node`. Joining from the extension doesn't (0.5.9 and older: it does).
- VS Code 1.96 or newer (or a VS Code-based editor such as Cursor or Windsurf), or a terminal for the CLI.
- Hosting also needs:
  - Git, and a Git repository with at least one commit and no uncommitted changes. Commit or stash tracked and untracked changes before you host.
  - A coding agent, signed in on the host:
    - [Codex CLI](https://github.com/openai/codex) 0.157.0 or newer, signed in with `codex login`. In VS Code, MultiCode can also use the Codex that comes with OpenAI's ChatGPT extension.
    - Or [Claude Code](https://code.claude.com/docs/en/overview) 2.1.239 or newer (experimental), with an Anthropic API key (`ANTHROPIC_API_KEY`, or in VS Code **MultiCode: Configure Claude API Key**), `claude auth login`, a cloud provider, or a company gateway. A Claude.ai plan also works after a one-time confirmation; see [Signing in and who pays](docs/agents-and-approvals.md#signing-in-and-who-pays).

    An older agent gets a warning, not a refusal. MultiCode has been tested through Claude Code 2.1.350 and Codex 0.178.0. `multicode doctor` (or **MultiCode: Check Setup**) shows what you have.
- Joining: no clone of the host's repository and no agent installation.
- Everyone in a room needs MultiCode 0.5.0 or newer. Versions don't have to match: releases since 0.5.0 work with each other. MultiCode 0.4.17 and older cannot join rooms hosted with 0.5.0 or newer.

## Documentation

| Guide | What it covers |
| --- | --- |
| [VS Code extension](docs/vscode.md) | Installing, commands, the chat sidebar, Workspace Trust and settings |
| [Terminal](docs/cli.md) | Installing the CLI, hosting and joining from a terminal, and every room command |
| [Agents and approvals](docs/agents-and-approvals.md) | Who pays for prompts, approval modes, what the agent may do without asking, and the Codex and Claude sandboxes |
| [How it works](docs/how-it-works.md) | Encryption, the relay, the prompt queue, host restarts, the Git safety model and current limitations |
| [Self-hosting](docs/self-hosting.md) | Keeping a room up on a server or Codespace, and running your own relay |

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, running MultiCode from source and the checks to run before a pull request.

If MultiCode helps your team, a [GitHub star](https://github.com/benitolinito/MultiCode) helps others find it.

## License

[MIT](LICENSE)

MultiCode is an independent open-source project. It is not affiliated with or endorsed by Anthropic or OpenAI. Claude, Claude Code, Codex and ChatGPT are trademarks of their respective owners.
