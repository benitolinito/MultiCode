# @multicode/relay

The forwarding relay for MultiCode rooms. The host opens a room and the relay passes end-to-end encrypted frames between the host and its participants. It enforces connection, rate, and size limits, holds a room for 10 minutes while the host reconnects (telling participants how long it will wait), and never sees room content.

This is an internal package of the MultiCode monorepo and is not published to npm.
For the command-line application, see [CLI setup](https://github.com/benitolinito/MultiCode/blob/main/docs/cli.md#install).
See [Self-hosting](https://github.com/benitolinito/MultiCode/blob/main/docs/self-hosting.md#run-your-own-relay)
for relay self-hosting instructions.
