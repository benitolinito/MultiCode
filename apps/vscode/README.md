<p align="center">
  <img src="media/multicode-square.png" width="128" alt="MultiCode logo">
</p>

# MultiCode

Pair-program with teammates through one shared Codex or Claude coding-agent session—without leaving VS Code.

[Install from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) · [Documentation](https://github.com/benitolinito/MultiCode) · [Report an issue](https://github.com/benitolinito/MultiCode/issues)

## Start collaborating

1. Open a Git repository in VS Code.
2. Run **MultiCode: Host Room** from the Command Palette.
3. Send the copied invitation to your teammate. It contains the Marketplace install link and the encrypted room token.

Your teammate installs MultiCode, runs **MultiCode: Join Room**, and pastes the token. Only the host needs the repository and coding-agent CLI.

In Cursor, Windsurf, and other editors that install extensions from Open VSX, install MultiCode from [Open VSX](https://open-vsx.org/extension/benitolinito/multicode), or download the `.vsix` file from [GitHub Releases](https://github.com/benitolinito/MultiCode/releases/latest) and run **Extensions: Install from VSIX...**.

**Moving from the old extension.** MultiCode used to be `benitolinito1.multicode-vscode`, which no longer gets updates. While it is still installed, this extension stays inactive and offers **Uninstall Old Version**. Your `multicode.*` settings carry over. A Claude API key stored in the old extension does not, so enter it again with **MultiCode: Configure Claude API Key**.

## One agent session, shared with your team

- **Host Codex or Claude locally.** Keep the agent, credentials, and authoritative checkout on the host's machine.
- **Share the prompt queue.** Teammates can submit, edit, remove, and steer queued prompts through one FIFO workflow.
- **Follow work live.** See streaming reasoning, responses, commands, tool activity, questions, approvals, and participant presence.
- **Review changes safely.** Participants receive encrypted, verified workspace previews in an isolated managed mirror.
- **Stay in control.** The host controls viewer, prompter, and reviewer capabilities and resolves sensitive approvals.

## How it works

```text
Host + Codex/Claude ── encrypted outbound WSS ──▶ MultiCode relay
                                                    ▲
                                                    │ encrypted outbound WSS
                                                    │
                                              Teammate in VS Code
```

The relay forwards encrypted session traffic and nothing else; the host runs the room. Names, prompts, agent output, approvals, and workspace previews are encrypted end to end with the secret contained in the complete invitation token.

## Requirements

### Host

- VS Code 1.96 or newer
- Node.js 22.5 or newer on your `PATH`
- Git, and a repository with at least one commit and no uncommitted changes
- A signed-in coding agent:
  - The Codex CLI 0.157.0 or newer, signed in with `codex login`. MultiCode can also use the Codex that comes with OpenAI's ChatGPT extension.
  - Or Claude Code 2.1.239 or newer (experimental), with an Anthropic API key (stored with **MultiCode: Configure Claude API Key** or set as `ANTHROPIC_API_KEY`), Amazon Bedrock, Google Vertex AI, Microsoft Foundry, a company gateway, or an Anthropic Console account signed in with `claude auth login`. A Claude.ai plan also works after a one-time confirmation, but teammates' prompts count against its limits; see the `multicode.claudeAuthentication` setting.

**MultiCode: Check Setup** shows what you have.

### Participant

- VS Code 1.96 or newer
- Node.js 22.5 or newer on your `PATH` (MultiCode runs its bundled CLI with it)
- The complete MultiCode invitation token
- No repository clone or agent installation required

## Commands

- **MultiCode: Host Room** — choose Codex or Claude and create an encrypted room.
- **MultiCode: Join Room** — join with a complete invitation token.
- **MultiCode: Open Chat** — open the shared-agent sidebar.
- **MultiCode: Send Prompt** — submit a prompt to the shared queue.
- **MultiCode: Stop or Leave Room** — end the current session.
- **MultiCode: Check Setup** — verify Node.js, Git, agent installation, authentication, and repository state.
- **MultiCode: Select Claude Authentication** — detect how the Claude CLI is signed in (the default), or always use an API key or your Claude.ai plan (see the `multicode.claudeAuthentication` setting's note on plan use).
- **MultiCode: Configure Claude API Key** and **MultiCode: Forget Claude API Key** — store or remove an Anthropic API key in VS Code SecretStorage.
- **MultiCode: Select Agent Approval Mode** — Ask before changes, Auto-edit, or Plan only, and for Codex also Sandboxed (its default).
- **MultiCode: Copy Reviewer Invite** — copy an invite whose holder can also approve commands and undo turns (host only).
- **MultiCode: Open Pull Request** — open a draft pull request with the room's changes (host only).
- **MultiCode: Limit Prompts per Participant** — cap how many prompts each participant may run (host only; the host and reviewers are exempt).
- **MultiCode: Show Room Usage** — see each person's prompts, tokens, and estimated cost, and the room's total.
- **MultiCode: Add File to Prompt** — mention the file in the chat composer (also in the explorer and editor context menus). You can also type @ in the composer.
- **MultiCode: Add Selection to Prompt** — mention the selected lines as `@path#L10-20` (<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd>, or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> on Windows and Linux, or the editor context menu).
- **MultiCode: Open Agent Preview (Not Merged)** — inspect the encrypted read-only workspace preview.

## Security and privacy

- Agent credentials remain on the host's machine.
- API keys are never included in invitations or relayed session data.
- Invitation secrets are not sent to the public relay.
- The host runs the room. The relay only forwards encrypted frames and cannot read, replay, or alter room traffic. Rooms hosted directly on your network are encrypted the same way.
- A participant must prove it holds the invitation secret before the host admits it.
- Existing participant folders are never overwritten.
- Local participant edits pause synchronization instead of being discarded.

Treat the complete invitation token like a password: anyone who has it may attempt to join the room.

## Support

See [SUPPORT.md](SUPPORT.md) for troubleshooting and responsible vulnerability reporting. Release history is available in [CHANGELOG.md](CHANGELOG.md).

## License

MIT
