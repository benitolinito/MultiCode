# MultiCode CLI

Co-prompt one coding-agent session with your team. MultiCode shares a prompt
queue, streamed agent activity, approvals, and change previews through an
encrypted room.

## Install

Requires Node.js 22.5 or newer. The CLI is not published to npm yet; install it
from a clone of the repository:

```bash
git clone https://github.com/benitolinito/MultiCode
cd MultiCode
npm run setup:cli
multicode
```

`npm run setup:cli` installs, builds, and links `multicode` onto your `PATH`. To
update, run `git pull`, then `npm install && npm run build`. The `multicode`
package on npm is an unrelated project.

To host, you also need Git, a signed-in Codex or Claude CLI, and a repository
with at least one commit and no uncommitted changes. Participants do not need a repository
clone or an agent installation.

```bash
multicode host
multicode join <full-room-token>
```

Share the complete invitation token, including the secret after the dot.

See the [project documentation](https://github.com/benitolinito/MultiCode#readme)
for setup, VS Code integration, and self-hosting instructions.
