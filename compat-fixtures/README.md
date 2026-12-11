# Compatibility fixtures

Recorded output of earlier MultiCode versions. Tests replay it against this
tree, so a change that breaks older hosts, clients or saved state fails
before it ships. Each kind of fixture has its own directory and section
below.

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
- L2, `packages/cli/src/room/room-host.compat.test.ts`: a new RoomHost admits each old client's hello, rebuilt for a new challenge, with the same roles. It then replays the old client messages: prompts are queued, the interrupt is accepted, a digest-less approval from a granted reviewer is accepted, and the non-reviewer's approval is refused.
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
