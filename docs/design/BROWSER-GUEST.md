# Browser guest study

The first browser experience worth testing is a teammate following a session from a link. They should be able to answer three questions without installing an editor.

- Who is directing the agent?
- Which command is waiting for review, and who can approve it?
- What changed in the file?

## What the local preview demonstrates

The offline example shows Ben hosting, Luis steering and a third person watching. It uses the extension’s viewer snapshots and bundled renderer. The four example states show the queue, the steer, an approval and a file diff. The guest can inspect the participants and unfold a patch. The example has no live transport, token field, clipboard integration or persistence. The data is scripted.

This validates the presentation layer only. A hidden composer alone cannot enforce viewer permissions.

## What blocks live access

Both the [Node relay](../../packages/relay/src/server.ts) and the [Worker](../../apps/relay-worker/src/index.ts) intentionally reject browser upgrades. The [relay tests](../../packages/relay/src/conformance.ts) cover the quota protection this provides. Keep that behavior on existing routes.

The [room client](../../packages/room-client/src/index.ts) uses Node’s WebSocket package. The [session implementation](../../packages/protocol/src/session.ts) depends on Node crypto and buffers. The extension also renders Markdown and patches in the extension host before the sidebar receives them. A live guest needs browser-compatible implementations of those boundaries.

## Proposed live experiment

1. Give the host a separate, revocable viewer invitation. Enforce the role and expiration at the host, including after reconnect. The regular room token may allow prompting and should stay out of the marketing site.
2. Test an isolated viewer application and a dedicated participant-only entry point with independent admission limits. Keep room creation, host resumption and reviewer actions unavailable there. Keep the existing relay and its tests intact.
3. Start with a text-only session feed and explicitly shared patches. Exclude workspace checkpoints, local file links and command execution. Keep credentials in memory and clear state on exit.
4. Run the existing session fixtures against a browser implementation before a network trial. Test late joins, interrupted connections, repeated history, expired invites, revoked viewers, oversize messages and attempts to act as a reviewer. Check that the guest never sends a prompt or decision, even if the UI is modified.

The VS Code and CLI invite paths remain the supported way to join a live room.
