import { readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { closeCode, encodePipeData, pipeOp, type RelayControl } from "@multicode/protocol";
import { afterAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { admit, Peer, relayConformance } from "./conformance.js";
import { RelayServer, type RelayLogger } from "./server.js";
import { BacklogBound } from "./sockets.js";
import { loadViewerAssets } from "./viewer-assets.js";

describe("Node relay", () => {
  const servers: RelayServer[] = [];
  afterAll(async () => { await Promise.all(servers.map((server) => server.close())); });

  async function start(options: ConstructorParameters<typeof RelayServer>[0] = {}) {
    const server = new RelayServer({ logger: () => undefined, ...options });
    servers.push(server);
    const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
    return { base: `ws://127.0.0.1:${port}`, port, server };
  }

  relayConformance((options) => start({ ...options, trustProxy: { kind: "cloudflare" }, viewerAssets: { html: "viewer", script: "code", style: "theme" } }));

  it("serves only the browser guest files when the viewer is enabled", async () => {
    const directory = new URL("../../../website/watch/", import.meta.url);
    const { port } = await start({ viewerAssets: await loadViewerAssets(fileURLToPath(directory)) });
    const root = `http://127.0.0.1:${port}/watch/`;
    for (const [path, type] of [["", "text/html"], ["viewer.js", "text/javascript"], ["viewer.css", "text/css"]] as const) {
      const response = await fetch(root + path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type + "; charset=utf-8");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await response.text()).toBe(await readFile(new URL(path || "index.html", directory), "utf8"));
    }
    expect((await fetch(root + "unknown.js")).status).toBe(404);
    expect((await fetch(root, { method: "POST" })).status).toBe(404);
    const disabled = await start();
    expect((await fetch(`http://127.0.0.1:${disabled.port}/watch/`)).status).toBe(404);
  });

  it("reports rooms and connections on its health endpoint", async () => {
    const { base, port } = await start();
    const health = async () => (await fetch(`http://127.0.0.1:${port}/health`)).json() as Promise<Record<string, unknown>>;
    expect(await health()).toMatchObject({ ok: true, rooms: 0, connections: 0 });
    const host = new WebSocket(`${base}/v3/host`);
    await new Promise((resolve) => host.once("open", resolve));
    host.send(JSON.stringify({ t: "create" }));
    await new Promise((resolve) => host.once("message", resolve));
    expect(await health()).toMatchObject({ rooms: 1 });
    host.terminate();
  });

  it("creates no room from a hello that arrives after the setup timeout", async () => {
    const { base, port } = await start({ authenticationTimeoutMs: 50 });
    const host = new WebSocket(`${base}/v3/host`);
    await new Promise((resolve) => host.once("open", resolve));
    // The refusal arrives first. Answering inside the listener, before ws reads the close frame behind it,
    // gets the hello to the relay after it started closing, as a hello sent just before the timeout does.
    const closed = new Promise((resolve) => host.once("close", resolve));
    host.once("message", () => host.send(JSON.stringify({ t: "create" })));
    await closed;
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({ rooms: 0 });
  });

  it("refuses an upgrade whose request-target is not a URL and keeps serving", async () => {
    const { base, port } = await start();
    for (const target of ["//[", "http://["]) expect(await rawUpgrade(port, target)).toBe("HTTP/1.1 404 Not Found");
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({ ok: true });
    const host = new Peer(new WebSocket(`${base}/v3/host`));
    await new Promise((resolve) => host.socket.once("open", resolve));
    host.send({ t: "create" });
    await host.control("created");
    host.socket.terminate();
  });

  it("survives a malformed frame on a connection it has not admitted or is refusing", async () => {
    const { base, port } = await start({ maxParticipantsPerRoom: 1 });
    const host = new Peer(new WebSocket(`${base}/v3/host`));
    await new Promise((resolve) => host.socket.once("open", resolve));
    host.send({ t: "create" });
    const { code } = await host.control<Extract<RelayControl, { t: "created" }>>("created");
    const guest = new WebSocket(`${base}/v3/rooms/${code}`);
    await new Promise((resolve) => guest.once("open", resolve));

    const uncaught: Error[] = [];
    const record = (error: Error) => { uncaught.push(error); };
    process.on("uncaughtException", record);
    try {
      // A host yet to say hello, an unknown room, an outdated client and a full room.
      await Promise.all(["/v3/host", "/v3/rooms/AAAAA-AAAAA", "/host", `/v3/rooms/${code}`].map((target) => malformedFrame(port, target)));
    } finally { process.off("uncaughtException", record); }
    expect(uncaught).toEqual([]);
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({ rooms: 1 });
    guest.terminate();
    host.socket.terminate();
  });

  it("logs a rate-limited participant once, however much it goes on sending", async () => {
    const events: string[] = [];
    const { base } = await start({ logger: (_level, event) => { events.push(event); } });
    const host = new Peer(new WebSocket(`${base}/v3/host`));
    await new Promise((resolve) => host.socket.once("open", resolve));
    host.send({ t: "create" });
    const { code } = await host.control<Extract<RelayControl, { t: "created" }>>("created");
    const guest = new WebSocket(`${base}/v3/rooms/${code}`);
    await new Promise((resolve) => guest.once("open", resolve));
    const closed = new Promise((resolve) => guest.once("close", resolve));
    // All in one go, before the relay's close can arrive.
    for (let sent = 0; sent < 5_000; sent++) guest.send(Buffer.from([1]));
    await closed;
    expect(events.filter((event) => event === "connection.rate_limited")).toHaveLength(1);
    host.socket.terminate();
  });

  describe("per-IP room limit", () => {
    /** Open a host with these forwarding headers and report whether its room was created or the error it got. */
    async function createRoom(base: string, forwardedFor: string): Promise<string> {
      const peer = new Peer(new WebSocket(`${base}/v3/host`, { headers: { "x-forwarded-for": forwardedFor } }));
      await new Promise((resolve) => peer.socket.once("open", resolve));
      peer.send({ t: "create" });
      const reply = await peer.next<{ t: string; message?: string }>();
      return reply.t === "created" ? "created" : String(reply.message);
    }

    it("trusts only the rightmost X-Forwarded-For entry with one trusted hop", async () => {
      const { base } = await start({ maxRoomsPerIp: 1, trustProxy: { kind: "hops", hops: 1 } });
      expect(await createRoom(base, "198.51.100.1, 203.0.113.9")).toBe("created");
      expect(await createRoom(base, "198.51.100.2, 203.0.113.9")).toBe("This network already has 1 open rooms");
      expect(await createRoom(base, "198.51.100.1, 203.0.113.10")).toBe("created");
    });

    it("believes no forwarding header by default, and says once that a proxy needs a setting", async () => {
      const events: Array<[string, Record<string, unknown>]> = [];
      const logger: RelayLogger = (_level, event, details) => { events.push([event, details]); };
      const { base } = await start({ maxRoomsPerIp: 1, logger });
      expect(await createRoom(base, "198.51.100.1")).toBe("created");
      expect(await createRoom(base, "198.51.100.2")).toBe("This network already has 1 open rooms");
      const warned = events.filter(([event]) => event === "relay.forwarding_header_ignored");
      expect(warned).toHaveLength(1);
      expect(warned[0]?.[1].hint).toContain("MULTICODE_TRUST_PROXY");
      expect(JSON.stringify(events)).not.toContain("198.51.100");
    });

    it("trusts the leftmost entry in legacy mode, and warns once", async () => {
      const events: string[] = [];
      const logger: RelayLogger = (_level, event) => { events.push(event); };
      const { base } = await start({ maxRoomsPerIp: 1, logger, trustProxy: { kind: "legacy" } });
      expect(await createRoom(base, "198.51.100.1, 203.0.113.9")).toBe("created");
      expect(await createRoom(base, "198.51.100.2, 203.0.113.9")).toBe("created");
      expect(await createRoom(base, "198.51.100.3, 203.0.113.9")).toBe("created");
      expect(events.filter((event) => event === "relay.client_ip_from_client_header")).toHaveLength(1);
    });

    it("counts IPv6 hosts per /64", async () => {
      const { base } = await start({ maxRoomsPerIp: 1, trustProxy: { kind: "hops", hops: 1 } });
      expect(await createRoom(base, "2001:db8:1:2::a")).toBe("created");
      expect(await createRoom(base, "2001:db8:1:2::b")).toBe("This network already has 1 open rooms");
      expect(await createRoom(base, "2001:db8:1:3::a")).toBe("created");
    });
  });

  describe("what it holds for clients that stop reading", () => {
    const connected = async (url: string) => {
      const peer = new Peer(new WebSocket(url));
      await new Promise((resolve, reject) => { peer.socket.once("open", resolve); peer.socket.once("error", reject); });
      return peer;
    };
    const room = async (base: string) => {
      const host = await connected(`${base}/v3/host`);
      host.send({ t: "create" });
      return { host, created: await host.control<Extract<RelayControl, { t: "created" }>>("created") };
    };
    const join = async (base: string, code: string, host: Peer) => {
      const peer = await connected(`${base}/v3/rooms/${code}`);
      const { conn } = await host.control<Extract<RelayControl, { t: "open" }>>("open");
      await admit(host, peer, conn);
      return { peer, conn };
    };
    const raw = (peer: Peer) => (peer.socket as unknown as { _socket: Socket })._socket;
    /** Read nothing from now on. `ws` resumes its socket when its parser drains, so pause it again then. */
    const stall = (peer: Peer) => { const socket = raw(peer); socket.on("resume", () => socket.pause()); socket.pause(); };
    /** Once the relay has handled all the host sent. */
    const handled = async (host: Peer) => { host.socket.send(new Uint8Array([pipeOp.direct])); await host.control("error"); };
    const serverSockets = (server: RelayServer) => (server as unknown as { webSocketServer: { clients: Set<WebSocket> } }).webSocketServer.clients;
    const size = 170 * 1024;

    it("drops a client that pings and never reads the answers", async () => {
      const { base, server } = await start();
      const { host } = await room(base);
      stall(host);
      const [held] = serverSockets(server);
      let most = 0;
      const closed = new Promise<void>((resolve) => held?.once("close", () => resolve()));
      held?.on("ping", () => { most = Math.max(most, held.bufferedAmount); });
      host.socket.on("error", () => undefined);
      // 125 bytes is the largest ping; far more of them than the kernel's buffers take.
      const flood = setInterval(() => { for (let index = 0; index < 5_000 && host.socket.readyState === WebSocket.OPEN && host.socket.bufferedAmount < 4_000_000; index += 1) host.socket.ping(Buffer.alloc(125)); }, 5);
      try { await closed; } finally { clearInterval(flood); }
      expect(most).toBeLessThan(64 * 1024);
      host.socket.terminate();
    }, 60_000);

    it("drops a client whose pongs answer no ping of the relay's, and keeps one that reads", async () => {
      const { base } = await start({ heartbeatIntervalMs: 200 });
      const [reader, stalled] = [await room(base), await room(base)];
      stall(stalled.host);
      stalled.host.socket.on("error", () => undefined);
      const pongs = setInterval(() => { if (stalled.host.socket.readyState === WebSocket.OPEN) stalled.host.socket.pong(); }, 20);
      try {
        const health = async () => (await (await fetch(`${base.replace("ws", "http")}/health`)).json()) as { rooms: number };
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(reader.host.socket.readyState).toBe(WebSocket.OPEN);
        // Its room waits for it to come back, as for any host that dropped.
        expect((await health()).rooms).toBe(2);
        const resumed = await connected(`${base}/v3/rooms/${stalled.created.code}`);
        expect(await resumed.control("host")).toMatchObject({ status: "away" });
        resumed.socket.terminate();
      } finally { clearInterval(pongs); stalled.host.socket.terminate(); reader.host.socket.terminate(); }
    });

    it("drops the connection furthest behind on the network that holds the most, and only past the relay's bound", async () => {
      const dropped = vi.fn();
      const fake = (bufferedAmount: number) => ({ bufferedAmount, terminate: vi.fn(), once: vi.fn() });
      const bound = new BacklogBound(1_000, dropped);
      const [far, near, alone, idle] = [fake(500), fake(300), fake(200), fake(0)];
      const sent = (socket: ReturnType<typeof fake>, network: string) => bound.sent(socket as unknown as WebSocket, network, 1024 * 1024);
      for (const [socket, network] of [[far, "a"], [near, "a"], [alone, "b"], [idle, "b"]] as const) sent(socket, network);
      expect(dropped).not.toHaveBeenCalled();
      alone.bufferedAmount = 600;
      sent(alone, "b");
      expect(far.terminate).toHaveBeenCalledOnce();
      for (const socket of [near, alone, idle]) expect(socket.terminate).not.toHaveBeenCalled();
      expect(dropped).toHaveBeenCalledExactlyOnceWith(1_400);
    });

    it("keeps everything it holds under its bound, whatever the rooms' readers do", { timeout: 30_000 }, async () => {
      const mib = 1024 * 1024;
      const { base, server } = await start({ maxBufferedBytes: 6 * mib });
      const { host, created } = await room(base);
      const readers = [];
      for (let index = 0; index < 4; index += 1) readers.push(await join(base, created.code, host));
      const { peer: alice } = readers.pop() as (typeof readers)[number];
      for (const { peer } of readers) { stall(peer); peer.socket.on("error", () => undefined); }
      let most = 0;
      let read = 0;
      alice.socket.on("message", () => { read += 1; });
      const total = Math.ceil((16 * mib) / size);
      for (let index = 0; index < total; index += 1) {
        host.socket.send(encodePipeData(pipeOp.broadcast, 0, randomBytes(size)));
        await handled(host);
        most = Math.max(most, [...serverSockets(server)].reduce((sum, socket) => sum + socket.bufferedAmount, 0));
      }
      expect(most).toBeLessThan(8 * mib);
      // Whoever keeps up is not touched.
      await vi.waitFor(() => expect(read).toBe(total));
      expect(alice.socket.readyState).toBe(WebSocket.OPEN);
      for (const { peer } of readers) peer.socket.terminate();
      host.socket.terminate();
    });

    it("lets go of a connection at its first broken frame, with all it held", async () => {
      const { base, server } = await start({ maxParticipantsPerRoom: 1 });
      const { host, created } = await room(base);
      const { peer, conn } = await join(base, created.code, host);
      stall(peer);
      peer.socket.on("error", () => undefined);
      for (let sent = 0; sent < 3 * 1024 * 1024; sent += size) host.socket.send(encodePipeData(pipeOp.direct, conn, randomBytes(size)));
      await handled(host);
      // No mask, which no client may send.
      raw(peer).write(Buffer.from([0x82, 0x01, 0x00]));
      expect(await host.control("close")).toEqual({ t: "close", conn });
      await vi.waitFor(() => expect(serverSockets(server).size).toBe(1));
      expect([...serverSockets(server)].every((socket) => socket.bufferedAmount === 0)).toBe(true);
      host.socket.terminate();
    });

    it("keeps no more than one replaced host's backlog", { timeout: 30_000 }, async () => {
      const { base, server } = await start();
      const { host, created } = await room(base);
      const senders: Peer[] = [];
      const stalledHosts: Peer[] = [];
      let current = host;
      for (let round = 0; round < 4; round += 1) {
        const sender = await join(base, created.code, current);
        senders.push(sender.peer);
        stall(current);
        stalledHosts.push(current);
        current.socket.on("error", () => undefined);
        // Past the kernel's buffers, within one participant's burst and what the relay lets a host fall behind.
        for (let index = 0; index < 11; index += 1) for (const peer of senders) if (peer.socket.readyState === WebSocket.OPEN) peer.socket.send(randomBytes(size));
        await new Promise((resolve) => { sender.peer.socket.once("pong", resolve); sender.peer.socket.ping(); });
        const next = await connected(`${base}/v3/host?room=${created.code}`);
        next.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
        await next.control("resumed");
        current = next;
        const holding = [...serverSockets(server)].filter((socket) => socket.readyState !== WebSocket.OPEN && socket.bufferedAmount > 0);
        expect(holding.length).toBeLessThanOrEqual(1);
      }
      for (const peer of [...senders, ...stalledHosts, current]) peer.socket.terminate();
    });
  });

  it("gives a new room the slot of an abandoned one when full, and never that of one in use", async () => {
    const { base } = await start({ maxRooms: 3, maxRoomsPerIp: 10 });
    const open = async (path: string) => {
      const peer = new Peer(new WebSocket(`${base}${path}`));
      await new Promise((resolve) => peer.socket.once("open", resolve));
      return peer;
    };
    const create = async () => {
      const host = await open("/v3/host");
      host.send({ t: "create" });
      return { host, reply: await host.next<{ t: string; code: string; resumeToken: string }>((value) => "text" in value) };
    };
    const rooms = [await create(), await create(), await create()];
    // The first two lose their hosts, but somebody waits in the second.
    const waiting = await open(`/v3/rooms/${rooms[1]!.reply.code}`);
    for (const { host } of rooms.slice(0, 2)) host.socket.terminate();
    await waiting.control("host");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockImplementation(() => now + 30_000);
      expect((await create()).reply).toMatchObject({ t: "error" });
      clock.mockImplementation(() => now + 90_000);
      expect((await create()).reply.t).toBe("created");
      expect((await create()).reply).toMatchObject({ t: "error", message: expect.stringContaining("room limit") });
    } finally { clock.mockRestore(); }
    const resume = async ({ reply }: { reply: { code: string; resumeToken: string } }) => {
      const peer = await open(`/v3/host?room=${reply.code}`);
      peer.send({ t: "resume", code: reply.code, resumeToken: reply.resumeToken });
      return (await peer.next<{ t: string }>((value) => "text" in value)).t;
    };
    expect(await resume(rooms[0]!)).toBe("error");
    expect(await resume(rooms[1]!)).toBe("resumed");
    expect(rooms[2]!.host.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("ends rooms on shutdown: participants get ended, the host 1001 so it tries to resume", async () => {
    const server = new RelayServer({ logger: () => undefined });
    const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
    const open = async (path: string) => {
      const peer = new Peer(new WebSocket(`ws://127.0.0.1:${port}${path}`));
      await new Promise((resolve) => peer.socket.once("open", resolve));
      return peer;
    };
    const host = await open("/v3/host");
    host.send({ t: "create" });
    const created = await host.control<Extract<RelayControl, { t: "created" }>>("created");
    const alice = await open(`/v3/rooms/${created.code}`);
    await host.control("open");

    await server.close();
    expect(await alice.control("error")).toEqual({ t: "error", message: "The relay is restarting", fatal: true, code: closeCode.ended });
    expect(await alice.closed).toEqual({ code: closeCode.ended, reason: "The relay is restarting" });
    expect(await host.closed).toEqual({ code: 1001, reason: "The relay is restarting" });
  });
});

/** Send a WebSocket upgrade for a raw request-target and resolve with the status line of the answer ("" if the server only hangs up). */
function rawUpgrade(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { received += chunk; });
    socket.once("error", reject);
    socket.once("close", () => resolve(received.split("\r\n")[0] ?? ""));
    socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}

/** Open a WebSocket over a raw socket, send a frame with no mask, which no client may, and wait for the relay to hang up. */
async function malformedFrame(port: number, target: string): Promise<void> {
  const socket = connect(port, "127.0.0.1");
  const closed = new Promise<void>((resolve) => { socket.once("close", () => resolve()); });
  socket.on("error", () => undefined);
  socket.write(`GET ${target} HTTP/1.1\r\nHost: relay\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}\r\n\r\n`);
  await new Promise((resolve) => socket.once("data", resolve));
  socket.write(Buffer.from([0x82, 0x01, 0x00]));
  await closed;
}
