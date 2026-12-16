# MultiCode CLI

**Share one Codex or Claude Code session from your terminal.** Teammates can join from the CLI or VS Code. Everyone sees the same prompts, can follow the agent’s work live, and can review the diff. A teammate can steer an active turn without a repo clone or an agent account.

[Website](https://multicode.party/) · [VS Code extension](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) · [GitHub](https://github.com/benitolinito/MultiCode) · [Join a room](https://multicode.party/join/)

[![Example session. Ben asks Codex to fix duplicate messages. Luis steers it to use message IDs, and all three tests pass.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/website/assets/shared-session.gif)](https://multicode.party/#product)

Free, MIT licensed and end-to-end encrypted. Claude Code support is experimental. The host’s agent usage rates apply.

**Guides** · [Share Codex](https://multicode.party/guides/share-codex-session/) · [Use Claude Code together](https://multicode.party/guides/share-claude-code-session/) · [Pair in VS Code](https://multicode.party/guides/pair-programming-vs-code/) · [Review AI-generated code](https://multicode.party/guides/review-ai-code/)

**Got a read-only browser link?** Open it directly in your browser.

**Got a room invite?** You don't need a clone of the repository or an agent account.
Run `npx @benitolinito/multicode join` and paste the invite when asked. Or
install the
[VS Code extension](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode),
run **MultiCode: Join Room** and paste the whole invite message (older versions
take only the room token). You need Node.js 22.5 or newer.

## Quick start

```bash
npm i -g @benitolinito/multicode
multicode host                     # in a clean Git repository; prints the room token
multicode host --agent claude      # same, with Claude Code (experimental)
multicode join                     # on each teammate's machine; paste the token when asked
```

Send the complete token, including the secret after the dot, to your
teammates; anyone who has it can join, so treat it like a password. Teammates
can also join from the
[VS Code extension](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode)
with **MultiCode: Join Room**.

Everyone needs Node.js 22.5 or newer; the host also needs Git and a signed-in
agent (see [Install](#install)). New joiners can prompt. Only the host, and the
people the host makes reviewers, can approve the agent's commands and edits.
The agent runs on the host's account, so everyone's prompts count against the
host's API usage or plan.

## How is this different from Live Share?

Live Share shares your editor: guests open your files, edit alongside you, and
can use terminals and debug sessions the host shares. MultiCode shares the coding
agent's session: one prompt queue that everyone can add to and steer, roles the
host sets for who can prompt and approve, and live diffs everyone can review.
Microsoft says the Live Share extension for VS Code "remains in maintenance
mode, with no new features planned"
([Live Share docs](https://learn.microsoft.com/en-us/visualstudio/liveshare/)).

## Preview a pull request

In a second terminal in the host checkout, run `multicode pr --preview`.
Check the proposed title, prompt excerpts and commit message for private details.
`multicode pr` pushes the branch and asks GitHub CLI to open a draft. A MultiCode
link is optional on 0.5.5 hosts. Add `--credit-multicode` to both the preview
and publish commands to include it.

## Install

Requires Node.js 22.5 or newer.

```bash
npm i -g @benitolinito/multicode
multicode --version
```

Or run it once without installing: `npx @benitolinito/multicode <command>`.
To update, run `npm i -g @benitolinito/multicode@latest`.

The package is scoped. The unscoped `multicode` package on npm is an unrelated
project, so don't run `npm i -g multicode` or `npx multicode`.

The package is one bundled file with no dependencies. It does not include the
coding agents: to host, you also need Git, a signed-in
[Codex CLI](https://github.com/openai/codex) or
[Claude Code](https://code.claude.com/docs/en/overview), and a repository
with at least one commit and no uncommitted changes. Participants need only
MultiCode.

## Usage

```bash
multicode                          # interactive terminal UI: host, or paste a room token to join
multicode doctor                   # check Node.js, Git, the agent CLI and its sign-in
multicode doctor --agent claude
multicode doctor --no-repository   # in a folder you do not trust: skip the repository and Codex sandbox checks, run the rest from home
multicode host                     # host a room with Codex
multicode host --agent claude      # host a room with Claude Code (experimental)
multicode join                     # join a room; paste the token when asked
multicode viewer-invite            # create a one-hour read-only browser link in the hosted checkout
multicode viewer-invite --patches  # replace the link and include workspace diffs
multicode viewer-invite --stop     # revoke the link for all guests
multicode --help                   # every command and option
```

Rooms go through the public relay by default. To run your own,
`multicode relay serve` starts one, and `--relay <url>` points a host or
participant at it.

A relay with browser support lets the host share new prompts, replies and
room activity with anyone who has the browser link. Guests need no installation
and cannot prompt or approve. Treat the link as private. Messages can contain
secrets, and workspace diffs may include earlier edits. See the
[browser guest guide](https://github.com/benitolinito/MultiCode/blob/main/docs/design/BROWSER-GUEST.md)
for local setup.

## More

- [Documentation](https://github.com/benitolinito/MultiCode#readme): approvals,
  agent modes, sandboxing, the VS Code extension, and self-hosting a relay.
- [Issues](https://github.com/benitolinito/MultiCode/issues)
- To work on MultiCode, or to run an unreleased commit, install the CLI from a
  clone instead: see
  [CLI setup](https://github.com/benitolinito/MultiCode#from-source).

If MultiCode helps your team, a
[GitHub star](https://github.com/benitolinito/MultiCode) helps others find it.

MIT License.

MultiCode is an independent open-source project. It is not affiliated with or
endorsed by Anthropic or OpenAI. Claude, Claude Code, Codex and ChatGPT are
trademarks of their respective owners.
