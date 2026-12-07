# MultiCode relay on Cloudflare

The MultiCode relay as a Cloudflare Worker. Each room is one Durable Object that forwards end-to-end encrypted frames between the host and its participants; it cannot read them. Opening the relay's address in a browser redirects to the website, which is published separately on GitHub Pages.

It behaves exactly like the Node relay in `packages/relay`: both run the shared tests in `packages/relay/src/conformance.ts` (here through `wrangler dev`, in `test/worker.test.ts`).

```bash
npm run relay:dev      # from the repository root: run locally on ws://127.0.0.1:8787
npm run relay:deploy   # deploy; run `npx wrangler login` once first
```

How it maps onto Cloudflare:

- `/v3/host` creates a room under a fresh code; `/v3/host?room=CODE` resumes that room. Both route to the room's Durable Object.
- `/v3/rooms/CODE` connects a participant to that room's Durable Object.
- Rooms use the WebSocket Hibernation API, so a quiet room costs nothing. Rate-limit counters live in memory and reset when a room hibernates.
- A `Network` Durable Object per IP address enforces the open-rooms-per-network limit.
- The relay does not ping; clients ping it (`keepAlive` in `@multicode/protocol`) and reconnect when a ping goes unanswered.
