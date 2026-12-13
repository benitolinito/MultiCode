# MultiCode CLI

Co-prompt one coding-agent session with your team. MultiCode shares a prompt
queue, streamed agent activity, approvals, and change previews through an
encrypted room. The host runs Codex or Claude Code on their own machine;
participants join from a terminal or from VS Code, without a clone of the
repository or an agent of their own.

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
multicode host --agent claude      # host a room with Claude Code
multicode join <full-room-token>   # join a room
multicode --help                   # every command and option
```

Share the complete invitation token, including the secret after the dot.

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
