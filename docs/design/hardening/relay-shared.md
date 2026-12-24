# Hardening spec: relay-shared

Validated (design + adversarial challenge). Status per item is the decision field.

## shared-room-code: One room-code alphabet and generator in @multicode/protocol/pipe, used by the Worker, the Node relay and the CLI

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/pipe.ts, packages/protocol/src/pipe.test.ts, apps/relay-worker/src/index.ts, packages/relay/src/server.ts, packages/cli/src/room-common.ts, packages/cli/src/host.ts

**Rationale.** Checked against the code. The alphabet is written out three times: apps/relay-worker/src/index.ts:37 with its generator at :70, packages/relay/src/server.ts:55 with its generator at :58, and packages/cli/src/room-common.ts:21-22. A fourth copy is the private regex `roomCodePattern` in pipe.ts:70, which `canonicalRoomCode` uses. The Worker already imports `@multicode/protocol/pipe`, pipe.ts has no imports, and the `crypto` global is typed for both tsconfigs (@types/node web-globals/crypto.d.ts:38, and @cloudflare/workers-types). One change from the original spec: do not make the randomness source an optional parameter of the public `generateRoomCode`. A public export that takes an injectable RNG is a footgun, because a later caller could pass Math.random. Split it into a pure `roomCodeFromBytes(bytes)`, which gets the deterministic tests, and `generateRoomCode()`, which always uses crypto.getRandomValues. A new package and leaving the copies alone were both rejected, for the reasons in the original spec. `randomBytes` in room-common.ts is used only by `localInviteCode`, so remove it from that import.

**Design.** packages/protocol/src/pipe.ts, next to `canonicalRoomCode`:
- `export const roomCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";` Comment: 32 symbols divide 256 evenly, so `byte % 32` is unbiased, and `roomCodePattern` must accept exactly these symbols.
- `export function roomCodeFromBytes(bytes: Uint8Array): string`. It throws unless `bytes.length === 10`, maps each byte with `roomCodeAlphabet[b % 32]`, and returns `${raw.slice(0,5)}-${raw.slice(5)}`.
- `export function generateRoomCode(): string { return roomCodeFromBytes(crypto.getRandomValues(new Uint8Array(10))); }`
- Leave `roomCodePattern` unchanged.
Callers:
- apps/relay-worker/src/index.ts: delete `roomCodeAlphabet` (line 37) and the local `generateRoomCode` (lines 70-74), and add `generateRoomCode` to the existing `@multicode/protocol/pipe` import.
- packages/relay/src/server.ts: delete lines 55 and 58-61, and import `generateRoomCode` from `@multicode/protocol`. Keep `randomBytes`, which the resume token at :373 still uses, and keep the collision loop at :371-372.
- packages/cli/src/room-common.ts: delete `inviteAlphabet` and `localInviteCode`, and change the import to `import { randomUUID } from "node:crypto"`.
- packages/cli/src/host.ts: remove `localInviteCode` from the room-common import at :27, import `generateRoomCode` from `@multicode/protocol`, and use it at :216.

**Compatibility.** There is no wire change: the alphabet, length, dash position and distribution are identical, and `canonicalRoomCode` is untouched. Saved room-state stores the code string, so nothing needs migrating. On the Worker this is a pure source refactor, so no deploy is required; it ships with the next reviewed relay deploy. Older git-cloned CLIs and already-deployed relays produce identical codes. `inviteAlphabet` and `localInviteCode` had no consumers outside room-common.ts and host.ts (checked with grep).

**Tests.** New packages/protocol/src/pipe.test.ts, which vitest's packages/** include glob picks up:
- `roomCodeAlphabet` has 32 unique symbols, and 256 % 32 === 0.
- Each alphabet symbol repeated 10 times passes `canonicalRoomCode`. Strings containing I, O, 0 or 1 return undefined. This pins the private regex to the alphabet.
- `roomCodeFromBytes`: all-zero bytes give "AAAAA-AAAAA", all-0xff bytes give "99999-99999", bytes 0..9 give "ABCDE-FGHJK", and a length other than 10 throws.
- For 1,000 iterations, `generateRoomCode()` satisfies `canonicalRoomCode(code) === code`.
End-to-end coverage that already exists: the relay conformance suite in server.test.ts and in worker.test.ts under wrangler dev creates rooms on both relays, and the 'RoomHost over a direct connection' test in room-host.test.ts covers the CLI direct path. Also run `npm run typecheck`, which includes the Worker tsconfig.

## shared-limits-module: Move TokenBucket and the relay budgets and defaults into a @multicode/protocol/limits subpath, used by both relays and the CLI

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/limits.ts, packages/protocol/src/limits.test.ts, packages/protocol/src/index.ts, packages/protocol/package.json, apps/relay-worker/src/index.ts, packages/relay/src/server.ts, packages/relay/src/index.ts, packages/relay/src/rate-limit.ts, packages/relay/src/rate-limit.test.ts, packages/cli/src/room/transports.ts, packages/cli/src/room/room-state.ts, packages/cli/src/session-commands.ts, packages/cli/src/index.ts

**Rationale.** Checked. The Worker's TokenBucket (index.ts:136-149) is a subset of packages/relay/src/rate-limit.ts. For every cost the Worker passes (always at least 1, using Date.now), the two give the same answer. The Node version also clamps a backwards clock and rejects a cost above capacity, and the Worker version effectively rejects that cost too. The budget numbers are copied in more places than the original spec listed:
- participant frames and bytes: server.ts:146-147, worker:343, transports.ts:334
- host bytes: server.ts:114, worker:171
- resume window: server.ts:31, worker:188, transports.ts:58, room-state.ts:41
- room and participant defaults: server.ts:254-256, worker:186-187, and the commander defaults in packages/cli/src/index.ts:171-173 ("100", "5", "32")
- DirectTransport's maxConnections default of 32 at transports.ts:276
A separate `./limits` subpath is right: the budgets are runtime policy, not wire format, and the Worker imports only what it needs. The budgets are effectively a client contract, because the workspace-perf cluster's paced mirror must stay under hostBytes. Changes from the original spec:
(1) Also replace the CLI `relay serve` commander defaults and DirectTransport's maxConnections default with the shared constants. Otherwise two more copies remain.
(2) Fix the `--max-participants-per-room` help text. It says 'including the host', but PipeRoom counts connections without the host (server.ts:36). Change it to 'not counting the host'.
(3) Freeze the constant objects. TokenBucket stores the options object by reference, so an accidental mutation would silently change every relay's budget.
The reviewer's framing that 'the CLI depends on @multicode/relay only for TokenBucket' is incomplete: session-commands.ts:6 (RelayServer for `relay serve`) and room-host.test.ts:3 also use the package. So the dependency stays, and the goal is just that transports.ts stops importing it. Possible conflict with the close-codes cluster (P8): it edits the same rate-limit close lines in server.ts:157/213 and worker:347/368. Whichever cluster lands second rebases; neither changes the other's semantics.

**Design.** New packages/protocol/src/limits.ts, with no imports, so it is safe for Workers:
- Move `TokenBucketOptions`, `TokenBucketResult` and `class TokenBucket` verbatim from packages/relay/src/rate-limit.ts.
- `export const relayLimits = Object.freeze({ participantFrames: Object.freeze({ capacity: 200, refillPerSecond: 50 }), participantBytes: Object.freeze({ capacity: 2 * 1024 * 1024, refillPerSecond: 512 * 1024 }), hostBytes: Object.freeze({ capacity: 96 * 1024 * 1024, refillPerSecond: 16 * 1024 * 1024 }) });`
- Doc comment for `relayLimits`: relays enforce these, clients must pace below them, and lowering one in a deployed relay disconnects existing clients, so treat a change like a protocol change.
- `export const relayDefaults = Object.freeze({ maxRooms: 100, maxRoomsPerIp: 5, maxParticipantsPerRoom: 32, hostResumeWindowMs: 10 * 60_000 });`

packages/protocol/package.json: add the export `"./limits": { "types": "./dist/limits.d.ts", "import": "./dist/limits.js" }`.
packages/protocol/src/index.ts: add `export * from "./limits.js";`.

apps/relay-worker/src/index.ts:
- Delete the local TokenBucket class and import `{ TokenBucket, relayLimits, relayDefaults }` from `@multicode/protocol/limits`. Keep the comment, moved next to the bucket fields, that buckets reset when a room hibernates.
- :171 becomes `new TokenBucket(relayLimits.hostBytes)`.
- :343 becomes `{ frames: new TokenBucket(relayLimits.participantFrames), bytes: new TokenBucket(relayLimits.participantBytes) }`.
- :346 and :366: use `.take(...).allowed`.
- :186-188: use the `relayDefaults.*` fallbacks in `numberVar`.
- Leave wrangler.jsonc vars unchanged.

packages/relay/src/server.ts:
- Import `TokenBucket`, `relayLimits` and `relayDefaults` from `@multicode/protocol`, and use them at :114, :146-147 and :254-258.
- Delete `defaultHostResumeWindowMs`. grep confirms no other importer.
- Delete packages/relay/src/rate-limit.ts, and `git mv` rate-limit.test.ts to packages/protocol/src/limits.test.ts with its import updated.
- packages/relay/src/index.ts: remove the TokenBucket re-export.

packages/cli:
- src/room/transports.ts: replace `import { TokenBucket } from "@multicode/relay"` with `TokenBucket`, `relayLimits` and `relayDefaults` from `@multicode/protocol`. Then:
  - :58: `resumeWindowMs = relayDefaults.hostResumeWindowMs`
  - :276: `maxConnections = relayDefaults.maxParticipantsPerRoom`
  - :334: `new TokenBucket(relayLimits.participantFrames)`
- src/room/room-state.ts:41: `resumableForMs = relayDefaults.hostResumeWindowMs + 60_000`.
- src/index.ts:171-173: commander defaults become `process.env.X ?? String(relayDefaults.maxRooms | maxRoomsPerIp | maxParticipantsPerRoom)`, and the help text changes to 'maximum participants per room, not counting the host'.
- src/session-commands.ts: add a one-line comment at the @multicode/relay import saying this is the CLI's only runtime use of the package. Leave the validation unchanged.

**Compatibility.** Every relay keeps the same numbers and semantics, so there is no wire, close-code or reason change and no client-release ordering. `resumableForMs` stays at 660,000 ms, so saved room-state is unaffected. The Worker's behaviour is identical, so a deploy is optional and can ride along with the next reviewed relay deploy. `relay:deploy` and `relay:dev` already run `tsc -b packages/protocol` first, so dist/limits.js exists when wrangler bundles. The root `typecheck` script runs `tsc -b` before the Worker tsconfig, which resolves the new export through Bundler resolution. The VSIX esbuild bundle resolves @multicode/protocol through the workspace symlink and package exports, as it does today. Removing the TokenBucket export from @multicode/relay has no external consumers: the package is unpublished, and git-cloned CLIs update the whole repo together.

**Tests.** Move rate-limit.test.ts to packages/protocol/src/limits.test.ts unchanged, then add:
- `take(0)` and `take(capacity + 1)` return allowed:false with retryAfterMs > 0.
- A clock that moves backwards does not mint tokens.
- `new TokenBucket({ capacity: 0, ... })` throws.
- An exact-value assertion of `relayLimits` and `relayDefaults`, so that changing a budget is a deliberate diff.
- `Object.isFrozen(relayLimits.hostBytes)`.
Run these unchanged against both relays:
- The relay conformance suite, including conformance.ts:163-175 ('Rate limit exceeded' after a burst), in server.test.ts and in worker.test.ts under wrangler dev. The Worker run is the real check of the import and of the `.allowed` change.
- room-state.test.ts:43-55, which pins `resumableForMs`.
Then:
- Run `npm run typecheck`.
- Run `npm run bundle -w multicode-vscode`, then `node apps/vscode/dist/multicode-cli.mjs relay serve --help`, and check the defaults and the corrected help text.

## direct-transport-byte-limit: Give the host's direct (LAN) transport the same per-participant byte budget and sealed-payload size cap as the relays

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** relay-shared:shared-limits-module
- **Files:** packages/cli/src/room/transports.ts, packages/cli/src/room/transports.test.ts

**Rationale.** Confirmed at transports.ts:333-338. DirectTransport limits only frames per participant. Both relays also apply the 2 MiB burst / 512 KiB/s byte bucket (server.ts:155, worker:346). In direct mode the host is the relay, so one invitee can push about 12.5 MiB/s into the host's decrypt and JSON path, roughly 5× what either relay allows. One parity gap was missing from the original spec: both relays refuse participant frames larger than `maxSealedPayloadBytes` (server.ts:154 closes with 1009; the Worker checks at :209-211), while DirectTransport allows up to maxPipeFrameBytes. That difference is only 5 bytes, but adding the same check makes direct mode behave exactly like a relay, which is the point of this item. room-client treats 'Rate limit exceeded' and 'Message is too large' as non-fatal reasons (room-client/src/index.ts:59), so it already handles these closes. Participant-to-host traffic is prompts, approvals and mirror requests, all far below the budget. That still holds if the system cluster's loopback transport later puts the VS Code host's own UI on this path. The test plan in the original spec relied on timing ('40/s'), which is flaky; it is replaced with deterministic bursts. If the close-codes cluster (P8) introduces shared close-code constants, use them here as well.

**Design.** In DirectTransport.accept (packages/cli/src/room/transports.ts):
- `const frames = new TokenBucket(relayLimits.participantFrames); const bytes = new TokenBucket(relayLimits.participantBytes);`
- Message handler:
  - If not binary: close(1003, 'Room messages must be binary'), as today.
  - `const payload = toBytes(data);`
  - If `payload.byteLength > maxSealedPayloadBytes`: close(1009, 'Message is too large').
  - If `!frames.take().allowed || !bytes.take(Math.max(1, payload.byteLength)).allowed`: close(1008, 'Rate limit exceeded').
  - Otherwise `this.events?.data(conn, payload)`.
- Import `maxSealedPayloadBytes` from @multicode/protocol. The codes and reasons match the Node relay exactly.

**Compatibility.** This affects only direct-mode hosts running the new CLI. Participants on every version already observe these limits whenever they go through a relay, and current room-client refuses to send anything over the sealed-payload size. There is no wire, protocol or saved-state change.

**Tests.** New packages/cli/src/room/transports.test.ts, using `new DirectTransport(code)`, `listen({host:'127.0.0.1', port:0})`, a stub `attach` that records data and close events, and raw `ws` clients on `roomJoinUrl`:
- 12 binary frames of 200 KiB sent at once (2.4 MiB, over the 2 MiB burst): the socket closes with 1008 'Rate limit exceeded', and at most 10 frames were delivered.
- 150 binary frames of 1 KiB sent at once (under both the frame and byte bursts): all 150 are delivered and the socket stays open.
- One frame of `maxSealedPayloadBytes + 1` bytes: closed with 1009 'Message is too large', and nothing delivered.
- A text frame: closed with 1003.
The existing 'RoomHost over a direct connection' test in room-host.test.ts must still pass.

## trust-proxy-opt-in: Node relay: opt-in MULTICODE_TRUST_PROXY (none | cloudflare | N hops, rightmost-XFF) for the per-IP room limit; legacy behaviour stays the default

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/relay/src/client-ip.ts, packages/relay/src/client-ip.test.ts, packages/relay/src/server.ts, packages/relay/src/server.test.ts, packages/relay/src/index.ts, packages/cli/src/index.ts, packages/cli/src/session-commands.ts, packages/cli/src/session-commands.test.ts, README.md

**Rationale.** Confirmed at server.ts:63-71. `originatingIp` prefers the client-supplied `CF-Connecting-IP`, then the leftmost `X-Forwarded-For` entry. The README (line 285) says hosts refuse non-localhost ws://, and room-common.ts:89-90 enforces that, so every remote Node relay sits behind a proxy or tunnel, where both headers are attacker-controllable. One client can therefore rotate fake addresses, get around `maxRoomsPerIp`, and take all `maxRooms` (100) slots: a room-creation DoS on that relay. The Worker is unaffected. No default fixes this without breaking some topology:
- `none` collapses every proxied client onto the proxy's address, leaving 5 rooms for the whole relay.
- Rightmost-1 collapses Cloudflare→nginx chains onto edge IPs.
So keep the current behaviour as the named default and add explicit, correct modes. Hop count is equivalent to a CIDR list for a fixed chain, and there is less to misconfigure.
Changes from the original spec:
(1) Trim the value grammar to `legacy | none | cloudflare | <integer 0-10>`, with 0 meaning none. The extra aliases (true, false, off, cf) add surface without adding clarity.
(2) Leave the commander option without a default, and resolve `flag ?? env` in serveRelay. Otherwise serveRelay cannot tell whether the operator chose legacy explicitly, which the startup hint depends on. The original design defaulted the flag to `env ?? "legacy"`, which loses that information.
(3) In the README, recommend `cloudflare` for cloudflared, because the origin listens on localhost and is reachable only through the tunnel, and `1` for nginx, Caddy and Traefik. Do not list cloudflared under both.
(4) Fold MULTICODE_TRUST_PROXY into the existing README limits sentence.
Fail-closed on a short X-Forwarded-For (counting against the socket address) is correct. A client that bypasses the proxy and connects to the origin directly is then counted against its own real address. The cost is that a misconfigured hop count collapses everyone onto the proxy's address, so log that case loudly, once per process. Logs never include addresses, matching the relay's metadata-only logging.

**Design.** New packages/relay/src/client-ip.ts, pure, importing only `isIP` from node:net and the IncomingHttpHeaders type:
- `export type TrustProxy = { kind: "legacy" } | { kind: "none" } | { kind: "cloudflare" } | { kind: "hops"; hops: number };`
- `export function parseTrustProxy(value: string | undefined): TrustProxy`, case-insensitive after trim:
  - undefined, '' or 'legacy' → legacy
  - 'none' or '0' → none
  - 'cloudflare' → cloudflare
  - /^\d+$/ from 1 to 10 → hops
  - anything else throws `Invalid MULTICODE_TRUST_PROXY "x": use none, cloudflare, legacy, or the number of proxies in front of the relay (1-10)`.
- `export function describeTrustProxy(t: TrustProxy): string`, for logs.
- `export function resolveClientIp(headers, socketAddress, trust): { ip: string; from: "socket" | "cf-connecting-ip" | "x-forwarded-for"; note?: "untrusted-header" | "missing-hop" | "invalid-header" }`
  - Helpers:
    - `headerValue(h)` joins a string[] with ', '.
    - `normalize(entry)` trims; strips `::ffff:`; turns `[v6]:port` into v6; strips the port from `a.b.c.d:port`; drops a `%zone`; returns the result only if `isIP() !== 0`.
    - The socket fallback is `normalize(socketAddress) ?? "unknown"`.
  - legacy: exactly today's expression, including the quirk that an empty CF header suppresses XFF and falls to the socket address, plus the `::ffff:` strip. Set `note: "untrusted-header"` whenever a header value was used.
  - none: the socket address.
  - cloudflare: `normalize(CF-Connecting-IP)`, else the socket address with `note: invalid-header` (or no note when the header is absent).
  - hops N: split X-Forwarded-For on ',', trim, drop empties. If length < N, use the socket address with note 'missing-hop'. Otherwise take `normalize(entries[len-N])`, or the socket address with 'invalid-header' if that fails.

packages/relay/src/server.ts:
- Add `trustProxy?: TrustProxy` to RelayServerOptions, defaulting to `{ kind: "legacy" }`.
- Delete `originatingIp`. At :293, pass `this.clientIp(request)`.
- `private clientIp(request)` calls resolveClientIp and logs each distinct note once per RelayServer, through a Set:
  - untrusted-header → warn `relay.client_ip_from_client_header`, with `{ hint: "set MULTICODE_TRUST_PROXY; see README" }`
  - missing-hop → warn `relay.forwarded_for_shorter_than_trusted_hops`
  - invalid-header → warn `relay.forwarding_header_invalid`
  - Never log addresses.
- Add `trustProxy: describeTrustProxy(...)` to the `relay.listening` log.

packages/relay/src/index.ts: export `parseTrustProxy`, `describeTrustProxy` and `type TrustProxy`.

packages/cli/src/index.ts, `relay serve`: add `.option("--trust-proxy <mode>", "how to find a client's address behind a proxy: none, cloudflare, legacy, or the number of proxies")` with no default.

packages/cli/src/session-commands.ts, `serveRelay`:
- Add `trustProxy?: string` to the options type.
- `const raw = options.trustProxy ?? process.env.MULTICODE_TRUST_PROXY; const trustProxy = parseTrustProxy(raw);` runs first, before the other validation and before listen, so an invalid value rejects.
- Pass it to RelayServer.
- If `raw === undefined`, print one muted line after the health-check line: 'Behind a proxy? Set MULTICODE_TRUST_PROXY=1 (nginx, Caddy, Traefik) or =cloudflare (Cloudflare Tunnel) so clients cannot fake their address.'

README.md, 'On your own server': replace the clause 'behind Cloudflare it uses the CF-Connecting-IP header' with MULTICODE_TRUST_PROXY guidance and a small table:
- `1`: one reverse proxy that sets or appends X-Forwarded-For.
- `2`: Cloudflare proxy in front of nginx.
- `cloudflare`: reachable only through Cloudflare or cloudflared.
- `none`: no proxy.
- Unset or `legacy`: the old behaviour, which trusts client-sent headers.

**Compatibility.** The default is unchanged. With MULTICODE_TRUST_PROXY unset, address selection is exactly what it is today, and the regression fixtures freeze it before `originatingIp` is deleted. Existing self-hosted relays gain only a once-per-process warning, and only when a forwarding header is actually present, plus a startup hint. The Worker is untouched. There is no wire, protocol, saved-state or client-ordering change. `relay serve` is a hidden command, so only operators see the flag. Older git-cloned CLIs running `relay serve` simply lack the option, and an unknown env var is ignored there.

**Tests.** New packages/relay/src/client-ip.test.ts, table-driven.
Legacy fixtures, copied from the current `originatingIp` before it is deleted:
- CF header only
- X-Forwarded-For 'a, b' gives a
- empty CF header plus XFF gives the socket address
- no headers gives the socket address
- socket '::ffff:1.2.3.4' gives 1.2.3.4
- untrusted-header is noted only when a header was used
none: ignores both headers.
cloudflare:
- uses CF and ignores X-Forwarded-For
- 'evil' or '1.2.3.4, 5.6.7.8' falls back to the socket address with invalid-header
hops:
- hops 1: 'spoof, 203.0.113.9' gives 203.0.113.9
- hops 2: 'spoof, 198.51.100.7, 172.16.0.2' gives 198.51.100.7
- hops 2 with one entry, or with no X-Forwarded-For at all, gives the socket address with missing-hop
- '[2001:db8::1]:443' gives 2001:db8::1
- '203.0.113.9:5555' gives 203.0.113.9
- a garbage entry gives the socket address with invalid-header
parseTrustProxy accepts legacy, none, 0, cloudflare, 1 and 10, and rejects 11, -1, true and 'x'.
packages/relay/src/server.test.ts, with `new WebSocket(url, { headers })` against `RelayServer({ maxRoomsPerIp: 1, trustProxy: { kind: "hops", hops: 1 }, logger })`:
- Two hosts with different leftmost but the same rightmost X-Forwarded-For: the second is refused with 'already has 1 open rooms'.
- Different rightmost entries: both are created.
- Legacy default with different leftmost entries: both are created, which documents the default. The logger records exactly one `relay.client_ip_from_client_header` across three requests.
The conformance suite stays unchanged.
New packages/cli/src/session-commands.test.ts: `serveRelay({ ...validLimits, trustProxy: "bogus" })` rejects without binding a port.

## ipv6-network-key: Count per-IP room limits per IPv6 /64 (shared networkKey helper) on both relays

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** relay-shared:shared-limits-module, relay-shared:trust-proxy-opt-in
- **Files:** packages/protocol/src/limits.ts, packages/protocol/src/limits.test.ts, apps/relay-worker/src/index.ts, packages/relay/src/server.ts, packages/relay/src/server.test.ts

**Rationale.** Confirmed. The Worker keys the Network Durable Object on the exact CF-Connecting-IP string (index.ts:123, :314, :429), and the Node relay compares `ownerIp` strings (server.ts:367). An IPv6 host normally controls at least a /64, so it can open unlimited rooms just by changing its source address. Grouping by /64 is standard and makes an IPv6 network behave like an IPv4 NAT. To keep expectations honest: on the Worker the per-IP limit is a soft abuse and cost control, not a quota guarantee. There is no global room cap, and DO invocations can be driven by other means. That is why the value here is moderate and why it rides along with the next reviewed deploy instead of forcing one.
Corrections to the original spec:
(1) The original test mapped `64:ff9b::192.0.2.1` to '64:ff9b:0:0::/64', which would put every NAT64-embedded IPv4 address into one bucket. Treat the well-known NAT64 prefix 64:ff9b::/96 like `::ffff:` and key on the embedded IPv4 address.
(2) The Node relay change calls `clientIp()` from trust-proxy-opt-in, and its test needs `trustProxy: hops`, so it depends on that item. The original listed only shared-limits-module.
(3) Release stays correct during rollout, because closeRoom releases the stored `room.ownerIp` (index.ts:429), not a recomputed key.
Remaining risk: unrelated hosts inside one shared cloud /64 now share 5 rooms, the same trade an IPv4 CGNAT already makes. MAX_ROOMS_PER_IP in wrangler.jsonc is the lever if that ever happens.

**Design.** In packages/protocol/src/limits.ts, add `export function networkKey(address: string): string`. It is pure string parsing, with no node:net, so it runs in Workers:
- Trim and lowercase, and drop any `%zone`.
- `::ffff:a.b.c.d` and `64:ff9b::a.b.c.d` (the /96 well-known NAT64 prefix) map to 'a.b.c.d'.
- An address with no ':' (IPv4 or the 'unknown' sentinel) is returned as is.
- Otherwise expand: at most one '::'; hextets match /^[0-9a-f]{1,4}$/; a dotted-IPv4 tail counts as 2 hextets; there must be exactly 8. Return `${first four hextets with leading zeros stripped, '0' for zero}::/64`.
- Anything invalid is returned trimmed and lowercased, never thrown, so legacy-mode garbage still yields a stable key.

Worker, apps/relay-worker/src/index.ts:123: `const ip = networkKey(request.headers.get("CF-Connecting-IP") ?? "unknown");` Import networkKey from `@multicode/protocol/limits`. Add a comment that `Route.ip` and `RoomState.ownerIp` now hold a network key. Keep the field names, so no storage migration is needed.

Node relay, packages/relay/src/server.ts: at the upgrade handler, `this.acceptHost(webSocket, networkKey(this.clientIp(request).ip), ...)`.

**Compatibility.** The Worker behaviour changes, so this needs a relay deploy through the ci-release cluster's committed-tree deploy flow. There is no client ordering, because clients never see the key. IPv4 keys are byte-identical to today's, so wrangler dev on 127.0.0.1 and every IPv4 user are unaffected. During the deploy window an IPv6 network can hold up to 2× the limit: rooms opened before the deploy sit under the full-address key and new rooms under the /64 key. The old claims release normally on close, or through Network's 24-hour stale cutoff. Persisted RoomState needs no migration. On the Node relay, the in-memory rooms are lost on restart anyway.

**Tests.** Add to packages/protocol/src/limits.test.ts:
- '203.0.113.9' and 'unknown' are unchanged.
- '::ffff:203.0.113.9' and '64:ff9b::192.0.2.1' both give '203.0.113.9' and '192.0.2.1' respectively.
- '2001:DB8:abcd:0012:1:2:3:4' gives '2001:db8:abcd:12::/64'.
- '2001:db8::1' gives '2001:db8:0:0::/64'.
- '::1' gives '0:0:0:0::/64'.
- 'fe80::1%en0' gives 'fe80:0:0:0::/64'.
- Two addresses in the same /64 give equal keys; adjacent /64s give different keys.
- '2001:db8::1::2', '1:2:3:4:5:6:7:8:9' and 'ZZZ' come back trimmed and lowercased, with no throw.
In packages/relay/src/server.test.ts, with `RelayServer({ maxRoomsPerIp: 1, trustProxy: { kind: "hops", hops: 1 } })`:
- Hosts at X-Forwarded-For 2001:db8:1:2::a and 2001:db8:1:2::b: the second is refused.
- 2001:db8:1:2::a and 2001:db8:1:3::a: both are created.
Run the Worker conformance suite under wrangler dev to confirm there is no IPv4 regression. Do not add a Worker IPv6 test, because wrangler dev controls CF-Connecting-IP.

## trust-proxy-default-flip: Later change the Node relay's default from legacy to rightmost-XFF or none

- **Decision:** drop. Superseded after 0.7.12: the default is `none`, as a forged address let anyone past the per-network limits of a relay nobody had configured. A relay behind a proxy warns at the first forwarding header it ignores.
- **Risk:** low
- **Depends on:** relay-shared:trust-proxy-opt-in
- **Files:** 

**Rationale.** I agree with dropping it. Every non-legacy default silently breaks some existing self-hosted setup:
- `none` caps a proxied relay at 5 rooms in total.
- `1` collapses Cloudflare→nginx chains onto edge IPs.
- `cloudflare` breaks plain nginx and Caddy.
The relay cannot detect its own topology. What is at stake is room-slot exhaustion on a private, self-hosted relay. trust-proxy-opt-in adds an explicit mode, a once-per-process warning when headers are trusted, a startup hint and README guidance, which is the right trade. Revisit this only if the project ever operates a public Node relay, and in that case the operator sets the mode explicitly anyway.

**Design.** No code. trust-proxy-opt-in keeps `legacy` as the default and makes it nameable. Setting MULTICODE_TRUST_PROXY=legacy explicitly silences the startup hint, but the header warning log stays, because it reflects real exposure.

**Compatibility.** Not applicable.

**Tests.** Not applicable. The legacy default is pinned by trust-proxy-opt-in's client-ip fixtures and its server.test.ts case.

