# Changelog

All notable changes to the MultiCode VS Code extension are documented here.

## Unreleased

- **Reloading the window no longer ends your room.** Reloading VS Code, quitting it, or an extension update pauses a room you're hosting instead of ending it: the relay keeps it open for 10 minutes, and the next window picks it up (by itself right after a reload, or with **Resume Room** later on), with the same invite, conversation, roles, and queue. Participants reconnect on their own. A turn that was running is marked interrupted; the agent continues the same conversation. **Stop** still ends the room at once. The same works from the terminal: closing it, `systemctl restart` or a crash pauses the room, and `multicode host --resume` carries it on.
- **Reviewer invites.** **MultiCode: Copy Reviewer Invite** (also offered after **Copy invite**) copies an invite whose holder can also approve commands and undo turns, so a host on a server no longer has to grant reviewers from a shell. Reviewers get a channel of their own and each approval names exactly the request it answers, so another invitee can't approve in their name or show them a doctored request. `multicode reviewer-invite --new` replaces it.
- An idle room no longer sends everyone an update every two seconds.
- `multicode status`, `prompt`, `undo` and the other host-machine commands find a relay room from its checkout again, without `--session`.
- A participant asked to reconnect by the host (to catch up after the host's connection dropped) no longer leaves the room instead.
- **Hosting needs a trusted folder.** In Restricted Mode, **Host** and **Resume Room** ask you to trust the folder first, because hosting runs an agent with the folder's code. Joining and watching still work without trust. If a host's checkpoint changes files such as `.vscode/`, `.devcontainer/`, `.envrc` or CI workflows in a trusted mirror, you get one warning with **Review Changes**.
- `multicode --version` and `multicode doctor` now report the real MultiCode version (the same as the extension).
- Checkpoints are faster in large repositories, and the host notices changes more reliably when file watching fails.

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
