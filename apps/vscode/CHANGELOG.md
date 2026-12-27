# Changelog

All notable changes to the MultiCode VS Code extension are documented here.

## Unreleased

- Security: update if you host rooms with people you don't fully trust. This release closes gaps in how credentials, approvals and undo are handled; the points below are the ones you may notice.
- **Undo and rewind no longer delete or overwrite newer work** where a file and a folder swapped places in a turn, where git now ignores a file, or where only the case of a name changed and the file was edited since. Such files are left as they are and named.
- **If you run your own relay, update it.** One network can no longer hold more connections open than its limit by having them refused, and a full relay no longer closes a room whose host is away for someone it then refuses. On Cloudflare, `wrangler.jsonc` has two new rate limits (`WIDE_CONNECTION_RATE` and `RESUME_RATE`): take them over if you keep your own copy.

**Rooms and people**

- When a room is full, someone you stopped from prompting no longer takes the place of someone else.
- A whole group can join at once and get the files or press **Stop** without being told to slow down.
- After you hand a room you started to someone else, the prompts you had waiting still run, even with a prompt limit.
- `/participants` lists everyone who has left, viewers included, so you can give any of them a role by ID. A role you change for someone who has left is saved at once.
- `/allow-newcomers`, or giving the role back to whoever lost it, now also lets everyone prompt who had to start as a viewer meanwhile.
- A host whose connection dropped gets back into its room even when others on the same network have used up the connections the relay allows it.

**Agents**

- Claude in Plan only asks the room before it fetches a web page, as it does in the other modes, and so does a subagent that a repository's settings give auto mode.
- **Stop** also works in the moment a Claude prompt is starting with another model or reasoning level.
- Sandboxed commands, and Codex's file access, no longer reach Codex's MCP logins and named profiles, older copies of `~/.claude.json`, or a `~/.yarnrc.yml` that holds a registry token.
- Claude's sandboxed commands no longer get variables such as `GITHUB_PAT`, `OPENAI_KEY`, `SENTRY_DSN` or `SLACK_WEBHOOK_URL`. A command that needs one asks to run outside the sandbox.
- Codex rooms find credential files also in a workspace with thousands of links, such as a pnpm monorepo, and no longer switch to ask mode there.
- Codex rooms on Windows: Codex no longer loads the project's `.codex` folder when the workspace's path has a capital letter such as `É`.
- Codex rooms: a sub-agent from Sandboxed mode that is still working after the room moved to a stricter mode is stopped when Codex's next turn starts.
- Codex rooms: a link with a credential-like name no longer hides the system, the programs commands run or `.git` from commands, and a Python virtual environment stays open whatever its name. A folder that can no longer be looked into is named.
- Agents no longer ask before they edit files that only have Lefthook in their name, such as `docs/lefthook.md`. Lefthook's settings still ask, in `.config` too.
- On Windows, Claude can use a path as Git Bash writes it (`/c/project/a.ts`) for a file in the workspace.

**Sharing files and undo**

- A tracked `.env` that was changed while the room was paused stays on the host's machine, also after later edits, until the host resumes with `--include-sensitive`. The live diff no longer shows a committed version the room wasn't sent.
- A room doesn't start, and isn't taken over, while the checkout has changes that Git was told to ignore (`--skip-worktree` or `--assume-unchanged`), since everyone would get them. MultiCode names the files and says how to settle them. Sparse checkouts work as before.
- A Git repository that a turn created or cloned inside the workspace no longer blocks undo, and one without a commit no longer stops the room from sharing files. Undo leaves such repositories, and submodules, as they are.
- On Windows, undo no longer writes through a link that took a folder's place.
- Rooms in SHA-256 repositories can be mirrored to participants.

**VS Code**

- A plan's code blocks and tables no longer scroll inside the plan: long lines wrap, and scrolling the plan to its end shows all of it.
- Allowing a request taller than the conversation takes a second click until you have had its first and last lines on screen, and the "decision waiting" button takes you to the start of such a request first. A double click, or Enter held down, no longer counts as both steps.
- Accept comes back on the changes card when a turn ends. It stages a file only as the diff showed it: if the file changed since, MultiCode says so and shows the current changes (needs a 0.8.3 host).
- After you discard one change in a file, the changes card shows what is left.
- The warning about changed settings files in a trusted shared workspace also covers folders reached through links such as `sub/../config`, and chat links through them open.

## 0.8.2

- Security: update if you host rooms with people you don't fully trust, or take rooms over from others. This release closes more ways around the room's approvals and file protections; the points below are the ones you may notice.
- **If you host with `npx`, install MultiCode instead:** `npm install -g @benitolinito/multicode`, then `multicode host`. In a repository, `npx` would run a copy of MultiCode that the project itself contains.
- **If you run your own relay, update it.** It now limits how many messages a host may send, how many connections one network may leave open without joining a room, and how much memory small messages may take. A relay with a room limit keeps its last quarter for networks that have no room yet.
- MultiCode is now built against Claude Code 2.1.353 and tested through 2.1.358.

**Rooms and people**

- Roles are given by participant ID, not by name: `/grant <id> reviewer`, with the IDs from `/participants` (the first eight characters are enough). A name still works to take a role away when only one person uses it.
- You can change the roles of someone who has left. `/participants` in the plain terminal and `multicode participants` also list the people who would come back able to prompt or review.
- After you stop someone from prompting, people who were away at that moment also come back as viewers, unless you had set their roles. The stopped person's waiting prompts are removed, and replacing the reviewer invite takes back the prompter role it gave since.
- A lowered prompt limit also counts for prompts already in the queue. The room says who removed or steered a prompt that someone else queued.
- A full room (now 31 people besides the host) keeps working for the people it knows: someone who comes back gets the place of the person it knows least, and the host's own window always gets in.
- **Stop** also works in the moment before the agent has the prompt. Between turns, `/stop` ends what Claude runs in the background, and so does reaching the spending cap.
- `/usage`, `multicode usage` and **Show Room Usage** list each person on their own line instead of adding up everyone who used one name.
- `multicode approve` refuses to allow a request that can't plainly be seen, unless you add `--partial`. In the terminal UI, whatever part of a request doesn't fit the screen counts as not seen, and `v` prints all of it.
- "Allow for this session" is offered for fewer commands, and ends as soon as the person who gave it stops being a reviewer.

**Agents**

- MultiCode and the agent no longer run programs such as `git`, `codex` or `claude` by name from the project itself, for example from `node_modules/.bin` or an active virtual environment. The host is told which folders are left out. The agent can still run a program there by its path.
- Agents also ask before they read `.yarnrc.yml`, `*.env` files such as `prod.env`, `.dev.vars`, Terraform variables and state, a project's own cloud, Docker, Kubernetes and Cargo credentials, and files that git's config includes. Changes to these files (except included git configs) stay on your machine.
- Agents also ask before they change files that define git hooks or CI, Yarn's settings, `*.code-workspace` files, scripts that your git config runs, and the place a protected name such as `.vscode` links to.
- Agents can't read Claude Code's or Codex's own settings files in your home folder, which can hold keys.
- Claude rooms: a subagent's file edits ask the room even when the project gives that subagent a more permissive mode.
- Claude rooms with `--claude-sandbox`: sandboxed commands no longer see variables that hold secrets, such as `GITHUB_TOKEN`.
- Codex rooms no longer load the project's `.codex` folder (MCP servers, hooks, command rules). MultiCode passes on the repository's `AGENTS.md` itself.
- Shared MCP servers start in your home folder instead of the workspace, so give them full paths. In a Codex room, one that has to run elsewhere needs a `cwd` in your `config.toml`.
- Codex rooms: folders with a credential-like name are hidden from commands, input to a running command that can't be shown takes a second step to allow, and an approval of network access says that commands can then use your SSH agent's keys.
- Codex rooms on Linux with Codex older than 0.178: a command can rename a folder above a protected path. MultiCode warns about it and stops Codex when it happens. Update Codex to prevent it.
- Claude's cost no longer counts the earlier conversation again after a resume, and counts correctly after a rewind.

**Sharing files and handing a room over**

- Agreeing to share a tracked `.env` or key file covers that file and changes to it, not another file that a moved folder brings to the same name, nor changes made while the room was paused. MultiCode tells you when it holds one back; `multicode host --resume --include-sensitive` shares it as it is.
- A room is taken over only when it carries the invite you joined with and, where that invite names its host, the old host's signature. An offer that nothing vouches for says so. An offer shows the limits before its longer lists.
- Taking a room over never makes a file git ignores on your machine part of the room, never replaces a submodule that has files in it, and leaves alone programs that npm would run. Git LFS files arrive as pointers; run `git lfs pull` to fetch them.
- During a handoff, the queue and roles can't change once the room is on its way. A room that arrives with only a summary always starts a new conversation.
- Undoing a turn works for any number of files, and for file names that aren't UTF-8.
- On Windows, links in a shared workspace's local copy are plain files.

**VS Code**

- A room you resume starts in the approval mode it was left in, not the mode in your settings.
- When you trust a shared workspace, MultiCode also warns when a checkpoint changes settings behind a link or in a folder that git treats as a repository, when a later checkpoint put the change back, and when only part of a checkpoint could be written. The files that can start something by themselves come first.
- Allowing a request takes a second click when part of it is still below the edge of its box. Paths and lines in an approval wrap instead of being cut off.
- You can accept (stage) a file from the changes card only while no turn is running. The card also shows when a file becomes executable or a link.
- The chat shows every prompt and approval, also when its ID was used before, such as after the agent restarted. One message that can't be drawn no longer hides the rest.
- The MultiCode output channel no longer contains the room's invite.

**Terminal and transcripts**

- The terminal UI drops escape sequences from text you paste, and no longer grows without limit in a long room: `/find` searches the latest few thousand entries.
- A saved transcript also leaves out secrets inside nested quotes and Windows home and project folders however they are written. With `--anonymize` it hides every name a person used, and people who left. Its links work only for the web and mail addresses.

## 0.8.1

- Security: update if you host Claude rooms on Windows. A search with an unusual file filter could read credential files, such as `.env`, without asking the room. It no longer can.

## 0.8.0

- Security: update if you host rooms with people you don't fully trust, or join rooms on a relay you don't run. This release tightens security throughout MultiCode; the points below are the ones you may notice.
- **If you run your own relay behind a proxy, act before updating it.** Without `MULTICODE_TRUST_PROXY` the relay now takes no address from a proxy's headers, since anyone could send them. Set it first, usually to `1`, or `cloudflare` behind Cloudflare. See [self-hosting](https://github.com/benitolinito/MultiCode/blob/main/docs/self-hosting.md).

**Rooms and people**

- An invite now identifies its host. An up-to-date client refuses anything in the room that the host didn't send, even when another invitee runs the relay. Invites are longer for it. A room saved by an older version works as before until it ends. Don't go back to an older version with a paused room: it would save the room without its host's identity.
- An approval or an answer counts only for the request you were shown. If it changed meanwhile, MultiCode shows the new one and asks again.
- Taking the prompter role from someone holds. They could rejoin with the same invite as someone new and prompt again. Now people the room doesn't recognise start as viewers from then on, until you give the role back or choose **Let newcomers prompt** in the People panel (`/allow-newcomers` in the terminal).
- The prompt limit and usage go by person, not by name, so changing or sharing a name makes no difference.
- When someone edits another person's queued prompt, the room is told, the prompt says who edited it, and it counts as the editor's.
- An approval says when part of it isn't shown, and allowing it then takes a second step (add `--partial` to `/approve` in the plain terminal). In the terminal, `v` prints a long plan, command or file whole. Approvals also name the host a command wants to reach, or say that it sends input to a running command, and plans show link addresses and other text Markdown would hide.
- People whose names look alike are shown with a short ID, and the room says when someone joins under a name already in use.
- Once a room reaches its spending cap, nobody can steer the running turn or send a plan back with changes. Both kept a capped room spending.

**Agents**

- `.npmrc`, `.envrc`, `.netrc`, `.git-credentials` and `.pypirc` count as credential files. Claude's searches leave credential files and git data out whatever they ask for, and Codex's commands can't read them inside `dist` and `node_modules` either.
- An edit of `CLAUDE.md`, `AGENTS.md`, `.cursor` or `.windsurf` asks the room first, since they instruct agents.
- "Allow for this session" asks again when a file became a link to elsewhere, the folder changed, or the reviewer who allowed it lost the role.
- On Windows, an agent can no longer make the host contact another computer through a file path.
- Codex rooms: a sub-agent's turn no longer ends the room's turn, its steps show in the room, and **Stop** stops it too. A stop or a mode change made while a turn starts is no longer lost. Files in the workspace can no longer keep Codex from starting.
- On Linux, Codex rooms work when `CLAUDE.md`, `AGENTS.md`, `.claude` or another protected path is a link. When a command makes such a link lead elsewhere, MultiCode stops Codex after the turn, tells the room why and keeps queued prompts until the host restarts the room.
- MultiCode no longer calls Codex's sandbox working when no sandboxed command can run.
- Your own Codex network and write-folder settings no longer widen a room that runs without the sandbox profile: such commands ask.

**VS Code**

- A project's `.vscode/settings.json` can no longer choose the programs, relay, sign-in, name, MCP servers or sandbox MultiCode uses, nor loosen the approval mode or the limits. Set these in your user settings. MultiCode says so once for each value it ignores.
- The warning about changed editor, agent and git files in a shared workspace also shows in the window that trusts it.
- A paused room stays paused when your settings no longer match it, instead of ending, and resumes on the relay it was opened on.
- The chat stays responsive when a room sends messages quickly, and one endless reply can't use up memory: its newest part is kept.

**Handoff, undo and pull requests**

- A room is handed to one connection, chosen by its ID. A name gives an error with the IDs to choose from. The new host sees what they are taking on before accepting, access and sandbox first.
- Reviewer roles and reviewer invites don't travel with a handoff. The new host grants them again.
- Taking a room over never overwrites ignored files, a newer Claude conversation or other work in the checkout, and a handoff that fails leaves the checkout as it was. A sparse checkout that leaves out files the room changed is refused, and the message names them.
- Undo, revert and rewind leave files that can hold secrets, such as `.env`, as they are, and say how many. Discarding a file git ignores is refused, since nothing could bring it back.
- A pull request lists and checks every commit it pushes, also when the base branch has no copy in your clone. If it can't tell which commits are new, it says what to run instead of pushing. Mentions and issue numbers in other people's prompts no longer notify anyone or close issues in your name; those in your own still work.

**Terminal, transcripts and relays**

- File names, git errors and other people's text can no longer act on your terminal, whichever command prints them.
- Saved transcripts leave out more kinds of secrets: `Authorization` and `Cookie` headers, signed links, webhook addresses, and passwords in more commands. Claude's error messages leave out cloud, gateway and custom header credentials.
- `multicode export` no longer writes a patch through a link the agent left in its place.
- On an updated relay, taking a room back or over cancels every other copy of its access. Connections that never prove they have the invite no longer keep invited people out, and slow connections and abandoned rooms no longer fill a self-hosted relay.

## 0.7.12

- Security: update if you host rooms, above all with people you don't fully trust. This release closes five ways a guest, or text the agent reads, could get around the room's limits:
  - The People panel gave a role to everyone using the same name. Each connection now has its own row, so a role goes to one of them. Someone who joins under your name no longer hides behind your row.
  - In the terminal, a command could hide part of itself from the person approving it. Control characters are now spelled out, and allowing such a request takes a second step, in the terminal and in VS Code.
  - MultiCode's own git checks could run a program that the agent had set up inside a submodule, outside the agent's sandbox. They no longer look inside submodules.
  - Claude could read and search files outside the workspace without asking when a path began with a space.
  - An `@` mention could attach a file from outside the workspace if a folder was swapped for a link at the right moment.
- A prompt sent while Claude was replying about a finished background command gets its own answer. The room took that reply as the answer and started the next prompt, and the real answer belonged to no prompt. Stopping such a prompt keeps it from running. Steering sent at that moment is answered in the same turn too.
- Files the agent names in its answers are links: click `src/app.ts:42` to open the file at that line. A name without its folder, such as `session.ts`, opens the file in the room's workspace with that name, or asks which one.

## 0.7.11

- Security: in a Claude room, Claude can no longer list the host's other Claude Code sessions or send them messages. Claude Code allows both without asking, so anyone who could prompt the room could have had another session on the host's computer act on their instructions, with that session's own permissions. If you host Claude rooms with people you don't fully trust, update.
- Claude in a room can no longer schedule runs for later, use the host's Claude account to publish or notify, or move into another git worktree, where the room's file list and undo didn't follow. A tool of Claude Code's that MultiCode doesn't know now asks the room first.
- In a narrow sidebar, which is how VS Code opens it, a new room's "Invite a teammate" has an Invite button below it. The only one was a small icon in the header.

## 0.7.10

- Choosing an agent for a room lists the one you have installed first, and says which isn't. Hosting with a missing one now says so, with buttons to install it or set its path. A missing Codex failed with advice for the terminal, and with Claude Code missing you could be asked for an API key first.
- `multicode host` checks that Claude Code is installed before it opens a room when it uses an API key. It opened the room, then failed.
- On Node.js 18 or older, `multicode` says it needs Node.js 22.5 or newer. Every command stopped with an error about a regular expression. On Node.js 20 to 22.4 it still runs, with a warning.
- Pasting a read-only browser link into Join says what it is and what to ask the host for. It said "Invalid room code".

## 0.7.9

- `multicode host` uses Claude Code when Codex isn't installed. It opened a room for Codex, which then failed with `spawn codex ENOENT`. With neither installed, it says so.
- The terminal menu that `multicode` opens says when Codex or Claude Code isn't installed, and starts on the one that is. It always started on Codex.

## 0.7.8

- Terminal commands such as `multicode status` and `multicode prompt --session` take the room code as the invite shows it, `K7MNP-4XQ2R`. With the dash they failed with a file error. A code that isn't a room on this computer, or a room that isn't running, now says so.
- `multicode end --session` also ends a paused room.
- `multicode export` lists the files it leaves out because they may hold secrets, such as `.env`.
- When the agent commits, the chat lists the commits it made, with the Pull request button. The card with the changed files used to turn into an empty "Workspace changes" box, and every question that changed no file left one too.

## 0.7.7

- `multicode export` writes a patch that applies when a changed file isn't UTF-8, such as one saved as Windows-1252, or when your git config colours diffs or changes their `a/` and `b/`. Undoing a single change in such a file works too.
- The page that `multicode share` saves is easier to read, above all on a phone. Added and removed lines have a coloured background, with each file under its path. Long code wraps instead of scrolling sideways, quotes stand apart from the text, and paths in tables no longer break mid-word.

## 0.7.6

- Opening a pull request works when the agent has already committed its changes. It said there were no changes to propose.
- Security: a pull request no longer takes along a sensitive file, such as `.env`, from a commit you haven't pushed yet. Such commits are combined into one without the file. The preview now lists the commits that go along and counts their changes; it counted only what wasn't committed.
- In the terminal, the agent's tables line up in columns and fit the window. They showed as raw Markdown, with every `|` and `---`.

## 0.7.5

- The chat fits a narrow sidebar. Below about 260 pixels the agent's name stood on its side, one letter per line, and the model ran into the cost. Now the header stays one line, the people in the room fold into a count, and a queued prompt's text gets the room its author's name took.
- In light themes, the cost, warnings and the approval mode are easier to read.
- In the terminal, the agent's lists read as written. A nested list or the code in a numbered step used to run onto the end of the line above, and an item's second paragraph into its first. Code blocks are no longer faint, web addresses no longer print twice, and struck-out text and images no longer show HTML.
- In a read-only browser link, the agent's answers show with their headings, lists, code, tables and links. They used to show as raw Markdown, with every `**` and backtick.
- MultiCode is now tested through Claude Code 2.1.357.

## 0.7.4

- Reloading the VS Code window right after queueing a prompt, or changing the agent's mode or a limit, no longer loses that change. On Windows, one made in the 5 seconds before the reload could be.
- On Windows, saving a room no longer fails when an antivirus or another program is reading its file at that moment.
- Hosting or joining a room when the relay can't be reached, as when you are offline or a firewall blocks it, now says so in the chat and keeps trying. It used to say only that the room was starting.
- A room hosted from a folder inside a repository comes back after a reload. MultiCode looked for it under the open folder, but had saved it under the repository's top folder. In a terminal, `multicode host --resume`, `multicode end` and the other room commands now work from any folder of the repository too.
- On Windows, `multicode host --resume` no longer takes a room away from the host still running it.
- On Windows, a Claude room in Plan mode works when the `HOME` variable names another folder than your user folder, as some Git Bash and company setups do. Claude Code couldn't write its plan there, so it had none to show the room.
- In the terminal, a prompt you are writing is no longer lost to the arrow keys: ↑ replaced it with an earlier prompt for good, and ↓ emptied it. Now it waits below the newest earlier prompt, and in a prompt that wraps onto several rows ↑ and ↓ move between the rows first. After Esc or Ctrl+C clears a prompt, ↑ brings it back.
- Security: on a relay you run yourself (`multicode relay serve`), one room's host can no longer slow down every other room by sending it text messages without end. A host that does is now disconnected, as one that sends too much data already was. If you run your own relay, update it.
- MultiCode is now tested through Claude Code 2.1.356 and Codex 0.180.0.

## 0.7.3

- Security: a malformed message no longer stops a self-hosted relay (`multicode relay serve`), which ended every room on it, or a host whose direct room is full. If you run your own relay, update it. The public relay was not affected.
- On Windows, **Stop** in VS Code ends the room for everyone at once. It used to stop only your side: people in the room were told you were away, for up to 10 minutes.
- Reconnecting no longer gets stuck when the network accepts a connection and then goes silent, as after sleep, behind a captive portal or through a proxy. The attempt is given up after 15 seconds and tried again.
- On Windows, the shared files of a room no longer stop updating once the host, on a Mac or Linux, makes a file executable or adds a link.
- On Windows, a room whose files have very long paths syncs.
- The chat keeps up with a busy agent. When several updates arrived within a fraction of a second, it could stop following and leave the newest message, or a request waiting for your approval, out of sight below. Scrolling up still stops it following, now even while it is moving.
- When a usage limit resets, the room is no longer told a second time that the queue is paused just before it starts again.

## 0.7.2

- On Windows, joining a room from VS Code no longer drops you as the shared workspace opens. The window didn't recognize the folder it had just saved the room for, because VS Code spells the drive letter in lower case (`c:`), so it reopened disconnected and you had to join again. The status bar also no longer stays on "opening shared workspace" once it has opened.
- **Host** in VS Code no longer does nothing when a custom `multicode.executable` never answers: it waits 15 seconds for the list of earlier conversations, then says the CLI didn't answer.
- A host that waited for an unreachable relay before its room started now shows "connected" in the terminal as soon as the relay answers, instead of "reconnecting" until the room is hosted.
- The chat sidebar is stricter about what it runs: its styles come from a stylesheet in the extension, so the page no longer allows inline styles, and the extension checks the type of every field in a message from the sidebar before using it.
- On Linux, a Codex room in a project with no `.github` folder no longer fails to start a thread, or to run a command, with "error building bubblewrap command: Not a directory". While a sandboxed command runs, Codex keeps it from creating `.github/workflows` by putting an empty file named `.github` in the project, and every sandbox Codex built meanwhile, including the one a new thread uses to read `AGENTS.md`, failed on it. If that file was left behind, every later thread failed too. On Linux, MultiCode now makes the missing folder itself read-only, here `.github`, so a sandboxed command can't create it. On macOS and Windows a command can still create `.github`, but not its `workflows` folder.
- Rewinding the conversation in a Codex room works with every supported Codex, back to 0.157: the docs said it needed Codex 0.178 or newer. It is now checked against the real Codex binaries, which drop the rewound turns from what they send the model.
- A Codex room you host can use MCP servers you choose from your Codex configuration, as a Claude room already can: list them in `multicode.codexMcpServers` (or `multicode host --agent codex --mcp-server <name>`). The room's thread starts only those, everyone sees their names in the People panel, and every call to one of their tools asks the room first, even when your `config.toml` says to run it without asking. The exception is your own trusted Codex `PermissionRequest` hooks, which can allow a call before the room is asked, as they can a command. The room can't read their MCP resources, which Codex would read without asking. Only servers Codex starts from a command can be shared, not ones it reaches by URL or ones from a project's `.codex/config.toml`. In Plan only, calls to them are declined.
- Polish in the chat and the terminal UI. **Send answer** on the agent's question waits until every question has an answer, so a stray click no longer sends the agent an empty one for the room. When a room fails to launch, such as when Node.js is missing, the chat says the room didn't start (not "Starting room…" over a "Connecting…" box) and offers the way back to the start screen. In a narrow sidebar, the People panel and room actions no longer run off the edge, the Usage panel puts each person's numbers under their name rather than cutting the name to "Ad…", the **/** menu shows the highlighted command's whole description instead of a fragment of each, a changes card shortens its title to "2 files +60 −6" rather than "2 files…", and a long path gives up its folder before the file name, so `session.ts` and `session.test.ts` stay apart. Room actions opens on its first item. In the terminal, a long line in a code block, quote or list wraps under its own text instead of the left edge, key hints wrap between hints rather than inside one, a long path keeps its file name, a skipped question names the question instead of reading "Skipped Skipped", a changed file no longer shows "−0" or "+0", an error such as "Claude exited" stands apart from what came before it, and the status line keeps a blank line between itself and an open approval or question.
- A cleaner chat and terminal UI. In the chat, the prompt box shows at most one cost chip: with per-token billing, or when MultiCode can't tell how the host is billed, it shows the room's cost; with a Claude plan it shows nothing until a prompt limit or spending cap is close, and a cap that is close says how close ("≈$4.10 of $5.00"). The plan is named in Usage. Tasks fold into one line without a box, and **Steer** shows on the first queued prompt while a turn runs (the others on hover or focus). A question with one pick-one answer looks and works like an approval: choose a numbered row, or press its number, to answer; a choice is sent once even when clicked twice. Someone who can only watch sees "Watching · ask Ada to prompt" (or "Reviewing" for a reviewer) next to the **/** menu instead of a prompt box with controls they can't use, and someone rejoining a room keeps their prompt box until the room says otherwise. A stopped room, or one that didn't start, ends with **Back to start**. The empty room offers Invite once, and text sizes and corners follow one scale. In the terminal, the welcome box's key table is one line, the invite is a quiet note rather than an agent bullet, and the status line uses the chat's names for approval modes ("Ask first"), shows the cost only with per-token billing or near a spending cap, and shows "3 in room" when the names don't fit. When the agent exits, the status line says "Claude stopped" and the prompt box says what to do: `/quit` ends the room, and running `multicode` again continues the conversation in a new one; the room's notice now says the same for a terminal host (a VS Code host reloads the window to keep the room). A question's title is "Claude has a question" with the question's label next to it, its hint mentions the number keys, a skipped one reads "– Skipped · Storage", "Done" drops its time under a second, code blocks lose their language tag, and the third approval choice reads "Deny and end this turn", as the chat's tooltip does.
- When the host refuses an answer to a request, such as one someone else settled first, the request is offered again instead of staying on "Sending…"; in the terminal, changes to a plan that the host didn't take go to the history (↑). Needs a host on this version; with an older host the request still waits until the room settles it.
- Send a plan back with changes instead of only approving or declining it: choose **Request changes…** on a plan, write what to change and send it. The agent keeps planning in the same turn and presents the revised plan, and everyone sees who asked for which changes. In the terminal, choose option 3 on a plan, or type `/approve <request> decline "what to change"`. The host, and reviewers who can also send prompts (the changes are instructions to the agent); the feedback counts as one of their prompts in the room's usage and a pull request's credit. Needs a host on this version; people on an older version see the plan as declined.
- On Linux, MultiCode now checks that bubblewrap can run, which both agents need there, and says how to fix it when it can't. Ubuntu 24.04's AppArmor setting blocks it by default: every shell command in a Claude room then failed, as did every command Codex ran in its sandbox, with only a `bwrap` error to go on. The host now gets the fix (an AppArmor profile, or one `sysctl` until the next restart) when the room starts and in `multicode doctor`, and the room is told that commands can't run. A Claude room on a Linux host without bubblewrap now says to install it, rather than suggesting a newer Claude Code. On Ubuntu 26.04, whose own AppArmor profile for bubblewrap keeps Claude's shell sandbox from running any command, a room with the sandbox on now runs approved commands without it, tells the host how to fix it and says enforcement is partial, instead of every command failing. The docs have a new "Linux hosts" section.
- Hand off a room you host from VS Code: **MultiCode: Hand Off Room…**, **Hand off room** in the chat's **/** menu, or **Hand off…** by a name in the People panel. Choose the person, then whether their agent gets the full Claude conversation or a summary (Codex rooms hand off a summary), and confirm. **Cancel handoff** withdraws the offer until the room's state starts going to them, and the chat says whether they took the room, declined or the handoff failed. Needs a host CLI on 0.7.0 or newer; MultiCode says so if the host's CLI is older. The notifications about how it ended need the CLI this version bundles; with an older `multicode.executable` the room's own messages still say.
- Take over a room someone offers you in VS Code: the offer shows in a notification and the chat with who is offering, what comes with it and the agent's mode and sandbox. Choose **Accept…**, then a clean checkout of the same repository; the room's changes arrive uncommitted on a new `multicode/handoff-<room>` branch, and the window hosts the room from that checkout with the same invite, roles and queue. If the folder can't take the room, MultiCode says why and you can choose another one or decline. If the handoff stops after the room's state started arriving, MultiCode says the room may be saved, paused, in that checkout, and the window that opens it asks before resuming.
- A Codex room in Ask before changes or Auto-edit no longer asks twice for one command with Codex 0.179 and later. Codex runs an approved command in its sandbox first and, when the sandbox blocks it, runs it again outside the sandbox; 0.179 started asking again before that second run. MultiCode now answers that second ask as the room did when it is exactly the command the room approved, and tells the room which command is running again outside the sandbox. Anything else still asks. The policy statement now says approved commands *can* run without a sandbox, and the docs note that a command blocked partway can repeat what it did before.
- On Linux, a Codex room's policy statement no longer promises more than Codex's sandbox does there. Codex's Linux sandbox can only hide files that exist as a command starts, so a sandboxed command can create a new `.git`, `.vscode` or other protected name in a subfolder without asking, and can read a credential-like file such as `.env` that appears while it runs. The statement in Sandboxed mode now lists those names, the room is warned about both, and MultiCode still renames new protected names after each command. Codex also no longer logs a warning for every pattern in MultiCode's sandbox profile each time it starts on Linux. See "What Codex's sandbox enforces on Linux" in the docs.
- In a Claude room with the shell sandbox and allowed domains, node tools and `fetch` now reach those domains: MultiCode tells node to use Claude Code's sandbox proxy, which it ignored before. The docs also note that on macOS a sandboxed `curl` can fail to verify some https sites (curl error 60).

## 0.7.1

- Plan mode in a Claude room works with Claude Code 2.1.353 and later, which shows the plan from the plan file Claude writes rather than from its request to leave plan mode: in plan mode the agent may now write, read and change that conversation's plan file in Claude Code's plans folder, also after the room resumes, and the room sees that plan when asked to approve it. Every other file there stays out of reach.

## 0.7.0

- Save a room's conversation as a read-only HTML file for a code review or to show the session off: type `/` in the chat and choose **Save transcript**, or run **MultiCode: Save Read-Only Transcript** (`multicode share` or `/share` in the terminal). It holds the prompts, replies, commands, plans and approvals, with names and times. You can include the latest diff or hide people's names. The agent's reasoning, command output and approval details are left out, and text that looks like a key or token is redacted. The file has no scripts and works offline. Save it before the room ends.
- Cap what a room you host can spend: set **MultiCode: Set Spending Cap** (or `multicode.spendLimitUsd`, `--spend-limit`, `/spend` in the terminal) to an amount in dollars, and the queue pauses once the agent's cost estimate for the whole room reaches it. Everyone sees why; the host raises or removes the cap to carry on. The Usage panel shows what the room has spent against the cap. Meant for rooms billed per token; Codex reports no cost, so a cap there never pauses. Needs a host on this version.
- Hand off a room you host to someone in it, who hosts it from their machine and agent account from then on, with the same invite, roles and queue: `/handoff <name> full|summary` in the host terminal or `multicode handoff <name> --conversation full|summary`. You choose each time whether their agent gets the full Claude conversation (everything the agent read on your machine) or a summary; Codex rooms hand off a summary. They accept with `/accept-handoff` in `multicode join` or the terminal UI, from a clean checkout of the same repository, and get the room's changes uncommitted on a new branch. Agent and editor settings, hooks and CI files the room changed are not taken from your machine. If the handoff fails once the room's state started going to them, your host pauses the room instead of carrying it on; `multicode host --resume` takes it back. Needs both sides on this version and a relay room.
- A Claude room you host can run the project's own slash commands and skills you choose: list them in `multicode.claudeCommands` (or `multicode host --claude-command <name>`), and anyone who can prompt runs one by typing `/name` and its arguments, or by picking it from the **/** menu. Each room gets only the ones its workspace has, in `.claude/commands` or `.claude/skills`. Everyone sees their names in the People panel. MultiCode expands the command itself, so `@` in it is attached only from the workspace under the room's file policy, every tool call still asks the room, and its `allowed-tools`, `hooks` and `model` aren't applied. A Claude room now refuses any other prompt that starts with `/name`, such as `/model`, and says which commands it can run. Needs a host on this version; in the terminal UI, participants need this version too to send one.
- See who pays for a room you host at a glance: a chip by the message box shows your plan (such as **Enterprise plan**), or **API key** in orange when prompts are billed per token, and the status bar tooltip says the same for the whole room. When MultiCode finds an API key you didn't choose in **MultiCode: Select Claude Authentication**, such as `ANTHROPIC_API_KEY` in the environment, it says so as the room starts and offers **Use My Claude Plan** for your next room. In the terminal UI, per-token billing stays on the status line in yellow, and `multicode host` warns about it.
- **Add File to Prompt**, the @ file picker and opening a changed file no longer refuse files whose names start with two dots, such as `..env`.
- `multicode doctor --claude-auth subscription` now reads Claude's sign-in the way `multicode doctor` does, so a notice Claude prints before its status no longer makes it report the sign-in as unverified.
- Claude Code's warnings in the host's MultiCode log no longer carry terminal colour codes.

## 0.6.0

- Claude Code support is no longer experimental.
- Continue any of a workspace's recent conversations, not only the last one: **MultiCode: Host Room** lists the last 20 conversations with the agent you chose, each named by its first prompt, newest first. The terminal launcher (`multicode`) asks the same when you host; `multicode conversations` lists them and `multicode host --resume-conversation <id>` continues one. A Claude conversation keeps the sandbox it ran in. Conversations from before this version are listed without a name, and only the last one.
- Claude rooms need Claude Code 2.1.327 or newer (was 2.1.239): MultiCode now sends its settings for Claude Code over stdin instead of the command line, where other users of the machine could read them. An older Claude Code fails to start with a message to run `claude update`.
- Paste or drop an image into the prompt box to send it with your prompt. Up to 4 images per prompt; large ones are shrunk to fit. Only the host and the agent see an image; everyone else sees how many a prompt carried. Needs a host on this version: an older host's room says it can't take images.
- A Claude room you host can use MCP servers you choose from your Claude Code configuration: list them in `multicode.claudeMcpServers` (or `multicode host --mcp-server <name>`). Everyone sees their names in the People panel, and every call to one asks the room first. A Claude room now uses no other MCP server of yours, even ones in your own Claude Code configuration, unless `multicode.claudeProjectSettings` is on.
- **Rewind** on an older changes card restores the files to before that turn, undoing it and every later turn in one step. Files someone edited since are left alone. Needs a host on this version.
- Rewind to a prompt: hover a prompt whose turn is over and choose the rewind button. The agent forgets that prompt and everything after it, for everyone in the room, the files go back to before it, and the prompt returns to your message box to edit and send again. The rewound turns stay in the chat, dimmed and marked **Forgotten**. In the terminal UI, `/rewind` offers the same. Works in Claude rooms, and in Codex rooms with Codex 0.178 or newer; when the agent can't take its conversation back, the files still go back and the room is told the conversation was kept. Needs a host on this version.
- After an undo, rewind or discard, the agent's next prompt tells it which files room members changed, so it reads them again instead of working from what it remembers.
- Discard one change in a file instead of the whole file: open a file in the newest changes card, hover a hunk's header and choose the discard button, then confirm. The host undoes only that hunk, and refuses if the file changed since. A renamed file's changes can only be discarded whole. Needs a host on this version.
- The changes card now shows the diff of a file whose name has accented or other non-ASCII letters.
- In the terminal UI, Ctrl+V (Alt+V on Windows) attaches the image on the clipboard to your next prompt, as in Claude Code, shown as `[Image #1]` above the prompt. Works when hosting and when joining. On macOS a large image is shrunk to fit; elsewhere one too large to send is refused. Linux needs `wl-paste` or `xclip`. Needs a host on this version.
- In the terminal UI, `/rewind` lists the earlier turns that changed files, with who prompted each and how many files it changed, and restores the files to before the one you pick, after you confirm. Needs a host on this version.
- In the terminal UI, `/discard [file]` discards one change in a file: pick the file, then the change, and confirm. Needs a host on this version.
- Find text in the conversation with Ctrl/Cmd+F, or **Find in conversation** in the room menu. In the terminal UI, `/find <text>` lists the matching prompts, replies and commands.
- The terminal prompt edits by word (Option+←/→, Option+Backspace, Option+D), Ctrl+K deletes to the end of the line, and Shift with any movement selects text to delete or replace.
- Pressing Ctrl+C while the host was reconnecting to the relay no longer flashes "disconnected".
- When the agent hits a usage limit or its process stops, the room now holds the prompt queue instead of sending the next prompt into the failure. Everyone sees why the queue is paused. A rate-limit hold lifts by itself when the limit resets. When the agent doesn't say when that is, MultiCode tries the queue again after 5 minutes, then waits longer each time the limit is still there, up to an hour. The host can also resume early: type `/` in the chat and choose **Resume queue**, or run **MultiCode: Resume Prompt Queue** or `multicode resume-queue`. Codex usage-limit errors now say when the limit resets, if Codex reports it.
- A prompt now counts toward a participant's prompt limit only once the agent accepts it, and a queued prompt is credited to whoever sent it, even if they left before it ran. Before, a prompt the agent refused still used up the limit.
- The host's model and reasoning-level limits now apply to a prompt's own settings, too. Everyone sees a note when someone switches the room's model.
- Joining from VS Code no longer starts a separate process, so joiners don't need Node.js. If the room can't be joined, the error says why and offers **Try Again**.
- **MultiCode: Host Room** with no folder open offers **Open Folder**. A repository with uncommitted changes offers **Open Source Control**. If files that look sensitive, such as `.env`, would be shared, MultiCode asks before sharing them. A repository with no commits, or a folder outside Git, now gets a message that says what to do.
- When the CLI stops with an error, VS Code shows that error, with **Show Output** and **Check Setup**, instead of saying only that the session ended unexpectedly.
- `multicode doctor` without `--agent` checks whichever agent you have installed. **MultiCode: Check Setup** still checks the agent in `multicode.defaultAgent`. Both give install hints for a missing agent, and only warn about the repository, since only hosting needs one. Running it during a session no longer clears the session's output.
- `@` file mentions accept quoted paths, such as `@"docs/my notes.md"`, and paths with non-English letters. When a mentioned file isn't attached (too large, not text, a folder or link, or over the limits), everyone sees a note saying which and why.
- Hosts can replace the reviewer invite (**Invite → Replace reviewer invite**) and revoke commands allowed for the session, so they ask again (type `/` and choose **Revoke session approvals**).
- Host-only and in-room commands are hidden from the Command Palette until they apply.
- New **Get Started with MultiCode** walkthrough under **Help → Welcome**.
- The activity bar badge counts approvals and questions waiting for you, and shows only if you can answer them.
- When the chat drops older entries to keep the latest 300, it says so.
- Pressing Esc to close the `@` or command menu no longer also stops the running turn.
- If changing someone's role fails, the People panel goes back to their actual role.
- Leaving a room clears the workspace preview.
- `multicode status --session <id>` works like the positional form. `multicode join` exits with status 1 when it can't join.

## 0.5.9

- MultiCode is now tested with Codex 0.178 and Claude Code 2.1.350, so `multicode doctor` and **MultiCode: Check Setup** no longer call these versions newer than tested. Codex 0.157 and Claude Code 2.1.239 are still the oldest versions supported.
- Chat in VS Code and the terminal UI now turns text into a link only when it has a scheme, such as `https://`, or is an email address. Bare names like `example.com` or `README.md` stay plain text; `README.md` used to become a link to `http://README.md`. This comes with markdown-it 15, along with updates to chalk, commander, ink and the Claude Agent SDK.
- Choose **Invite** to collaborate, copy a reviewer invite, share a read-only browser link with or without code changes, or stop sharing. The menu shows when an active link expires and warns before a new link replaces it. **Browser guests** moved here from **Room actions**.

## 0.5.8

- The tools that upload MultiCode to the Visual Studio Marketplace and Open VSX now install from a list of exact versions kept in the repository, for every package they use. Before, each release fetched the newest versions of the packages those tools depend on, so a bad version published to npm that day could have run during a release and published a tampered extension. New versions of these tools now normally arrive through an update that waits a week after they come out and passes the same checks as any other change.
- **On Windows, MultiCode no longer runs a `git.exe`, `gh.exe` or `node.exe` it finds in the folder it works in.** Windows looks in the current folder for a program before it looks on your `PATH`, so one committed to a repository you opened in Restricted Mode, or written into a room's mirror by its host, could run when you joined a room, when a checkpoint arrived, or when the host opened a pull request. MultiCode now runs Git, the GitHub CLI and Node.js from your `PATH` only, and tells Windows not to look in the current folder for any other program it runs by name. If Codex or another program MultiCode needs isn't on your `PATH`, MultiCode now says it can't find it instead of looking in the workspace.
- **On Windows, another user on the same computer can no longer stand in for your room's host.** VS Code and the `multicode` commands control a running room through a named pipe, which was named after the room code alone. Another signed-in user who learned the code could claim that name while the room was paused, for example during a window reload, so the room couldn't resume, and could read the prompts and commands you sent it and answer them, so that `multicode end` said the room had ended when it hadn't. Each host now names its pipe from a secret only your user account can read, and VS Code and the CLI check that what answers is the room's host before they send it anything.
- After updating, a room on Windows whose host was started by an earlier version can't be controlled from the new one. VS Code and the CLI say so instead of sending it anything: reload the VS Code window, or stop the host with <kbd>Ctrl</kbd>+<kbd>C</kbd> and host again, with the new version. If you set `multicode.executable` to your own CLI, update that too. On macOS and Linux a running room from the earlier version keeps working.
- `multicode end` now says a room ended only when its host answers that it is ending the room. Any other answer, or none, ends the paused room on the relay as when no host is running, or says why it can't.
- **The shared workspace you join can no longer be swapped for another room's files.** VS Code used to file the mirror under the room ID the host sent, so a host who knew another room's code (anyone ever invited to it) could fill that room's mirror with their own files, and keep them there, before you next joined the real room. VS Code would then open those files as the real room's workspace. Each mirror's folder is now named after the room code and key in your invite and the address you connect to (the relay, or the host's address for a direct room). A room run anywhere else with the same code gets a mirror of its own and can't touch yours, even when its host has the room's key from an old invite. Only someone with the key who can also be reached at the room's own address, such as one who takes over a direct room's address on your network, still could. VS Code also no longer tells the host it is in sync when the mirror kept a later version than the one the host sent. The first time you rejoin a room after updating, VS Code downloads its workspace once more into a new folder and opens that; the old copy stays in MultiCode's storage untouched. The same happens when you rejoin a room through another address, such as after changing `multicode.relayUrl` or when a direct room's host moves to a new address.
- **Joining a room no longer puts the room token on a command line or in the MultiCode output.** VS Code and the terminal UI used to start `multicode join` with the full token, including any reviewer secret, in its command line, where other users of the same computer can read it while you are in the room, and VS Code also wrote that command line to the MultiCode output, which ends up in log files. They now pass the token in an environment variable, and the output shows the command without it. The invite a host prints in the terminal or terminal UI, and `multicode reviewer-invite`, also showed the token inside the join command, so guests who ran it put the token on their command line and npm wrote it to its log file. They now show `npx @benitolinito/multicode join` on its own and the token on the next line, to paste when it asks, as the invite VS Code copies already did. `multicode join <token>` typed in a terminal works as before. If `multicode.executable` names an older MultiCode CLI, joining from VS Code fails and the output says to update it.
- **A room no longer stalls on a special file an agent leaves in the workspace.** A sandboxed Codex command can create a named pipe, or a link to one or to a device such as `/dev/zero`, without asking the room. When MultiCode summarised the workspace's new files, or attached a file mentioned with `@`, reading one of these could wait forever or fill memory, so the turn never finished, the prompt queue stopped and the host had to be killed. MultiCode now reads only regular files there and never follows a link: a new file that is a link shows as binary in the changes list, and an `@` mention of a pipe or link is left as plain text. Lines are counted only until 16 MiB of new files have been read, so many copies or hard links of a large file can't hold up the turn either; a new file past that shows as binary. A Claude room now applies the same rules to the `CLAUDE.md` it reads when it starts: a pipe, a device or a link out of the repository there is left out. So is a link to a file the room asks before reading or never lets agents read, such as `.env`, a private key, or a credential store an environment variable keeps in the repository (a `KUBECONFIG` file there, say): a sandboxed Codex command can't read these files, but it could make the link without asking the room. A link to a file in a git directory is left out too. A link to another file in the repository, such as `AGENTS.md`, still works.
- **Stopping or pausing a Codex room now waits for Codex to exit**, and kills it if it doesn't within a few seconds. On macOS and Linux, anything Codex started that is still in its process group is stopped with it. Before, MultiCode sent Codex one stop signal and moved on. A command that detaches itself, for example with `setsid`, can still keep running after the room ends and write to the checkout: inside Codex's sandbox if it ran without approval, and as you, outside the sandbox, if the room approved it. The README says how to check for one.
- **Claude rooms no longer load the connectors on your Claude.ai account**, such as Google Drive or Notion. On a Claude.ai plan, Claude Code could connect them in a room, signed in as you, and reading their files might not have asked the room first. A repository's `.claude/settings.json` can't turn them back on. This also covers Claude Code versions older than the setting MultiCode uses for it.
- **When Codex asks the room for more access, the approval now shows every file and folder it would open up, as a full path.** Codex can name a folder by a shortcut, such as "the project folder plus `.git/hooks`". Before, the approval showed only `write: project_roots`, so a reviewer couldn't tell that allowing it would let Codex change git's hooks, and MultiCode didn't warn about the protected folder or decline a shortcut that led to its room secrets or your credentials, as it does for the same path written out. Now MultiCode works out the path first, shows it, checks it like any other, and allowing grants exactly that path. A request it can't turn into exact paths, such as a pattern that starts with a wildcard or a kind of folder Codex itself doesn't know, is declined and the room is told why.
- **When Codex asks to run a command with extra access, the approval now lists that access under the command, as full paths.** Before, the room saw only the command, so it couldn't tell that allowing it would also let the command write to, say, git's hooks, and MultiCode didn't warn about the protected folder when Codex named it by a shortcut such as "the project folder plus `.git/hooks`". Now the shortcut is worked out from the project, as Codex does, even when the command runs in another folder, so the warning and the listed paths match what allowing grants. In VS Code, the access stays listed under the command after it is allowed, so the record shows everything that was granted.
- In VS Code, each permission a Codex request asks for is listed on its own line and wraps when it is long. Before, they were joined into one line that was cut off at the panel's edge, so the last ones could be hidden. The terminal UI and `multicode join` also list them one per line.
- MultiCode no longer opens a Codex room when Codex's configuration sends approval requests to a reviewer other than the room, such as Codex's automatic reviewer. That reviewer would otherwise decide which commands may leave the sandbox without anyone in the room seeing them. The error says what to remove.
- **Codex rooms now rename a repository that a command moves into a subfolder, instead of only warning.** Codex's sandbox can't stop a command from building a folder in its temp folder and moving it into the workspace. When that folder holds a `.git`, VS Code's Git extension opens it the next time you open the workspace and runs the programs its config names, outside any sandbox. Now, after each command, MultiCode renames each new `.git`, `.vscode`, `.claude`, `.codex`, `.agents`, `.envrc` or `.gitattributes` it finds in a subfolder by adding `.multicode-quarantined-` and a random suffix, so git and VS Code don't use it, and tells the room and you which ones. A renamed `.git` folder also has its `HEAD` renamed, since git run inside it would still use it. Ones that were there when the room started are never touched. MultiCode can't tell who made a new one, so ones you make yourself during the room, such as with `git clone` in a terminal, and ones made by a command the room approved to run outside the sandbox are renamed too; rename them back once you've checked them.
- On macOS, a nested repository already in the workspace no longer lets Codex's sandboxed commands create new ones in other folders. Before, if any subfolder had a `.git` when the room started (or a `.vscode`, `.gitattributes` and the like), Codex could create more of that name elsewhere without asking, and the room showed a warning. Now only the folders that already had one are left out of the rule, so the existing copies stay usable and read-only. On Linux and Windows, and on macOS for folder names with characters other than ASCII letters, digits, spaces, `.`, `_` and `-`, for some sets of names that differ by a `-` at the same point (such as `repo-1` beside `repo1` and `repo2`), or when there are very many such folders, the warning stays, and new copies are renamed after each command as above.
- **Codex rooms also catch a repository that has no `.git` folder.** A command could run `git init --bare` on a subfolder and set `core.worktree` in its config, which makes that folder a repository that VS Code's Git extension opens and runs the programs of, though nothing in it is named `.git`. MultiCode now looks for new folders that git takes for a repository and renames their `HEAD` file, which is all it takes for git to stop treating them as one; the rest of the folder stays as it was. It doesn't look below the first level of `node_modules` and `dist` folders, or of folders with credential-like names such as `.env.backup`, so a repository made at `dist/site` isn't caught. Such folders that were there when the room started are now protected as nested `.git` folders are: they are read-only to sandboxed commands, and Codex asks the room before it changes them, even in auto-edit mode, with a warning that they are git's own data.
- If MultiCode can no longer finish looking through the workspace during a sandboxed or auto-edit Codex room (too many files, too slow, or an error), it now stops Codex's turn and switches the room to ask mode, so Codex asks before each command and file change. Before, it only stopped looking and said so, which let a command or an auto-edit file change make many files on purpose and then bring a repository in unseen. A build or install that adds many files outside `node_modules` and `dist` can also do this. Switch back once you've checked the new folders.
- Warnings in the chat, such as which folders MultiCode renamed, now show in full over as many lines as they need. Before, they were cut to one line. Hover over any other note in the chat to read all of it.

- Hosts on a supported relay can open **Room actions → Browser guests** to share a one-hour read-only link. Guests can follow the conversation in a browser. Sharing code changes is optional.
- The public relay now disconnects a connection that has stopped keeping up with the room, once about 4 MiB is waiting for it, instead of holding everything sent to it. Before, someone who stopped reading could make the relay keep a growing backlog for every message in the room. A participant cut off this way reconnects by itself and catches up. A host that falls this far behind is disconnected the same way, and the room waits for it to resume, as after a dropped connection; participants see that the host is reconnecting. The self-hosted Node relay already did this. What was waiting for a disconnected connection still takes a place in the room until it has been delivered, that connection has dropped, or 15 minutes have passed, even if the connection closed itself. So joining, stalling and leaving again and again only adds up to about one backlog per place in the room every 15 minutes. While those places are taken, someone joining is told the relay is still clearing old connections and keeps trying, instead of being told the room is full. The relay only notices a delivered backlog while the room is awake, so if the room goes quiet and sleeps first, its place stays taken for the full 15 minutes. A host whose connection was cut off this way can resume its room straight away, even when the room is full. If an earlier connection of that host was also cut off in the last 15 minutes and its backlog still takes a place, a full room refuses the resume as busy until it clears, and the host keeps trying.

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
