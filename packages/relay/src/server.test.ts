import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { closeCode, type RelayControl } from "@multicode/protocol";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Peer, relayConformance } from "./conformance.js";
import { RelayServer, type RelayLogger } from "./server.js";
import { loadViewerAssets } from "./viewer-assets.js";

describe("Node relay", () => {
  const servers: RelayServer[] = [];
  afterAll(async () => { await Promise.all(servers.map((server) => server.close())); });

  async function start(options: ConstructorParameters<typeof RelayServer>[0] = {}) {
    const server = new RelayServer({ logger: () => undefined, ...options });
    servers.push(server);
    const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
    return { base: `ws://127.0.0.1:${port}`, port };
  }

  relayConformance((options) => start({ ...options, viewerAssets: { html: "viewer", script: "code", style: "theme" } }));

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

    it("keeps the legacy default, which trusts the leftmost entry, and warns once", async () => {
      const events: string[] = [];
      const logger: RelayLogger = (_level, event) => { events.push(event); };
      const { base } = await start({ maxRoomsPerIp: 1, logger });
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
