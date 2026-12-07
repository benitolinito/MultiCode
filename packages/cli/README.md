# MultiCode CLI

Co-prompt one coding-agent session with your team. MultiCode shares a prompt
queue, streamed agent activity, approvals, and change previews through an
encrypted room.

## Install

Requires Node.js 22.5 or newer.

```bash
npm install -g @multicode/cli
multicode
```

To host, you also need Git, an authenticated Codex or Claude CLI, and a clean
repository with at least one commit. Participants do not need a repository
clone or an agent installation.

```bash
multicode host
multicode join <full-room-token>
```

Share the complete invitation token, including the secret after the dot.

See the [project documentation](https://github.com/benitolinito/MultiCode#readme)
for setup, VS Code integration, and self-hosting instructions.
