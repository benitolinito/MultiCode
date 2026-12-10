# @multicode/relay

The forwarding relay for MultiCode rooms. The host opens a room and the relay passes end-to-end encrypted frames between the host and its participants. It enforces connection, rate, and size limits, holds a room for 10 minutes while the host reconnects (telling participants how long it will wait), and never sees room content.

For the command-line application, install [@multicode/cli](https://www.npmjs.com/package/@multicode/cli).
See the [project documentation](https://github.com/benitolinito/MultiCode#readme)
for relay self-hosting instructions.
