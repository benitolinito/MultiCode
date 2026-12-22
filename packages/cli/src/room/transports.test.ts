import { randomBytes } from "node:crypto";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { closeCode, decodePipeData, encodePipeData, maxSealedPayloadBytes, parseInvite, pipeOp, roomJoinUrl, type HostControl, type KickKind } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { RoomClient } from "@multicode/room-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { RoomTransportEvents } from "./room-host.js";
import { CompositeTransport, DirectTransport, HostBudget, RelayTransport } from "./transports.js";

const code = "K7MNP-4XQ2R";
let transport: DirectTransport | undefined;

afterEach(async () => { await transport?.close(); transport = undefined; });

/** A direct room with one raw participant socket, recording what reached the host. */
async function directRoom() {
  transport = new DirectTransport(code);
  const delivered: Uint8Array[] = [];
  transport.attach({ open: () => {}, data: (_conn, frame) => { delivered.push(frame); }, close: () => {} });
  const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
  const socket = new WebSocket(roomJoinUrl(`ws://127.0.0.1:${port}`, code));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.once("close", (closeCodeValue, reason) => resolve({ code: closeCodeValue, reason: reason.toString() })));
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  return { socket, delivered, closed };
}

/** Resolves once the socket has written everything it was given, so the host has had the chance to read it. */
async function flushed(socket: WebSocket): Promise<void> {
  await new Promise<void>((resolve) => socket.send(new Uint8Array(1), () => resolve()));
}

describe("DirectTransport participant limits", () => {
  it("survives a malformed frame on a connection past the limit", async () => {
    transport = new DirectTransport(code, { maxConnections: 0 });
    transport.attach({ open: () => {}, data: () => {}, close: () => {} });
    const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
    const uncaught: Error[] = [];
    const record = (error: Error) => { uncaught.push(error); };
    process.on("uncaughtException", record);
    try {
      const socket = connect(port, "127.0.0.1");
      const closed = new Promise<void>((resolve) => { socket.once("close", () => resolve()); });
      socket.on("error", () => undefined);
      const { pathname } = new URL(roomJoinUrl(`ws://127.0.0.1:${port}`, code));
      socket.write(`GET ${pathname} HTTP/1.1\r\nHost: host\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}\r\n\r\n`);
      const answer = await new Promise<Buffer>((resolve) => socket.once("data", resolve));
      expect(answer.toString()).toContain("101 Switching Protocols");
      // No mask, which no client may send.
      socket.write(Buffer.from([0x82, 0x01, 0x00]));
      await closed;
    } finally { process.off("uncaughtException", record); }
    expect(uncaught).toEqual([]);
  });

  it("closes a participant that bursts past the relay byte budget", async () => {
    const { socket, delivered, closed } = await directRoom();
    for (let index = 0; index < 12; index += 1) socket.send(new Uint8Array(200 * 1024));
    expect(await closed).toEqual({ code: closeCode.rateLimited, reason: "Rate limit exceeded" });
    expect(delivered.length).toBeLessThanOrEqual(10);
  });

  it("delivers a burst under both the frame and byte budgets", async () => {
    const { socket, delivered } = await directRoom();
    for (let index = 0; index < 149; index += 1) socket.send(new Uint8Array(1024));
    await flushed(socket);
    await expect.poll(() => delivered.length).toBe(150);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it("refuses a frame larger than a sealed payload, like a relay", async () => {
    const { socket, delivered, closed } = await directRoom();
    socket.send(new Uint8Array(maxSealedPayloadBytes + 1));
    expect(await closed).toEqual({ code: closeCode.tooLarge, reason: "Message is too large" });
    expect(delivered).toEqual([]);
  });

  it("refuses an upgrade whose request-target is not a URL, and still admits a participant", async () => {
    transport = new DirectTransport(code);
    transport.attach({ open: () => {}, data: () => {}, close: () => {} });
    const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
    for (const target of ["//[", "http://["]) expect(await rawUpgrade(port, target)).toBe("HTTP/1.1 401 Unauthorized");
    const socket = new WebSocket(roomJoinUrl(`ws://127.0.0.1:${port}`, code));
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.terminate();
  });

  it("refuses text frames", async () => {
    const { socket, delivered, closed } = await directRoom();
    socket.send("hello");
    expect((await closed).code).toBe(closeCode.binaryOnly);
    expect(delivered).toEqual([]);
  });
});

/** Send a WebSocket upgrade for a raw request-target and resolve with the status line of the answer ("" if the listener only hangs up). */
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

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A loopback listener the way HostedRoom starts it. */
async function loopbackListener(pathSecret = randomBytes(32).toString("base64url")) {
  const loopback = new DirectTransport(code, { pathSecret, loopbackOnly: true });
  const { port } = await loopback.listen({ host: "0.0.0.0", port: 1 });
  cleanups.push(() => loopback.close());
  return { loopback, port, pathSecret, base: `ws://127.0.0.1:${port}/host-ui/${pathSecret}` };
}

const loopbackSockets = (transport: DirectTransport) => [...(transport as unknown as { sockets: Map<number, WebSocket> }).sockets.values()];

/** Resolves true when the socket opens, false when the server refuses the upgrade. */
function upgrades(url: string, headers: Record<string, string> = {}): Promise<boolean> {
  const socket = new WebSocket(url, { headers });
  cleanups.push(() => socket.terminate());
  return new Promise((resolve) => { socket.once("open", () => resolve(true)); socket.once("error", () => resolve(false)); });
}

describe("the loopback DirectTransport", () => {
  it("listens on 127.0.0.1 whatever it is given", async () => {
    const { port } = await loopbackListener();
    expect(port).not.toBe(1);
    expect(await upgrades(`${roomJoinUrl(`ws://127.0.0.1:${port}/host-ui/x`, code).href}`)).toBe(false);
  });

  it("refuses an upgrade whose request-target is not a URL, and still admits its client", async () => {
    const { port, base } = await loopbackListener();
    for (const target of ["//[", "http://["]) expect(await rawUpgrade(port, target)).toBe("HTTP/1.1 401 Unauthorized");
    expect(await upgrades(roomJoinUrl(base, code).href)).toBe(true);
  });

  it("accepts the RoomClient's request, and refuses a wrong secret, an Origin header and any other Host", async () => {
    const { loopback, port, pathSecret, base } = await loopbackListener();
    const join = roomJoinUrl(base, code).href;
    const sameLength = `${pathSecret.slice(0, -1)}${pathSecret.endsWith("A") ? "B" : "A"}`;
    expect(await upgrades(roomJoinUrl(`ws://127.0.0.1:${port}/host-ui/wrong`, code).href)).toBe(false);
    expect(await upgrades(roomJoinUrl(`ws://127.0.0.1:${port}/host-ui/${sameLength}`, code).href)).toBe(false);
    expect(await upgrades(roomJoinUrl(`ws://127.0.0.1:${port}`, code).href)).toBe(false);
    expect(await upgrades(roomJoinUrl(base, "AAAAA-BBBBB").href)).toBe(false);
    expect(await upgrades(join, { Origin: "http://127.0.0.1" })).toBe(false);
    expect(await upgrades(join, { Origin: "null" })).toBe(false);
    expect(await upgrades(join, { Host: `localhost:${port}` })).toBe(false);
    expect(await upgrades(join, { Host: `127.0.0.2:${port}` })).toBe(false);
    expect(await upgrades(join, { Host: "127.0.0.1" })).toBe(false);
    expect(await upgrades(join)).toBe(true);
    for (const socket of loopbackSockets(loopback)) socket.terminate();

    // The extension's client: parseInvite with the announced url as the base, then a RoomClient.
    const invite = parseInvite(`${code}.${randomBytes(32).toString("base64url")}`, base);
    const opened = vi.fn();
    loopback.attach({ open: opened, data: () => undefined, close: () => undefined });
    const client = new RoomClient({ invite, hello: { name: "Ada" }, onMessage: () => undefined, reconnectDelayMs: 1_000 });
    cleanups.push(() => client.close());
    client.start();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
  });
});

/** A relay that creates one room, opens connections on request and answers a resume with the given open conns; `refuseFirst` turns the first connection away, as an unavailable relay does. */
async function scriptedRelay({ refuseFirst = false } = {}) {
  let refusals = refuseFirst ? 1 : 0;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient: (_info, done) => { if (refusals > 0) { refusals -= 1; done(false, 503); } else done(true); } });
  await new Promise((resolve) => server.once("listening", resolve));
  let host: WebSocket | undefined;
  let stillOpen: number[] = [];
  const received: Array<{ op: number; conn: number; payload: number[] } | HostControl> = [];
  server.on("connection", (socket) => socket.once("message", (data) => {
    const message = JSON.parse(data.toString()) as HostControl;
    host = socket;
    socket.send(JSON.stringify(message.t === "create" ? { t: "created", code, resumeToken: "token" } : { t: "resumed", code, conns: stillOpen }));
    socket.on("message", (frame, isBinary) => {
      if (!isBinary) { received.push(JSON.parse(frame.toString()) as HostControl); return; }
      const decoded = decodePipeData(new Uint8Array(frame as Buffer));
      received.push({ op: decoded.op, conn: decoded.conn, payload: [...decoded.payload] });
    });
  }));
  cleanups.push(() => new Promise<void>((resolve) => { for (const client of server.clients) client.terminate(); server.close(() => resolve()); }));
  const address = server.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${address.port}`,
    received,
    open: (conn: number) => host?.send(JSON.stringify({ t: "open", conn })),
    data: (conn: number, payload: number[]) => host?.send(encodePipeData(pipeOp.direct, conn, new Uint8Array(payload))),
    /** Drop the host's socket; its resume will find only `conns` still open. */
    drop: (conns: number[]) => { stillOpen = conns; host?.terminate(); },
  };
}

describe("CompositeTransport", () => {
  it("numbers relay and loopback connections apart, routes send and kick, broadcasts to both, and reconciles only relay conns", async () => {
    const relayServer = await scriptedRelay();
    const relay = new RelayTransport(relayServer.url, () => undefined, 10_000);
    cleanups.push(() => relay.close());
    await relay.open();
    const { loopback, base } = await loopbackListener();
    const composite = new CompositeTransport([{ origin: "relay", transport: relay }, { origin: "loopback", transport: loopback }]);
    const events = { opened: [] as number[], closed: [] as number[], data: [] as Array<[number, number[]]> };
    composite.attach({ open: (conn) => { events.opened.push(conn); }, close: (conn) => { events.closed.push(conn); }, data: (conn, frame) => { events.data.push([conn, [...frame]]); } } satisfies RoomTransportEvents);

    // Relay conn 1 and loopback conn 1 must not collide.
    relayServer.open(1);
    await vi.waitFor(() => expect(events.opened).toHaveLength(1));
    const ui = new WebSocket(roomJoinUrl(base, code));
    cleanups.push(() => ui.terminate());
    const uiFrames: number[][] = [];
    const uiClosed = new Promise<number>((resolve) => ui.once("close", (closeCodeValue) => resolve(closeCodeValue)));
    ui.on("message", (data, isBinary) => { if (isBinary) uiFrames.push([...(data as Buffer)]); });
    await new Promise((resolve) => ui.once("open", resolve));
    relayServer.open(2);
    await vi.waitFor(() => expect(events.opened).toHaveLength(3));
    const [relayOne, uiConn, relayTwo] = events.opened as [number, number, number];
    expect(new Set(events.opened).size).toBe(3);
    expect([composite.origin(relayOne), composite.origin(uiConn), composite.origin(relayTwo)]).toEqual(["relay", "loopback", "relay"]);

    relayServer.data(2, [7]);
    ui.send(new Uint8Array([9]));
    await vi.waitFor(() => expect(events.data).toEqual(expect.arrayContaining([[relayTwo, [7]], [uiConn, [9]]])));

    composite.send(relayTwo, new Uint8Array([1]));
    composite.send(uiConn, new Uint8Array([2]));
    composite.broadcast(new Uint8Array([3]));
    await vi.waitFor(() => expect(uiFrames).toEqual([[2], [3]]));
    await vi.waitFor(() => expect(relayServer.received).toEqual([{ op: pipeOp.direct, conn: 2, payload: [1] }, { op: pipeOp.broadcast, conn: 0, payload: [3] }]));

    // The relay's resume finds only conn 2: conn 1 closes, the loopback client is untouched.
    relayServer.drop([2]);
    await vi.waitFor(() => expect(events.closed).toEqual([relayOne]));
    expect(composite.origin(relayOne)).toBeUndefined();
    relayServer.data(1, [5]);
    expect(ui.readyState).toBe(WebSocket.OPEN);

    composite.kick(relayTwo, "Bye", "removed" satisfies KickKind);
    await vi.waitFor(() => expect(relayServer.received).toContainEqual(expect.objectContaining({ t: "kick", conn: 2, reason: "Bye" })));
    composite.kick(uiConn, "Catch up", "catch-up");
    expect(await uiClosed).toBe(closeCode.catchUp);
    await vi.waitFor(() => expect(events.closed).toEqual([relayOne, uiConn]));
    expect(events.data.filter(([conn]) => conn === relayOne)).toEqual([]);
  });

  it("drops data for a connection it never opened", () => {
    let parts: RoomTransportEvents | undefined;
    const part = { attach: (events: RoomTransportEvents) => { parts = events; }, send: () => undefined, broadcast: () => undefined, kick: () => undefined };
    const composite = new CompositeTransport([{ origin: "loopback", transport: part }]);
    const data = vi.fn();
    composite.attach({ open: () => undefined, close: () => undefined, data });
    parts?.data(4, new Uint8Array([1]));
    parts?.close(4);
    expect(data).not.toHaveBeenCalled();
  });
});

describe("checkpoint pacing hooks", () => {
  it("HostBudget charges every frame, never refuses one, and lets bulk sends through only above the reserve", () => {
    let now = 0;
    const budget = new HostBudget({ capacity: 100, refillPerSecond: 10, reserve: 20, now: () => now });
    expect(budget.delayMs(80)).toBe(0);
    expect(budget.delayMs(81)).toBe(100);
    budget.charge(150);
    // 50 below zero: 80 + 20 short for a 10-byte send, at 10 a second.
    expect(budget.delayMs(10)).toBe(8_000);
    now = 8_000;
    expect(budget.delayMs(10)).toBe(0);
    // It refills to capacity and no further.
    now = 1_000_000;
    expect(budget.delayMs(80)).toBe(0);
    expect(budget.delayMs(81)).toBeGreaterThan(0);
  });

  it("RelayTransport charges its frames to the host budget, reports held frames as buffered, and reports an outage", async () => {
    const relayServer = await scriptedRelay();
    const relay = new RelayTransport(relayServer.url, () => undefined, 10_000);
    cleanups.push(() => relay.close());
    await relay.open();
    expect(relay.kind).toBe("relay");
    const outages: Array<(conn: number) => boolean> = [];
    relay.onOutage((affects) => outages.push(affects));
    // 64 MiB less the 8 MiB reserve.
    expect(relay.bulkDelayMs(56 * 1024 * 1024)).toBe(0);
    relay.broadcast(new Uint8Array(1024 * 1024));
    expect(relay.bulkDelayMs(56 * 1024 * 1024)).toBeGreaterThan(0);

    relayServer.drop([]);
    await vi.waitFor(() => expect(outages).toHaveLength(1));
    expect(outages[0]?.(7)).toBe(true);
  });

  it("RelayTransport says once that it is waiting for an unavailable relay to create the room, without reporting a connection change", { timeout: 20_000 }, async () => {
    const relayServer = await scriptedRelay({ refuseFirst: true });
    const statuses: string[] = [];
    const relay = new RelayTransport(relayServer.url, (message) => statuses.push(message), 10_000);
    cleanups.push(() => relay.close());
    const changes: string[] = [];
    relay.onConnectionChange((state) => changes.push(state));
    let waiting = 0;
    await expect(relay.open(() => { waiting += 1; })).resolves.toEqual({ code });
    expect(waiting).toBe(1);
    expect(statuses).toEqual(["Relay unavailable; waiting for it to come back…"]);
    // VS Code's relay status is about a room that exists; there was none yet.
    expect(changes).toEqual([]);
  });

  it("DirectTransport reports each socket's backlog and none for the uplink", async () => {
    const { socket } = await directRoom();
    expect(transport?.kind).toBe("direct");
    expect(transport?.connected).toBe(true);
    expect(transport?.bufferedAmount()).toBe(0);
    expect(transport?.bufferedAmount(1)).toBe(0);
    expect(transport?.bufferedAmount(99)).toBe(0);
    socket.close();
  });

  it("CompositeTransport maps a connection to its part and limits a part's outage to its connections", () => {
    const handlers: Array<(affects: (conn: number) => boolean) => void> = [];
    const events: RoomTransportEvents[] = [];
    const part = (withOutage: boolean) => ({
      attach: (attached: RoomTransportEvents) => { events.push(attached); },
      send: () => undefined, broadcast: () => undefined, kick: () => undefined,
      ...(withOutage ? { onOutage: (handler: (affects: (conn: number) => boolean) => void) => { handlers.push(handler); } } : {}),
    });
    const relay = part(true), loopback = part(false);
    const composite = new CompositeTransport([{ origin: "relay", transport: relay }, { origin: "loopback", transport: loopback }]);
    const opened: number[] = [];
    composite.attach({ open: (conn) => { opened.push(conn); }, data: () => undefined, close: () => undefined });
    events[0]?.open(5);
    events[1]?.open(5);
    const [viaRelay, viaLoopback] = opened as [number, number];
    expect(composite.partFor(viaRelay)).toEqual({ transport: relay, conn: 5 });
    expect(composite.partFor(viaLoopback)).toEqual({ transport: loopback, conn: 5 });
    expect(composite.partFor(99)).toBeUndefined();
    const affected: Array<(conn: number) => boolean> = [];
    composite.onOutage((affects) => affected.push(affects));
    expect(handlers).toHaveLength(1);
    handlers[0]?.(() => true);
    expect([affected[0]?.(viaRelay), affected[0]?.(viaLoopback)]).toEqual([true, false]);
  });
});

describe("RelayTransport reconnecting", () => {
  it("gives up on a resume nothing answers, and tries again", async () => {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    // A network path to the relay whose second connection is accepted and then never answered.
    const open: Socket[] = [];
    let connections = 0;
    const network = createServer((socket) => {
      open.push(socket);
      socket.on("error", () => undefined);
      if (++connections === 2) return;
      const upstream = connect(port, "127.0.0.1");
      upstream.on("error", () => socket.destroy());
      upstream.on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
    const host = new RelayTransport(`ws://127.0.0.1:${(network.address() as AddressInfo).port}`, () => undefined, 30_000, 100);
    const states: string[] = [];
    host.onConnectionChange((state) => { states.push(state); });
    try {
      await host.open();
      for (const socket of open) socket.destroy();
      await vi.waitFor(() => expect(states).toEqual(["reconnecting", "connected"]), { timeout: 15_000 });
      expect(connections).toBe(3);
    } finally {
      await host.close();
      for (const socket of open) socket.destroy();
      network.close();
      await relay.close();
    }
  }, 20_000);
});
