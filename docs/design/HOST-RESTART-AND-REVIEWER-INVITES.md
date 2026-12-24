# Rooms that survive a host restart, and reviewer invites

Follow-up to `LIVE-SESSIONS-PLAN.md`. Two deferred items were judged worth doing; rewind and MCP stay deferred.

## Problems

1. **A host restart ends the room.** The 10-minute away window only covers the host's *connection* (lid closed, Wi-Fi change). If the host *process* goes away, the room is gone: everyone needs a new invite, history is lost, approvals rights are lost. The process goes away more often than it sounds:
   - **VS Code window reload or quit.** `dispose()` sends SIGTERM, which ends the room. Extension updates require a reload, and publishing is now automatic, so this will happen more.
   - Closing the terminal tab (SIGHUP) ends the room.
   - Crashes, OOM kills, `systemctl restart`, a server reboot.
   And after a crash the host can't even start a new room in the same checkout: `prepareRoom` refuses a dirty working tree, and the agent's edits make it dirty.
2. **A headless host can't hand out approval rights.** Joiners get viewer + prompter. On a server, every approval waits until someone SSHes in and runs `multicode grant <name> reviewer`.

## Design: resumable rooms

### What ends a room, what pauses it

| Event | Today | New |
|---|---|---|
| Ctrl+C in the host terminal, VS Code **Stop**, `/quit` | ends room | ends room (unchanged) |
| SIGTERM (VS Code reload/quit, `systemctl stop/restart`) | ends room | **pauses**: state saved, relay socket closed with 4001 "The host is restarting", room waits 10 min |
| SIGHUP (terminal closed) | ends room | **pauses** |
| crash / kill -9 / power loss | room waits 10 min, then dies; can't be resumed | room waits; **can be resumed** from the last periodic save |

Close code 1000 is what tells both relays to end a room; any other close starts the away window. No relay change is needed.

### Room state on disk

`~/.multicode/sessions/<roomId>/room-state.json` (directory 0700, file 0600; the session directory already holds `room-secret`), plus a per-workspace pointer `~/.multicode/rooms/<sha256(realpath)>.json → { roomId }`.

Contents: version, roomId, code, secret, transport (`relay` + URL + resume token, or `local` + listen/port/publicUrl), reviewer secret, agent provider + thread ID, host name, base commit, checkpoint sequence + parent commit, transcript (epoch, next seq, entries), returning participants (rejoin key → id + roles), queued prompts, usage, prompt records (PR credit), prompt limit, undo history (turn records: before/after tree IDs, author, undone), `savedAt`.

- Written atomically (temp file + rename), debounced to once every 2 s while anything changed, and synchronously-as-possible on pause.
- **Deleted when the room ends** (explicit stop, relay says the room closed, resume refused). Expired states (older than the away window plus a minute) are pruned by the next `multicode host` on that machine. So a transcript never outlives its room or reaches a room with different people.

### Resuming

`multicode host --resume` already means "continue the previous agent conversation". It now means: **continue the previous room if it is still open; otherwise continue the conversation in a new room.** One flag, works for systemd units (`ExecStart=multicode host --resume …`), tmux, and VS Code.

On resume, the host:
1. Loads the state, checks it is within the window, that the checkout's repository root matches and HEAD equals the saved base commit. Otherwise it falls back to a new room and says why.
2. Re-acquires the checkout lease (the old one is stale: its pid is dead) and reuses the session directory. It does **not** require a clean tree; the changes are the room's.
3. Resumes the relay room with the saved resume token (`t: "resume"`). If the relay refuses (room closed), deletes the state and falls back to a new room (the dirty-tree check then applies, with a message explaining why).
4. Kicks every connection the relay still has with "The host restarted; reconnecting you" (added to the clients' routine close reasons). Their sessions belonged to the old process. Clients reconnect within 5 s.
5. Restores the transcript with the **same epoch** and `nextSeq = saved + 1_000_000`, so a client that saw messages after the last save asks for `after: n` and never gets a reused seq. Clients that reconnect get only the gap; newcomers get everything kept.
6. Restores rejoin identities, so returning people keep their ID and roles (reviewers stay reviewers).
7. Appends a synthetic `turn.completed` with status `interrupted` for a turn that was running, which also clears its open approvals for every client and in replay.
8. Restarts the agent with the saved thread ID (Claude `resume`, Codex `thread/resume`).
9. Continues checkpoint numbering from the saved sequence and forces a fresh checkpoint, so mirrors (which ignore sequences they've passed) pick it up.
10. Re-queues saved queued prompts; restores usage, prompt records, limit, undo history (tree objects live in the repo's object store).

Local (`--local`) rooms: same state; the host listens on the same port again and clients, which keep retrying, reconnect.

Starting `multicode host` **without** `--resume` while a paused room exists: the old room is closed properly (a resume with `end: true`, which the relay ends without taking a slot on the host's network; a relay that predates it resumes the room and the host closes it with 1000. Either way participants hear "The host ended the room" at once and the relay's per-IP room slot frees), its state deleted, and a new room starts as today. If the relay can't end it, its state is kept so `multicode end` can try again. The error for a dirty tree mentions `--resume` when a paused room exists.

### VS Code

- Keeps sending SIGTERM on dispose, which now pauses.
- The workspace handoff it already stores gains the host launch arguments (no secrets). On activation, if the handoff is a host room, it restarts the host with `--resume` automatically (credentials come from `prepareHost`, which is non-interactive when already set up), and shows "Resumed your MultiCode room" with an **End room** action. If the room can't be resumed the CLI starts nothing new (`--resume-room-only`), and the extension clears the handoff and shows the normal start screen.
- The resume quick pick ("Continue previous conversation") passes `--resume` as now, and so also picks up a paused room.

## Design: reviewer invites

- The host generates a second secret. The **reviewer invite** is `CODE.secret.reviewerSecret`. Older clients parse only the first two parts, so for them it is an ordinary invite.
- `reviewerKey = HKDF(reviewerSecret, code, "multicode/v3/reviewer")`. The hello carries `reviewer: { proof }`, `proof = HMAC(reviewerKey, "multicode/v3/reviewer\0" + challenge + "\0" + sid)`.
- **The reviewer's own channel is keyed by the reviewer secret.** After the hello, both directions of `p:<sid>` / `d:<sid>` are sealed with `HKDF(reviewerKey, challenge‖sid, "multicode/v3/reviewer-channel")`. This is the part that closes the gap that cut the feature last time: every invitee shares the room key, so an invitee who can see traffic (for example one who also runs the relay) could inject frames into anyone's channel. They can't derive a reviewer channel key without the reviewer secret, so they can't send approvals as a reviewer. Broadcasts stay on the room key, signed by the host ([HOST-IDENTITY.md](HOST-IDENTITY.md)).
- A verified proof admits the connection as viewer + prompter + reviewer, and the rejoin record remembers it.
- An older host strips the unknown `reviewer` field and seals `session.accepted` with the room key; the client sees that and carries on as an ordinary participant.
- Revoking: `/revoke <name> reviewer` works as today, but the person could rejoin with the invite. `multicode reviewer-invite --new` (and `/reviewer-invite new` in the host terminal) rotates the reviewer secret; existing reviewers keep their role through their rejoin identity unless revoked.
- Shown: the CLI host prints the reviewer invite on its own line, labelled ("can also approve commands and undo turns; share only with people you trust"). VS Code: the host's invite menu gains **Copy reviewer invite**. `multicode reviewer-invite` prints it on the host machine (for systemd hosts, alongside the journal).
- Saved in the room state, so it survives a restart.

Manually granted reviewers (`grant`) keep using room-key channels; the docs recommend reviewer invites for untrusted networks.

## Not doing

- Persisting in-flight turns (the agent's own resume handles the conversation; the running turn is marked interrupted).
- A detached daemon that outlives VS Code (pausing + auto-resume gets most of the benefit for a fraction of the risk).
- Per-connection ECDH for every participant (only reviewers gain privileges worth protecting from fellow invitees).
- Conversation rewind, MCP: unchanged.

## Verification

- Unit: state round-trip, atomic write, expiry pruning, seq skip-ahead, synthetic interrupted turn, kicked stale connections, reviewer proof/channel keys (wrong secret, replayed proof, old host fallback, injected room-key frame on a reviewer channel rejected), invite parsing (2 and 3 parts), rotation.
- Integration: host on a local relay, a participant with history, `kill -TERM` the host, `multicode host --resume`, the participant reconnects with the same ID and roles and sees only the gap; same with `kill -9`.
- Reviewer: join with a reviewer invite, approve a command; join with the plain invite, approval refused.

## Status

Implemented (uncommitted at the time of writing). Two reviews of this plan (security; product and feasibility) changed it before any code was written:

- The reviewer proof binds the challenge, session ID, rejoin key and name, so it can't be replayed or moved to another identity, and the reviewer channel key is derived from the same binding.
- Approvals carry a digest of the request they answer (canonical JSON, SHA-256), required on reviewer channels, so a fellow invitee who can read room-key traffic can't show a reviewer a doctored request.
- State is saved with the bumped transcript seq and checkpoint sequence *before* the relay reconnects, so a second crash can't reuse either.
- **Stop** in VS Code and Ctrl+C end the room; only SIGTERM/SIGHUP and crashes pause it. VS Code's fallback kill is SIGKILL, not SIGTERM.
- Pause close code is 4020 (4001 was taken).
- The workspace resume checks that the saved base is an ancestor of HEAD rather than equal to it, accepts a dirty tree, and clears a stale lease and `daemon.sock`.
- Inherited relay connections are kicked non-fatally; both relays support `fatal: false`, and clients also treat the routine kick reasons as non-fatal so they work against a relay that hasn't been redeployed.
- The reviewer invite isn't printed when stdout isn't a terminal (journald).

Verified end to end against a local relay with a Codex host: reviewer invite, SIGTERM pause and resume, `kill -9` and resume (checkpoint versions 1002 then 2003), `multicode end` on a paused room, `--resume-room-only` with nothing paused. Not yet verified live: the VS Code reload flow, and the Worker relay's conformance run under `wrangler dev`.

Found along the way and fixed: an idle room republished its workspace every two seconds; host-machine commands didn't find a relay room by checkout (room ID case); the resync kick after a host reconnect was fatal to participants.
