# Compatibility fixtures

Recorded output of earlier MultiCode versions. Tests replay it against this
tree, so a change that breaks older hosts, clients or saved state fails
before it ships. Each kind of fixture has its own directory and section
below. Tests read every kind through one reader,
`packages/protocol/src/testing/compat-fixtures.ts` (imported as
`@multicode/protocol/testing/compat-fixtures`), which resolves `sameAs` and
types each file; a test that iterates captures takes them from the manifest,
so a new capture is checked without editing the test.

## wire: golden wire fixtures

What real hosts and clients put on the wire, as sealed frames together with
their plaintext.

### Layout

- `wire/manifest.json`
  - `floor`: the oldest version this tree's host still admits.
  - `captures`, one entry per capture:
    - `label`
    - `appVersion`: `apps/vscode/package.json`'s version of the client
    - `gitSha`
    - `mode`: `process` (real binaries) or `in-process` (this tree's RoomHost and ParticipantSession)
    - `features`: what both sides supported, which decides the scenario steps that ran
    - `expect`: `accepted` or `refused-outdated`
    - `hostVersion` and `hostGitSha`, when the host came from a different checkout than the client
  - An entry `{label, appVersion, gitSha, sameAs}` stands for a capture that added nothing over `sameAs`.
- `wire/<label>/`
  - `room.json`: the room code, secret and reviewer secret.
  - `frames.jsonl`: every frame a participant connection sent or received. Fields:
    - `dir`: `h2c` or `c2h`
    - `conn` and `who`: the connection and the participant's name
    - `sealed`: the payload as base64
    - `ch` and `n`: the session channel and counter
    - `reviewerChannel`: present when the frame was sealed with the reviewer channel's key
    - `deliver`, on `h2c` frames: whether the client's session hands the message on (its own channel, or a broadcast after its admission)
    - `plaintext`
  - `relay.jsonl`: every relay control (text frame) on both sides, and each connection's close (`code`, `reason`, and which end closed). On participant connections, `outcome` records how the client reacted:
    - `fatal`: it gave up
    - `routine`: it reconnected without showing anything
    - `reconnected`: it reconnected and showed the reason
    - `left`: the participant closed the connection itself
  - `digests.json`, only with the `digest` feature: each `decisionDigest` a client sent, with the request it answered.
  - `status.jsonl`, process mode only: the host's status events from fd 3.

The secrets in these files are throwaway. They belong to rooms on a loopback
relay that existed only for the capture, and they grant nothing.

### The captures

| Label | Host | Client | Features |
| --- | --- | --- | --- |
| `0.4.18` | v0.4.18 CLI | v0.4.18 RoomClient | none |
| `0.4.18-client-head-host` | this tree's CLI, at `hostGitSha` | v0.4.18 RoomClient | `pause-resume` |
| `head` | this tree's RoomHost (in-process) | this tree's ParticipantSession | `reviewer-invite`, `digest` |
| `0.5.0` | 0.5.0 CLI | 0.5.0 RoomClient | `reviewer-invite`, `digest`, `pause-resume` |

In process mode, participants run the client checkout's RoomClient and send
the hello its VS Code extension sends: a git `author`, an explicit
`requestedRole` and every protocol capability that version knows
(`packages/e2e/src/compat/old-client.ts`).

The scenario lives in `packages/e2e/src/compat/scenario.ts`. Bob joins as a
viewer and is granted prompter. Grace becomes a reviewer, through the
reviewer invite when both sides support it and otherwise with `/grant`.
Then, in order:

1. a `say` turn
2. a turn after a file changed, which produces a diff and a checkpoint; Bob downloads the checkpoint and acknowledges it
3. an approval: Bob's answer is refused, Grace's is accepted, with a digest when both sides have `digest`
4. an interrupted turn
5. a prompt limit, which Bob has already used up
6. with `pause-resume` only: a SIGTERM pause and a resume
7. Carol joins late and gets the history
8. Ctrl+C ends the room

The in-process capture publishes every `AgentEvent` variant, the Claude-only
ones included, and sends every client message.

### What the tests check

- L1, `packages/protocol/src/compat.test.ts`:
  - every frame opens to its recorded plaintext
  - every challenge is session version 3
  - every hello passes `acceptHello` with the recorded reviewer status and a verified rejoin key
  - every client message parses
  - recorded digests equal `decisionDigest` of the request
- L2, `packages/cli/src/room/room-host.compat.test.ts`: a new RoomHost admits each old client's hello, rebuilt for a new challenge, with the same roles. A reviewer who proved a v1 reviewer invite proves the capture's again. It then replays the old client messages: prompts are queued, the interrupt is accepted, a reviewer's approval never reaches the agent (refused with an upgrade message without a digest, and as not open with one, since this host never made the request), and the non-reviewer's approval is refused.
- L3:
  - `packages/cli/src/session-model.compat.test.ts` and `apps/vscode/src/chat-model.compat.test.ts` fold each participant's delivered messages and check the scenario's outcome
  - `packages/room-client/src/compat.test.ts` replays every recorded close and relay notice, and requires the client to react as it did at capture time. A fatal end stays fatal, and a routine reconnect stays silent.
- Freshness, `packages/e2e/src/compat/wire-freshness.test.ts`:
  - every shape the in-process scenario produces today (`dir:type[/eventType]:keyPath`, with free-form `details`, `preview` and `answers` left out) must appear in a committed capture
  - some capture must have the current `apps/vscode/package.json` version
  - each capture must be at most 512 KB
  - a capture below the floor must be `refused-outdated`, and one at or above it `accepted`; below the floor, only captures of the newest such version may remain
  - every capture has its files, every `sameAs` points at a capture with files, and no directory is missing from the manifest

### Capturing

Build this tree first (`npm run build`), then:

```sh
# This tree, in-process. Rerun after changing a message, an event or the room host.
npm run compat:capture -- --in-process

# A release, as both host and client.
npm run compat:capture -- --label 0.4.19 --old-ref v0.4.19

# An older client against this tree's host.
npm run compat:capture -- --label 0.4.18-client-head-host --client-ref v0.4.18
```

`--old-ref` and `--client-ref` extract the ref with `git archive` into a
temporary directory and run `npm ci --ignore-scripts` and
`npx tsc -b packages/cli packages/room-client` there, so this checkout and its
git state are never touched. `--host-root` and `--client-root` take a checkout
that is already built. With `--same-as-if-unchanged`, a capture that adds no
shape or hello field over the previous one is recorded as `sameAs`.

When to capture:

- **On a release bump.** The freshness test fails until the manifest has a capture with the new `appVersion`. Capture the release with `--old-ref` once its tag exists, or with `--host-root .` and `--client-root .` in the release PR.
- **On a wire change.** When the freshness test lists new shapes, rerun the in-process capture and commit the result.

### Retention

Raising `floor` is an explicit manifest edit. Make it in the same change
that adds the relay's and host's outdated-client message. In that change:

- delete the captures whose `appVersion` is below the new floor
- keep the newest of them, with `expect: "refused-outdated"`, as proof that the host refuses it

The freshness test fails while a capture below the floor is still
`accepted`, or a capture at or above it is `refused-outdated`.

## room-state: saved-room fixtures

What a host leaves on disk when it pauses (SIGTERM or SIGHUP) or crashes, so
that a restarted host carries the room on. Every build must load and resume
every fixture here: a change to `SavedRoom`, `RoomHostSnapshot`,
`TurnHistorySnapshot`, the session marker or the checkout lease must keep
them resuming, or ship a migration (`room-state-schema.ts` says how).

### Layout

- `room-state/v<n>/`: one directory per room-state format version, the one the file was written as. A build writes the lowest version that holds the room (`roomStateFileVersion`): v2 only for a room with a Claude sandbox, v1 otherwise.
- `room-state/v<n>/<writerSha>-<scenario>/`, named by the commit of the build that wrote it (the first 12 characters):
  - `room-state.json`: `~/.multicode/sessions/<roomId>/room-state.json`
  - `pointer.json`: the checkout's pointer, `~/.multicode/rooms/<sha256 of the checkout path>.json`
  - `session-marker.json`: `~/.multicode/sessions/<session id>/.multicode-session.json`
  - `lease.json`: `<git common dir>/multicode/checkout-lease.json`. Only where the writer left one: a clean pause releases it, a crash does not.
  - `files.json`: the git objects and checkout the room refers to, so they can be rebuilt:
    - `trees`: each tree's files (UTF-8 text, mode 100644), by placeholder
    - `commits`: tree, parents and message, parents first
    - `refs`, and `head`, the ref HEAD points at
    - `worktree`: the checkout as the room left it, uncommitted changes included
  - `meta.json`:
    - `appVersion`: `apps/vscode/package.json`'s version at capture time (informational: the label is the writer commit, since a format can exist between releases)
    - `writerSha`, and `dirty` when that tree had uncommitted changes
    - `scenario`, and `mode`: `process` (the real host binary) or `in-process` (this tree's RoomHost, TurnHistory and RoomTranscript)
    - `rejoinIdentities`: each participant's fixed Ed25519 rejoin key (PKCS#8 DER, base64), so a test can come back as them
    - `expect.undoTarget`: the turn an undo would revert after the writer's build restored the room

Machine-specific values are placeholders. A placeholder that is a whole JSON
string becomes the value's JSON (`"{{PID}}"` becomes a number); one inside a
string becomes its text.

| Placeholder | Value when materialized |
| --- | --- |
| `{{WORKSPACE}}` | the checkout's real path |
| `{{HOME}}` | the temporary HOME |
| `{{SESSION_DIR}}` | `<HOME>/.multicode/sessions/<SESSION_ID>` |
| `{{LEASE_PATH}}` | the lease's path in the git common directory |
| `{{CODE}}`, `{{ROOM_ID}}` | the room code, and the code without its dash |
| `{{SESSION_ID}}` | the room ID as the workspace package sanitizes it (lower case) |
| `{{SECRET}}`, `{{REVIEWER_SECRET}}` | the room secret and reviewer invite secret |
| `{{RELAY_URL}}`, `{{RESUME_TOKEN}}` | the relay and the room's resume token |
| `{{PORT}}` | a `--local` room's port |
| `{{PID}}` | the pid of a child process that has exited, so no process has it |
| `{{ALIVE_AT}}`, `{{CREATED_AT}}` | now (milliseconds, and ISO 8601) |
| `{{NONCE}}` | the lease nonce, shared by the marker and the lease |
| `{{BASE_COMMIT}}`, `{{COMMIT_n}}`, `{{TREE_n}}` | the IDs of the objects built from `files.json` |

`packages/cli/src/room/compat-fixtures.ts` materializes a fixture into a
temporary HOME and repository (with no system or user git config): it builds
the trees and commits from `files.json`, substitutes whatever IDs result, and
writes each file where the CLI and the workspace package look for it.

The secrets in these files are throwaway: rooms on a loopback relay, or no
relay at all, that existed only for the capture. They grant nothing.

### The scenarios

| Scenario | Mode | What it holds |
| --- | --- | --- |
| `minimal-relay` | process | a relay room with one participant, paused with SIGTERM |
| `local-public-url` | process | a `--local` room with `--public-url`, paused |
| `pause-rich` | process | a reviewer by invite, a revoked reviewer, a queued prompt with a model and effort, prompt records with an author, a prompt limit, an undone turn, a turn still running with an open approval, a diff; paused |
| `crash-mid-turn` | process | the last periodic save of a host killed with SIGKILL mid-turn, and the lease it never released |
| `maximal` | in-process | every optional field, including `agent.permissionMode` and Claude-only ones the fake Codex never produces: `agent.mode`, `agent.claudeSandbox` (so it is written as v2), `agent.conversation`, turn costs (`usage[].costUsd`), a question and its answer |
| `reviewer-keys` | in-process (hand-built from `minimal-relay`) | v2 reviewer invites: `reviewerKeys` (public keys only) and no `reviewerSecret`, as this build saves a new room |

### What the tests check

- `packages/cli/src/room/room-state.compat.test.ts`, for every fixture:
  - it loads as `ok` with no repairs (an older version's fixture reports that it was migrated, as `migratedFrom`)
  - `new RoomHost({ restore })` keeps the epoch, the returning people's IDs and roles, and the queue, and numbers on from at least the saved `seq` plus `restoredSeqGap`
  - a late joiner's replay ends each turn that was running with an interrupted `turn.completed`
  - each participant in `rejoinIdentities` gets their ID and roles back
  - `TurnHistory.restore` gives `expect.undoTarget`
- Freshness, in the same file:
  - `parseSavedRoom` reads each fixture through a recording proxy; every key path the schema reads (array positions as `[]`, transcript message bodies left out) must be present in some fixture, and every array it reads must be non-empty in some fixture. With the compile-time guard in `room-state-schema.ts` (interface ⇔ schema), a new field fails here until a fixture holds it.
  - `v<currentRoomStateVersion>` must have a fixture
  - the session marker's and lease's keys must equal those a host writes today (`prepareDirectHostedWorkspace` in a temporary repository)
- `packages/e2e/src/saved-room-resume.test.ts`, for every process fixture: a relay room is opened with a raw host socket and dropped, the fixture is materialized with its code and resume token (or a free port for `--local`), and this build's `multicode host … --resume --resume-room-only` must report `invite` with `resumed: true`, give each returning participant their ID and roles, and resume the fake Codex on the saved thread.

### Capturing

Build this tree first (`npm run build`), then:

```sh
# Every scenario.
npm run compat:capture -- room-state

# One scenario (repeatable).
npm run compat:capture -- room-state --scenario maximal
```

`compat:capture` without `room-state` runs the wire capture above.

When to capture:

- **When the format grows.** The freshness test fails with `room-state format grew` and lists the paths; capture the scenario that holds them (usually `maximal`) and commit the new directory. Leave older directories as they are: they are what earlier builds wrote.
- **When the format version is bumped.** Capture every scenario whose room the new version holds (the capture files each one under the version it was written as), and keep the old version's fixtures: the migration must still resume them.

### Retention

The fixtures are frozen. Deleting one is an explicit decision, allowed only
for formats below a documented floor (the oldest saved state this tree still
resumes; there is none yet, so every fixture stays). Record the floor here and
note the deletion in the CHANGELOG in the same change.
