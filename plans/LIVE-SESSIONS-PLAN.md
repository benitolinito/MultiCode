# MultiCode: the live-session plan

Draft 1, 2026-12-09. To be reviewed before implementation.

## Decision

MultiCode is a **live-session** tool: several people steering one coding agent together, at the same time. Pairing, mob sessions, reviewing an agent's work as a team, onboarding someone onto a codebase. It is not an async or background agent service (Claude Code on the web, Codex cloud, Cursor background agents and Devin own that, and they are backed by the model vendors).

Consequences:

- The engine comes from the vendors' SDKs (Claude Agent SDK, Codex app-server). Anything they already do (tools, context, compaction, todo lists, sessions, checkpoints) is shown in the room, not rebuilt.
- The product is the room: shared queue, roles, approvals, attribution, the encrypted relay, the workspace mirror. Effort goes here.
- The interface follows Claude Code's conventions where users already know them, and draws only what the engine reports.
- "Live" has to survive real life: a late arrival, a dropped connection, a closed laptop lid, a host restart. Today none of these keep the conversation.
- Teams that want a room to outlive a laptop can host from a machine that stays on (a dev server, a VM, a Codespace). MultiCode does not run compute for anyone.

Pricing is out of scope for now.

## Problems this plan fixes (verified in the code)

1. **Late joiners see an empty conversation.** `room.welcome` carries the queue, participants and the latest diff, but no transcript (`packages/cli/src/room/room-host.ts`, `admit`). Anyone who arrives after the first prompt has no idea what happened.
2. **A reconnect silently loses everything said while away.** Clients keep their own timeline across reconnects, but events broadcast during the gap are never re-sent.
3. **Closing the lid ends the room.** The relay gives a disconnected host 30 seconds (`HOST_RESUME_WINDOW_MS`) before closing the room for everyone. Sleep, a Wi-Fi switch or a train tunnel all exceed that.
4. **A host restart starts from scratch.** Claude can continue its previous conversation (`--resume-claude`), but the new room's participants see none of it, and Codex can't continue at all, although its app-server supports `thread/resume`.
5. **A headless host can't hand out approval rights.** People who join get viewer and prompter only. On a server with nobody at the host terminal, every command waits until someone runs `multicode grant <name> reviewer` from a shell on that machine. Granting by name would be unsafe: names are self-asserted, so anyone with the invite could call themselves "Grace".
6. **Undo only reaches the most recent turn.** `workspace-actions.ts` refuses anything but `lastCompletedTurnId`.
7. **Codex rooms lack /compact**, although Codex has `thread/compact/start`.
8. **The positioning doesn't say any of this.** README and PRODUCT.md describe features, not the job.

## Review outcome

Three reviews (product, technical feasibility, security) changed the plan. The revised plan below supersedes draft 1.

- **Added, first:** stable identity across reconnects. Every reconnect used to give a person a new ID and reset them to viewer + prompter, so a reviewer lost approval rights on any Wi-Fi blip. Clients now keep an Ed25519 key pair for the life of their room connection and sign each handshake; the host gives a verified returning key back its ID and roles. Only the public key travels, so another invitee who can read handshakes cannot impersonate anyone.
- **Replay sends only the gap.** Transcript entries carry `seq` and `at`; a reconnecting client asks for what came after the last entry it saw; a newcomer gets everything kept. The terminal UI can't erase printed lines, so a full rebuild was never an option there. No new hello capability enum value (older hosts reject unknown ones and kick the client): the hello gets an optional `history` field that older hosts strip.
- **Replay is small and loud.** About 1.5 MiB kept, oldest turns dropped first; only the latest workspace diff is kept. Unresolved approvals and questions are never dropped, and after a replay they raise the normal "decision waiting" alert.
- **Cut for now:** reviewer invites (sharing the room key means another invitee on the network path could take reviewer rights; it needs its own channel keys) and persisting the transcript to disk (it would carry command output into a later room with different people). Headless hosts grant reviewer once; stable identity keeps it.
- **Away window: 10 minutes, not 15,** because rooms whose host crashed count against the 5-rooms-per-IP limit while they wait. A host that stops normally still closes its room at once.
- **Codex `/compact` is gated on an adapter capability**, not on the provider name, so a new client in a room hosted by an older CLI doesn't send the literal text to Codex.
- **Undo target is announced by the host**, skipping turns that changed nothing or have no snapshot; the confirmation names every turn and its author.
- **Docs last**, once the resilience work ships.

## The plan

### 1. Say what MultiCode is (docs)

- README: open with the live-session job ("Pair and mob program with one coding agent, live"), who it's for, and what it is not.
- PRODUCT.md: add the live-session decision to Product Purpose and Positioning, plus a principle: "Live means it survives real life."
- Website hero copy: same framing, if it currently says otherwise.

### 2. Everyone sees the whole conversation (transcript replay)

Host side (`RoomHost`):

- Keep a bounded **room transcript**: the `RoomServerMessage`s that make up the conversation (`prompt.started`, `prompt.steered`, `agent.event`, `workspace.diff`, `agent.interrupt.requested`, `workspace.action.applied`).
- Compact as it goes: drop `agent.message.delta` and `agent.reasoning.delta` once the matching `*.completed` arrives, and drop `command.output` / `tool.output` once the command or tool completes with its output. A finished turn then costs about what its final text costs.
- Cap it by bytes (around 4 MiB) and drop whole oldest turns first; when something was dropped, the replay starts with "Earlier conversation not shown".
- After `room.welcome`, send the transcript as `room.history` messages: `{ type: "room.history"; messages: RoomServerMessage[]; done: boolean }`, split so each sealed frame stays under `maxSealedPayloadBytes`.
- `room.welcome` gets `history: true` when a history stream follows, so clients know to rebuild.

Client side (VS Code `ChatModel`, CLI `session-model`):

- On a welcome that announces history, rebuild the timeline from the replay instead of appending to what is there. That fixes late joiners and reconnects at once.
- Replayed messages go through the same handlers with a `replaying` flag: no notifications, no bells, no flashes, no "your prompt started" alerts, no auto-scroll jumps.
- Old clients ignore `room.history` (unknown types are already dropped by the schema); keep that behaviour and add a protocol capability `history-v1` so the host only streams to clients that render it.

### 3. Rooms survive a closed lid and a restart

- **Longer away window.** Raise the relay's host-away window from 30 seconds to 15 minutes (Cloudflare Worker config and the Node relay default). Participants already see "Host is away"; make the wording say the room will wait and for how long. Check the host's own reconnect loop keeps retrying for the whole window (it currently gives up after its own attempts).
- **Persist the transcript on the host.** Write the compacted transcript to `~/.multicode/rooms/<workspace-key>/transcript.jsonl` (the host's own machine, alongside the agent's own session files; mode 0600). On a resumed conversation, load it so the new room's replay includes the earlier one, with a "Continued from an earlier room" divider.
- **Codex resume.** Record Codex's thread ID per workspace (as `claude-session.ts` does for Claude), resume with `thread/resume`, and generalise `--resume-claude` to `--resume` (keep the old flag as an alias). VS Code's "continue the previous conversation" offer covers both agents.

### 4. Hosting from a machine that stays on

- **Reviewer invites.** The host gets a second token for people trusted to approve: `<room-token>.<reviewer-secret>`. A participant who joins with it proves the reviewer secret inside the encrypted hello (an HMAC over the session challenge, never the secret itself) and is admitted as viewer + prompter + reviewer. The relay never sees it; the ordinary invite still works and still grants prompter only. VS Code's Copy invite gets "Copy reviewer invite" for the host; `multicode host` prints both; `--reviewer-invite` / a setting turns it on (off by default, so nothing changes for existing rooms).
- **Docs: host from a server, VM or Codespace.** `tmux` or a `systemd` unit (closing an SSH session sends SIGHUP, which stops the room), the non-interactive flags (`--claude-auth`, `--accept-plan` where relevant), how to grant reviewers, and how the host operator can still use `multicode status|grant|undo` on that machine.

### 5. Undo more than one turn

- Keep MultiCode's own snapshots (they protect files someone edited after the turn, which the SDK's `rewindFiles` does not, and they work for Codex).
- Allow undoing turns in reverse order: the undo target becomes the most recent turn that is not yet undone, repeatedly. Each turn's card offers Undo only when it is that target.
- Files only; the conversation is not rewound (the agent re-reads files before editing). Say so in the confirmation.

### 6. Codex /compact

- Map `/compact` to `thread/compact/start` for Codex and enable it in both clients.

### 7. Reach

- Publish the VSIX to Open VSX from the release workflow, so Cursor and Windsurf users can install it. Needs an `OVSX_PAT` repository secret, which only the owner can add; the step is skipped without it.

## Not doing now

- Pricing changes.
- A managed cloud runner.
- MCP servers (wait until teams ask), image paste, single-hunk reject.
- Telemetry (needs a privacy decision from the owner first).
- Conversation rewind (`resumeSessionAt`, `thread/revert`).

## Order and verification

1 → 2 → 3 → 4 → 5 → 6 → 7. Each step lands with tests in the existing Vitest suites (`room-host.test.ts`, `chat-model.test.ts`, `session-model.test.ts`, adapter tests, relay conformance), `npm run typecheck`, and a manual check where a UI changes.

## Implementation status (2026-12-09)

Done:

- Stable identity across reconnects (`rejoin` in the hello, Ed25519; `RoomHost.returning`).
- Transcript replay: `packages/cli/src/room/transcript.ts`, `room.history`, gap replay via `history: { epoch, after }`, replay at original times in both clients, open-decision alerts after replay.
- 10-minute host-away window in both relays with `waitMs`; the host retries for the whole window and asks participants to reconnect after it resumes, so each catches up exactly.
- Codex resume (`thread/resume`, `excludeTurns`), `--resume` for both agents (`--resume-claude` kept), VS Code offer for both.
- Codex `/compact` (`thread/compact/start`), gated on `AgentCapabilities.compaction`.
- Newest-first multi-turn undo with a host-announced target (`workspace.undoable`) and the prompter's name in the confirmation.
- Open VSX publishing (skipped until `OVSX_PAT` exists) and Marketplace publishing through Trusted Publishing (GitHub OIDC, no token).
- README positioning, server/Codespace hosting section, PRODUCT.md principles, CHANGELOG.

Verified live: a Codex host on a local relay, one prompt, then a late terminal joiner printed the prompt, reply, workspace changes and turn end in order.

Still deferred: reviewer invites, transcript persistence on disk, persisting the relay resume token across host crashes, conversation rewind, MCP.
