# The terminal (CLI)

Host and join rooms from a terminal, and control a running room from any shell. If you only use VS Code, you can skip the install: the [extension](vscode.md) includes the CLI.

## Install

The MultiCode CLI needs Node.js 22.5 or newer. Install it from npm:

```bash
npm i -g @benitolinito/multicode
multicode --version
```

To join a room once without installing, use `npx @benitolinito/multicode join`. Don't host with `npx`, or use it in a repository you hosted from: there it runs a copy from the project's `node_modules` if there is one, before the one from npm, and people in a room can have files in the project changed. To update, run `npm i -g @benitolinito/multicode@latest`. The package is scoped: don't run `npm install -g multicode` or `npx multicode`, because the unscoped `multicode` package on npm is an unrelated project. The npm package is a single bundled file with no dependencies, built from the same source as the CLI in the VS Code extension. It does not include the agents: hosting needs Codex or Claude Code installed separately (see [Requirements](../README.md#requirements)).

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

`npm link` puts `multicode` on your `PATH`, pointing at this checkout (uninstall the npm package first, or the two compete for the name). Without it, run `node /path/to/MultiCode/packages/cli/dist/index.js` wherever these docs say `multicode`, or use `npm run multicode -- <command>` inside the clone. To update, run `git pull`, then `npm install && npm run build`. `multicode --version` prints the version, and the first line of `multicode doctor` says which install is running (npm, the VS Code extension, or a source checkout).

## First run

Check the hosting environment from the repository you want the agent to modify:

```bash
multicode doctor
ANTHROPIC_API_KEY=... multicode doctor --agent claude
```

`multicode doctor --no-repository` is for a folder you do not trust. It skips the repository and Codex sandbox checks, which read the current folder (`git status` there would run any filter programs that folder's own `.git` config names), and runs Git and the agent's version and sign-in checks from your home directory instead.

MultiCode, Git and the agent never run a program by name from the project itself. Folders of the checkout that are on `PATH`, such as `node_modules/.bin` or an active virtual environment, are left out of the `PATH` they and the agent's commands get, since people in the room can have files there changed. An agent that is only in the project's `node_modules` isn't found, and the message says so: install it globally, or name it with `--agent-executable`. The agent can still run the project's own programs by path (`.venv/bin/pytest`) or with `npm run`. If your home folder is itself a repository and you host from it, only its `node_modules/.bin` is left out.

Run `multicode` with no arguments to open the interactive terminal UI. Use the
launcher to host with Codex or Claude, or paste a room token to join. It starts on the
agent you have installed, and marks one that isn't. If this checkout
hosted that agent before, the launcher then offers its recent conversations to continue,
newest first, or a new one. Inside a room,
everyone's prompts are labelled with who sent them, the agent's replies render as
Markdown, and each command or tool call collapses to a short result. Approvals and
agent questions appear as prompts you answer with a key. A key only decides once the
prompt has been on screen and you've stopped typing for a moment, so keys meant for
your next prompt never answer one. Typing puts an approval back on Deny, and Enter
alone denies an approval. When any part of a request is too long for the screen, press v to print all of it
above the prompt; allowing it before that, or allowing a request that says part of it can't be shown, takes a second press.
A plan also offers **Request changes…** (3): write what to change
and press Enter, and the agent revises the plan in the same turn; Esc goes back to the choices.
Queued prompts wait in an
"Up next" tray, and a status line shows the agent, model, room code, and who is
connected. Type `/` for commands (in a Claude room, these include the project commands the host allows with
`--claude-command`; see [Project commands and skills](agents-and-approvals.md)), press Esc to stop the agent, and press Ctrl+C
twice to leave. The existing subcommands remain available for scripts and direct
invocation.

The prompt box edits like a shell or Claude Code's: Option+← and Option+→ (or Ctrl
with an arrow) move by word, Option+Backspace and Ctrl+W delete the word before the
cursor, Option+D the word after, Ctrl+U and Ctrl+K delete to the start or end of the
line (Cmd+Backspace sends Ctrl+U in most macOS terminals), and Ctrl+A and Ctrl+E (or
Home and End) jump there. Hold Shift with any of those movements to select text;
Backspace, typing or pasting then replaces the selection. Shift+Enter, or a `\`
before Enter, starts a new line. ↑ and ↓ move between the rows of your prompt, then
through the ones you sent before; ↓ past the newest brings back what you were writing,
and after Esc or Ctrl+C clears a prompt, ↑ does.

Press Ctrl+V (Alt+V on Windows) to attach the image on the clipboard to your next
prompt, as in Claude Code. It shows as `[Image #1]` above the prompt; Backspace in an
empty prompt takes the last one off, and Esc clears the prompt and its images. A
prompt takes up to 4 images, which must fit one encrypted message together. On macOS
a large image is scaled down and sent as a JPEG (with `sips`); elsewhere one too large
is refused, so paste a smaller or cropped one. Linux needs `wl-paste` (wl-clipboard)
or `xclip`. Only the host and the agent see an image; everyone else sees how many a
prompt carried. It needs a host on this version.

```bash
multicode
```

## Start a room

From the Git repository you want to work on:

```bash
multicode
# Or start a room directly, with the agent you have installed (Codex if you have both):
multicode host
ANTHROPIC_API_KEY=... multicode host --agent claude
multicode host --agent claude --agent-mode plan     # start read-only until a plan is approved
multicode host --agent-mode ask                     # Codex, asking before every edit and command
multicode host --agent claude --resume              # continue this workspace's previous Claude or Codex conversation
multicode conversations                             # list this workspace's recent conversations, newest first, with their IDs
multicode host --agent claude --resume-conversation <id>   # continue an earlier one in a new room
multicode host --agent claude --claude-sandbox --claude-sandbox-allow-domain registry.npmjs.org   # sandboxed shell commands that can reach only npm
multicode host --agent claude --mcp-server docs   # let the room use your Claude Code MCP server "docs"; each call asks the room
multicode host --agent codex --mcp-server docs    # the same for a Codex room, with "docs" from your Codex configuration
multicode host --agent claude --claude-command review --claude-command release   # let the room run the project's /review command and /release skill
```

Without `--claude-auth`, MultiCode detects how Claude is signed in, as described in [Signing in and who pays](agents-and-approvals.md#signing-in-and-who-pays); in a terminal it asks `[y/N]` before using a Claude.ai plan, and without a terminal it stops and tells you which flag to pass. `--claude-auth api-key` always bills `ANTHROPIC_API_KEY` or the Claude CLI's Console login, `--claude-auth subscription` always uses your Claude.ai plan, and `--claude-auth auto` passes the environment through unchanged. `MULTICODE_CLAUDE_AUTH` sets the same choice for every command. `multicode doctor` shows what was detected. While a room runs, the host can type `/mode ask|auto-edit|plan` (Codex also takes `sandboxed`) or run `multicode mode <mode>` from another terminal. `--claude-mode` is the older spelling of `--agent-mode` for Claude rooms.

The checkout must have no uncommitted changes (commit or stash them first). That includes changes that `git status` doesn't show because you told Git to ignore them, with `git update-index --skip-worktree` or `--assume-unchanged`: everyone in the room would get them, so MultiCode names the files and stops. MultiCode leases the checkout, starts the selected agent there, connects outbound to the untrusted relay, and prints the command to join and one complete invite token:

```text
npx @benitolinito/multicode join
Paste this when it asks (keep it private):
K7MNP-4XQ2R.<room-secret>
```

Type prompts into the host terminal at any time.

## Join a room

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

A program that starts `multicode join` for someone, as the VS Code extension and the terminal UI do, can leave the token out of the command line and set `MULTICODE_JOIN_INVITE` to it instead. Other users of the same computer can read a running process's command line, but not its environment.

## Room commands

Host-terminal controls include `/participants`, `/viewer-invite [patches|stop]`, `/grant <id> <viewer|prompter|reviewer>`, `/revoke ...`, `/allow-newcomers`, `/reviewer-invite [new]`, `/mode <mode>`, `/end`, `/interrupt` (or `/stop`), `/undo`, `/approve <request> accept|accept-session|decline|cancel`, `/approve <request> decline "what to change"` to send a plan back with changes, `/answer <request> <JSON answers|cancel>`, `/revoke-grants`, `/usage`, `/limit <count|off>`, `/spend <dollars|off>`, `/share [patches] [anonymous]`, and `/pr [--preview] [--no-credit] [title]`; the interactive terminal UI also has `/thinking` to print the agent's latest thought in full, and `/find <text>` to list the prompts, replies and commands that mention some text.

`/approve <request> accept` allows a request the terminal showed whole. When MultiCode says part of it can't be shown, or that it holds hidden characters, add `--partial` to allow it anyway. `multicode approve` takes `--partial` too.

Anyone with an invite can use any name. When two people in the room have names that look alike, MultiCode shows the start of each one's id after the name, everywhere but on the host's own, and says so when the second one arrives.

Names look alike when they differ only in:

- upper and lower case, spacing, or characters that draw as nothing
- compatibility forms of a character, such as full-width letters
- the common Cyrillic and Greek letters that look like Latin ones

Accents count as a difference, and so do other lookalikes, such as `I` and `l` or `O` and `0`: `/participants` lists every id. A name also gets its id when nobody has one like it, if it mixes Latin, Cyrillic or Greek letters within one word, is over 200 characters, or uses MultiCode's own words: "You" or "Host" alone, or, after a bracket of any kind, "edited by", "you", "host" or an id.

`/stop` between turns stops what Claude left running in the background, such as a subagent or a command, and a reply it starts about one by itself.

Because names prove nothing, you give a role by id: `/participants` (or `multicode participants`) lists them, and the first eight characters are enough. A name works only to take a role away, and only when one person uses it. The list also shows people who have left, marked `away`, with the roles they come back with; you can take their role, or give one, the same way.

After you take someone's prompter role away, people the room doesn't recognise start as viewers, since that person could rejoin as someone new. So does everyone who was away at that moment, unless you had set their roles yourself: the person may have joined under a second identity before. `/allow-newcomers` lets newcomers prompt again, and gives the prompter role to everyone here who had to start as a viewer because of this.

The terminal UI also has two commands for the host and reviewers, with a host on this version:

- `/rewind` lists the earlier turns that changed files, newest first, each with who prompted it, how the prompt began and how many files it changed. Pick one and confirm to restore the files to before that turn: it and every later turn are undone in one step, as that many `/undo`s would. Files someone edited since are left alone, and so is anything that can't be put back without losing something else, such as a file whose place is taken by a folder with newer files in it; the room is told which. When the host and its agent can (Claude and Codex rooms both can), every earlier turn is listed, and the confirmation offers **Rewind the conversation and files**: the agent also forgets that prompt and everything after it, for everyone in the room, and the prompt comes back to your message box to edit and send again (typed, `/rewind <turn-id> --conversation`). Otherwise only files go back, and the agent keeps its conversation. It is offered only while no turn is running, and lists only turns this terminal saw end (not ones from before you joined). The host keeps snapshots of its last 20 turns.
- `/discard [file]` discards one change (hunk) in a file instead of the whole file. It lists the files in the host's latest diff, then that file's changes, each with its first line number, how many lines it adds and removes, and its first changed line; the confirmation shows the change. The host refuses if the file changed since. After a discard, undo or rewind, that file's other changes can be discarded one at a time again once the agent's next turn ends, when the host sends a new diff. A renamed file's changes can only be discarded whole (`multicode revert <path>`).

Both ask for confirmation, starting on Cancel, since neither can be undone.

### Hand off the room

The host can hand a relay room to someone in it, who hosts it from their own machine and agent account from then on: `/handoff <id> full|summary` in the host terminal, or `multicode handoff <id> --conversation full|summary`. The room goes to someone by id, not by name, because anyone with an invite can join under any name. `/participants` lists the ids, and the first eight characters are enough; if you type a name instead, MultiCode shows who has it, since when they are here, and the command to use. There is no default for what goes along; choose every time what the new host's agent gets:

- `full`: the whole Claude conversation, which holds everything the agent read on your machine, file contents and command output included. If it can't be resumed on their machine, their agent gets the summary instead.
- `summary`: the prompts and the agent's answers, as text. Codex rooms always hand off a summary.

The person must be in the room with `multicode join` (or the terminal UI) on this version, from the top folder of a clean checkout of the same repository that has the room's base commit; in VS Code they pick such a checkout when they accept (see [Hand off a room](vscode.md#hand-off-a-room)). The base commit must be in one of that checkout's own branches or in the default branch of the remote it follows (or `origin`); if it is only in another remote branch that changes agent, hook or CI settings, they check it out themselves first. They see who is offering, what it costs them, the agent's mode, sandbox and limits, and what moves, then type `/accept-handoff` or `/decline-handoff`. What they read is what they get: a room whose agent arrives with another mode or sandbox is refused, and the limits are the ones they read. While the handoff runs, prompts wait in the queue (they travel with the room) and nobody can change the files or settings. Once the room's state starts going to the new host, the queue and the roles stay as they are too: a change made here would not reach them. `/handoff cancel` (or `multicode handoff --cancel`) stops it until the room's state starts going to them; after that it can't be cancelled.

On the new host's machine the room's changes arrive uncommitted on a new branch, `multicode/handoff-<room>`, at the room's base commit. Agent and editor settings, agent instructions such as `CLAUDE.md` and `AGENTS.md`, hooks and CI files the room changed are kept as they were there, as are files that npm or their own git config would run and folders git would take for a repository of its own, and sensitive files the room didn't share stay on your machine. You agreed to share tracked files such as `.env` for your machine, not for theirs, so what they write to one stays on theirs until they resume the room with `--include-sensitive`. Nothing they had is overwritten or deleted: if a file git ignores is where one of the room's files goes, the room isn't taken and MultiCode names it (the same for a submodule with files in it that the room replaced), and if anything fails the checkout goes back to how it was. Files kept in Git LFS that have to change arrive as their pointers; `git lfs pull` fetches what is committed, but a new version from the room is only on your machine until you push it. Their terminal then hosts the room with the same invite, so everyone stays in it, with the queue. Nobody else keeps the reviewer role, and reviewer invites from before stop giving it: the new host chooses who may approve what the agent does on their machine, and gives the role again with `/grant <id> reviewer` or a new reviewer invite. Your checkout keeps its changes, and your host stops. If the handoff fails, times out or is stopped once the room's state started going to them, your host pauses the room rather than carry it on, because they may already hold it: if they didn't take it over, run `multicode host --resume` to take it back. Whichever of you takes the room gets new access to it on the relay, and the other's copy stops working, so a former host can't take it back later either. This needs a relay updated since 0.7.12. An older relay can't cancel a copy: there, either of you can take the room from the other for as long as it is open, and MultiCode says so in the room; start a new room if that matters. Before that point a failed handoff leaves the room carrying on with you.

When a room comes back to a machine that hosted it before, with the full conversation, that machine's copy of the conversation is brought up to date if what arrived continues it; otherwise its earlier copy is kept and the agent also gets a summary. The room is told which happened.

In the interactive terminal UI, MultiCode rings the terminal bell when something needs you (an approval you can give, your prompt starting or finishing after a wait, or an `@name` mention); iTerm2, WezTerm, and Ghostty show it as a desktop notification. Set `MULTICODE_NOTIFY=off` to silence it.

## Save a read-only transcript

`multicode share` (or `/share`) saves the room's conversation as one HTML file that opens in any browser, for a code review or to show the session to someone. It holds the prompts and replies, with who wrote each and when, the commands the agent ran and whether they succeeded, the tools it used (by name, never their arguments), its plans, approvals and who decided them, and the changed files with their line counts. The page has no scripts and loads nothing, so it works offline and can be sent like any file.

It leaves out the agent's reasoning, command and tool output, tool arguments, approval details, working directories and images. Text that looks like a secret is replaced with `[REDACTED]`: API keys and tokens by their usual shapes, private keys, `Authorization` and `Cookie` headers, passwords in URLs, signed links and webhook addresses, `curl -u` and `mysql -p` passwords, `--password` and `--token` flags, `name=value` and `name: value` pairs whose name says it holds a secret, and the values of your environment variables named like secrets. Your home directory is shown as `~` and the checkout as `.`. Redaction is best effort, since a prompt or reply can still quote something private, so read the file before you share it. Anyone with the file can read it, and it can't be revoked.

```bash
multicode share --session <room-id>                       # a new file under ~/.multicode/shares/
multicode share --output ~/Desktop/review.html --session <room-id>  # an absolute path ending in .html
multicode share --output review.html --session <room-id>  # a bare name goes in ~/.multicode/shares/
multicode share --patches --session <room-id>             # also the latest diff, which may contain private code
multicode share --anonymize --session <room-id>           # Host, Participant 1, Participant 2… in place of names, in the text too
```

In the host terminal, `/share`, `/share patches` and `/share anonymous` write a new file under `~/.multicode/shares/`. In VS Code, type `/` in the chat and choose **Save transcript**, or run **MultiCode: Save Read-Only Transcript**. The file is written with mode 0600, readable by you only (Windows ignores this mode: there, the file has its folder's permissions). MultiCode never writes through a symlink or replaces a file that belongs to someone else.

Save it before the room ends: the host deletes the conversation when the room ends. The host keeps about the last 1.5 MB of conversation, so the file of a long room says that earlier activity is not included.

Use `multicode pr --preview` or `/pr --preview` to inspect the draft locally. The normal `multicode pr` and `/pr` commands push immediately. The description ends with "Created with MultiCode" and a link to multicode.party. To leave that line out, add `--no-credit-multicode` (or `/pr --no-credit`) to both the preview and the publish command. (MultiCode 0.5.5 to 0.5.9 leave it out unless you add `--credit-multicode`.)

The same controls are available as authenticated thin-client commands. `<room-id>` is the room code from the invite, such as `K7MNP-4XQ2R`, with or without the dash. In the room's folder you can leave `--session` out:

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
multicode grant <participant-id> reviewer --session <room-id>
multicode allow-newcomers --session <room-id>  # let newcomers prompt again after you took someone's prompter role away
multicode approve <request> accept-session --session <room-id>   # allow this exact command for the session
multicode revoke-grants --session <room-id>    # drop every session grant (multicode status lists them)
multicode usage --session <room-id>            # prompts, tokens, and cost per person
multicode limit 10 --session <room-id>         # prompts per participant; "off" removes it
multicode spend 5 --session <room-id>          # pause the queue once the room's cost estimate reaches $5; "off" removes it
multicode pr --preview --session <room-id>   # preview the text locally without pushing
multicode pr --title "Fix the parser" --session <room-id>   # draft pull request; --ready for a normal one
multicode handoff <id> --conversation full|summary --session <room-id>   # hand the room to someone
multicode share --session <room-id>           # save the conversation as a read-only HTML file
multicode end --session <room-id>             # end the room, running or paused
multicode export <room-id> --format patch|branch|commit
multicode leave <room-id>
```

`multicode --help` lists the commands, and `multicode <command> --help` lists a command's options.
