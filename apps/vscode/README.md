# MultiCode

**Multiplayer Codex and Claude Code in VS Code.** Invite your team into the agent session running on your machine. Everyone sees the same prompts, can follow the agent’s work live, and can review the diff. A teammate can steer an active turn without a repo clone or an agent account.

[Documentation](https://multicode.party/docs/) · [Website](https://multicode.party/) · [CLI on npm](https://www.npmjs.com/package/@benitolinito/multicode) · [Report an issue](https://github.com/benitolinito/MultiCode/issues) · [Join a room](https://multicode.party/join/)

[![Example session. Ben asks Codex to fix duplicate messages. Luis steers it to use message IDs, and all three tests pass.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/website/assets/shared-session.gif)](https://multicode.party/demo/)

Free, MIT licensed and end-to-end encrypted. Works with Codex and Claude Code. The host’s agent usage rates apply.

[Try in browser](https://multicode.party/demo/) · [Privacy](https://multicode.party/privacy/) · [Status](https://multicode.party/status/) · [Changelog](https://multicode.party/changelog/)

**Guides** · [Share Codex](https://multicode.party/guides/share-codex-session/) · [Use Claude Code together](https://multicode.party/guides/share-claude-code-session/) · [Pair in VS Code](https://multicode.party/guides/pair-programming-vs-code/) · [Review AI-generated code](https://multicode.party/guides/review-ai-code/)

**Got a read-only browser link?** Open it directly in your browser.

**Got a room invite?** You don't need a clone of the repository or an agent account. Install this extension, run **MultiCode: Join Room** from the Command Palette and paste the whole invite message (older versions take only the room token). Or, in a terminal, run `npx @benitolinito/multicode join` and paste the invite when asked. You need Node.js 22.5 or newer.

## Get started

1. **Host.** Open a Git repository with no uncommitted changes, run **MultiCode: Host Room** from the Command Palette, and choose Codex or Claude. The invite is copied to your clipboard.
2. **Invite.** Send the invite to your teammates. Select **Invite → Collaborate** in the sidebar to copy it again. It holds the install link and the room token, including the secret that encrypts the room. Anyone who has the token can join, so treat it like a password.
3. **Join.** Teammates install MultiCode, run **MultiCode: Join Room**, and paste the invite (older versions take only the room token). From a terminal, `npx @benitolinito/multicode join` works too.

Hosts and CLI users need Node.js 22.5 or newer on their `PATH`. Joining from the extension doesn't (0.5.9 and older: it does). The host also needs Git and a signed-in Codex or Claude Code (see [Requirements](#requirements)). New joiners can prompt. Only the host, and the people the host makes reviewers, can approve the agent's commands and edits. The agent runs on the host's account, so everyone's prompts count against the host's API usage or plan.

In Cursor, Windsurf, and other editors that use Open VSX, search for `benitolinito.multicode` in **Extensions** and install [MultiCode from Open VSX](https://open-vsx.org/extension/benitolinito/multicode). If it doesn't appear, download the `.vsix` file from [GitHub Releases](https://github.com/benitolinito/MultiCode/releases/latest) and run **Extensions: Install from VSIX...** in the Command Palette.

**Moving from the old extension.** MultiCode used to be `benitolinito1.multicode-vscode`, which no longer gets updates. While it is still installed, this extension stays inactive and offers **Uninstall Old Version**. Your `multicode.*` settings carry over. A Claude API key stored in the old extension does not, so enter it again with **MultiCode: Configure Claude API Key**.

Open **Room actions** (…) in the sidebar to view logs or leave a room. Hosts can also stop the room there. Browser guests are under **Invite**.

## What your team gets

- **The agent stays with the host.** Codex or Claude runs against the host's checkout, with the host's credentials, on the host's machine.
- **One shared prompt queue.** Anyone who can prompt can submit, edit, remove, and steer queued prompts, and stop the running turn. Every prompt shows who sent it.
- **Live agent activity.** Everyone sees streaming reasoning, responses, commands, tool activity, questions, approvals, the agent's task list, and who is in the room.
- **Changes everyone can review.** Everyone sees the diffs. VS Code participants also get an encrypted, read-only preview of the host's workspace in a separate managed folder; their existing folders are never overwritten.
- **Roles the host controls.** The host gives each person viewer, prompter, or reviewer rights. Everyone sees approval requests; only the host and reviewers can answer them.

## Browser guests

Hosting on a supported relay? Choose **Invite → Watch only**. Anyone with this link can watch new prompts, replies and room activity for up to one hour. They can open it on a phone or desktop without installing MultiCode. They cannot prompt or approve actions.

Choose **Invite → Watch with code** to also share the latest diff. It may include earlier edits. Treat the link as private because prompts, replies and code can contain secrets. **Stop sharing** revokes it for everyone. Creating a new link also revokes the previous one.

[![Read-only browser demo showing Luis steering Codex, the change to message IDs and the three passing tests.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/assets/browser-session.png)](https://multicode.party/demo/)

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
  - Or Claude Code 2.1.327 or newer, with an Anthropic API key (stored with **MultiCode: Configure Claude API Key** or set as `ANTHROPIC_API_KEY`), Amazon Bedrock, Google Vertex AI, Microsoft Foundry, a company gateway, or an Anthropic Console account signed in with `claude auth login`. A Claude.ai plan also works after a one-time confirmation, but teammates' prompts count against its limits; see the `multicode.claudeAuthentication` setting.

**MultiCode: Check Setup** shows what you have.

### Participant

- VS Code 1.96 or newer
- No Node.js (0.5.9 and older: Node.js 22.5 or newer on your `PATH`)
- The complete MultiCode invitation token
- MultiCode 0.5.0 or newer; it doesn't have to match the host's version
- No repository clone or agent installation required

## Commands

- **MultiCode: Host Room** — choose Codex or Claude and create an encrypted room.
- **MultiCode: Join Room** — paste the invite message, a join link or the room token.
- **MultiCode: Open Chat** — open the shared-agent sidebar.
- **MultiCode: Send Prompt** — submit a prompt to the shared queue.
- **MultiCode: Stop or Leave Room** — end the current session.
- **MultiCode: Check Setup** — verify Node.js, Git, agent installation, authentication, and repository state.
- **MultiCode: Select Claude Authentication** — detect how the Claude CLI is signed in (the default), or always use an API key or your Claude.ai plan (see the `multicode.claudeAuthentication` setting's note on plan use).
- **MultiCode: Configure Claude API Key** and **MultiCode: Forget Claude API Key** — store or remove an Anthropic API key in VS Code SecretStorage.
- **MultiCode: Select Agent Approval Mode** — Ask before changes, Auto-edit, or Plan only, and for Codex also Sandboxed (its default).
- **MultiCode: Invite or Manage Browser Guests** — create or revoke a one-hour read-only link (host only).
- **MultiCode: Copy Reviewer Invite** — copy an invite whose holder can also approve commands and undo turns (host only).
- **MultiCode: Open Pull Request** — preview the title, description and commit message. Check prompt excerpts and co-author information before confirming the push and draft (host only).
- **MultiCode: Limit Prompts per Participant** — cap how many prompts each participant may run (host only; the host and reviewers are exempt).
- **MultiCode: Set Spending Cap** — pause the queue once the agent's cost estimate for the whole room reaches an amount in dollars (host only). Set a default with `multicode.spendLimitUsd`.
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

If MultiCode helps your team, a [GitHub star](https://github.com/benitolinito/MultiCode) helps others find it.

## License

MIT

MultiCode is an independent open-source project. It is not affiliated with or endorsed by Anthropic or OpenAI. Claude, Claude Code, Codex and ChatGPT are trademarks of their respective owners.
