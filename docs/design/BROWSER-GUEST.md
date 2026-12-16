# Read-only browser guests

A host can share a live conversation with someone who has only a browser. Guests can follow who prompted the agent, see a steer arrive, and inspect a code change if the host opts in. The ordinary room invite still gives a teammate the ability to prompt. The reviewer invite can also allow approvals.

## Preview without an agent

Run `npm run build` and then `node scripts/preview-browser-guest.mjs`. Open the printed link on the same computer to view Ben and Luis’s example conversation. The script uses the real viewer, encryption and local relay, with scripted messages and a sample diff. No workspace files or agent credentials are used. Press Ctrl+C to stop the preview.

## Try it locally

Build the project and start the Node relay from the repository root.

```sh
npm run build
npm run relay:serve -- --host 127.0.0.1 --port 7337 --viewer-dir website/watch
```

Use a clean test checkout with a signed-in agent. Start a room with the built CLI and `host --relay ws://127.0.0.1:7337`, or set the **MultiCode › Relay Url** setting to that address in a development extension host. A local link works on that computer only. Use a trusted HTTPS site and a WSS relay to share across devices.

1. Choose **Room actions (…) → Browser guests → Copy read-only link**. In a second terminal in the hosted checkout, the equivalent is `multicode viewer-invite`. The host terminal also accepts `/viewer-invite`.
2. Open the link in a browser tab. Send a prompt in the room. Check the guest sees the new message and reply. No guest installation or agent account is required.
3. Choose **Copy link with code changes** or run `multicode viewer-invite --patches`. Open the new link and ask the agent to make an edit. Inspect the shared diff when the turn finishes. Check that the old tab clears the conversation.
4. Use **Stop sharing**, `multicode viewer-invite --stop` or `/viewer-invite stop`. The original link becomes unavailable. The main room stays connected.

## What guests see

- The host and current participant names, names in the prompt queue, prompts when they start or steer, new agent replies, review status and command outcomes. The room receives a notice when sharing starts, stops or expires. Guests are anonymous and do not appear in the participant list.
- No transcript backfill, terminal output, tool arguments, reasoning events, file links or workspace checkpoints. New prompts and replies can still quote sensitive material. Prompts queued before sharing and replies from a turn already in progress stay out of the feed. A new steer appears immediately, even during an earlier turn.
- Optional diffs include filenames, context and potentially earlier changes in the workspace. Each new shared diff replaces the previous one. Guests can wrap lines or switch to the raw diff for full Git headers. Only share with trusted recipients.
- At most 40 recent entries fit in the feed. Messages and patches can be shortened. A late guest can read the current snapshot for that link. Anyone with the link can save or forward what they see. Revocation stops future access and cannot erase copies.

## How the link works

The host creates a random 128-bit feed ID and an independent 256-bit AES-GCM key. The URL fragment holds the room locator, ID and key. The browser removes the fragment from the address bar, keeps the key in memory and imports it for decryption only. Reloading requires reopening the original link. Neither the ordinary room secret nor a reviewer credential is part of the invitation.

The [host](../../packages/cli/src/room/browser-share.ts) projects only selected fields from new room events. It encrypts each snapshot with a fresh 96-bit IV and binds it to the locator and ID. It sends at most two regular updates a second and refreshes idle snapshots every eight seconds. Sharing expires after an hour and ends on exit or host restart. A transient relay reconnect publishes a fresh snapshot for the existing link.

The [Node relay](../../packages/relay/src/server.ts) and [Worker](../../apps/relay-worker/src/index.ts) accept publications only over the host connection. The [feed](../../packages/protocol/src/viewer.ts) serves the most recent ciphertext through `GET /v3/watch/<code>/<id>` for up to 25 seconds. The relay sees the locator, feed ID, request timing, size and network metadata. It never receives the browser decryption key in the HTTP request. Guest reads are rate limited separately from participant connections. The viewer has no room socket or route to prompt, steer, approve or edit.

The [browser app](../../website/watch/) renders messages and patches as plain text. It clears content on exit, on an unavailable feed or when the latest authenticated snapshot becomes stale. An explicit stop drops the encrypted snapshot immediately. The relay remembers only the last revoked feed ID for up to 25 seconds to distinguish a stop from a disconnect. The page contains no analytics or third-party scripts. After leaving or when sharing ends, guests can follow a plain link to setup. No room information is sent along with it. As with any web client, guests must trust the site serving the JavaScript. Only use trusted relay operators for self-hosting.

## Shipping

Publish the website’s `/watch/` assets first, then the Worker, then the host CLI and extension. The public page reads from the public Worker. Keep its origin in sync with the viewer script, content security policy and relay CORS header. Self-hosted Node relays serve the same three assets with `--viewer-dir`. Their viewer reads from the same origin. Older relays and Node relays without the assets do not advertise support.

The original offline browser study remains useful for UI exploration. Use a running host and relay to test live access, revocation and reconnects.
