# Host identity, and answers bound to what was shown

Everyone invited to a room holds the same room key. That keeps the relay out, but it doesn't tell one invitee from another: someone in the room who also carries its traffic (they run the relay, say) could write frames that opened like the host's. This describes how a client knows that a frame came from the host, and how the host knows which request an answer was for. The code is `packages/protocol/src/{host-identity,session,decision-digest}.ts`.

## The host's key

- A new room makes an Ed25519 key. The private half is saved with the room and is never shown or sent.
- The public half is in the invite. The secret segment is `base64url(secret ‖ public key)`: 86 characters instead of 43. Clients from before this take the whole segment as the secret, and so does the key derivation, so they join as they always did. A fourth invite segment would have broken every released parser.
- The host signs every frame it sends. The signature covers the room code and the sealed frame, which holds the channel, the counter and the ciphertext, so a frame can't be moved to another room, channel or place. It goes beside the sealed fields, where older clients ignore it.
- A client whose invite has a key accepts nothing unsigned or wrongly signed. The key in the invite proves that the room's host signs, so there is no fallback to take. Before admission a bad frame ends the attempt with a message; afterwards it is dropped, as the host's own frames still arrive.
- The host's admission also names the hello it answers by digest, so nobody can change the hello on the way.

Signing everything rather than a list of important messages means that checkpoint descriptors, approval requests, role lists, handoff offers and the transcript all carry the same proof, and that a new message can't be forgotten. A broadcast is signed once however many people receive it. Measured on a desktop PC:

| Frame | Sign | Verify |
| --- | --- | --- |
| 200 B (a streamed token) | 0.04 ms | 0.11 ms |
| 20 KB | 0.10 ms | 0.13 ms |
| 180 KB (a checkpoint chunk) | 0.62 ms | 0.39 ms |

A signature adds about 94 bytes to a frame.

## Rooms and clients from before

| Host | Invite | Client | Result |
| --- | --- | --- | --- |
| new | with key | new | signed and checked |
| new | with key | old | signed, ignored; as before |
| new, room saved by an old host | without key | any | unsigned, as before, until the room ends. Invites already handed out must keep working |
| old | without key | new | unsigned, as before |
| old, resuming a room a new host saved | with key | new | refused: the older host doesn't sign |

If an older host saves the room, the key is lost. A new host that opens it again says so, and a new room is the way out.

## Handing the room over

Invites can't change during a room, so the ones people hold keep naming the first host's key. At the handoff the old host signs the new host's rejoin key, which it verified when that person joined. The room carries the chain of these delegations, each bound to the room and its place in the chain, and the host sends it in its challenge. The private key is never handed over, and neither is anything about reviewers: their roles, invites and keys were the old host's trust, so the new host starts with none.

A client follows the chain from the key in its invite to the current host. It remembers the furthest host it has met and refuses an earlier one from then on, also after a reconnect, so a former host can't take back a client that has met its successor. A chain holds 64 handoffs.

The target must sign too, so a signed room can only be handed to a client that says it can (`host-identity-v1`). It takes only a room that still has the secret of its own invite, and, when that names a host key, one that comes with the old host's signature for its key, so a handoff can't turn a signed room into an unsigned one. In a room without a host key nothing proves who made an offer; the offer says so, and the person decides.

**What this can't stop.** Someone who joins for the first time, or restarts their client, knows only the first key. If a former host also carries the room's traffic, it can hide the handoff from them and pose as the host. The same goes for a target whose handoff was called off after the host had already sent it the room. Start a new room if a former host is no longer trusted.

## Answers

A request ID isn't enough to say what someone agreed to: the request behind it can be replaced between drawing it and pressing the key. So an answer carries the digest of the request that was drawn (`decisionDigest`), and the host refuses one that doesn't match the open request.

- The digest comes from the thing on the screen: the card in the VS Code chat, the panel in the terminal UI, the printed block in the plain terminal. `RoomClient` never fills it in, and throws if a caller leaves it out.
- The same check covers the host's control socket, which the host's own VS Code window and terminal UI use.
- When a request changes, the client shows the new one, says so, and asks again.
- An answer without a digest is accepted where it was before: clients without one, and `multicode approve <id>`, which can't know what was on a screen. To allow a request that can't plainly be seen, such an answer has to say so (`--partial`). A reviewer invite's channel has always required it.

## The host's own window

VS Code gives its host window the reviewer role through the control socket. It names the window by the public key that its connection proved when joining (`own-window`), not by the participant ID, which is only what the other end of the connection said. For a host too old to know the command it uses the ID, but only over loopback, where the other end is the host process.

The window sends `own-window` as it connects, so the host usually knows the key before it admits the window. A window on the loopback listener needs no key: the listener's secret path is only given to the program that started the host.

The host marks that window's participant (`hostWindow`) and gives it every role as it admits it, or when it learns the key if that comes later, so clients count it as the host and don't take it for someone who copied the host's name. Only the host can set the mark: participants are announced by the host, and a client's own claim is never passed on. Clients of a host too old to set it show that window with the start of its id.

## What stays on the room key

What participants send is not signed. An invitee who carries the traffic can still write a prompt or an approval in the name of someone on a room-key channel, including a reviewer made with `grant`. A reviewer invite gives its holder a channel of their own, which is why it is what we recommend for people who approve.

The browser guest viewer has its own random key and link, shows read-only snapshots and offers no actions, so it has nothing to check here.
