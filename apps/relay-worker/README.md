# MultiCode relay on Cloudflare

The MultiCode relay as a Cloudflare Worker. Each room is one Durable Object that forwards end-to-end encrypted frames between the host and its participants; it cannot read them. Opening the relay's address in a browser redirects to the website, which is published separately on GitHub Pages.

It behaves exactly like the Node relay in `packages/relay`: both run the shared tests in `packages/relay/src/conformance.ts` (here through `wrangler dev`, in `test/worker.test.ts`).

```bash
npm run relay:dev      # from the repository root: run locally on ws://127.0.0.1:8787
npm run relay:deploy   # guarded deploy (scripts/deploy-relay.mjs); run `npx wrangler login` once first
npm run relay:deploy -- --dry-run   # every check and a wrangler dry run; nothing is uploaded
```

`relay:deploy` (also `npm run deploy` here) runs `scripts/deploy-relay.mjs`, which stops with a reason, and the flag that overrides it, when:

- the relay's inputs (`apps/relay-worker`, `packages/protocol`, `package.json`, `package-lock.json`) have uncommitted or untracked changes. Other changes only warn.
- HEAD is not on `main`'s upstream, read from git. If `git fetch` fails (offline) it warns and uses the local ref. `--allow-unmerged` deploys anyway.
- `packages/protocol` and `packages/relay` do not build, or the relay tests (`apps/relay-worker`, `packages/relay`) fail. `--skip-tests` skips the tests.
- the live relay's `/health` lists a pipe protocol this build no longer accepts, which would lock out clients on it (see RELEASING.md). `--allow-protocol-change` deploys anyway. If `/health` cannot be read, this check only warns.

It also warns when HEAD is older than the live `build` (a rollback; `npx wrangler rollback` is faster in an emergency). The live relay is `--relay-url <wss|https URL>`, else `MULTICODE_RELAY_URL`, else the public relay, and the output names the URL it compared against. Self-hosters should pass their own relay's URL.

A deploy records the commit as the Worker version's message (`<sha> pipe v<N>`) and tag, and as `RELAY_BUILD`, which `/health` reports: `{ "ok": true, "protocol": 3, "build": "<sha>" }`. A raw `npx wrangler deploy` is the deliberate, unguarded escape hatch; it leaves `build` off `/health`, which shows that the live relay was deployed that way.

How it maps onto Cloudflare:

- `/v3/host` creates a room under a fresh code; `/v3/host?room=CODE` resumes that room. Both route to the room's Durable Object.
- `/v3/rooms/CODE` connects a participant to that room's Durable Object.
- Rooms use the WebSocket Hibernation API, so a quiet room costs nothing. Rate-limit counters live in memory and reset when a room hibernates.
- A connection more than 4 MiB behind on what the room sends it is closed with `4012` (too slow), as on the Node relay, so the room never holds an unbounded backlog for it. Clients reconnect on that code; a host closed this way is treated like one that dropped, and the room waits for it to resume.
- The runtime can't drop a connection outright. It sends a close behind whatever is already queued and keeps that backlog for as long as the TCP connection lasts, even after the other end has answered the close without reading anything. So the room charges each closed connection's backlog against its places until the backlog is delivered, the connection drops, or 15 minutes pass. The charge is saved with the room, so it survives hibernation, but the room can only see that a backlog was delivered, or that its connection dropped, while it is awake: a charge still held when the room hibernates lasts the full 15 minutes. A participant who joins while only those backlogs fill the room, or while those left from their own network take more than half of it, is refused as busy (`4013`), which participants retry; a room full of open connections still refuses with `4007` (full). One network's backlogs count for at most half the places against everyone else, so they alone can't fill the room. A host's resume never counts the backlog of its own last connection, so a host whose network died while the room was full gets straight back in. Older host connections' backlogs do count, and the resume is refused as busy (hosts retry) while they and the participants take more than the limit plus the host's place.
- So a room holds at most about one 4 MiB backlog for each participant place, or one and a half when one network leaves more than half of them at once, plus one or two for its host, from connections closed in the last 15 minutes. The runtime doesn't say when a connection that answered its close later drops, so the time limit is what frees those. A reader that keeps its TCP connection open without reading could add that much again every 15 minutes, if the runtime keeps such backlogs that long.
- A `Network` Durable Object per IP address (or IPv6 /64), and one per IPv6 /48, enforces the open-rooms-per-network limit. A room that never says it closed is forgotten there after a day, so an open one renews its claim every 12 hours, which wakes it for a moment (`ROOM_CLAIM_MS` sets the day, for tests).
- A room turns a connection away before accepting it, and the Worker closes it on a socket of its own. Connections the room has closed stay attached to it until the other end answers, so it also refuses new ones (`4013`, retried) from a network with 128 that hold no place in the room. While 512 do, it refuses any network with 8 or more of them (a host only from 640), and from four times that everyone. What such a connection still sends is ignored, but the runtime gives no way to end it. A host that shows in its request that it holds the room's resume token (`x-multicode-resume-proof`, sent since 0.8.0) is not held to these limits, so nobody can keep it out by filling the room with dead connections.
- Before it wakes a room, the Worker asks Cloudflare's rate limiter whether a network has made too many requests in the last minute: 600 connections from an IPv4 address or IPv6 /64, 2,400 from an IPv6 /48, or 3,000 browser reads from an IPv4 address or IPv6 /48 (`ratelimits` in `wrangler.jsonc`; each Cloudflare location counts for itself). Past that it refuses connections as busy (`4013`). Only a room can check a resume proof, so of the hosts that send one, one in four still goes on to its room, up to 300 a minute from a network. A host keeps trying for as long as its room waits, so it normally gets back in within a minute; someone on the same network who sends made-up proofs all the time can slow it down, and past 1,200 a minute keep it out. A room closes a host that sends more than 2,000 messages a second for long. These make it slow, not impossible, for one client to use up a free plan's daily allowance.
- The relay does not ping; clients ping it (`keepAlive` in `@multicode/protocol`) and reconnect when a ping goes unanswered.
