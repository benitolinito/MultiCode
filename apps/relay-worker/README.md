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
- The runtime sends a close behind whatever is already queued and keeps that backlog for as long as the TCP connection lasts, so a closed connection's backlog counts against the room's participant limit until it is delivered or the connection ends. A participant who joins while it does is refused as full; a host's resume is refused as busy (hosts retry) only while those backlogs take more than the limit plus the host's own place. So a room holds at most about one 4 MiB backlog for each participant place, plus one for its host.
- A `Network` Durable Object per IP address enforces the open-rooms-per-network limit.
- The relay does not ping; clients ping it (`keepAlive` in `@multicode/protocol`) and reconnect when a ping goes unanswered.
