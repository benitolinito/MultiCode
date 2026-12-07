import { decodePipeData, encodePipeData, pipeOp, type ParticipantControl, type RelayControl } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { RelayServer } from "./server.js";

type Received = { text: unknown } | { binary: Uint8Array };

class Peer {
  private readonly received: Received[] = [];
  private readonly waiters: Array<() => void> = [];
  closed: Promise<{ code: number; reason: string }>;

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data, isBinary) => {
      this.received.push(isBinary ? { binary: new Uint8Array(data as Buffer) } : { text: JSON.parse(data.toString()) as unknown });
      for (const waiter of this.waiters.splice(0)) waiter();
    });
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  async next<T = unknown>(predicate: (value: Received) => boolean = () => true): Promise<T> {
    for (;;) {
      const index = this.received.findIndex(predicate);
      if (index >= 0) {
        const value = this.received.splice(index, 1)[0] as Received;
        return ("text" in value ? value.text : value.binary) as T;
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  control<T extends RelayControl | ParticipantControl>(t: T["t"]): Promise<T> {
    return this.next<T>((value) => "text" in value && (value.text as { t?: string }).t === t);
  }

  binary(): Promise<Uint8Array> { return this.next<Uint8Array>((value) => "binary" in value); }
  send(value: unknown): void { this.socket.send(JSON.stringify(value)); }
}

async function connect(url: string): Promise<Peer> {
  const socket = new WebSocket(url);
  const peer = new Peer(socket);
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  return peer;
}

const bytes = (...values: number[]) => new Uint8Array(values);

describe("RelayServer pipe", () => {
  const servers: RelayServer[] = [];
  const peers: Peer[] = [];
  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.socket.terminate();
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function start(options: ConstructorParameters<typeof RelayServer>[0] = {}) {
    const server = new RelayServer({ logger: () => undefined, ...options });
    servers.push(server);
    const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
    const base = `ws://127.0.0.1:${port}`;
    const open = async (path: string) => { const peer = await connect(`${base}${path}`); peers.push(peer); return peer; };
    const host = async () => {
      const peer = await open("/v3/host");
      peer.send({ t: "create" });
      const created = await peer.control<Extract<RelayControl, { t: "created" }>>("created");
      return { host: peer, created };
    };
    return { port, base, open, host };
  }

  it("forwards opaque frames between a host and its participants", async () => {
    const relay = await start();
    expect(await (await fetch(`http://127.0.0.1:${relay.port}/health`)).json()).toMatchObject({ ok: true, rooms: 0 });
    const { host, created } = await relay.host();
    expect(created.code).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);

    const alice = await relay.open(`/v3/rooms/${created.code.replace("-", "").toLowerCase()}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    const bob = await relay.open(`/v3/rooms/${created.code}`);
    const bobConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    expect(aliceConn).not.toBe(bobConn);

    alice.socket.send(bytes(1, 2, 3));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(1, 2, 3) });
    host.socket.send(encodePipeData(pipeOp.direct, bobConn, bytes(9)));
    expect(await bob.binary()).toEqual(bytes(9));
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(7, 7)));
    expect(await alice.binary()).toEqual(bytes(7, 7));
    expect(await bob.binary()).toEqual(bytes(7, 7));

    host.send({ t: "kick", conn: bobConn, reason: "Invalid room key" });
    expect(await bob.control("error")).toMatchObject({ message: "Invalid room key", fatal: true });
    expect((await bob.closed).reason).toBe("Invalid room key");
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: bobConn });

    alice.socket.send("not binary");
    expect((await alice.closed).code).toBe(1003);
    expect(await (await fetch(`http://127.0.0.1:${relay.port}/health`)).json()).toMatchObject({ rooms: 1, connections: 0 });
  });

  it("keeps participants through a host reconnect and closes the room when the host ends it", async () => {
    const relay = await start();
    const { host, created } = await relay.host();
    const alice = await relay.open(`/v3/rooms/${created.code}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;

    host.socket.terminate();
    expect(await alice.control("host")).toEqual({ t: "host", status: "away" });
    alice.socket.send(bytes(1));
    expect(await alice.control("error")).toMatchObject({ message: expect.stringMatching(/reconnecting/) });

    const impostor = await relay.open("/v3/host");
    impostor.send({ t: "resume", code: created.code, resumeToken: "x".repeat(43) });
    expect(await impostor.control("error")).toMatchObject({ fatal: true });

    const resumed = await relay.open("/v3/host");
    resumed.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    expect(await resumed.control("resumed")).toEqual({ t: "resumed", code: created.code, conns: [aliceConn] });
    expect(await alice.control("host")).toEqual({ t: "host", status: "back" });
    alice.socket.send(bytes(5));
    expect(decodePipeData(await resumed.binary()).payload).toEqual(bytes(5));

    resumed.socket.close(1000, "Host stopped room");
    expect(await alice.control("error")).toMatchObject({ message: "The host ended the room", fatal: true });
    const late = await relay.open(`/v3/rooms/${created.code}`);
    expect(await late.control("error")).toMatchObject({ message: expect.stringMatching(/Room not found/) });
  });

  it("closes a room whose host never comes back", async () => {
    const relay = await start({ hostResumeWindowMs: 50 });
    const { host, created } = await relay.host();
    const alice = await relay.open(`/v3/rooms/${created.code}`);
    await host.control("open");
    host.socket.terminate();
    expect(await alice.control("error")).toMatchObject({ message: "The host did not reconnect", fatal: true });
  });

  it("enforces room, network, participant, and rate limits", async () => {
    const relay = await start({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const { host, created } = await relay.host();
    const second = await relay.open("/v3/host");
    second.send({ t: "create" });
    expect(await second.control("error")).toMatchObject({ message: expect.stringMatching(/already has 1 open room/) });

    const alice = await relay.open(`/v3/rooms/${created.code}`);
    await host.control("open");
    const bob = await relay.open(`/v3/rooms/${created.code}`);
    expect(await bob.control("error")).toMatchObject({ message: expect.stringMatching(/participant limit of 1/) });

    for (let index = 0; index < 400; index += 1) alice.socket.send(bytes(index % 256));
    expect((await alice.closed).code).toBe(1008);
  });

  it("tells clients from before the pipe protocol to update", async () => {
    const relay = await start();
    for (const path of ["/host", "/rooms/K7MNP-4XQ2R"]) {
      const legacy = await relay.open(path);
      expect(await legacy.next()).toMatchObject({ type: "room.error", fatal: true, message: expect.stringMatching(/Update the MultiCode extension/) });
    }
  });
});
