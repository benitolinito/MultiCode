# @multicode/relay

The forwarding relay for MultiCode rooms. The host opens a room and the relay passes end-to-end encrypted frames between the host and its participants. It enforces connection, rate, and size limits, holds a room for 10 minutes while the host reconnects (telling participants how long it will wait), and never sees room content.

What it does to keep one network or stalled connection from taking the relay or a room from everyone else:

- It can tell from the shape of the handshake when the host has admitted a connection: the host sends it a challenge, it answers, and only one that holds the room key gets another frame. Until then a connection gets no broadcasts and may send 32 KiB.
- A room has a limit on participants, not one per network, as a whole office may share an address. In a full room a new connection takes the place of the longest-waiting one the host has not admitted, from the network that has the most of them; a network takes one of its own only after 5 seconds. If there is none to take yet, the new one is refused as busy (`4013`) and retries; a room full of admitted people refuses with `4007`.
- One network may connect to a room 64 times in a burst, then twice a second.
- Rooms are counted per network, and an IPv6 /48 may have four times as many as one network. When the whole relay is full, a new room gets the slot of one whose host has been away for a minute with nobody connected.
- A host resuming with `rotate: true` gets a new resume token. The earlier ones work until it says it saved the new one (`token-saved`) or resumes with it, and never after.

The Cloudflare relay follows the same rules, which are in `packages/protocol/src/relay-rules.ts`, except those for a full relay: there every room is on its own.

This is an internal package of the MultiCode monorepo and is not published to npm.
For the command-line application, see [CLI setup](https://github.com/benitolinito/MultiCode/blob/main/docs/cli.md#install).
See [Self-hosting](https://github.com/benitolinito/MultiCode/blob/main/docs/self-hosting.md#run-your-own-relay)
for relay self-hosting instructions.
