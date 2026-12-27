# The VS Code extension

MultiCode for VS Code, Cursor, Windsurf and other VS Code-based editors. Hosting and joining work the same from the [terminal](cli.md). Who pays for prompts, the approval modes and what the agent may do without asking are in [Agents and approvals](agents-and-approvals.md).

## Install

[Install MultiCode from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode), or install it from VS Code with:

```text
ext install benitolinito.multicode
```

In **Cursor, Windsurf, and other editors that use Open VSX**, open **Extensions**, search for `benitolinito.multicode` and install [MultiCode from Open VSX](https://open-vsx.org/extension/benitolinito/multicode).

If the extension doesn't appear, download `multicode-<version>.vsix` from the latest [GitHub release](https://github.com/benitolinito/MultiCode/releases/latest). Run **Extensions: Install from VSIX...** in the Command Palette and select the file.

### Moving from the old extension

MultiCode used to be `benitolinito1.multicode-vscode`. That listing has been removed from the Marketplace, and VS Code won't switch you over by itself. Install `benitolinito.multicode`; while the old one is still installed, the new one stays inactive and offers **Uninstall Old Version**. Your `multicode.*` settings carry over. A Claude API key stored in MultiCode does not, so enter it again with **MultiCode: Configure Claude API Key**.

### Build from this checkout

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

## Commands

Reload VS Code after installation. Open the Command Palette with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> or <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>, then use:

- **MultiCode: Host Room** — choose Codex or Claude and share its session from the current checkout. If this workspace hosted that agent before, pick one of its last 20 conversations to continue (each named by its first prompt, newest first) or start a new one.
- **MultiCode: Join Room** — paste the complete room token the host shares (`XXXXX-XXXXX.<room-secret>`).
- **MultiCode: Open Chat** — open the shared agent conversation sidebar.
- **MultiCode: Send Prompt** — add a prompt to the room's shared FIFO queue.
- **MultiCode: Check Setup** — check Node.js, Git, the configured agent, authentication, and the current repository.
- **MultiCode: Select Claude Authentication** — detect how the Claude CLI is signed in (the default), or always use an API key or your Claude.ai plan.
- **MultiCode: Select Agent Approval Mode** — choose the approval mode: Ask before changes, Auto-edit, or Plan only, and for Codex also Sandboxed (its default). Outside a room it sets `multicode.codexMode` or `multicode.claudeMode` for new rooms of your default agent; during a room it changes the room's mode, which the host can also do from the chat composer. A room that resumes, after a window reload for example, keeps the mode it was in, whatever the settings say. The older **Select Claude Approval Mode** command id still works.
- **MultiCode: Configure Claude API Key** — store a BYOK Anthropic key in VS Code SecretStorage.
- **MultiCode: Forget Claude API Key** — remove the BYOK key from VS Code SecretStorage.
- **MultiCode: Add File to Prompt** and **MultiCode: Add Selection to Prompt** — mention a file or the selected lines in the chat composer (also in the Explorer and editor context menus).
- **MultiCode: Open Agent Preview (Not Merged)** — open the encrypted read-only preview of the host's workspace.
- **MultiCode: Invite or Manage Browser Guests** — create or revoke a one-hour read-only link (host only).
- **MultiCode: Copy Reviewer Invite** — copy an invite whose holder can also approve commands and undo turns (host only; see **Reviewer invites** under [How it works](how-it-works.md)).
- **MultiCode: Open Pull Request** — open a draft pull request with the room's changes (host only; see below).
- **MultiCode: Let Newcomers Prompt** — let people the room doesn't recognise prompt again after you took someone's prompter role away (host only; see **Taking prompting away** under [How it works](how-it-works.md)).
- **MultiCode: Limit Prompts per Participant** (host only) and **MultiCode: Show Room Usage** — cap and review what each person's prompts use.
- **MultiCode: Hand Off Room…** and **MultiCode: Cancel Handoff** — hand a room you host to someone in it (host only; see [Hand off a room](#hand-off-a-room)).
- **MultiCode: Accept Room Handoff…** and **MultiCode: Decline Room Handoff** — answer when the host offers you the room.
- **MultiCode: Stop or Leave Room** — end the current host or participant session.

## The chat sidebar

Room activity appears in the MultiCode sidebar as a shared conversation with participants, queue state, synchronized model and reasoning-level controls, streaming reasoning and responses, commands, generic tools, structured questions, and workspace diffs. A change to either agent setting is reflected for the host and every connected participant, including users who join later. The **MultiCode** output channel keeps the raw process logs, and the status bar shows the current connection. The packaged VSIX includes the MultiCode CLI and runs it with the `node` on your `PATH` (Node.js 22.5 or newer). Hosts still need Git and the selected agent CLI installed locally.

The VS Code **MultiCode** output channel records client connection, queue-action, settings, and workspace synchronization metadata. Diagnostic logs intentionally omit prompt contents, invite secrets, credentials, and encrypted payloads.

From the sidebar you can also:

- **Mention files with @** — the host attaches each mentioned file's current contents to the prompt. Sensitive files such as `.env` are never attached.
- **Mention selected lines** — select code and run **MultiCode: Add Selection to Prompt** (<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd>, <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> on Windows and Linux, or the editor's context menu). It inserts `@path#L10-20`, and the host attaches only those lines. You can also type the `#L10-20` form yourself.
- **Follow the agent's task list** — when Claude keeps a todo list or Codex makes a plan, a **Tasks** tray above the message box checks steps off as the agent works. Click it to fold it to the current step.
- **Run the project's commands** — in a Claude room, the **/** menu lists the project commands and skills the host allows (`multicode.claudeCommands`). Choose one, or type `/name`, then its arguments, and send it. Everyone sees the allowed names in the People panel. See [Project commands and skills](agents-and-approvals.md) for what MultiCode does with them.
- **Watch the context** — once the agent's context is half full, a ring by the message box shows how much is left. In Claude rooms, **/compact** in the **/** menu summarizes the conversation to free space. The **Usage** panel always shows the exact count.
- **Choose who can prompt and review** — click the people in the header (or **People and roles** in the **/** menu). Everyone sees what each person can do; the host can tick **Can prompt** and **Can review** for each person. Two people whose names [look alike](cli.md#room-commands) show the start of their ids, there and after their names in the chat. After the host stops someone from prompting, people the room doesn't recognise start as viewers, and so does whoever was away then; the panel says so, and **Let newcomers prompt** ends it. The panel lists who is in the room; to change the role of someone who has left, use [`multicode participants` and `multicode revoke`](cli.md#room-commands).
- **Undo turns** — puts back the files the agent changed in its latest turn, leaving any file someone edited since then untouched. It also leaves alone what it can't put back without losing something else, such as a file whose place is taken by a folder with newer files in it, and submodules and repositories inside this one; the room is told which. Files that can hold secrets, such as `.env`, are left as they are, and the room is told how many but not their names. Undo again to go further back, one turn at a time; turns that changed nothing are skipped, and the confirmation says whose prompt you're undoing. To go back several turns at once, choose **Rewind** on an older changes card: its turn and every later one are undone together. These undo only files: the agent keeps its conversation, and is told with the next prompt which files room members changed. Host and reviewers only.
- **Rewind to a prompt** — hover a prompt whose turn is over and choose its rewind button. The agent forgets that prompt and everything after it (for everyone in the room), the files go back to before it as a **Rewind** would, and the prompt returns to your message box to edit and send again. The rewound turns stay in the chat, dimmed and marked **Forgotten**. Claude rooms restart Claude Code on the shortened conversation; Codex rooms ask Codex to drop the turns. If the agent can't take its conversation back (Claude Code finds something in it the room hasn't seen, or Codex refuses), the files still go back and the room is told the conversation was kept. Host and reviewers only.
- **Accept or discard one file, or one change** — hover a file in the changes list to stage it or discard its uncommitted changes. Open the file's diff and hover a hunk's header to discard only that change. Host and reviewers only. A file can't be staged while a turn is running, or once it has changed since the diff you were shown, whoever changed it; MultiCode then shows the changes as they are now, so you can look again and accept. After the host restarted, that waits for the agent's next turn. If the host runs a version before 0.8.3, only a later turn counts as such a change.
- **Ask for changes to a plan** — when the agent presents a plan, choose **Request changes…** on it, write what to change and press **Send** (or Enter; Shift+Enter starts a new line, Esc goes back to the choices). The agent keeps planning and presents the revised plan, and the chat shows who asked for which changes. Host and reviewers only; it needs a host CLI with this feature. See [Asking for changes to a plan](agents-and-approvals.md#approval-modes).
- **Stop a turn** — anyone with the prompter role can stop the current turn; the room sees who did.
- **See who used what** — the People panel and the **Usage** panel show each person's prompts, tokens, and estimated cost, and the room's total.
- **Open a pull request** — the host’s **Pull request** button previews the draft and commit message. After confirmation, MultiCode commits the room's changes to a new `multicode/…` branch, pushes it, and opens a draft pull request with the GitHub CLI. The description includes excerpts of the last 50 prompts and their authors. Mentions and issue numbers in other people's prompts, and in a title taken from one, are kept from notifying anyone or closing issues in your name; what you wrote yourself is used as it is. Contributors who share their Git identity can receive a `Co-authored-by` trailer. The description ends with "Created with MultiCode" and a link to multicode.party; turn off `multicode.mentionMultiCodeInPullRequests` to leave it out. Changes to files that can hold secrets, such as `.env`, private keys and `.npmrc`, are left out, and the preview names them. Check the preview for private details before publishing. Invisible or direction-changing characters in the title, description or commit message show there as `<U+202E>` and the like, under a warning, but are published as written. The commit is built off to the side, so the host's working tree, index, and current branch are not touched, and sensitive files such as `.env` are left out. Commits on the host's branch that aren't on the remote branch yet, such as ones the agent made, go along as they are and are listed in the preview; if one of them contains a sensitive file, they are combined into one commit without it. Without the GitHub CLI the branch is still pushed and MultiCode links to GitHub's compare page.
- **Get notified** — when VS Code or the sidebar is out of view, MultiCode notifies you if an approval or question is waiting for you, your queued prompt starts or a long one finishes, or someone mentions you with `@name` in a prompt. Turn this off with `multicode.notifications`.

## Hand off a room

The host can hand a relay room to someone in it, who hosts it from their own machine and agent account from then on, with the same invite and queue. Nobody else keeps the reviewer role: the new host chooses who may approve what runs on their machine. It works as `/handoff` does in the terminal; see [Hand off the room](cli.md#hand-off-the-room) for what moves and what stays.

**Handing it off.** Run **MultiCode: Hand Off Room…**, choose **Hand off room** in the **/** menu, or open the People panel and choose **Hand off…** by someone's name. Pick the person (everyone else in the room is listed, but only someone in it as a participant, not a viewer, on a MultiCode that can take a room over can accept; the host says if theirs can't). Anyone with an invite can use any name, so the list also shows since when each is here and the start of their id. Then pick what their agent gets: the **Full conversation** (everything the agent read on your machine) or a **Summary** (the prompts and the agent's answers). Codex rooms always hand off a summary, and MultiCode says so instead of asking. A confirmation says what happens before anything is sent. While the offer is open, **Cancel handoff** in the **/** menu or **MultiCode: Cancel Handoff** withdraws it; once the room's state starts going to them it can't be cancelled. The chat and a notification say how it ended: they host the room and your host stops (your checkout keeps its changes), they declined, or it failed. If it fails once the room's state started going to them, or you stop the room while they take it over, your host pauses the room, because they may already hold it; choose **Resume Room** to take it back if they don't. A room whose host runs a MultiCode CLI from before 0.7.0 can't be handed off; MultiCode says to update the CLI that `multicode.executable` names. With a `multicode.executable` from before this extension version, the handoff works but only the room's own messages in the chat say how it ended.

**Taking it over.** When the host offers you the room, a notification and the chat say who is offering, the agent with its mode, sandbox and limits, whether its full conversation or a summary comes with it, and that it needs a clean checkout of the same repository. Choose **Accept…** (or **Accept handoff** in the **/** menu, or **MultiCode: Accept Room Handoff…**), then the checkout to move the room into: a folder open in this window, or **Choose a folder…**. MultiCode's own copy of the room, which a joined window shows, can't take it. Checking the folder runs git there, so a folder of this window has to be [trusted](https://code.visualstudio.com/docs/editor/workspace-trust) first; choose one from elsewhere only if you trust what is in it. If the folder can't take the room (uncommitted changes, another repository, the room's base commit missing from its branches, an ignored file where one of the room's goes), MultiCode says why and the offer stands, so you can pick another folder or decline. Once the room arrives, its changes are uncommitted on a new branch, `multicode/handoff-<room>`, and this window hosts it, without the usual question about a paused room: right away if the checkout is the folder this window has open, otherwise after the window opens that folder. If the handoff fails after the room's state started arriving, or the window closes then, the room may be saved in the checkout, paused, while the old host may still have it: MultiCode says so, and the window that opens the checkout asks before resuming it. Resume it only if the old host doesn't have it. After 10 minutes the relay has most likely closed the room, and MultiCode says that instead. The room keeps the host's relay, and the agent mode and sandbox it had. Your agent, and its bill, run the room from then on.

Only rooms on a relay can be handed off. The host needs MultiCode 0.7.0 or newer. The person taking it over needs `multicode join` 0.7.0 or newer in the terminal, or this extension on the version that brought these commands (see the changelog); an older extension isn't offered the room. A room whose invite names its host's key ([Host identity](design/HOST-IDENTITY.md)) can only go to someone whose MultiCode can sign for it too; the host says so if theirs can't.

## Usage and credit

**Usage and limits.** Every room tracks each person's prompts and the tokens their turns used, plus the cost when the agent reports it (Claude does; on a Claude.ai plan it is the API-equivalent price). The host can cap how many prompts each participant may run with `multicode.promptLimit`, `--prompt-limit`, `/limit <count|off>`, or **MultiCode: Limit Prompts per Participant**; the host and reviewers are exempt, and participants see how many they have left. The limit goes by person, so changing or sharing a name makes no difference. Someone who joins again as a new person, even while still in the room, starts a new count; the host is told when a newcomer may be someone who used theirs up. The spending cap is the limit nobody gets around.

**Spending cap.** The host can also cap what the whole room costs, by the agent's own estimate: `multicode.spendLimitUsd`, `--spend-limit <dollars>`, `/spend <dollars|off>`, `multicode spend <dollars|off>`, or **MultiCode: Set Spending Cap** (also in the Usage panel and the `/` menu). Once the room's cost reaches the cap, the turn that is running finishes and the queue pauses; everyone sees why. What Claude left running in the background (a subagent, a command) is stopped then, and so is a reply it starts by itself. Prompts still queue up, but nobody can steer the running turn or send a plan back with changes. **Resume queue** won't start it again: the host raises or removes the cap, and the queue runs as soon as the room is under it. The cap counts only what the agent reports, so it is meant for Claude rooms billed per token; on a Claude.ai plan the estimate is the API-equivalent price, and Codex reports no cost, so a cap there never pauses the queue. A paused room you resume keeps its cap.

**Who pays.** While you host, a chip by the message box says how the agent is billed: your plan (such as **Enterprise plan**), or **API key** in orange when every prompt is billed per token. Hover it for the details; the status bar tooltip says the same. When MultiCode finds an API key (an `ANTHROPIC_API_KEY` in the environment, say) and you haven't chosen one in **MultiCode: Select Claude Authentication**, it says so as the room starts and offers **Use My Claude Plan** for your next room. In the terminal UI, per-token billing shows in yellow on the status line, and `multicode host` warns about it as it starts.

**Co-author credit.** When you join, your git name and email are sent to the host (and only the host, inside the encrypted session) so pull requests can credit you. Turn this off with `multicode.creditInPullRequests` or `multicode join --no-credit`. A shared folder's settings can't turn it back on.

## Workspace Trust

**Workspace Trust.** MultiCode supports VS Code's Restricted Mode in a limited way:

- **Joining and viewing work in Restricted Mode.** The shared workspace a participant receives is code someone else wrote, and you don't need to trust it. When VS Code asks whether you trust the authors of the mirror folder, you can say no: prompts, approvals, previews and diffs still work. A folder's settings can't loosen yours, trusted or not (see [Settings](#settings)); in Restricted Mode MultiCode ignores all of them except those that turn pull-request credit off.
- **Hosting needs a trusted folder**, because the agent runs with that folder's code. In an untrusted folder, **MultiCode: Host Room** stops and offers **Manage Workspace Trust**. If you used to host from untrusted folders, trust them first.
- **MultiCode: Check Setup in an untrusted folder** runs `multicode doctor --no-repository` from your home directory, so neither Git nor the agent runs in the folder (a folder's own `.git` config can make `git status` run its programs). The repository and Codex sandbox checks show as skipped until you trust the folder.
- **Warnings for a trusted mirror.** If you chose to trust the mirror, MultiCode warns you whenever a checkpoint changes files that can run code or change your tools there: `.vscode/`, `.idea/`, `.cursor/`, `.windsurf/`, `.devcontainer/`, `.envrc`, `.husky/`, `.mcp.json`, `.gitattributes`, `.lfsconfig`, `.claude/`, `.codex/`, `.agents/`, `*.code-workspace`, Yarn's settings, or files that define git hooks or CI, such as `.pre-commit-config.yaml`, `.github/workflows/` and `.gitlab-ci.yml`. So do the files a link at one of these names leads to, and those in a folder that git takes for a repository of its own. The warning names one file of each kind first, the ones that can start something by themselves ahead of the rest, and says how many it leaves out; **Review Changes** opens them as a diff between the version you last had and the new one. When you join from another window, the warning waits for the window that opens the mirror. A change is reported even when a later checkpoint put it back, or when git could write only part of a checkpoint. If MultiCode can't work out what changed, it warns you too. While the mirror is open in Restricted Mode, VS Code doesn't run these files, so a change is only noted in the status bar tooltip.
- **Programs on Windows come from your `PATH`.** Windows looks in the current folder for a program before it looks on `PATH`, so a `git.exe` or `node.exe` committed to a repository, or written into a mirror, could run in place of yours. The extension and the CLI run Git, the GitHub CLI and Node.js from `PATH` only. The CLI, which runs the agent, also tells Windows not to look in the current folder for anything else it runs by name. The extension sets this only for the CLI, so other extensions in the same VS Code window are not affected.
- Virtual workspaces aren't supported, because hosting and the mirror need a real folder on disk.

## Settings

Settings cover the default agent and approval modes, Claude authentication and sandbox, agent executable paths, participant display name, relay URL, prompt limit, notifications, pull-request credit, and an optional custom MultiCode executable. A shared folder's `.vscode/settings.json` is written by whoever writes the repository, so it can't decide these for you:

- **Read from your User settings only:** the executable paths (`multicode.executable`, `multicode.codexExecutable`, `multicode.claudeExecutable`), the Claude sandbox settings, `multicode.claudeMcpServers`, `multicode.codexMcpServers`, `multicode.claudeCommands`, `multicode.claudeAuthentication`, `multicode.relayUrl`, `multicode.displayName` and `multicode.notifications`. In a remote window (SSH, WSL, a container) the remote machine's settings count as yours too.
- **A folder can only be stricter:** `multicode.claudeMode` and `multicode.codexMode` (a folder can choose Plan only, or Ask before changes in place of Auto-edit), `multicode.promptLimit` and `multicode.spendLimitUsd` (the lower value counts), and `multicode.creditInPullRequests` and `multicode.mentionMultiCodeInPullRequests` (a folder can turn them off).
- **A folder can ask:** when its settings turn on `multicode.claudeProjectSettings`, MultiCode asks you once, for that folder, before a room loads the repository's Claude settings.
- **A trusted folder can choose** `multicode.defaultAgent`, which only decides the agent the Host picker lists first.

MultiCode tells you once when a folder's settings hold a value it ignores.
See [Run it from source](../CONTRIBUTING.md#run-it-from-source) for working on the extension.
