# MultiCode CLI

**Share one Codex or Claude Code session with your team, from the terminal.**
One person hosts the coding agent on their own machine. Teammates join from a
terminal or from VS Code to queue prompts, steer the agent, watch it work
live, and review its changes. Free, open source (MIT), and end-to-end encrypted.
Claude Code support is experimental.

It's built for pairing, mob programming, and reviewing an agent's work as a
team. Teammates don't need a clone of the repository or an agent of their own.

## Quick start

```bash
npm i -g @benitolinito/multicode
multicode host                     # in a clean Git repository; prints the room token
multicode host --agent claude      # same, with Claude Code (experimental)
multicode join <full-room-token>   # on each teammate's machine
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
multicode host                     # host a room with Codex
multicode host --agent claude      # host a room with Claude Code (experimental)
multicode join <full-room-token>   # join a room
multicode --help                   # every command and option
```

Rooms go through the public relay by default. To run your own,
`multicode relay serve` starts one, and `--relay <url>` points a host or
participant at it.

## More

- [Documentation](https://github.com/benitolinito/MultiCode#readme): approvals,
  agent modes, sandboxing, the VS Code extension, and self-hosting a relay.
- [Issues](https://github.com/benitolinito/MultiCode/issues)
- To work on MultiCode, or to run an unreleased commit, install the CLI from a
  clone instead: see
  [CLI setup](https://github.com/benitolinito/MultiCode#from-source).

MIT License.

MultiCode is an independent open-source project. It is not affiliated with or
endorsed by Anthropic or OpenAI. Claude, Claude Code, Codex and ChatGPT are
trademarks of their respective owners.
