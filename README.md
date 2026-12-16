# MultiCode

**Share one Codex or Claude Code session with your team.** Pair in VS Code, Cursor, Windsurf or the terminal. Everyone sees the same prompts, can follow the agent’s work live, and can review the diff. A teammate can steer an active turn without a repo clone or an agent account.

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/benitolinito.multicode.svg)](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) [![Open VSX](https://img.shields.io/open-vsx/v/benitolinito/multicode?label=Open%20VSX)](https://open-vsx.org/extension/benitolinito/multicode) [![npm](https://img.shields.io/npm/v/@benitolinito/multicode)](https://www.npmjs.com/package/@benitolinito/multicode) [![MIT license](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/benitolinito/MultiCode?style=social)](https://github.com/benitolinito/MultiCode)

[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) · [Open VSX](https://open-vsx.org/extension/benitolinito/multicode) · [CLI on npm](https://www.npmjs.com/package/@benitolinito/multicode) · [Website](https://multicode.party/) · [Join a room](https://multicode.party/join/)

[![Example session. Ben asks Codex to fix duplicate messages. Luis steers it to use message IDs, and all three tests pass.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/website/assets/shared-session.gif)](https://multicode.party/demo/)

Free, MIT licensed and end-to-end encrypted. Claude Code support is experimental. The host’s agent usage rates apply.

[Try in browser](https://multicode.party/demo/) · [Docs](https://multicode.party/docs/) · [Privacy](https://multicode.party/privacy/) · [Status](https://multicode.party/status/) · [Changelog](https://multicode.party/changelog/)

**Guides** · [Share Codex](https://multicode.party/guides/share-codex-session/) · [Use Claude Code together](https://multicode.party/guides/share-claude-code-session/) · [Pair in VS Code](https://multicode.party/guides/pair-programming-vs-code/) · [Review AI-generated code](https://multicode.party/guides/review-ai-code/)

## Quick start

**Got a read-only browser link?** Open it directly in your browser.

**Got a room invite?** You don't need a clone of the repository or an agent account. Install the extension, run **MultiCode: Join Room** and paste the invite (older versions take only the room token). Or, in a terminal, run `npx @benitolinito/multicode join` and paste the invite when asked. You need Node.js 22.5 or newer. The [join page](https://multicode.party/join/) has the details.

1. **Install and host.** Install the extension from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode) (or press Ctrl+P, or Cmd+P on Mac, and run `ext install benitolinito.multicode`) or, in Cursor and Windsurf, from [Open VSX](https://open-vsx.org/extension/benitolinito/multicode). Open a Git repository with no uncommitted changes and run **MultiCode: Host Room**. The invite is copied to your clipboard. From a terminal, run `npm i -g @benitolinito/multicode`, then `multicode host` to print the room token (see [CLI setup](#cli-setup)).
2. **Invite.** Send the invite to your teammates. From VS Code it includes the install link; either way it holds the room token (`XXXXX-XXXXX.<room-secret>`). Anyone who has the token can join, so treat it like a password.
3. **Join.** Teammates install MultiCode, run **MultiCode: Join Room** and paste the invite (older versions take only the room token), or run `npx @benitolinito/multicode join` in a terminal and paste it when asked.

Extension and CLI users need Node.js 22.5 or newer. The host also needs Git and a signed-in Codex CLI 0.157.0+ or Claude Code 2.1.239+ (experimental). See [Requirements](#requirements). The agent runs on the host's account, so everyone's prompts count against the host's API usage or plan. New joiners can prompt. Only the host, and the people the host makes reviewers, can approve the agent's commands and edits.

Rooms use the public relay at `wss://multicode-relay.blin97198.workers.dev` by default, so there are no accounts or network settings, just the invite. You can also [run your own relay](#run-the-relay).

## Watch in a browser

On a relay that supports browser guests, the host can open **Invite → Watch only** (in 0.5.8, **Room actions → Browser guests → Copy read-only link**). From a second terminal in the hosted checkout, run `multicode viewer-invite`. Guests open the link directly on desktop or mobile. No installation or sign-in is required.

Anyone with the link can follow new prompts, replies, participant names and activity for up to one hour. Guests cannot prompt, steer, approve or access the workspace. **Invite → Watch with code** (in 0.5.8, **Copy link with code changes**) or `multicode viewer-invite --patches` also includes the latest shared diff, which can contain earlier edits. Share only with people you trust. Messages and patches may contain secrets.

Choose **Stop sharing** or run `multicode viewer-invite --stop` to revoke the link for everyone. Creating another link replaces the old one. Browser sharing ends when the host exits. See [browser guest setup and privacy](docs/design/BROWSER-GUEST.md) to run it locally.

[![Read-only browser demo showing Luis steering Codex, the change to message IDs and the three passing tests.](https://raw.githubusercontent.com/benitolinito/MultiCode/main/assets/browser-session.png)](https://multicode.party/demo/)

## How it works

```text
Host + Agent ── outbound WSS ──▶ MultiCode relay (Cloudflare) ◀── outbound WSS ── Collaborator
```

- The host runs the room: the prompt queue, roles, approvals, and the single authoritative checkout and its workspace commits.
- MultiCode is not a background agent service. The agent runs on the host's machine, and the room lasts as long as the host does. To keep a room up longer than a laptop, host it from a machine that stays on (see [Host from a server or Codespace](#host-from-a-server-or-codespace)).
- The relay generates a random `XXXXX-XXXXX` locator and forwards encrypted frames between the host and participants. While browser sharing is active, it also holds the latest encrypted viewer snapshot in memory for up to 25 seconds.
- A separate high-entropy invitation secret encrypts every frame end to end (AES-256-GCM, with per-channel counters so a relay cannot replay or reorder frames). A participant must prove it holds the secret before the host admits it.
- Each originating IP can host at most five active rooms. A room counts against the network its host last connected from, so a host that resumes a room from another network takes it off the old network's count, and is refused if the new network already has five. The host is told why and keeps trying until a slot frees up or its resume window ends, whether its connection dropped or it restarted. Ending a paused room needs no slot. The relay turns away connections from web browsers (MultiCode's own clients never connect from one), so a web page can't open rooms on its visitors' network.
- Viewer, prompter, and reviewer capabilities are controlled by the host.
- Prompts from all participants execute through one FIFO queue. Any participant with prompter access can edit, remove, or steer any queued prompt, including one submitted by the host. Each participant can have up to 10 prompts waiting, and the room up to 50 (1 MiB of text in all); past that, a new prompt is refused until one runs or is removed. Prompts the host sends from the VS Code chat count like anyone else's, except while the chat is reconnecting, when they go through the host like terminal prompts; prompts typed in the host's terminal or sent with `multicode prompt` count toward the room's limit but are never refused.
- The selected agent runs directly in the host checkout, so its changes appear there immediately.
- VS Code participants receive the host's published file tree in a separate MultiCode-managed mirror; their existing folders are never overwritten.
- The public relay sees the room locator, connection times, encrypted frame sizes, and the IP addresses that connect. While a room is open it keeps the host's address (or its IPv6 /64) to enforce the per-network room limit. It does not see names, roles, prompts, agent output, approvals, previews, or workspace contents.
- Direct (`multicode room host --local`) rooms use the same encrypted session, without a relay.
- People who join late see the conversation so far, and a dropped connection catches up on exactly what it missed. The host keeps a compacted copy of the room's conversation for this. It never reaches the relay unencrypted, and it is written to disk only so a restarted host can carry the room on (see below), then deleted when the room ends. Anyone with the invite could have watched the room from the start, so late joiners see everything since then, including command output and approval details.
- A reconnect keeps your participant ID and roles: each client signs the handshake with a key pair it keeps for the session, so the host recognises it without anyone else being able to claim it.
- If the host's connection drops (a closed laptop lid, a network change), the relay keeps the room open for up to 10 minutes and participants wait for the host to come back.
- **A host restart doesn't end the room.** Reloading the VS Code window, closing the host's terminal, `systemctl restart`, or a crash pauses the room instead: the host saves it (invite, conversation, roles, queue, undo history) to `~/.multicode`, readable only by you, and the relay keeps it open for 10 minutes. VS Code resumes it by itself after a reload, or offers **Resume Room** later; elsewhere run `multicode host --resume` in the same checkout. A plain `multicode host` there ends the paused room and starts a new one. Participants reconnect on their own and keep their roles. A turn that was running is marked interrupted, and the agent continues the same conversation. Stopping the host (<kbd>Ctrl</kbd>+<kbd>C</kbd>, **Stop**, or `multicode end`) ends the room at once and deletes what was saved.
- **Reviewer invites.** Besides the ordinary invite, the host has a reviewer invite: whoever joins with it can also approve commands and undo turns. A reviewer's messages travel on a channel sealed with a key only the reviewer invite can derive, and each approval carries a fingerprint of the request the reviewer saw, so not even another invitee who can see the traffic can approve in their name or show them a doctored request. The host keeps only the invite's public keys, so a copy of its saved room state cannot make anyone a reviewer. Everyone with the reviewer invite proves it the same way, so taking the role from one of them (`/revoke <name> reviewer`, `multicode revoke`, or **Can review** in VS Code) lasts only until they rejoin with the invite, and the host is warned when that applies. To take it away for good, replace the invite with `/reviewer-invite new` or `multicode reviewer-invite --new`.

## Requirements

- [Node.js](https://nodejs.org/) 22.5 or newer, on your `PATH`. Everyone needs it, including people who only use VS Code: the extension runs its bundled MultiCode CLI with `node`.
- VS Code 1.96 or newer (or a VS Code-based editor such as Cursor or Windsurf), or a terminal for the CLI.
- Hosting also needs:
  - Git, and a Git repository with at least one commit and no uncommitted changes. Commit or stash tracked and untracked changes before you host.
  - A coding agent, signed in on the host:
    - [Codex CLI](https://github.com/openai/codex) 0.157.0 or newer, signed in with `codex login`. In VS Code, MultiCode can also use the Codex that comes with OpenAI's ChatGPT extension.
    - Or [Claude Code](https://code.claude.com/docs/en/overview) 2.1.239 or newer (experimental), with an Anthropic API key (`ANTHROPIC_API_KEY`, or in VS Code **MultiCode: Configure Claude API Key**), `claude auth login`, a cloud provider, or a company gateway. A Claude.ai plan also works after a one-time confirmation; see the table under [VS Code extension](#vs-code-extension).

    An older agent gets a warning, not a refusal. MultiCode has been tested through Claude Code 2.1.350 and Codex 0.178.0. `multicode doctor` (or **MultiCode: Check Setup**) shows what you have.
- Joining: no clone of the host's repository and no agent installation.
- Everyone in a room needs MultiCode 0.5.0 or newer. Versions don't have to match: releases since 0.5.0 work with each other. MultiCode 0.4.17 and older cannot join rooms hosted with 0.5.0 or newer.

## VS Code extension

[Install MultiCode from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode), or install it from VS Code with:

```text
ext install benitolinito.multicode
```

In **Cursor, Windsurf, and other editors that use Open VSX**, open **Extensions**, search for `benitolinito.multicode` and install [MultiCode from Open VSX](https://open-vsx.org/extension/benitolinito/multicode).

If the extension doesn't appear, download `multicode-<version>.vsix` from the latest [GitHub release](https://github.com/benitolinito/MultiCode/releases/latest). Run **Extensions: Install from VSIX...** in the Command Palette and select the file.

**Moving from the old extension.** MultiCode used to be `benitolinito1.multicode-vscode`. That listing has been removed from the Marketplace, and VS Code won't switch you over by itself. Install `benitolinito.multicode`; while the old one is still installed, the new one stays inactive and offers **Uninstall Old Version**. Your `multicode.*` settings carry over. A Claude API key stored in MultiCode does not, so enter it again with **MultiCode: Configure Claude API Key**.

You can also build and install the extension from this checkout:

```bash
npm install
npm run build
npm run package -w multicode
code --install-extension "apps/vscode/multicode-$(node -p "require('./apps/vscode/package.json').version").vsix"
```

In PowerShell, the last line is:

```powershell
code --install-extension "apps/vscode/multicode-$((Get-Content apps/vscode/package.json -Raw | ConvertFrom-Json).version).vsix"
```

Reload VS Code after installation. Open the Command Palette with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> or <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>, then use:

- **MultiCode: Host Room** — choose Codex or experimental Claude and share its session from the current checkout.
- **MultiCode: Join Room** — paste the complete room token the host shares (`XXXXX-XXXXX.<room-secret>`).
- **MultiCode: Open Chat** — open the shared agent conversation sidebar.
- **MultiCode: Send Prompt** — add a prompt to the room's shared FIFO queue.
- **MultiCode: Check Setup** — check Node.js, Git, the configured agent, authentication, and the current repository.
- **MultiCode: Select Claude Authentication** — detect how the Claude CLI is signed in (the default), or always use an API key or your Claude.ai plan.
- **MultiCode: Select Agent Approval Mode** — choose the approval mode: Ask before changes, Auto-edit, or Plan only, and for Codex also Sandboxed (its default). Outside a room it sets `multicode.codexMode` or `multicode.claudeMode` for new rooms of your default agent; during a room it changes the room's mode, which the host can also do from the chat composer. The older **Select Claude Approval Mode** command id still works.
- **MultiCode: Configure Claude API Key** — store a BYOK Anthropic key in VS Code SecretStorage.
- **MultiCode: Forget Claude API Key** — remove the BYOK key from VS Code SecretStorage.
- **MultiCode: Add File to Prompt** and **MultiCode: Add Selection to Prompt** — mention a file or the selected lines in the chat composer (also in the Explorer and editor context menus).
- **MultiCode: Open Agent Preview (Not Merged)** — open the encrypted read-only preview of the host's workspace.
- **MultiCode: Invite or Manage Browser Guests** (in 0.5.8, **MultiCode: Manage Browser Guests**) — create or revoke a one-hour read-only link (host only).
- **MultiCode: Copy Reviewer Invite** — copy an invite whose holder can also approve commands and undo turns (host only; see **Reviewer invites** under [How it works](#how-it-works)).
- **MultiCode: Open Pull Request** — open a draft pull request with the room's changes (host only; see below).
- **MultiCode: Limit Prompts per Participant** (host only) and **MultiCode: Show Room Usage** — cap and review what each person's prompts use.
- **MultiCode: Stop or Leave Room** — end the current host or participant session.

Room activity appears in the MultiCode sidebar as a shared conversation with participants, queue state, synchronized model and reasoning-level controls, streaming reasoning and responses, commands, generic tools, structured questions, and workspace diffs. A change to either agent setting is reflected for the host and every connected participant, including users who join later. The **MultiCode** output channel keeps the raw process logs, and the status bar shows the current connection. The packaged VSIX includes the MultiCode CLI and runs it with the `node` on your `PATH` (Node.js 22.5 or newer). Hosts still need Git and the selected agent CLI installed locally.

From the sidebar you can also:

- **Mention files with @** — the host attaches each mentioned file's current contents to the prompt. Sensitive files such as `.env` are never attached.
- **Mention selected lines** — select code and run **MultiCode: Add Selection to Prompt** (<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd>, <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> on Windows and Linux, or the editor's context menu). It inserts `@path#L10-20`, and the host attaches only those lines. You can also type the `#L10-20` form yourself.
- **Follow the agent's task list** — when Claude keeps a todo list or Codex makes a plan, a **Tasks** tray above the message box checks steps off as the agent works. Click it to fold it to the current step.
- **Watch the context** — once the agent's context is half full, a ring by the message box shows how much is left. In Claude rooms, **/compact** in the **/** menu summarizes the conversation to free space. The **Usage** panel always shows the exact count.
- **Choose who can prompt and review** — click the people in the header (or **People and roles** in the **/** menu). Everyone sees what each person can do; the host can tick **Can prompt** and **Can review** for each person.
- **Undo turns** — puts back the files the agent changed in its latest turn, leaving any file someone edited since then untouched. Undo again to go further back, one turn at a time; turns that changed nothing are skipped, and the confirmation says whose prompt you're undoing. The conversation itself is not rewound. Host and reviewers only.
- **Accept or discard one file** — hover a file in the changes list to stage it or discard its uncommitted changes. Host and reviewers only.
- **Stop a turn** — anyone with the prompter role can stop the current turn; the room sees who did.
- **See who used what** — the People panel and the **Usage** panel show each person's prompts, tokens, and estimated cost, and the room's total.
- **Open a pull request** — the host’s **Pull request** button previews the draft and commit message. After confirmation, MultiCode commits the room's changes to a new `multicode/…` branch, pushes it, and opens a draft pull request with the GitHub CLI. The description includes excerpts of the last 50 prompts and their authors. Contributors who share their Git identity can receive a `Co-authored-by` trailer. Check the preview for private details before publishing. Invisible or direction-changing characters in the title, description or commit message show there as `<U+202E>` and the like, under a warning, but are published as written. The commit is built off to the side, so the host's working tree, index, and current branch are not touched, and sensitive files such as `.env` are left out. Without the GitHub CLI the branch is still pushed and MultiCode links to GitHub's compare page.
- **Get notified** — when VS Code or the sidebar is out of view, MultiCode notifies you if an approval or question is waiting for you, your queued prompt starts or a long one finishes, or someone mentions you with `@name` in a prompt. Turn this off with `multicode.notifications`.

**Usage and limits.** Every room tracks each person's prompts and the tokens their turns used, plus the cost when the agent reports it (Claude does; on a Claude.ai plan it is the API-equivalent price). The host can cap how many prompts each participant may run with `multicode.promptLimit`, `--prompt-limit`, `/limit <count|off>`, or **MultiCode: Limit Prompts per Participant**; the host and reviewers are exempt, and participants see how many they have left.

**Co-author credit.** When you join, your git name and email are sent to the host (and only the host, inside the encrypted session) so pull requests can credit you. Turn this off with `multicode.creditInPullRequests` or `multicode join --no-credit`.

Claude support is experimental. MultiCode runs the Claude Code CLI you install (2.1.239 or newer); it is not bundled. Install it, choose Claude when you host a room, and set `multicode.claudeExecutable` if `claude` is not on your `PATH`.

Before a room starts, MultiCode checks how the agent CLI is signed in, because that decides who pays for every teammate's prompt:

| Signed in with | What happens |
|---|---|
| An Anthropic or OpenAI API key | Hosting starts right away. |
| Amazon Bedrock, Google Vertex AI, Microsoft Foundry, or a company gateway (`ANTHROPIC_BASE_URL`) | Hosting starts right away, with the Claude environment passed through unchanged. Settings in `~/.claude/settings.json` count too. |
| A Claude.ai plan (Pro, Max, Team, Enterprise) | MultiCode asks once before hosting. Teammates' prompts count against your plan, and Anthropic [doesn't allow third-party tools to use Claude.ai sign-in](https://code.claude.com/docs/en/agent-sdk/overview) without its approval. |
| A ChatGPT plan (Codex) | MultiCode asks once before hosting, because teammates' prompts count against your plan's Codex limits. |
| Nothing | Claude asks you to sign in or enter a key. Codex can still host, in case it uses another model provider. |

Your answer is remembered per agent in `~/.multicode/plan-consent.json`. **MultiCode: Select Claude Authentication** (or `multicode.claudeAuthentication`) overrides detection with a fixed choice. A key saved with **MultiCode: Configure Claude API Key** is kept in VS Code SecretStorage and always wins. Keys are passed only to the local host subprocess and never stored in settings, handoff state, or relay messages.

**Approval modes.** Only the host chooses the mode (`--agent-mode`, `/mode`, `multicode mode`, or the composer), and it applies to everyone's prompts:

- **Ask before changes** — every edit and command needs a room approval. Claude's default.
- **Auto-edit** — file edits inside the workspace run without approval, except edits to protected paths such as `.git` and `.vscode`; commands still ask.
- **Plan only** — read-only. Claude plans until a reviewer approves its plan, which returns the room to Ask; Codex plans, and any file change or command it asks for is declined with a notice until the host picks another mode, including approvals still waiting when the host switches to Plan.
- **Sandboxed** (Codex only, and Codex's default) — what Codex rooms have always done: Codex edits files and runs commands inside its sandbox (the workspace, no network) without approval, and asks the room before going outside it.

Codex's limits: in every mode, read-only commands Codex treats as known-safe (such as `ls`, `cat`, `grep` or `git status`) may run without asking (Codex 0.157 asks for these too), and Codex's sandbox limits writes, not reads, so commands can read files outside the workspace (MultiCode's permission profile still keeps them from its room secrets and your credential stores, listed below, where Codex supports it). In Ask before changes and Auto-edit, a command the room approves runs outside Codex's sandbox as the host user, as Claude's do; in Sandboxed, commands run inside the sandbox without asking. The room's conversation runs without your own Codex setup: MultiCode turns off every MCP server in Codex's configuration (project config included), ChatGPT apps and installed Codex plugins, with the MCP servers they bring, for it, and doesn't open the room if Codex won't say which MCP servers it has. Commands Codex runs get only basic environment variables such as `PATH`, `HOME` and `USER`, your locale (`LANG`, `LC_*`), the terminal type (`TERM`), the SSH agent socket (`SSH_AUTH_SOCK`), CA-certificate settings such as `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`, where toolchains keep their files (`JAVA_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`, `GOPATH`, `GOROOT`, `GOMODCACHE`, `GOCACHE`, `VIRTUAL_ENV`, `CONDA_PREFIX`, `CONDA_DEFAULT_ENV`, `PYENV_ROOT`, `NVM_DIR`, `PNPM_HOME`, `BUN_INSTALL`, `DOTNET_ROOT`, `ANDROID_HOME`, `ANDROID_SDK_ROOT` and the `XDG_*` base folders), and on Windows the system variables programs need, not the tokens in your shell's environment. Proxy settings stay out too, because a proxy URL can hold a password. To give room commands another variable, such as `HTTPS_PROXY` or `MAVEN_OPTS`, set it under `[shell_environment_policy]` in `~/.codex/config.toml`, for example `set = { MAVEN_OPTS = "-Xmx2g" }`; anyone who can prompt can have a command print it. Room conversations neither use Codex's memories nor add to them. A mode change applies to Codex's checks at once, but Codex's own approval policy changes at its next turn, so switching away from Sandboxed mid-turn tells the room the running turn keeps working without asking. When Codex asks the room for more access ("Allow Codex more access?"), the approval lists every file or folder it would open up as a full path, including ones Codex names by a shortcut such as "the project folder plus `.git/hooks`", and allowing grants exactly those paths for the rest of the turn. A command Codex asks to run with extra access lists that access under the command the same way. A request MultiCode can't turn into exact paths, such as a pattern that starts with a wildcard, is declined with a notice to the room. MultiCode refuses to start Codex when its own configuration forces full access, an external sandbox, another approval policy or another approvals reviewer (such as Codex's automatic reviewer), because no mode could then be kept; the error says what to remove.

**Codex's background processes.** When a room stops or pauses, MultiCode stops Codex and waits for it to exit, killing it if it doesn't stop within a few seconds. On macOS and Linux it also kills anything Codex started that is still in Codex's process group. Codex normally stops processes a command leaves in the background when the command finishes. A command that detaches from its session, such as one run with `setsid` or a tool that turns itself into a daemon, is out of MultiCode's and Codex's reach. It keeps running after its turn, an interrupt or the end of the room, with the access it had: inside Codex's sandbox for a command that ran without approval, and as you, outside the sandbox, for one the room approved. Either way it can keep writing to the checkout. In Sandboxed mode such a command needs no approval. After a room with participants you don't fully trust, check for leftover processes (for example with `ps -ef`) before you use the checkout.

Codex rooms paused by an older MultiCode resume in Sandboxed mode, which keeps the policy they had, and the room is told once that it can now be changed with `/mode`.

**Allow for this session.** For a plain shell command, the host or a reviewer can pick **Allow for this session** (`/approve <request> accept-session` in a terminal) instead of **Allow**. MultiCode then allows that exact command, with the same text in the same directory, every time the agent asks again, without asking the room. It is never a prefix or a pattern: `npm test -- -u` or the same command in another directory still asks. The grant is MultiCode's own and is never written into the agent's settings, so Codex's "accept for session" is never used. Everyone in the room is told when a grant is made and when grants are revoked. A request that a grant answers isn't shown to the room as a question, only as a line naming whose grant allowed it.

- **Offered only for plain commands.** It is never offered for file changes, plans, extra permissions, network access, input to a running command, anything the room's file policy flags (protected paths, credential-like files), or commands that could run code from the repository, such as package managers and their scripts, `make`, test runners, build tools, tools that load the repository's config as code, interpreters, scripts in the workspace, and git, which runs the diff drivers and other programs named in the config of whatever repository it finds, including one the agent wrote. The agent could change what those do between runs. So only commands made of programs that files in the workspace can't change are offered it: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg` (without `--pre`), `pwd`, `echo` and `mkdir`, written as plain words joined by `;`, `&&`, `||` or `|`. Redirections other than a trailing `2>&1` or `2>/dev/null`, variables, substitutions, wildcards and quotes inside a word (other than an option's quoted value, as in `--include='*.ts'`) also mean the grant isn't offered, and so do invisible or direction-changing characters in the command or its directory. Choosing it takes a second press, or a second click in VS Code.
- **Revoked** when the host runs `/revoke-grants`, when the agent's mode changes, and when the agent restarts. Grants are never saved, so a resumed room starts without any.
- **A grant trusts whatever the command does each time it runs.** Only grant commands whose effect can't change between runs.

Claude rooms:

- **Steering** — steering a queued prompt interrupts Claude's current step and continues the same turn with the new instruction.
- **Repository settings** — MultiCode does not load `.claude/settings.json`, because its allow rules and hooks would take effect without room approval. `CLAUDE.md` in the repository root is still added to Claude's instructions, up to its first 64 KiB, when it is a regular file or a link to one inside the repository (such as `AGENTS.md`). A link to a file in a git directory, or to a file the room asks before reading or never lets agents read (such as `.env`, a private key, or a credential store an environment variable keeps in the repository), is left out. Trusted repositories can opt in with `multicode.claudeProjectSettings` or `--claude-project-settings`.
- **Shell sandbox (opt-in)** — `--claude-sandbox` (or `multicode.claudeSandbox` in VS Code, off by default) runs Claude's shell commands in Claude Code's sandbox, which cannot read MultiCode's room data or your credentials. Every command still asks the room first, and one Claude wants to run outside the sandbox carries a warning saying so (an older client doesn't show the warning, and the host is told to ask a reviewer using one to update). It works on macOS, Linux and WSL2 (Linux needs `bubblewrap` and `socat`); elsewhere commands run without it and the room is told. Sandboxed commands have no network: Claude Code refuses every connection without asking, and a command that needs the network asks the room to run outside the sandbox. To let sandboxed commands reach particular domains, such as a package registry, list them with `--claude-sandbox-allow-domain <domain>` (once per domain) or in `multicode.claudeSandboxAllowedDomains`; each is an exact host such as `registry.npmjs.org` or `127.0.0.1`, or a wildcard for its subdomains such as `*.example.com` (no URLs, ports, paths or IPv6, and no wildcard that would cover unrelated sites: bare `*`, a top-level domain such as `*.com`, a country's public suffix such as `*.co.uk`, or an IP address). A wildcard over shared hosting where anyone can publish a site, such as `*.github.io`, is allowed, but the CLI prints a warning (in VS Code, in the MultiCode output channel). The room's policy statement lists the allowed domains, so everyone in the room sees them. With `--claude-project-settings`, the repository's `.claude/settings.json` can add domains of its own (`sandbox.network.allowedDomains` or `WebFetch(domain:...)` allow rules), which the statement does not list. A paused room keeps its sandbox and allowed domains, and so does a conversation `--resume` continues in a new room (once the paused room has expired or ended): `--resume` carries them on without the flags (in VS Code too), `--claude-sandbox` with `--resume` replaces them, and `--no-claude-sandbox` turns the sandbox off.
- **Shell command options** — an approval for a shell command says when it would run in the background, and any timeout Claude sets: a background command is stopped at it, and a command still running at it may be moved to the background, where it keeps running.
- **Workspace boundary** — every file tool call, including ones auto-approved by Auto-edit, is checked against the host checkout. Paths that escape it, including through symlinks, are denied.
- **Shell commands** — every shell command asks the room, in every mode, including read-only ones such as `ls`, `grep` or `git status` that Claude Code would otherwise run on its own: read-only commands can still print secrets, such as a token in a git remote URL. That covers commands Claude runs with Bash, with PowerShell on Windows and with Monitor, which streams a command's output to Claude (a Monitor that watches a WebSocket asks too). **Allow for this session** saves asking again for the same Bash command.
- **Prompt text** — prompts reach Claude as written. Claude Code doesn't read files named with `@` in them or run slash commands such as `/model` from them; MultiCode attaches `@path` mentions itself, only from the workspace and under the room's file policy. `/compact` on its own still compacts the conversation. Custom slash commands and skills typed as `/name` don't run from a room prompt either; ask Claude to use the skill instead. This needs Claude Code 2.1.248 or newer. An older Claude Code, or one that doesn't say which version it is, would act on that text itself, so MultiCode refuses room prompts that start with `/` (other than `/compact`) or contain an `@` mention, and tells the host when the room starts.
- **Memory** — room conversations don't use Claude Code's auto-memory: your notes for the project (`MEMORY.md`) stay out of the room, and Claude doesn't add to them.
- **Claude.ai connectors** — the connectors on your Claude.ai account (such as Google Drive or Notion) are turned off in rooms, so a room hosted on a Claude.ai plan can't read your files there, and a repository's `.claude/settings.json` can't turn them back on.
- **Shell commands in skills and slash commands** — a skill or custom slash command can hold shell commands (`` !`command` ``) that run as it loads, not as tool calls. Each one asks the room first, as every shell command does, even a read-only one like `git status`, and says which command it comes from; the room's file policy and session grants apply to it too. Claude Code 2.1.337 or newer is needed for this. With an older Claude Code these commands do not run at all, and the host is told.

**What the agent may do without approval.** When a room starts, the host prints what its agent runs without approval, what asks the room first and what is refused. Everyone in the room sees the same statement: in VS Code it is in the People panel, and its warnings stay next to the agent's name. The table below is generated from that statement.

<!-- policy-statement:start (generated from agentPolicySummary in packages/agent-adapters/src/policy.ts; policy-readme.test.ts checks it) -->
| Room | Runs without approval | Asks the room first | Never allowed |
|---|---|---|---|
| Claude, Ask before changes | Reading and searching workspace files (not credential-like files or .git/config) | File edits; Shell commands (approved ones run as the host user without a sandbox); Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows; Reading credential-like files | File tools outside the workspace; File tools on MultiCode's room secrets |
| Claude, Ask before changes, with the shell sandbox (opt-in) | Reading and searching workspace files (not credential-like files or .git/config) | File edits; Shell commands (approved ones run in a sandbox with no network that cannot read MultiCode's room secrets or the host's credentials); Shell commands outside the sandbox, such as ones that need network access (approved ones run as the host user); Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows; Reading credential-like files | File tools outside the workspace; File tools on MultiCode's room secrets; Sandboxed commands reading MultiCode's room secrets or the host's credentials; Sandboxed commands reaching the network |
| Claude, Ask before changes, with the shell sandbox allowing registry.npmjs.org (opt-in, an example allowlist) | Reading and searching workspace files (not credential-like files or .git/config) | File edits; Shell commands (approved ones run in a sandbox that cannot read MultiCode's room secrets or the host's credentials and can reach only registry.npmjs.org); Shell commands outside the sandbox, such as ones that need other network access (approved ones run as the host user); Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows; Reading credential-like files | File tools outside the workspace; File tools on MultiCode's room secrets; Sandboxed commands reading MultiCode's room secrets or the host's credentials; Sandboxed commands reaching domains other than registry.npmjs.org |
| Claude, Auto-edit | Reading and searching workspace files (not credential-like files or .git/config); File edits inside the workspace (not protected paths) | Shell commands (approved ones run as the host user without a sandbox); Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows; Reading credential-like files | File tools outside the workspace; File tools on MultiCode's room secrets |
| Claude, Plan only | Reading and searching workspace files (not credential-like files or .git/config) | Leaving plan mode; File edits; Shell commands (approved ones run as the host user without a sandbox); Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows; Reading credential-like files | File tools outside the workspace; File tools on MultiCode's room secrets |
| Codex, Sandboxed (default) | File edits inside the workspace (not protected paths); Commands inside the sandbox: no network; can read files outside the workspace except credentials and room secrets | Commands that need network or files outside the sandbox (approved ones get that access); Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows | Sandboxed commands reading MultiCode's room secrets or the host's credentials; Approval requests that name MultiCode's room secrets or the host's credentials (declined without asking) |
| Codex, Ask before changes | Read-only commands Codex treats as known-safe, such as ls, cat or git status, when it runs them without asking (they can read files outside the workspace except credentials and room secrets) | File edits; Other commands (approved ones run as the host user without a sandbox) | Sandboxed commands reading MultiCode's room secrets or the host's credentials; Approval requests that name MultiCode's room secrets or the host's credentials (declined without asking) |
| Codex, Auto-edit | File edits inside the workspace (not protected paths); Read-only commands Codex treats as known-safe, such as ls, cat or git status, when it runs them without asking (they can read files outside the workspace except credentials and room secrets) | Edits to .git, .codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows; Other commands (approved ones run as the host user without a sandbox) | Sandboxed commands reading MultiCode's room secrets or the host's credentials; Approval requests that name MultiCode's room secrets or the host's credentials (declined without asking) |
| Codex, Plan only | Read-only commands Codex treats as known-safe, such as ls, cat or git status, when it runs them without asking (they can read files outside the workspace except credentials and room secrets) | Nothing | File edits (plan mode is read-only); Commands other than known-safe reads; Sandboxed commands reading MultiCode's room secrets or the host's credentials; Approval requests that name MultiCode's room secrets or the host's credentials (declined without asking) |
| Codex, Sandboxed, without MultiCode's sandbox profile or with it unverified (older Codex, Windows) | File edits inside the workspace, including tool settings such as .vscode and .claude; Commands inside the sandbox: no network; they can read any file this user can, including MultiCode's room secrets | Commands that need network or files outside the sandbox (approved ones get that access) | Approval requests that name MultiCode's room secrets or the host's credentials (declined without asking) |
<!-- policy-statement:end -->

The host's credentials in this table are these files and directories in your home directory: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.npmrc`, `~/.docker/config.json`, `~/.kube`, `~/.config/gcloud`, `~/.azure`, `~/.pypirc`, `~/.cargo/credentials`, `~/.cargo/credentials.toml` and `~/.terraform.d/credentials.tfrc.json`. When an environment variable moves one of these stores elsewhere, the new place is protected too: `$CARGO_HOME/credentials` and `$CARGO_HOME/credentials.toml`, `$XDG_CONFIG_HOME/gh`, `$XDG_CONFIG_HOME/gcloud` and `$XDG_CONFIG_HOME/git/credentials`, `$GH_CONFIG_DIR`, `$CLOUDSDK_CONFIG`, `$DOCKER_CONFIG/config.json`, `$NPM_CONFIG_USERCONFIG`, `$CODEX_HOME/auth.json`, `$CLAUDE_CONFIG_DIR/.credentials.json`, `$GNUPGHOME`, `$AWS_SHARED_CREDENTIALS_FILE`, `$AWS_CONFIG_FILE`, `$AZURE_CONFIG_DIR`, each file in `$KUBECONFIG` and `$TF_CLI_CONFIG_FILE`, as set in the environment the agent starts with. A variable set to your home folder, a folder above it or a filesystem root (such as `GNUPGHOME=$HOME`) is ignored, since protecting it would hide your whole home folder, and a protected place that holds the workspace stays readable so commands can still work there. Other files outside the workspace, such as a token in another tool's config, stay readable to sandboxed commands. npm still runs in the sandbox without `~/.npmrc`, but an install from a private registry that needs the token in it has to run outside the sandbox, which asks the room.

Protected names such as `.git`, `.vscode` and `.gitattributes` are protected in subfolders too. In Codex's sandbox, the ones already in a subfolder when the room starts are read-only, and sandboxed commands can't directly create a new `.git`, `.gitattributes`, `.envrc`, `.vscode`, `.claude`, `.codex` or `.agents` in any subfolder, `node_modules` included, since a copy there changes what git, direnv or your tools do in that folder. So a sandboxed command that writes one, such as an offline install, unpacking an archive or copying a project template, fails and has to ask the room to run outside the sandbox. The other protected names (`.lfsconfig`, `.husky`, `.idea`, `.devcontainer`, `.mcp.json`) are read only at a project's root, so new copies in subfolders aren't blocked. When a name already exists in some subfolder, such as a nested repository's `.git`, MultiCode on macOS leaves just those folders out of the rule, so the existing copies stay usable (and read-only) and new copies elsewhere are still blocked. On Linux and Windows, and on macOS when such a folder's path has characters other than ASCII letters, digits, spaces, `.`, `_` and `-`, when folder names differ at the same point by a `-` and either a `.` or two characters that are next to each other in ASCII (such as `repo-1` beside `repo1` and `repo2`), or when there are very many of them, Codex can't block new copies of that name without also hiding the existing ones from your tools, so for that name MultiCode protects only the existing copies, renames new ones as described below, and the room shows a warning naming it. If the self-test finds that Codex can't block new copies on your system, the room shows a warning saying so. Codex's sandbox checks only the path a command creates, so a command can still build a folder holding one of these names in its writable temp folder and move it into the workspace. MultiCode can't block that, so after each command and when each turn ends it looks for copies of these names that weren't there before and renames each one by adding `.multicode-quarantined-` and a random suffix (`sub/.git` becomes, say, `sub/.git.multicode-quarantined-1a2b3c4d`), so that git and VS Code don't use it, and tells the room and the host, naming each path. A renamed `.git` folder also has its `HEAD` renamed, since git run inside it would still take it for a repository. A repository needs no `.git` either: a folder that `git init --bare` made, with `core.worktree` set in its config, is one that VS Code opens too. So MultiCode also looks for new folders that git takes for a repository (a `HEAD` beside `objects` and `refs`, or beside `commondir`) and renames their `HEAD`, which leaves the rest of the folder as it was. Such folders already there when the room starts are protected as nested `.git` folders are: read-only to sandboxed commands, and a change to them, such as an edit in auto-edit mode or a request for write access, asks the room and says that it is git's own data. A nested `.git` matters most: VS Code's Git extension opens a nested repository the next time you open the workspace and runs the programs its config names, outside any sandbox. Copies that were there when the room started are never renamed. MultiCode can't tell who made a new one, so it also renames the ones a command the room approved to run outside the sandbox made, and the ones you made yourself during the room, such as with `git clone` or `git worktree add` in a terminal or by adding a `.vscode` folder to a subfolder; rename it back, and the `HEAD` inside a renamed `.git` folder, once you've checked it. If MultiCode can't rename one, it only warns. It looks once more when the room stops or pauses. A paused room still hears what that last look finds, but an ending room may already be closed, so then only the host's MultiCode log has it. A folder moved in later, such as by a command's background process after its turn has ended, is renamed and reported only at the next of these checks, and not at all if it arrives after the room stops. It looks inside `node_modules` and `dist` folders, and folders with credential-like names such as `.env.backup`, only one level deep, so a folder moved to `dist/site` is not renamed or reported, and neither is a repository a command makes there with `git init --bare dist/site`. It doesn't check if it can't finish looking through the workspace at the start (more than 50,000 files, 512 credential-like files and protected names, more than 2 seconds, or an error), and stops checking if that happens later in the room; either way the room and the host are told. A command, or a file change in auto-edit mode, could make that happen on purpose, by making 50,000 files before it brings a repository in, so when checking stops in sandboxed or auto-edit mode MultiCode also stops Codex's turn and switches the room to ask mode, where Codex asks the room before it runs a command or changes a file. A build or install that adds many files outside `node_modules` and `dist` can make it happen too. Switch back once you've checked the new folders. Check such a folder before you open it in VS Code, run git in it or rename a `.git` back: a moved-in `.git` brings its own git config and hooks.

Codex runs without MultiCode's sandbox profile when it is too old to have permission profiles, rejects the profile, does not apply it to the conversation, or fails its self-test. It also runs without it when Windows would refuse the command line that carries the profile (see below). The room then shows a warning that says which; updating Codex helps only a Codex that is too old, and the host's `multicode doctor` and agent log give the details. Hosts from before this statement send none, and the room shows nothing rather than guessing.

**Codex on Windows: the read sandbox is unverified.** MultiCode still gives Codex its sandbox profile on Windows, but the self-test that proves the profile works uses POSIX commands, so it cannot run there. MultiCode therefore never claims full enforcement on a Windows host: the room's statement is the partial one (the last row above in Sandboxed mode, and the partial form of the other Codex modes), with the warning that anyone who can prompt may be able to read the host's files. Treat it that way when you host on Windows. Commands Codex runs may be able to read MultiCode's room secrets (`~/.multicode`), your credentials and anything else your user account can read, and may be able to change protected paths such as `.git`. MultiCode's own approval checks still apply, so it declines approval requests that name the room secrets or credentials, but a command can reach a file without naming it. Host only rooms whose participants you would trust with that access, or host from WSL2, macOS or Linux, where the profile is checked. MultiCode starts npm's `codex.cmd` through Node directly rather than through cmd.exe, so a workspace with many nested protected directories does not hit cmd.exe's 8191-character command-line limit. If Windows would still refuse the command line, Codex starts without the profile and the warning says that.

**Workspace Trust.** MultiCode supports VS Code's Restricted Mode in a limited way:

- **Joining and viewing work in Restricted Mode.** The shared workspace a participant receives is code someone else wrote, and you don't need to trust it. When VS Code asks whether you trust the authors of the mirror folder, you can say no: prompts, approvals, previews and diffs still work. In Restricted Mode MultiCode ignores the workspace's values for `multicode.claudeProjectSettings`, `multicode.claudeMode`, `multicode.codexMode`, `multicode.relayUrl`, `multicode.defaultAgent` and `multicode.promptLimit`, and uses your User settings instead.
- **Hosting needs a trusted folder**, because the agent runs with that folder's code. In an untrusted folder, **MultiCode: Host Room** stops and offers **Manage Workspace Trust**. If you used to host from untrusted folders, trust them first.
- **MultiCode: Check Setup in an untrusted folder** runs `multicode doctor --no-repository` from your home directory, so neither Git nor the agent runs in the folder (a folder's own `.git` config can make `git status` run its programs). The repository and Codex sandbox checks show as skipped until you trust the folder.
- **Warnings for a trusted mirror.** If you chose to trust the mirror, MultiCode warns you whenever a checkpoint changes files that can run code or change your tools there: `.vscode/`, `.idea/`, `.devcontainer/`, `.envrc`, `.husky/`, `.mcp.json`, `.gitattributes`, `.lfsconfig`, `.claude/`, `.codex/`, `.agents/`, or `.github/workflows/`. **Review Changes** opens them as a diff between the previous checkpoint and the new one. In an untrusted mirror these files have no effect, so the change is only noted in the status bar tooltip.
- **Programs on Windows come from your `PATH`.** Windows looks in the current folder for a program before it looks on `PATH`, so a `git.exe` or `node.exe` committed to a repository, or written into a mirror, could run in place of yours. The extension and the CLI run Git, the GitHub CLI and Node.js from `PATH` only. The CLI, which runs the agent, also tells Windows not to look in the current folder for anything else it runs by name. The extension sets this only for the CLI, so other extensions in the same VS Code window are not affected.
- Virtual workspaces aren't supported, because hosting and the mirror need a real folder on disk.

Settings cover the default agent and approval modes, Claude authentication and sandbox, agent executable paths, participant display name, relay URL, prompt limit, notifications, pull-request credit, and an optional custom MultiCode executable. The executable paths (`multicode.executable`, `multicode.codexExecutable`, `multicode.claudeExecutable`) and the Claude sandbox settings are read from User settings only, so a shared folder's `.vscode/settings.json` cannot change them. See [Development](#development) for working on the extension.

## CLI setup

The MultiCode CLI needs Node.js 22.5 or newer. Install it from npm:

```bash
npm i -g @benitolinito/multicode
multicode --version
```

To run it once without installing, use `npx @benitolinito/multicode <command>`. To update, run `npm i -g @benitolinito/multicode@latest`. The package is scoped: don't run `npm install -g multicode` or `npx multicode`, because the unscoped `multicode` package on npm is an unrelated project. The npm package is a single bundled file with no dependencies, built from the same source as the CLI in the VS Code extension. It does not include the agents: hosting needs Codex or Claude Code installed separately (see below).

If you only use VS Code, you can skip this section: the extension includes the CLI.

### From source

To work on MultiCode, or to run an unreleased commit, install the CLI from a clone of this repository instead:

```bash
git clone https://github.com/benitolinito/MultiCode
cd MultiCode
npm install
npm run build
npm link --workspace packages/cli
```

Or, from the clone, run the install, build, and link as one command:

```bash
npm run setup:cli
```

`npm link` puts `multicode` on your `PATH`, pointing at this checkout (uninstall the npm package first, or the two compete for the name). Without it, run `node /path/to/MultiCode/packages/cli/dist/index.js` wherever this README says `multicode`, or use `npm run multicode -- <command>` inside the clone. To update, run `git pull`, then `npm install && npm run build`. `multicode --version` prints the version, and the first line of `multicode doctor` says which install is running (npm, the VS Code extension, or a source checkout).

### First run

Check the hosting environment from the repository you want the agent to modify:

```bash
multicode doctor
ANTHROPIC_API_KEY=... multicode doctor --agent claude
```

`multicode doctor --no-repository` is for a folder you do not trust. It skips the repository and Codex sandbox checks, which read the current folder (`git status` there would run any filter programs that folder's own `.git` config names), and runs Git and the agent's version and sign-in checks from your home directory instead.

Run `multicode` with no arguments to open the interactive terminal UI. Use the
launcher to host with Codex or Claude, or paste a room token to join. Inside a room,
everyone's prompts are labelled with who sent them, the agent's replies render as
Markdown, and each command or tool call collapses to a short result. Approvals and
agent questions appear as prompts you answer with a key. A key only decides once the
prompt has been on screen and you've stopped typing for a moment, so keys meant for
your next prompt never answer one. Typing puts an approval back on Deny, and Enter
alone denies an approval. Queued prompts wait in an
"Up next" tray, and a status line shows the agent, model, room code, and who is
connected. Type `/` for commands, press Esc to stop the agent, and press Ctrl+C
twice to leave. The existing subcommands remain available for scripts and direct
invocation.

```bash
multicode
```

## Everyday workflow

### 1. Start a room

From the Git repository you want to work on:

```bash
multicode
# Or start a room directly:
multicode host
ANTHROPIC_API_KEY=... multicode host --agent claude
multicode host --agent claude --agent-mode plan     # start read-only until a plan is approved
multicode host --agent-mode ask                     # Codex, asking before every edit and command
multicode host --agent claude --resume              # continue this workspace's previous Claude or Codex conversation
multicode host --agent claude --claude-sandbox --claude-sandbox-allow-domain registry.npmjs.org   # sandboxed shell commands that can reach only npm
```

Without `--claude-auth`, MultiCode detects how Claude is signed in, as described above; in a terminal it asks `[y/N]` before using a Claude.ai plan, and without a terminal it stops and tells you which flag to pass. `--claude-auth api-key` always bills `ANTHROPIC_API_KEY` or the Claude CLI's Console login, `--claude-auth subscription` always uses your Claude.ai plan, and `--claude-auth auto` passes the environment through unchanged. `MULTICODE_CLAUDE_AUTH` sets the same choice for every command. `multicode doctor` shows what was detected. While a room runs, the host can type `/mode ask|auto-edit|plan` (Codex also takes `sandboxed`) or run `multicode mode <mode>` from another terminal. `--claude-mode` is the older spelling of `--agent-mode` for Claude rooms.

The checkout must have no uncommitted changes (commit or stash them first). MultiCode leases it, starts the selected agent there, connects outbound to the untrusted relay, and prints the command to join and one complete invite token:

```text
npx @benitolinito/multicode join
Paste this when it asks (keep it private):
K7MNP-4XQ2R.<room-secret>
```

Type prompts into the host terminal at any time.

### 2. Join the room

The other person runs `multicode join` (or the `npx` command above) and pastes the complete token when it asks. It stays hidden and out of shell history:

```bash
multicode join
```

`multicode join K7MNP-4XQ2R.<room-secret>` works too, but then the token is on the command line, where other users of the same computer can read it while you are in the room.

Participants can submit prompts and follow encrypted agent activity. VS Code opens a separate managed workspace containing the host's latest verified version as the participant window's sole root; the terminal CLI remains conversation-only. Press <kbd>Ctrl</kbd>+<kbd>C</kbd> to leave or stop the room.

Use names when desired:

```bash
multicode host --name "Ada"
multicode join --name "Grace"
```

> [!WARNING]
> Share the complete token, not only its locator. The secret after the dot is the end-to-end encryption key and is never sent to the public relay.

Use `multicode pr --preview` or `/pr --preview` to inspect the draft locally. The normal `multicode pr` and `/pr` commands push immediately. MultiCode 0.5.5 hosts omit the project link unless you explicitly use `multicode pr --credit-multicode`. Add that flag to the preview too if you want to see the exact attribution.

Host-terminal controls include `/participants`, `/viewer-invite [patches|stop]`, `/grant <id-or-name> <viewer|prompter|reviewer>`, `/revoke ...`, `/reviewer-invite [new]`, `/mode <mode>`, `/end`, `/interrupt` (or `/stop`), `/undo`, `/approve <request> accept|accept-session|decline|cancel`, `/answer <request> <JSON answers|cancel>`, `/revoke-grants`, `/usage`, `/limit <count|off>`, and `/pr [title]`; the interactive terminal UI also has `/thinking` to print the agent's latest thought in full.

In the interactive terminal UI, MultiCode rings the terminal bell when something needs you (an approval you can give, your prompt starting or finishing after a wait, or an `@name` mention); iTerm2, WezTerm, and Ghostty show it as a desktop notification. Set `MULTICODE_NOTIFY=off` to silence it.

The same controls are available as authenticated thin-client commands:

```bash
multicode status [room-id]
multicode prompt "implement the next step" --session <room-id>
multicode interrupt --session <room-id>
multicode mode auto-edit --session <room-id>   # ask, auto-edit, plan, or (Codex) sandboxed
multicode answer <request> '<JSON answers>' --session <room-id>   # or "cancel"
multicode undo --session <room-id>             # put back the files the latest turn changed; repeat to go further back
multicode revert <path> --session <room-id>    # discard one file's uncommitted changes
multicode accept <path> --session <room-id>    # stage one file
multicode participants --session <room-id>
multicode grant <participant> reviewer --session <room-id>
multicode approve <request> accept-session --session <room-id>   # allow this exact command for the session
multicode revoke-grants --session <room-id>    # drop every session grant (multicode status lists them)
multicode usage --session <room-id>            # prompts, tokens, and cost per person
multicode limit 10 --session <room-id>         # prompts per participant; "off" removes it
multicode pr --preview --session <room-id>   # preview the text locally without pushing
multicode pr --title "Fix the parser" --session <room-id>   # draft pull request; --ready for a normal one
multicode end --session <room-id>             # end the room, running or paused
multicode export <room-id> --format patch|branch|commit
multicode leave <room-id>
```

`multicode --help` lists the commands, and `multicode <command> --help` lists a command's options.

## Host from a server or Codespace

A room lasts as long as its host process. To keep one up while people come and go, run the host on a machine that stays on: a dev server, a VM, a [GitHub Codespace](https://github.com/features/codespaces) or a dev container. MultiCode doesn't run any compute for you; the agent runs wherever the host does, against that machine's checkout.

1. Install Node.js 22.5+, Git, the MultiCode CLI (`npm i -g @benitolinito/multicode`, see [CLI setup](#cli-setup)) and the agent CLI on that machine, and sign the agent in there (`codex login`, or `ANTHROPIC_API_KEY` / `claude auth login` for Claude).
2. Start the host somewhere that survives your SSH session. Closing a terminal sends `SIGHUP`, which pauses the room until you run `multicode host --resume` again, so use `tmux` (or `screen`) or a service:

   ```bash
   tmux new -s multicode
   cd ~/src/your-repo
   multicode host --agent codex --name "Build box"
   # Claude without a terminal to answer questions: say how to bill up front.
   ANTHROPIC_API_KEY=... multicode host --agent claude --claude-auth api-key --name "Build box"
   ```

   Detach with <kbd>Ctrl</kbd>+<kbd>B</kbd> then <kbd>D</kbd>. For a `systemd` user service, set `WorkingDirectory` to the repository and use `ExecStart=/full/path/to/multicode host --resume …` (from `which multicode`), so a restart carries the same room on, and `ExecStop=/full/path/to/multicode end` if stopping the service should end the room (otherwise it pauses for 10 minutes). A service doesn't see your shell's `PATH`, so also set `Environment=PATH=…` to include the directories of `node` and the agent CLI. Read the invite from `journalctl --user -u <service>`. Anyone who can read that log can join the room, so treat it like the invite itself.
3. Share the printed room token. Everyone joins from VS Code or the CLI as usual.
4. Nobody sits at the host's terminal, so give the people who will approve commands the reviewer invite. It isn't written to logs; print it from a shell on that machine:

   ```bash
   multicode reviewer-invite
   ```

   Whoever joins with it can approve commands and undo turns. To take that away from everyone who has it (say it leaked), run `multicode reviewer-invite --new` and send the new one to the people who should keep it. `multicode grant <name-or-id> reviewer` still works for one person, but only the reviewer invite's private channel protects their approvals from other invitees who can see the traffic.

   The host never saves a reviewer invite's secret half, only its public keys, so it can print the same invite again only while the process that made it is running. After a restart, `multicode reviewer-invite` makes an additional invite; the ones you handed out before keep working until `--new` replaces them all. A restarted host that shows a reviewer invite (on a terminal, or to VS Code after a window reload) makes one too, and a room keeps only its 32 newest, so after many restarts the oldest stop working: send a current one with `multicode reviewer-invite`.

   Reviewer invites from this version need MultiCode 0.5.0 or newer on the reviewer's side: an older CLI or extension joins with one as an ordinary participant and says the invite wasn't accepted. If a reviewer can't update yet, start the room with `multicode host --legacy-reviewer-invite`, which makes the older kind of invite for that room. A room resumed from an older host keeps its older invite until `--new`. Going back to an older CLI and resuming a room this version saved makes a new older-kind invite; the ones made by this version stop working.
5. After a restart (or a crash), `multicode host --resume` carries on the same room within 10 minutes; after that, it continues the agent's previous conversation in a new room.

The same thin-client commands (`status`, `mode`, `undo`, `usage`, `limit`, `pr`, `reviewer-invite`, `interrupt`, `end`) work from any shell on the host machine, without `--session` when you run them in the room's checkout.

## Run the relay

The relay only forwards encrypted frames, so it is small and cheap to run. There are two ways to run it; both pass the same tests (`packages/relay/src/conformance.ts`).

### On Cloudflare (free)

[`apps/relay-worker`](apps/relay-worker) runs the relay on Cloudflare Workers with one Durable Object per room. It fits in Cloudflare's free plan: no server, no database, nothing to patch.

```bash
npm install
npx wrangler login          # once; a free Cloudflare account, no card needed
npm run relay:deploy -- --dry-run --relay-url wss://multicode-relay.<your-subdomain>.workers.dev   # every check, nothing uploaded
npm run relay:deploy -- --relay-url wss://multicode-relay.<your-subdomain>.workers.dev
```

`relay:deploy` is guarded. It refuses uncommitted changes to the relay's inputs (`apps/relay-worker`, `packages/protocol`, `package.json`, `package-lock.json`) and a commit that is not on `main`'s upstream (`--allow-unmerged` deploys a fork's branch anyway). It builds the relay packages and runs the relay tests (`--skip-tests`), then reads the live relay's `/health` and refuses a build that no longer accepts a pipe protocol the live relay accepts (`--allow-protocol-change`), and warns when the commit is older than the live one. The live relay defaults to the public one: pass `--relay-url` (or set `MULTICODE_RELAY_URL`) to compare against yours; on a first deploy, when there is nothing to read yet, it only warns. The deployed commit is recorded in the Worker's version message and on `/health` as `build`. A raw `npx wrangler deploy` in `apps/relay-worker` skips every check and leaves `build` off `/health`.

Wrangler prints the relay's address, such as `https://multicode-relay.<your-subdomain>.workers.dev`. Use it as `wss://multicode-relay.<your-subdomain>.workers.dev`. To use your own domain, add a custom domain to the Worker in the Cloudflare dashboard.

Run it locally with `npm run relay:dev`, then point a host at it with `--relay ws://127.0.0.1:8787`.

Limits are set in `apps/relay-worker/wrangler.jsonc` (`MAX_ROOMS_PER_IP`, `MAX_PARTICIPANTS_PER_ROOM`, `HOST_RESUME_WINDOW_MS`). The Worker writes no logs of its own, and `wrangler.jsonc` turns off invocation logs (`"invocation_logs": false`), which would store each request's URL and headers, including room codes and client addresses. `npx wrangler tail` streams live requests while it runs.

> [!NOTE]
> Deploying a new version drops every open connection. Hosts resume their rooms within 10 minutes (`HOST_RESUME_WINDOW_MS`), and participants reconnect automatically and catch up on what they missed.

On the free plan, Durable Objects allow 100,000 requests a day. Each new connection and each incoming WebSocket message counts toward that; outgoing messages are free. If a day's allowance runs out, new messages fail until it resets; the Workers paid plan removes the cap.

### On your own server

The Node relay in [`packages/relay`](packages/relay) runs anywhere Node.js 22.5 or newer does, for teams that would rather not use Cloudflare. From a built checkout (see [CLI setup](#cli-setup)):

```bash
MULTICODE_RELAY_HOST=127.0.0.1 MULTICODE_RELAY_PORT=7337 npm run relay:serve
curl http://127.0.0.1:7337/health
```

With the CLI installed (from npm or linked from a clone), `multicode relay serve` does the same from anywhere; `multicode relay serve --help` lists its flags.

Put a reverse proxy or tunnel in front of it for TLS (hosts refuse `ws://` relays other than localhost), then point hosts at it with `--relay wss://your-relay.example`. Limits: `MULTICODE_MAX_ROOMS` (100), `MULTICODE_ROOMS_PER_IP` (5, counted per IPv4 address or IPv6 /64), `MULTICODE_MAX_PARTICIPANTS_PER_ROOM` (32), and `MULTICODE_TRUST_PROXY` (or `--trust-proxy`), which says how to find a client's address behind your proxy so clients cannot fake it to get around the per-IP limit:

| `MULTICODE_TRUST_PROXY` | Use when |
| --- | --- |
| `1` | One reverse proxy (nginx, Caddy, Traefik) sets or appends `X-Forwarded-For` |
| `2` | Cloudflare's proxy sits in front of that reverse proxy (use the number of proxies in the chain, up to 10) |
| `cloudflare` | The relay is reachable only through Cloudflare or a Cloudflare Tunnel (`cloudflared`), and trusts `CF-Connecting-IP` |
| `none` | No proxy: use the connection's own address |
| unset or `legacy` | The old behaviour: trusts the client-sent `CF-Connecting-IP`, then the leftmost `X-Forwarded-For` entry, which anyone can fake |

Every mode except `none` assumes clients can reach the relay only through those proxies, so keep it listening on `127.0.0.1` (the default) or firewalled.

Logs are one JSON object per line and cover room lifecycle, host disconnects and resumes, and rate limiting, plus a one-time warning when an address comes from an untrusted or malformed header; they never include addresses. Room activity is encrypted, so the relay cannot log it. It keeps no database and stores nothing.

> [!IMPORTANT]
> Self-hosted relays: update the relay before or together with clients; see [RELEASING.md](RELEASING.md#3-compatibility-rules) for the compatibility policy.

The VS Code **MultiCode** output channel records client connection, queue-action, settings, and workspace synchronization metadata. Diagnostic logs intentionally omit prompt contents, invite secrets, credentials, and encrypted payloads.

The host creates all room state automatically. Collaborators never configure
databases, worktrees, encryption keys, ports, or relay credentials.

Override the public relay:

```bash
MULTICODE_RELAY_URL=wss://another-relay.example.com multicode host
multicode join --relay wss://another-relay.example.com
```

End users only need `multicode host` and `multicode join`;
`multicode --help` lists the rest.

A program that starts `multicode join` for someone, as the VS Code extension and the terminal UI do, can leave the token out of the command line and set `MULTICODE_JOIN_INVITE` to it instead. Other users of the same computer can read a running process's command line, but not its environment.

## Git safety model

The host keeps using the original checkout. MultiCode never moves its branch or resets its index, and a per-repository lease prevents two hosted rooms from owning the checkout at once. The selected agent runs in that checkout, so agent changes appear immediately as ordinary host working-tree changes without a merge-back step.

VS Code participants receive encrypted, self-contained workspace checkpoints in a separate MultiCode-managed repository. Its working tree mirrors the host while its synthetic base stays checked out, so the participant sees the shared modified, added, and deleted files in Source Control. A checkpoint is applied only when the mirror still matches its last synchronized projection, and it never resets or edits the participant's existing checkout. Each mirror's folder is named after the room code in the participant's invite (not the room ID the host sends) and a one-way tag of the room's key and the address the invite connects to (the relay, or a direct room's host address). A host that claims another room's code gets a mirror of its own and can't change that room's, even with the key from an old invite, unless it can also be reached at that room's own address. The participant acknowledges only a checkpoint the mirror actually holds. Joining the same room through another address (a new `multicode.relayUrl`, or a direct host that moved) downloads it into a new mirror. Room creation is rejected while the host repository is in the middle of a merge, rebase, cherry-pick, or revert.

## Development

```bash
npm install
npm run build      # Compile every package and bundle the webview
npm run typecheck  # Run TypeScript project checks, including the relay Worker and webview
npm run lint       # Build, then check for unhandled promises (oxlint, type-aware)
npm test           # Build and run the Vitest suite
npm run clean      # Remove TypeScript build outputs
```

Run a single test file with `npx vitest run <file>` after a build. `npm test`
also runs the process-level end-to-end tests in `packages/e2e` (skipped on
Windows); run only those with `npx vitest run packages/e2e`. CI runs
`npm run typecheck` and `npm run lint`, then packages the VSIX, while the
suite runs in jobs of its own: two shards on Linux and three each on macOS and
Windows, balanced by `scripts/test-durations.json`. Refresh that file with
`node scripts/test-durations.mjs` after adding or splitting a slow test file.

The packages import each other through their compiled `dist/` output, so an
edit in one package is invisible to the others until it is rebuilt. For live
development, keep TypeScript watching in one terminal:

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
  [Run the relay](#run-the-relay)).

Package the extension as a VSIX in `apps/vscode`:

```bash
npm run package -w multicode
```

Releases, relay deploys and the compatibility rules for protocol and saved-state
changes are in [RELEASING.md](RELEASING.md). What changed in each version is in
[apps/vscode/CHANGELOG.md](apps/vscode/CHANGELOG.md).

| Directory | Responsibility |
| --- | --- |
| [`packages/cli`](packages/cli) | The `multicode` command: host daemon/controller and authenticated thin-client commands |
| [`packages/protocol`](packages/protocol) | Shared schemas and event types |
| [`packages/session-core`](packages/session-core) | The host's room secret and the authenticated local socket for CLI and VS Code control |
| [`packages/workspace`](packages/workspace) | Host checkout leases, participant mirrors, checkpoints, and legacy-worktree cleanup |
| [`packages/agent-adapters`](packages/agent-adapters) | Provider-neutral Codex app-server and Claude Agent SDK integration |
| [`packages/room-client`](packages/room-client) | Participant connection to a room for the CLI and VS Code: the sealed session and reconnects |
| [`packages/relay`](packages/relay) | Forwarding-only WebSocket relay for encrypted room traffic (Node) |
| [`packages/e2e`](packages/e2e) | End-to-end tests and the compatibility-fixture capture tools (`compat:capture`) |
| [`apps/relay-worker`](apps/relay-worker) | The same relay on Cloudflare Workers and Durable Objects |
| [`apps/vscode`](apps/vscode) | The VS Code extension: commands, session output, and status-bar controls |

## Contributing

Bug reports and pull requests are welcome at
[github.com/benitolinito/MultiCode](https://github.com/benitolinito/MultiCode/issues).
Before you open a pull request, run `npm run typecheck`, `npm run lint`, and
`npm test`. Changes to the wire protocol or saved room state must follow the
compatibility rules in [RELEASING.md](RELEASING.md#3-compatibility-rules).

If MultiCode helps your team, a [GitHub star](https://github.com/benitolinito/MultiCode) helps others find it.

## Current limitations

- Claude support is experimental and needs the Claude Code CLI installed separately. Platform-specific Claude binaries are not bundled in the VSIX.
- Hosting on a Claude.ai plan needs Anthropic's approval for third-party tools; MultiCode asks before using one, and API keys, cloud providers, or a company gateway avoid the question.
- Claude steering interrupts the current step rather than injecting text mid-step, so a tool call that was running when the steer arrived is cancelled.
- Only one agent turn runs at a time; other prompts wait in the queue.
- The host device must remain online. A host that drops off for up to 10 minutes (sleep, a network change) resumes its room; after that the room closes. Restart with `--resume` to continue the agent's conversation in a new room, or host from a machine that stays on.
- Participant mirrors are view-oriented; edits made inside a mirror are preserved locally but pause further synchronization instead of changing the host.
- Encrypted workspace mirrors are limited to 32 MiB per checkpoint, and a participant refuses a checkpoint that would check out more than 250,000 files and directories, 1 GiB, or 64 MiB of file and directory paths. Mirrors check out each file's bytes as the host stored them, with no line-ending conversion (including `core.autocrlf`) or `.gitattributes` filters, and do not materialize ignored dependency directories or nested submodule checkouts.
- A relay restart drops every connection. Hosts resume their rooms within 10 minutes; a room whose host does not return closes. Rooms waiting for a host that crashed still count toward the relay's per-network room limit until then.
- The invitation secret is the room's only key: anyone holding the complete token can join until the room ends, and there is no forward secrecy if a token leaks later. Start a new room to revoke access.

## License

[MIT](LICENSE)

MultiCode is an independent open-source project. It is not affiliated with or endorsed by Anthropic or OpenAI. Claude, Claude Code, Codex and ChatGPT are trademarks of their respective owners.
