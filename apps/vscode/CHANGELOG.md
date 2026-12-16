# Changelog

All notable changes to the MultiCode VS Code extension are documented here.

## Unreleased

- The tools that upload MultiCode to the Visual Studio Marketplace and Open VSX now install from a list of exact versions kept in the repository, for every package they use. Before, each release fetched the newest versions of the packages those tools depend on, so a bad version published to npm that day could have run during a release and published a tampered extension. New versions of these tools now normally arrive through an update that waits a week after they come out and passes the same checks as any other change.
- **On Windows, MultiCode no longer runs a `git.exe`, `gh.exe` or `node.exe` it finds in the folder it works in.** Windows looks in the current folder for a program before it looks on your `PATH`, so one committed to a repository you opened in Restricted Mode, or written into a room's mirror by its host, could run when you joined a room, when a checkpoint arrived, or when the host opened a pull request. MultiCode now runs Git, the GitHub CLI and Node.js from your `PATH` only, and tells Windows not to look in the current folder for any other program it runs by name. If Codex or another program MultiCode needs isn't on your `PATH`, MultiCode now says it can't find it instead of looking in the workspace.
- **On Windows, another user on the same computer can no longer stand in for your room's host.** VS Code and the `multicode` commands control a running room through a named pipe, which was named after the room code alone. Another signed-in user who learned the code could claim that name while the room was paused, for example during a window reload, so the room couldn't resume, and could read the prompts and commands you sent it and answer them, so that `multicode end` said the room had ended when it hadn't. Each host now names its pipe from a secret only your user account can read, and VS Code and the CLI check that what answers is the room's host before they send it anything.
- After updating, a room on Windows whose host was started by an earlier version can't be controlled from the new one. VS Code and the CLI say so instead of sending it anything: reload the VS Code window, or stop the host with <kbd>Ctrl</kbd>+<kbd>C</kbd> and host again, with the new version. If you set `multicode.executable` to your own CLI, update that too. On macOS and Linux a running room from the earlier version keeps working.
- `multicode end` now says a room ended only when its host answers that it is ending the room. Any other answer, or none, ends the paused room on the relay as when no host is running, or says why it can't.
- **The shared workspace you join can no longer be swapped for another room's files.** VS Code used to file the mirror under the room ID the host sent, so a host who knew another room's code (anyone ever invited to it) could fill that room's mirror with their own files, and keep them there, before you next joined the real room. VS Code would then open those files as the real room's workspace. Each mirror's folder is now named after the room code and key in your invite and the address you connect to (the relay, or the host's address for a direct room). A room run anywhere else with the same code gets a mirror of its own and can't touch yours, even when its host has the room's key from an old invite. Only someone with the key who can also be reached at the room's own address, such as one who takes over a direct room's address on your network, still could. VS Code also no longer tells the host it is in sync when the mirror kept a later version than the one the host sent. The first time you rejoin a room after updating, VS Code downloads its workspace once more into a new folder and opens that; the old copy stays in MultiCode's storage untouched. The same happens when you rejoin a room through another address, such as after changing `multicode.relayUrl` or when a direct room's host moves to a new address.
- **Joining a room no longer puts the room token on a command line or in the MultiCode output.** VS Code and the terminal UI used to start `multicode join` with the full token, including any reviewer secret, in its command line, where other users of the same computer can read it while you are in the room, and VS Code also wrote that command line to the MultiCode output, which ends up in log files. They now pass the token in an environment variable, and the output shows the command without it. The invite a host prints in the terminal or terminal UI, and `multicode reviewer-invite`, also showed the token inside the join command, so guests who ran it put the token on their command line and npm wrote it to its log file. They now show `npx @benitolinito/multicode join` on its own and the token on the next line, to paste when it asks, as the invite VS Code copies already did. `multicode join <token>` typed in a terminal works as before. If `multicode.executable` names an older MultiCode CLI, joining from VS Code fails and the output says to update it.

- Hosts on a supported relay can open **Room actions → Browser guests** to share a one-hour read-only link. Guests can follow the conversation in a browser. Sharing code changes is optional.
- Follow a shared conversation with named speakers, visible queue controls and a record of who steered the running turn.
- Copy an invitation directly from the header. Open **Room actions** (…) to manage browser guests, view logs, leave or stop a room.
- Expand a single command to see its output. Open its approval separately to check exactly what was allowed.
- Paste the whole invite message, a join command, a link or just the token into the sidebar or **MultiCode: Join Room**. The field masks what you paste. The invite you send now says what MultiCode is and how to join.
- Keep drafting through a temporary disconnect. Failed local sends and queue edits keep their text for manual retry. Leaving the room clears the draft.
- Open a changed file to bring the patch into view. Code colors adapt to light, dark and high contrast themes.

## 0.5.7

- **Codex rooms no longer use your own MCP servers, ChatGPT apps and Codex plugins.** Before, Codex in a room could use the ones you set up for yourself, and read-only MCP tools ran without asking, with their output shown to everyone in the room. Now MultiCode turns them all off for the room's conversation, including MCP servers that come with a plugin, and doesn't open the room if Codex won't say which MCP servers it has.
- Commands Codex runs in a room no longer see your shell's environment variables, such as `GITHUB_TOKEN` or `DATABASE_URL`. They get only basic ones such as `PATH`, `HOME` and `USER`, plus your locale, terminal type, SSH agent and CA-certificate settings, where your toolchains keep their files (such as `JAVA_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `GOMODCACHE`, `VIRTUAL_ENV`, `NVM_DIR` and the `XDG_*` folders), and on Windows the system variables programs need. Proxy settings are left out, because a proxy URL can hold a password. To give room commands another variable, such as `HTTPS_PROXY` or `MAVEN_OPTS`, add it to `set` under `[shell_environment_policy]` in `~/.codex/config.toml`.
- Sandboxed commands can no longer read the credentials of npm (`~/.npmrc`), Docker, Kubernetes, Google Cloud, Azure, PyPI, Cargo and Terraform, as they already couldn't for SSH, AWS, GnuPG and GitHub. npm still works in the sandbox; an install from a private registry that needs the token in `~/.npmrc` asks the room to run outside it. The README lists every protected file.
- Codex room conversations neither use your Codex memories nor add to them, including conversations you resume from before this change.
- **Every shell command Claude runs in a room now asks the room first.** Before, Claude Code ran commands it counts as read-only, such as `git remote -v` or `grep -r TOKEN .`, without asking, and their output could show a secret to everyone in the room. This includes commands Claude runs through its Monitor tool and, on Windows, PowerShell. **Allow for this session** saves asking again for the same Bash command.
- Claude Code no longer acts on `@` file names or slash commands in a room prompt. Before, a prompt such as `Summarise @~/.ssh/config` had Claude Code read any file you can read into the conversation, and `/model` or `/effort` changed the session without the room seeing it. MultiCode still attaches `@path` mentions from the workspace, under the room's file policy, and `/compact` still compacts. Custom slash commands and skills typed as `/name` don't run from a room prompt either; ask Claude to use the skill instead. This needs Claude Code 2.1.248 or newer: with an older one, MultiCode refuses room prompts that start with `/` or contain an `@` mention, and says so when the room starts.
- Claude room conversations no longer see your Claude Code auto-memory for the project (`MEMORY.md`), and don't add to it.
- **Agents now ask before changing `.gitattributes` or `.lfsconfig`, in any folder.** These files choose the programs git runs on your files, such as Git LFS downloading from a server named in `.lfsconfig`, and that included MultiCode undoing a turn on your machine. Claude and Codex now ask the room first, as they do for `.git` and `.vscode`, and a trusted mirror warns when a checkpoint changes them. MultiCode's own undo, revert, checkpoints and accepting (staging) a file also take these settings from your last commit rather than the working tree, with Git 2.43 or newer, so a change to them you haven't committed yet, such as a new `git lfs track`, doesn't apply there; `multicode doctor` warns about older Git.
- Codex's sandbox now keeps commands from creating `.git`, `.gitattributes`, `.envrc`, `.vscode`, `.claude`, `.codex` or `.agents` directly in any subfolder during a room. Before, only the ones that already existed when the room started were protected. A sandboxed command that writes one of these, such as an offline install or unpacking an archive that contains one, now has to ask the room to run outside the sandbox. If a subfolder already has one, such as a nested repository's `.git`, new copies of that name aren't blocked and the room shows a warning saying so. Codex's sandbox can't stop a command from building a folder that holds one of these in its temp folder and moving it into the workspace, so after each command and when each turn ends MultiCode looks for new ones and warns the room and you, naming each path; check it before you open that folder or run git there. It looks once more when the room stops. A folder moved in later, such as by a command left running in the background, is reported only at the next check, or not at all if the room has stopped. If MultiCode can't finish looking through the workspace (too many files, too slow, or an error), at the start or later, the room and you are told once that it isn't checking.
- Sandboxed commands can no longer read credential stores you moved out of your home folder with an environment variable, such as `$CARGO_HOME/credentials.toml`, GitHub CLI's login under `$XDG_CONFIG_HOME/gh` or `$GH_CONFIG_DIR`, git's stored passwords in `$XDG_CONFIG_HOME/git/credentials`, or `$DOCKER_CONFIG/config.json`. Before, only their default places in your home folder were protected. Git's `~/.config/git/credentials` is now protected too, as `~/.git-credentials` already was.
- **Taking the reviewer role from someone now tells you when it won't stick.** If they joined with the reviewer invite, they become a reviewer again by rejoining with it. MultiCode now warns you when you revoke their role, in VS Code, in the host's terminal and from `multicode revoke`. To take the role away for good, replace the invite with `/reviewer-invite new` or `multicode reviewer-invite --new`.
- The prompt queue now has limits. Each participant can have up to 10 prompts waiting, and the room up to 50 (1 MiB of text in all). Past that, a new prompt is refused with a message saying why, until one runs or is removed. Prompts you send from the MultiCode chat count like anyone else's, even when you host, except while the chat is reconnecting, when they go through the host directly; prompts typed in the host's terminal or sent with `multicode prompt` are never refused. Reconnecting no longer resets how fast someone may send prompts, and a resumed room drops saved prompts over these limits.
- The relay now turns away connections from web browsers, so a web page can no longer use up your network's five open rooms. MultiCode's own clients never connect from a browser, so this changes nothing for them.
- A room now counts toward the open-room limit of the network its host last connected from, not the one it was created on. A host that moves a room to another network frees a slot on the first. The room can't be moved to a network that already has five open rooms; the host is told why and keeps trying to resume it in case a slot frees up, also after a restart. Ending a paused room needs no slot, so `multicode end` works from a full network, also while a restarted host is still trying to resume the room. If the relay still can't end it (it can't be reached, say), MultiCode now says so and keeps the paused room so you can try again with `multicode end`; before, `multicode end` said the room had ended.
- A host resuming a room just as it ended is now told the room has closed. Before, the relay left that connection waiting with no answer.
- **Approvals show what a tool call would actually do.** For tools without a view of their own, such as MCP tools, Web Fetch and skills, an approval now shows the tool's full input in VS Code, the terminal UI and `multicode join`. Before, it showed only a one-line summary. An input too large to send whole is marked as cut, and allowing it takes a second click or press.
- **In a room with the shell sandbox on, a Claude command that asks to run outside it now carries a warning saying so**, right under the command. The approval also says when a command would run in the background, and any timeout Claude sets for it: a command still running at its timeout may be moved to the background, where it keeps running. Before, leaving the sandbox showed only as the request's reason, and not at all when the room's file policy also flagged the command; whether it ran in the background or with a timeout wasn't shown.
- Approvals spell out invisible and direction-changing characters, as `<U+202E>` and the like, in commands, working directories, file paths and the rest of the request, so a command can't look different from what runs. A file's content or a plan that holds such characters is shown as written, with a warning. Allowing a request that has them takes a second click or press, and it can't be allowed for the session.
- In VS Code, commands, working directories and file paths in approvals are drawn in the order they are read, so right-to-left text can't swap their words around. Hebrew, Arabic or Persian words in them now draw letter-reversed.
- **Allow for this session** now always takes a second click or press. It is offered only for commands made of programs that files in the workspace can't change, such as `ls`, `cat`, `grep` and `echo`, and no longer for git, which runs programs that a repository's config names.
- In the terminal UI, a key only answers an approval or question once it has been on screen for a moment and you've stopped typing, so keys meant for your next prompt never answer it. An approval starts on Deny, typing puts it back on Deny, and Enter alone denies.
- The pull request preview, in VS Code and from `multicode pr --preview` or `/pr --preview`, spells out invisible and direction-changing characters in the title, description and commit message as `<U+202E>` and the like, as approvals do, with a warning above them. The pull request is still published as written.
- When a reviewer runs an older MultiCode, the host is told to ask them to update, because their version doesn't show a tool's input, hidden characters, or a command that skips the sandbox. This includes a reviewer who rejoins a resumed room on an older version.
- **Links in the chat can only open web pages, email and workspace files.** A message could include a `vscode:` link that opened another extension's handler when clicked (for example Git's clone), and web links opened twice. Now only `http`, `https` and `mailto` links and links to files in the room's workspace stay clickable. A link to a network path (`//server/share` or `\\server\share`) is refused, because on Windows just opening one connects to that server with your sign-in. A link to a file outside the workspace is refused before MultiCode looks for the file. Clicking a link now opens it once, through MultiCode.
- Rooms refuse display names that contain control characters, line breaks, or characters that change the direction of the text around them. Such a name could rewrite what other people's terminals show or change the order of the text printed next to it. The host turns the participant away and says why, and `multicode join --name` refuses the name before it connects. If your `multicode.displayName` setting has one of these characters, change it. The direction marks that names copied from right-to-left text often include are still allowed.
- The terminal no longer prints control sequences from other people. Names in `multicode participants`, `multicode status`, `/usage` and the host's warnings, prompts in the pull request preview (`multicode pr --preview` and `/pr --preview`), and error messages from the relay or the host in `multicode join` are cleaned before they are printed. Text from the room in VS Code notifications can't add clickable links that run commands.
- Pull requests from the room show each name on one line, with Markdown characters escaped. A name can no longer add headings, emphasis, strikethrough, Markdown links or extra lines to the description, or a `Co-authored-by` line to the commit message. Prompts in the description escape strikethrough too.
- **Accept file** and **Revert file** refuse a directory, including one that was deleted. Before, accepting a directory staged every file in it, including files the room was never shown, such as `.env`. A submodule still works as a single entry: accepting or reverting it changes only the commit it points to, and reverting no longer checks out the submodule or discards its uncommitted edits when git's `submodule.recurse` is on.
- With `multicode.creditInPullRequests` off, joining a room from VS Code no longer sends your git name and email to the host. Before, the join sent them anyway.
- When the host replaces the reviewer invite (`multicode reviewer-invite --new`), people who joined with the old invite lose the reviewer role at once, and the room sees the change. Before, they could still approve in the moment before they were reconnected.
- **Check Setup no longer runs Git in a folder you haven't trusted.** A folder's own `.git` config can make `git status` run its programs. In an untrusted folder, **MultiCode: Check Setup** now runs `multicode doctor --no-repository` from your home directory and shows the repository and Codex sandbox checks as skipped until you trust the folder. In the terminal, `multicode doctor --no-repository` does the same.
- Protected files such as `.vscode/`, `.husky/` and `.mcp.json` now ask the room even when an agent spells the name with look-alike letters that a Mac or Windows disk can read as the plain name, such as a long s (ſ) in `.vſcode/tasks.json`. Before, an agent in Auto-edit mode could change them that way without asking.
- Credential files spelled with such letters, such as `id_rſa`, now count as credential files too. So do names in fullwidth letters such as `.ｅｎｖ`: no disk reads those as `.env`, but MultiCode folds them to be safe. Either way, reading one asks the room, they stay on the host unless you agree to share them, and a room won't start while one is committed.
- Codex's sandbox now keeps a `core.hooksPath` folder read-only when its path contains a `.git` folder other than the repository's own, such as `vendor/.git/hooks`, or `.GIT/hooks` on Linux. Before, the sandbox could leave such a folder writable.
- **A host can no longer make your Git LFS contact a server of its choosing.** When a participant's mirror was updated, a checkpoint's `.gitattributes` and `.lfsconfig` could make Git LFS, or another filter in your git config, run: it contacted an address the host chose and could send it credentials from your git credential helper. Mirrors now hold each file's bytes exactly as the host's checkpoint stored them: no filters, and no line-ending, `ident` or encoding conversions. Files keep the host's line endings even where your git config converts them (`core.autocrlf`, on by default in Git for Windows), so on Windows a mirror's files may now have LF line endings.
- Shared workspace mirrors refuse checkpoints too large to check out. A checkpoint is at most 32 MiB when it is sent, but it can name the same files and directories many times over, so a small checkpoint could fill a participant's disk or memory once checked out. A participant now refuses a checkpoint that would check out more than 250,000 files and directories, 1 GiB, or 64 MiB of file and directory paths, or whose contents unpack to more than 1 GiB, before anything in the mirror changes; the mirror keeps the last checkpoint it applied. These limits are well above what a repository within the 32 MiB limit usually checks out.
- The chat panel stays responsive in long rooms and with large messages. Only messages that changed are rendered again on each room update, instead of the whole conversation, and code blocks and diffs with very long lines or an unclosed string or comment no longer stall VS Code.
- A self-hosted Node relay no longer stops when a connection request has a path it can't read; it refuses that connection and keeps serving its rooms. A `--local` room, and the host's connection to its own VS Code window, no longer end when such a request reaches them.

## 0.5.6

- **MultiCode has a new home at [multicode.party](https://multicode.party/).** Room invitations, the VS Code extension, the CLI and the optional pull request credit now link to the new site. [Joining instructions](https://multicode.party/join/) work across VS Code, Cursor, Windsurf and the terminal. Your private room token stays separate from the link.

## 0.5.5

- **Join a teammate’s room.** Invitations now include [setup instructions](https://benitolinito.github.io/MultiCode/join/) for VS Code, Cursor, Windsurf and the terminal. The private token stays separate from the link.
- **Review a pull request before pushing.** VS Code shows the proposed description and commit message for confirmation. Hosts can also run `multicode pr --preview` or `/pr --preview`. Contributor credits stay in place. The project link is now opt-in with `--credit-multicode`.
- Search for **MultiCode — Multiplayer Codex & Claude Code** in the extension marketplace. The extension ID remains `benitolinito.multicode`. The listings now include an animated example and [four collaboration guides](https://benitolinito.github.io/MultiCode/#guides).

## 0.5.4

- **Claude rooms now run in the mode they show.** Claude Code started every MultiCode room in its default mode, whatever mode the room was set to. A plan room could edit files (each edit still asked the room), and an auto-edit room asked before every edit. MultiCode now asks Claude Code for the room's mode as soon as it starts and checks it again at the start of every turn. If Claude Code won't take the room's mode, the room is warned. If it reports a mode that lets Claude do more than the room's mode, MultiCode refuses Claude's tool calls until that is sorted out.
- When you resume a Claude room, Claude now sees the current CLAUDE.md. Before, it kept the version from the room's first message.
- CLI commands that don't open the interactive view, such as `multicode doctor` and `multicode --help`, start faster.

## 0.5.3

- The MultiCode icon in the activity bar is now the interlocking brackets from the Marketplace icon, in place of the speech bubble.
- The chat panel's start screen and the Marketplace page now say plainly what MultiCode does: share one Codex or Claude Code session with your team.

## 0.5.2

- **The MultiCode CLI is on npm.** Install it on its own with `npm i -g @benitolinito/multicode` (Node.js 22.5 or newer), or run it once with `npx @benitolinito/multicode`. It is the same CLI the extension includes. The unscoped `multicode` package on npm is an unrelated project. `multicode doctor` now says whether the CLI came from npm, the extension or a source checkout.
- Approving a Claude plan no longer leaves Claude stuck when Claude Code refuses to leave plan mode. Claude stays in plan mode and doesn't start on the plan, the room is told why, and you can approve the plan again when Claude presents it again.

## 0.5.1

- **Shell commands in Claude skills and slash commands ask the room.** A skill or custom slash command can run shell commands (`` !`command` ``) as it loads. These were not tool calls, so they ran without asking. Now each one asks the room first, and the prompt names the command it comes from. They always ask, even read-only ones like `git status` that a normal shell command would run without asking. A session grant still covers them. They need Claude Code 2.1.337 or newer. With an older Claude Code they don't run at all, and the host is told why.
- The Marketplace page shows the MultiCode logo and working Support and Changelog links again. In 0.5.0 they pointed at files that don't exist.
- `multicode host --help` no longer lists `--viewer` and `--bootstrap-only`. They did nothing for `host`; `multicode join` keeps both.

## 0.5.0

### Before you update

- **MultiCode has a new extension ID: install `benitolinito.multicode`.** The old extension, `benitolinito1.multicode-vscode` ("MultiCode — Shared Codex & Claude Sessions"), gets no further updates, and VS Code won't move you to the new one by itself. Search for MultiCode in the Extensions view and install the one published by `benitolinito`. While the old one is still installed, the new one stays inactive and offers **Uninstall Old Version**, then a window reload. Your `multicode.*` settings carry over. A Claude API key you stored in MultiCode doesn't: VS Code keeps secrets per extension, so enter it again with **MultiCode: Configure Claude API Key**.
- **Update everyone in the room.** MultiCode 0.4.17 and older can no longer join rooms hosted with this version; they are told to update. Reviewers on 0.4.18 can still join, watch and prompt, but must update to approve or answer, and the host is warned when it gives one of them the reviewer role. When a room turns you away because your MultiCode is too old, VS Code offers **Update MultiCode**.
- **Relays.** The public relay already runs the matching version, and this version also works with older relays. If you run your own relay, update it too, to get the changes under **Self-hosted relays** below. CLIs installed from a git clone get these changes when you pull.
- **Executable paths come from User settings only.** `multicode.executable`, `multicode.codexExecutable` and `multicode.claudeExecutable` are now machine settings, so a shared folder's `.vscode/settings.json` can't make MultiCode run a program it ships. If you set one in workspace settings, MultiCode tells you once; move it to your User settings.
- **Hosting needs a trusted folder.** MultiCode now works in Restricted Mode: joining and watching a room work without trusting the folder, and the workspace's values for settings such as `multicode.relayUrl` and the approval modes are ignored there. **Host** and **Resume Room** ask you to trust the folder first, because hosting runs an agent with the folder's code. If a host's checkpoint changes files such as `.vscode/`, `.devcontainer/`, `.envrc` or CI workflows in a mirror you trusted, you get one warning with **Review Changes**.

### Rooms

- **Reloading the window no longer ends your room.** Reloading VS Code, quitting it, or an extension update pauses a room you're hosting instead of ending it: the relay keeps it open for 10 minutes, and the next window picks it up (by itself right after a reload, or with **Resume Room** later on), with the same invite, conversation, roles, and queue. Participants reconnect on their own. A turn that was running is marked interrupted; the agent continues the same conversation. **Stop** still ends the room at once. The same works from the terminal: closing it, `systemctl restart` or a crash pauses the room, and `multicode host --resume` carries it on. A room saved by a newer MultiCode, or one that can't be read, says so instead of failing.
- **Reviewer invites.** **MultiCode: Copy Reviewer Invite** (also offered after **Copy invite**) copies an invite whose holder can also approve commands and undo turns, so a host on a server no longer has to grant reviewers from a shell. Reviewers get a channel of their own and each approval names exactly the request it answers, so another invitee can't approve in their name or show them a doctored request. The host keeps only the invite's public keys, so a copy of its saved room can't make anyone a reviewer. These invites need MultiCode 0.5.0 or newer on the reviewer's side; an older one joins as an ordinary participant. `multicode host --legacy-reviewer-invite` makes the older kind, existing invites keep working, and `multicode reviewer-invite --new` replaces them all.
- **The host's own window talks to the room directly.** When you host from VS Code, your window connects to the room on your machine instead of through the relay, so you keep seeing the agent's work while the relay is unreachable, and the status bar says when participants can't reach the room. With an older MultiCode CLI it uses the relay as before.
- **Clearer disconnects.** Being rate-limited by the relay, or sending it a message that is too large, now reconnects instead of leaving the room. Routine reconnects (such as catching up after the host's connection dropped) no longer flash "reconnecting" or show an error, and a participant asked to reconnect by the host no longer leaves the room instead.
- When a second host resumes the same room, the first one stops, instead of the two taking the room from each other in turn, and leaves the saved room to the new host.
- Large repositories can be hosted: the host prepares the shared copy of the workspace only when a participant needs it, so a room no longer waits for it to start, and a repository too large to share (over 32 MiB) can still be hosted; a participant who needs its shared copy is told it is too large. Participants download only what changed since their last checkpoint, at a pace the relay accepts, and retry once if a download stalls.
- Checkpoints are faster in large repositories, and the host notices changes more reliably when file watching fails.
- An idle room no longer sends everyone an update every two seconds.
- A message too large to send is dropped with a notice to the host, instead of breaking the room.

### Approvals

- **Allow for this session.** For a plain shell command, the host or a reviewer can pick **Allow for session** (`accept-session` in the terminal) to let that exact command, in the same directory, run again without asking. It is never a prefix or pattern, it is never offered for file changes, plans, protected or credential-like paths, or commands that run the repository's code (package scripts, `make`, test runners, build tools, interpreters, workspace scripts), and the whole room is told about each grant. Grants are never saved and end when the mode changes, the agent restarts, or the host runs `/revoke-grants`; `multicode status` lists them.
- **Long approvals say they are cut.** When a command or change is too long to send in full, the approval is labelled with roughly how much is hidden, and allowing it takes a second confirmation (a second click, a second Enter, or `--partial`).
- **See what you approve.** File-change approvals show the proposed files, as diffs or collapsed content, including notebook cells, and the room shows who allowed, denied or answered each request.
- Approvals and questions the agent withdraws, or that are still open when a turn ends or the agent exits, show as **Expired** with the reason, instead of waiting forever.
- **What the agent may do.** When a room starts, the host shows what its agent runs without approval, what asks the room first and what is refused. VS Code shows it in the People panel, with any warnings (such as a weaker Codex sandbox) next to the agent's name.

### Codex

- **New Codex modes.** Codex rooms get their own default mode, **Sandboxed**, which keeps what Codex rooms have always done (edits and commands inside Codex's sandbox run without approval; anything outside it asks the room) and is labelled as such. **Ask before changes**, **Auto-edit** and **Plan only** now work for Codex too, and none is looser than the room's policy. Set the default with `multicode.codexMode`; **MultiCode: Select Agent Approval Mode** (formerly Select Claude Approval Mode) and `--agent-mode` work for both agents.
- **Codex plans need approval.** In Plan only, Codex's finished plan waits for approval like Claude's; approving it leaves plan mode and carries out the plan in the same turn.
- **Codex questions reach the room.** When Codex asks the user a question, the room gets it like a Claude question. Questions asking for a secret are declined without asking.
- Codex file changes, MCP and other tool calls, web searches and image views appear as steps in the conversation.
- Codex runs under a MultiCode permission profile that keeps its sandboxed commands away from MultiCode's room data and your credentials. When Codex runs without it, the room shows a warning that says why (for example a Codex too old for it, or a command line too long for Windows) and suggests updating Codex only when that would help. `multicode doctor` checks it.

### Agents

- **Agent status in the working line.** Retries, usage limits, rerouted models and similar notices from Claude and Codex appear in the working line, with a countdown when the agent is waiting; lasting ones stay in the conversation. Compaction shows as a step.
- **Agent errors stay on the host.** The agent's own diagnostic output is no longer sent to everyone in the room. It goes, with secrets removed, to `~/.multicode/logs/agent.log` on the host.
- **Claude asks before touching protected files.** In every mode, including Auto-edit, Claude asks before editing `.git`, `.vscode`, `.idea`, `.claude`, `.husky`, `.devcontainer`, `.envrc`, `.mcp.json`, CI workflows and similar files, and before reading credential-like files or `.git/config`. Shell commands that mention those paths ask, and commands that touch MultiCode's own data are refused.
- **Optional Claude sandbox.** Turn on `multicode.claudeSandbox` (or `--claude-sandbox`) to run Claude's shell commands in Claude Code's sandbox, which can't read MultiCode's room data or your credentials and has no network. Off by default; where the sandbox is unavailable, the room is told. To let sandboxed commands reach particular domains, such as a package registry, list them in `multicode.claudeSandboxAllowedDomains` (or pass `--claude-sandbox-allow-domain`, once per domain); anything else is refused without asking, and the room's policy statement lists the allowed domains for everyone. A wildcard that would cover unrelated sites, such as `*.co.uk`, is refused, and one over shared hosting where anyone can publish a site, such as `*.github.io`, is allowed with a warning in the MultiCode output channel. A command that needs other network access asks the room to run outside the sandbox. A paused room keeps its sandbox when it is resumed, and so does a conversation continued in a new room (`--no-claude-sandbox` turns it off).
- **The room shows Claude's real approval mode.** When the mode changes, MultiCode uses the mode Claude Code reports it is actually in. If Claude Code keeps a stricter mode, the room shows that mode with a warning. If it reports a looser one than was chosen, MultiCode refuses every tool call, and tells the room, until a later mode change is accepted.
- `multicode doctor` reports a Claude or Codex older or newer than MultiCode was tested with, and the host warns once about an older one.
- When VS Code can't run Claude Code or Codex to check its sign-in, the error names the setting to fix (`multicode.claudeExecutable` or `multicode.codexExecutable`).

### Workspace and git

- Sensitive files that aren't committed (such as `.env.local` or `server.key`) no longer leave the host in checkpoints, previews, pull requests or `@` mentions, and a mention can't follow a link out of the workspace.
- MultiCode's own git commands no longer run your repository's git hooks, fsmonitor or diff drivers; pull requests it pushes skip your local hooks (CI still runs). If the repository's git config changes during a room, MultiCode pauses its git work until it is reverted or the room restarts. `multicode doctor` warns when your git is too old for these protections.

### Windows

- **Claude and Codex installed with npm start on Windows.** MultiCode finds npm's `claude.cmd` and `codex.cmd` (or an `.exe`) on your PATH, never in the workspace, and starts them without running into cmd.exe's command-line length limit. Stopping Codex also stops everything it started.
- Hosting with `multicode.claudeAuthentication` set to **Anthropic API key** or **Claude.ai plan** now checks Claude's sign-in when Claude was installed with npm. The check runs through the MultiCode CLI; a `multicode.executable` older than this version can't report it, and the plan check then asks whether to continue unverified.
- **Codex's sandbox is unverified on Windows.** MultiCode still gives Codex its permission profile, but can't test that it works there, so a Windows host never claims full protection: the room shows the partial statement and its warning. Host on Windows only with people you would trust with your files, or host from WSL2, macOS or Linux. The README has the details.
- File paths in the room use `/` and are relative to the workspace, as on macOS and Linux.
- MultiCode's protections for your git repository (no hooks, a guarded git config) also work with Git for Windows, and when the repository is reached through a short name, a symlink or a junction.
- Resuming a room right after its previous host stopped waits for Windows to release the room's local connection instead of failing.

### Terminal and CLI

- `multicode --version` and `multicode doctor` now report the real MultiCode version (the same as the extension).
- `multicode status`, `prompt`, `undo` and the other host-machine commands find a relay room from its checkout again, without `--session`.
- Reviewers can undo turns from the terminal UI with `/undo`, and commands your role doesn't allow are refused right away with the reason. `/grant` with a name that matches more than one person asks you to be specific.
- The terminal UI no longer shows "working" after the agent has exited.

### Self-hosted relays

- `MULTICODE_TRUST_PROXY` (or `--trust-proxy`) tells the Node relay how to find a client's address behind your proxy, so clients can't fake it to get around the per-address limit. IPv6 clients are limited per /64 network.

## 0.4.18

- **Late joiners see the conversation.** Anyone who joins after the first prompt now gets the room's conversation so far, in order and with its original times, instead of an empty sidebar. A decision still waiting on you is flagged as usual.
- **Reconnects catch up and keep your role.** After a dropped connection you get exactly what you missed, and you keep the roles the host gave you. Before, a reconnect reset a reviewer to a prompter.
- **Rooms survive a closed lid.** If the host's connection drops, the room now waits up to 10 minutes for them (it was 30 seconds) and says so. A host that stops normally still ends the room at once.
- **Undo more than one turn.** Undo walks back one turn at a time, newest first, skipping turns that changed nothing. The confirmation says whose prompt you're undoing.
- **Codex rooms can continue and compact.** "Continue previous conversation" now works for Codex as well as Claude (`multicode host --resume`), and **/compact** works in Codex rooms.
- **Host from a server or Codespace.** The README explains keeping a room up on a machine that stays on.
- **Task list.** When Claude keeps a todo list or Codex makes a plan, a **Tasks** tray above the message box shows each step and checks it off as the agent works, as in Claude Code. Fold it to a single line with the current step. The terminal UI shows the same list under the working line.
- **Mention selected lines.** **MultiCode: Add Selection to Prompt** (<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd>, or the editor context menu when text is selected) inserts `@path#L10-20`. The host attaches only those lines, so the agent sees exactly the code you mean.
- **Context meter and /compact.** Once the agent's context is half full, a small ring by the message box shows how much is left, turning orange near the limit. The **Usage** panel shows the exact count. In Claude rooms, **Compact conversation** in the **/** menu (or `/compact`) summarizes the conversation to free space. The terminal UI warns the same way Claude Code does.
- **People and roles.** Click the people in the header, or choose **People and roles** in the **/** menu, to see who is in the room and what each person can do. The host can tick **Can prompt** and **Can review** for each person, instead of using `/grant` and `/revoke`.
- Fixed a file added from the Explorer running into the previous word when it ended in "s".
- **Narrow sidebars.** The message box no longer squeezes its pickers at narrow widths. Buttons fold to icons in steps (mention, mode, Undo, Pull request, then Review), and the model name stays readable down to 380px.
- People who can only watch get a read-only message box saying so. Decisions they can't make no longer flash or outline in the focus color.
- Hovering a queued prompt no longer cuts its text short to make room for the edit buttons.
- Checkboxes and dropdowns match light themes, menus no longer cast shadows, the task list folds on short windows, and "Connected to room" replaces "Joining…" instead of adding a second line.

## 0.4.17

- Fixed Claude's reply showing twice when it thought before answering.
- Thinking looks like Claude Code's extension: a dotted "Thought for 2s" line that opens to the thought, joined to the reply it led to. Agent messages get a dot in the left gutter, in line with the step icons. While the agent thinks, the line shows what it's thinking about.
- No more empty "Workspace changes" card when a turn changed nothing.

## 0.4.16

- **Room features in the message box.** Press **/** (or type `/` in an empty message) for a menu of the room's features: usage, prompt limits, opening a pull request, reviewing or undoing changes, stopping the agent, copying the invite, and logs. A usage chip next to the model shows your prompts against the room's limit, or for the host what the room has cost so far; click it to see everyone's prompts, tokens, and cost.
- **A tidier message box.** Model and reasoning level share one compact pill, and the approval mode sits by Send with its own icon; Auto-edit and Plan are tinted so everyone notices them. Participants see the host's mode as a label rather than a menu they can't open. In a narrow sidebar the mode shrinks to its icon.
- Thinking now says what the agent is thinking about. While it thinks, the step reads like "Planning the fix…"; afterwards it folds to "Thought · Planning the fix" with the time spent thinking. Click it to read the whole thought. The terminal UI matches: "✻ Thought for 12s · Planning the fix", with `/thinking` to print the latest thought in full.

## 0.4.15

- Hosting no longer gets stuck on "Checkout is already leased" after a room ends unexpectedly, such as when its terminal is closed. Closing the terminal now releases the checkout, and a new room takes over a checkout whose previous room is no longer running.

## 0.4.14

- **Open a pull request from the room.** The host's new **Pull request** button (or **MultiCode: Open Pull Request**) commits the room's changes to a new branch without touching your checkout, pushes it, and opens a draft pull request. The description lists every prompt and who wrote it, and everyone who prompted is credited as a co-author. Turn off sharing your git identity for this with `multicode.creditInPullRequests`.
- **Usage and limits.** Hover a person in the sidebar header to see their prompts, tokens, and estimated cost. Hosts can cap prompts per participant with `multicode.promptLimit` or **MultiCode: Limit Prompts per Participant**, and review everything with **MultiCode: Show Room Usage**. The host and reviewers are never limited.
- **Notifications.** When VS Code or the sidebar is out of view, MultiCode tells you about approvals and questions waiting for you, your queued prompt starting or finishing, and `@name` mentions. Turn them off with `multicode.notifications`.

## 0.4.13

- MultiCode now checks how Claude and Codex are signed in before hosting. API keys, Amazon Bedrock, Google Vertex AI, Microsoft Foundry, and company gateways start right away. A Claude.ai or ChatGPT plan asks you once first, because teammates' prompts count against it. **Select Claude Authentication** still lets you pick a fixed choice.
- Claude rooms on Bedrock, Vertex, Foundry, or a gateway now keep their environment (such as `ANTHROPIC_AUTH_TOKEN`) instead of having it removed.

## 0.4.12

- Claude is always offered when you host a room; the `multicode.experimentalClaude` setting is gone.
- Rooms use a new protocol (v3). The host now runs the room (queue, roles, approvals, and settings) and the relay only forwards encrypted frames, so it no longer sees participant names, queue activity, or turn boundaries. Every frame is encrypted and checked against replay, and joining requires proving you hold the invitation secret. Rooms hosted directly on your local network are now encrypted too. Hosts and participants must update together; older versions are told to update.
- A wrong invitation secret now says so clearly instead of failing silently.
- The public relay moved to `wss://multicode-relay.blin97198.workers.dev` (Cloudflare). If you set `multicode.relayUrl` to the old `wss://multicode.luisagd.com`, clear the setting.
- Redesigned the sidebar in the style of familiar agent sidebars. Each prompt is a bubble showing who asked and when, with a color per person. Agent replies are plain text. Each burst of agent work collapses into one line (for example "Read 2 files, edited 1 file · 1m 4s") that opens to show every step with its duration. Changed files appear as a compact row with per-file diffs, and queued prompts sit in an "Up next" tray above the composer. Everything follows your VS Code theme, including light and high-contrast themes.
- Approvals and agent questions are highlighted while pending, and a "decisions waiting" button jumps to any that have scrolled out of view.
- Plan approvals now show the plan itself.
- A live "Working" line with elapsed time shows while the agent runs.
- While the agent is running, the composer says the prompt will be queued. With an empty composer, the host's Send button becomes Stop, which ends the current turn without closing the room; Esc does the same.
- Mention files with @. Type @ (or use the @ button) to pick a workspace file; the host attaches its current contents to the prompt, so the agent sees exactly what you mean. **Add File to Prompt** in the explorer and editor context menus does the same.
- Undo the last turn. The newest changes card has an **Undo** button that puts back the files the agent changed in that turn. Files someone edited after the turn ended are left alone and listed. Available to the host and reviewers, with a confirmation.
- Accept or discard a single file from the changes list. Hover a file to stage it (accept) or discard its changes; staged files are marked "Staged".
- Teammates with the prompter role can stop the current turn, not only the host. Everyone sees who stopped it.
- Fixed Claude tool steps showing as "Ran Read file: …"; they now read "Read session.ts", "Edited auth.ts", and so on.
- Fixed Claude approvals showing an internal "claude.tool.…" label instead of the command or file they ask about.
- Fixed failed or interrupted Claude tools not being marked as failed.
- Fixed agent activity flickering or disappearing when an approval arrived in the middle of a turn.
- Fixed Enter sending the prompt while an input method (for example Japanese or Chinese) was still composing text.
- Fixed open model and effort dropdowns closing whenever the room updated, and the queued-prompt editor losing its cursor position.
- Claude rooms default to Anthropic API-key authentication. Subscription login remains available as an explicit personal-use option with a warning, because Anthropic does not allow third-party products to offer Claude.ai login without approval. MultiCode now finds an existing key without asking (`ANTHROPIC_API_KEY`, or the Claude CLI signed in with an Anthropic Console account) and asks for one only when none exists.
- Claude no longer loads the repository's `.claude/settings.json` by default, so its allow rules and hooks cannot bypass room approvals. `CLAUDE.md` is still included. Opt in with `multicode.claudeProjectSettings`.
- Claude now runs with the Claude Code system prompt, and the workspace boundary is enforced on every file tool call through a pre-tool hook.
- Added Claude approval modes (Ask before changes, Auto-edit, Plan only), selectable in settings, from the command palette, or by the host from the chat composer.
- Claude rooms now support steering: the current step is interrupted and the same turn continues with the new instruction.
- Hosts can continue a workspace's previous Claude conversation.
- Tools run by Claude subagents are labeled in the conversation.
- Removed the "claude code" Marketplace keyword to follow Anthropic's branding guidelines.

## 0.4.11

- Improved Marketplace title, description, categories, tags, resources, and visual presentation.
- Added concise installation and three-step collaboration guidance to the Marketplace listing.
- Copied invitations now include the Marketplace installation link and join instructions.
- Added Marketplace version and installation badges.
- Added dedicated support and release-history documents.

## 0.4.10

- Added the interactive Ink terminal interface with Codex, Claude, and join launch options.
- Packaged the Ink-enabled CLI as a self-contained ESM artifact in the VS Code extension.
- Added masked invitation input, live session status, transcript output, and terminal interaction tests.
