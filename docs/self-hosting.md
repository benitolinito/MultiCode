# Self-hosting

Keep a room up on a machine that stays on, or run your own relay.

## Host from a server or Codespace

A room lasts as long as its host process. To keep one up while people come and go, run the host on a machine that stays on: a dev server, a VM, a [GitHub Codespace](https://github.com/features/codespaces) or a dev container. MultiCode doesn't run any compute for you; the agent runs wherever the host does, against that machine's checkout.

1. Install Node.js 22.5+, Git, the MultiCode CLI (`npm i -g @benitolinito/multicode`, see [Install](cli.md#install)) and the agent CLI on that machine, and sign the agent in there (`codex login`, or `ANTHROPIC_API_KEY` / `claude auth login` for Claude).
2. Start the host somewhere that survives your SSH session. Closing a terminal sends `SIGHUP`, which pauses the room until you run `multicode host --resume` again, so use `tmux` (or `screen`) or a service:

   ```bash
   tmux new -s multicode
   cd ~/src/your-repo
   multicode host --agent codex --name "Build box"
   # Claude without a terminal to answer questions: say how to bill up front.
   ANTHROPIC_API_KEY=... multicode host --agent claude --claude-auth api-key --name "Build box"
   ```

   Detach with <kbd>Ctrl</kbd>+<kbd>B</kbd> then <kbd>D</kbd>. For a `systemd` user service, set `WorkingDirectory` to the repository and use `ExecStart=/full/path/to/multicode host --resume …` (from `which multicode`), so a restart carries the same room on, and `ExecStop=/full/path/to/multicode end` if stopping the service should end the room (otherwise it pauses for 10 minutes). A service doesn't see your shell's `PATH`, so also set `Environment=PATH=…` to include the directories of `node` and the agent CLI. Read the invite from `journalctl --user -u <service>`. Anyone who can read that log can join the room, so treat it like the invite itself.
3. Share the printed room token. Everyone joins from VS Code or the CLI as usual.
4. Nobody sits at the host's terminal, so give the people who will approve commands the reviewer invite. It isn't written to logs; print it from a shell on that machine:

   ```bash
   multicode reviewer-invite
   ```

   Whoever joins with it can approve commands and undo turns. To take that away from everyone who has it (say it leaked), run `multicode reviewer-invite --new` and send the new one to the people who should keep it. `multicode grant <id> reviewer` still works for one person, but only the reviewer invite's private channel protects their approvals from other invitees who can see the traffic.

   The host never saves a reviewer invite's secret half, only its public keys, so it can print the same invite again only while the process that made it is running. After a restart, `multicode reviewer-invite` makes an additional invite; the ones you handed out before keep working until `--new` replaces them all. A restarted host that shows a reviewer invite (on a terminal, or to VS Code after a window reload) makes one too, and a room keeps only its 32 newest, so after many restarts the oldest stop working: send a current one with `multicode reviewer-invite`.

   Reviewer invites from this version need MultiCode 0.5.0 or newer on the reviewer's side: an older CLI or extension joins with one as an ordinary participant and says the invite wasn't accepted. If a reviewer can't update yet, start the room with `multicode host --legacy-reviewer-invite`, which makes the older kind of invite for that room. A room resumed from an older host keeps its older invite until `--new`. Going back to an older CLI and resuming a room this version saved makes a new older-kind invite; the ones made by this version stop working.

   The invite also names the host: it holds the public half of a key that this host makes for the room, and clients refuse anything that isn't signed with it, so nobody else in the room can pose as the host, even if they run the relay. Four things to know:
   - A room saved by an older version stays without this until it ends. Start a new room to get it.
   - Don't go back to an older CLI in the middle of a room: it can't sign, so up-to-date clients refuse it. Start a new room instead.
   - After a handoff, the relay gives whoever hosts the room new access and cancels the other's. A relay from 0.7.12 or older can't, so there a former host can take the room back at any time; MultiCode says so in the room. Update the relay before you rely on handing rooms over.
   - After a handoff, people who have met the new host no longer accept the old one, but someone who joins for the first time with the original invite could still be misled by a former host who also controls the network between them. If you no longer trust a former host, start a new room.
5. After a restart (or a crash), `multicode host --resume` carries on the same room within 10 minutes; after that, it continues the agent's previous conversation in a new room.

The same thin-client commands (`status`, `mode`, `undo`, `usage`, `limit`, `pr`, `reviewer-invite`, `interrupt`, `end`) work from any shell on the host machine, without `--session` when you run them in the room's checkout.

## Run your own relay

The relay only forwards encrypted frames, so it is small and cheap to run. There are two ways to run it; both pass the same tests (`packages/relay/src/conformance.ts`).

### On Cloudflare (free)

[`apps/relay-worker`](../apps/relay-worker) runs the relay on Cloudflare Workers with one Durable Object per room. It fits in Cloudflare's free plan: no server, no database, nothing to patch.

```bash
npm install
npx wrangler login          # once; a free Cloudflare account, no card needed
npm run relay:deploy -- --dry-run --relay-url wss://multicode-relay.<your-subdomain>.workers.dev   # every check, nothing uploaded
npm run relay:deploy -- --relay-url wss://multicode-relay.<your-subdomain>.workers.dev
```

`relay:deploy` is guarded. It refuses uncommitted changes to the relay's inputs (`apps/relay-worker`, `packages/protocol`, `package.json`, `package-lock.json`) and a commit that is not on `main`'s upstream (`--allow-unmerged` deploys a fork's branch anyway). It builds the relay packages and runs the relay tests (`--skip-tests`), then reads the live relay's `/health` and refuses a build that no longer accepts a pipe protocol the live relay accepts (`--allow-protocol-change`), and warns when the commit is older than the live one. The live relay defaults to the public one: pass `--relay-url` (or set `MULTICODE_RELAY_URL`) to compare against yours; on a first deploy, when there is nothing to read yet, it only warns. The deployed commit is recorded in the Worker's version message and on `/health` as `build`. A raw `npx wrangler deploy` in `apps/relay-worker` skips every check and leaves `build` off `/health`.

Wrangler prints the relay's address, such as `https://multicode-relay.<your-subdomain>.workers.dev`. Use it as `wss://multicode-relay.<your-subdomain>.workers.dev`. To use your own domain, add a custom domain to the Worker in the Cloudflare dashboard.

Run it locally with `npm run relay:dev`, then point a host at it with `--relay ws://127.0.0.1:8787`.

Limits are set in `apps/relay-worker/wrangler.jsonc` (`MAX_ROOMS_PER_IP`, `MAX_PARTICIPANTS_PER_ROOM`, `HOST_RESUME_WINDOW_MS`). The Worker writes no logs of its own, and `wrangler.jsonc` turns off invocation logs (`"invocation_logs": false`), which would store each request's URL and headers, including room codes and client addresses. `npx wrangler tail` streams live requests while it runs.

> [!NOTE]
> Deploying a new version drops every open connection. Hosts resume their rooms within 10 minutes (`HOST_RESUME_WINDOW_MS`), and participants reconnect automatically and catch up on what they missed.

On the free plan, Durable Objects allow 100,000 requests a day. Each new connection and each incoming WebSocket message counts toward that; outgoing messages are free. If a day's allowance runs out, new messages fail until it resets; the Workers paid plan removes the cap. The relay limits how fast one network can connect and how fast one host can send, but someone determined can still use up a free allowance, so use the paid plan for a relay that people depend on.

### On your own server

The Node relay in [`packages/relay`](../packages/relay) runs anywhere Node.js 22.5 or newer does, for teams that would rather not use Cloudflare. From a built checkout (see [Install](cli.md#install)):

```bash
MULTICODE_RELAY_HOST=127.0.0.1 MULTICODE_RELAY_PORT=7337 npm run relay:serve
curl http://127.0.0.1:7337/health
```

With the CLI installed (from npm or linked from a clone), `multicode relay serve` does the same from anywhere; `multicode relay serve --help` lists its flags.

Put a reverse proxy or tunnel in front of it for TLS (hosts refuse `ws://` relays other than localhost), then point hosts at it with `--relay wss://your-relay.example`. Limits: `MULTICODE_MAX_ROOMS` (100, the last quarter kept for networks that have no room yet, unless one network may have them all), `MULTICODE_ROOMS_PER_IP` (5, counted per IPv4 address or IPv6 /64, with at most four times as many per IPv6 /48), `MULTICODE_MAX_PARTICIPANTS_PER_ROOM` (32), and `MULTICODE_TRUST_PROXY` (or `--trust-proxy`), which says how to find a client's address behind your proxy. Behind a proxy or tunnel you must set it: without it the relay takes everyone who comes through the proxy for one network, which may have five rooms and 128 connections without a place in a room (unfinished, or refused and still closing) in all, and logs `relay.forwarding_header_ignored` once:

| `MULTICODE_TRUST_PROXY` | Use when |
| --- | --- |
| `1` | One reverse proxy (nginx, Caddy, Traefik) sets or appends `X-Forwarded-For` |
| `2` | Cloudflare's proxy sits in front of that reverse proxy (use the number of proxies in the chain, up to 10) |
| `cloudflare` | The relay is reachable only through Cloudflare or a Cloudflare Tunnel (`cloudflared`), and trusts `CF-Connecting-IP` |
| unset or `none` | No proxy: use the connection's own address |
| `legacy` | What an unset value meant up to 0.7.12: trusts the client-sent `CF-Connecting-IP`, then the leftmost `X-Forwarded-For` entry, which anyone can fake |

> [!IMPORTANT]
> Updating a relay from 0.7.12 or earlier that sits behind a proxy with `MULTICODE_TRUST_PROXY` unset: set it first, usually to `1` or `cloudflare`.

Every mode except `none` assumes clients can reach the relay only through those proxies, so keep it listening on `127.0.0.1` (the default) or firewalled.

Logs are one JSON object per line and cover room lifecycle, host disconnects and resumes, and rate limiting, plus a one-time warning when an address comes from an untrusted or malformed header, or such a header is ignored; they never include addresses. Room activity is encrypted, so the relay cannot log it. It keeps no database and stores nothing. Data waiting for clients that read slowly is held in memory, for all of them together at most a quarter of the machine's (or container's) memory, up to 1 GiB; past that the relay drops the ones furthest behind, which reconnect, and logs `relay.backlog_limit`.

> [!IMPORTANT]
> Self-hosted relays: update the relay before or together with clients; see [RELEASING.md](../RELEASING.md#3-compatibility-rules) for the compatibility policy.

### Point rooms at your relay

Override the public relay:

```bash
MULTICODE_RELAY_URL=wss://another-relay.example.com multicode host
multicode join --relay wss://another-relay.example.com
```
