import { decodePipeData, encodePipeData, maxPipeFrameBytes, maxSealedPayloadBytes, pipeOp, type ParticipantControl, type RelayControl } from "@multicode/protocol";
import { afterEach, expect, it } from "vitest";
import WebSocket from "ws";

/**
 * Behavior every MultiCode relay must have. The Node relay and the
 * Cloudflare Worker relay both run these tests, so they cannot drift apart.
 */

export interface RelayUnderTestOptions {
  hostResumeWindowMs?: number;
  maxRoomsPerIp?: number;
  maxParticipantsPerRoom?: number;
}

/** Start (or reuse) a relay with these options and return its base URL, such as `ws://127.0.0.1:7337`. */
export type StartRelay = (options: RelayUnderTestOptions) => Promise<{ base: string }>;

type Received = { text: unknown } | { binary: Uint8Array };

export class Peer {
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
  /** Text messages received and not yet taken. */
  texts(): Array<{ t?: string }> { return this.received.flatMap((value) => "text" in value ? [value.text as { t?: string }] : []); }
  send(value: unknown): void { this.socket.send(JSON.stringify(value)); }
}

const bytes = (...values: number[]) => new Uint8Array(values);

export function relayConformance(start: StartRelay): void {
  const peers: Peer[] = [];
  afterEach(() => { for (const peer of peers.splice(0)) peer.socket.terminate(); });

  async function relay(options: RelayUnderTestOptions = {}) {
    const { base } = await start(options);
    // Hosts and participants accept frames no larger than the relay does, like the real clients.
    const open = async (path: string) => {
      const socket = new WebSocket(`${base}${path}`, { maxPayload: maxPipeFrameBytes });
      const peer = new Peer(socket);
      peers.push(peer);
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return peer;
    };
    const host = async () => {
      const peer = await open("/v3/host");
      peer.send({ t: "create" });
      const created = await peer.control<Extract<RelayControl, { t: "created" }>>("created");
      return { host: peer, created };
    };
    const resume = (code: string) => open(`/v3/host?room=${code}`);
    return { base, open, host, resume };
  }

  it("forwards opaque frames between a host and its participants", async () => {
    const { base, open, host: createHost } = await relay();
    expect(await (await fetch(`${base.replace(/^ws/, "http")}/health`)).json()).toMatchObject({ ok: true });
    const { host, created } = await createHost();
    expect(created.code).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);

    const alice = await open(`/v3/rooms/${created.code.replace("-", "").toLowerCase()}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    const bob = await open(`/v3/rooms/${created.code}`);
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

    // Asked to reconnect: closed with the reason, but not told the room is over.
    const carol = await open(`/v3/rooms/${created.code}`);
    const carolConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    host.send({ t: "kick", conn: carolConn, reason: "The host reconnected; catching you up", fatal: false });
    expect((await carol.closed).reason).toBe("The host reconnected; catching you up");
    expect(carol.texts().filter((message) => message.t === "error")).toEqual([]);
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: carolConn });

    alice.socket.send("not binary");
    expect((await alice.closed).reason).toBe("Room messages must be binary");
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: aliceConn });
  });

  it("keeps participants through a host reconnect and closes the room when the host ends it", async () => {
    const { open, host: createHost, resume } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;

    host.socket.terminate();
    // Participants are told how long the room will wait for its host.
    expect(await alice.control("host")).toMatchObject({ t: "host", status: "away", waitMs: expect.any(Number) });
    alice.socket.send(bytes(1));
    expect(await alice.control("error")).toMatchObject({ message: expect.stringMatching(/reconnecting/) });

    const impostor = await resume(created.code);
    impostor.send({ t: "resume", code: created.code, resumeToken: "x".repeat(43) });
    expect(await impostor.control("error")).toMatchObject({ fatal: true });

    // A connection opened to resume one room cannot create a room under that code.
    const squatter = await resume("K7MNP-4XQ2R");
    squatter.send({ t: "create" });
    expect(await squatter.control("error")).toMatchObject({ fatal: true });

    const resumed = await resume(created.code);
    resumed.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    expect(await resumed.control("resumed")).toEqual({ t: "resumed", code: created.code, conns: [aliceConn] });
    expect(await alice.control("host")).toEqual({ t: "host", status: "back" });
    alice.socket.send(bytes(5));
    expect(decodePipeData(await resumed.binary()).payload).toEqual(bytes(5));

    resumed.socket.close(1000, "Host stopped room");
    expect(await alice.control("error")).toMatchObject({ message: "The host ended the room", fatal: true });
    const late = await open(`/v3/rooms/${created.code}`);
    expect(await late.control("error")).toMatchObject({ message: expect.stringMatching(/Room not found/) });
  });

  it("closes a room whose host never comes back", async () => {
    const { open, host: createHost } = await relay({ hostResumeWindowMs: 50 });
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    await host.control("open");
    host.socket.terminate();
    expect(await alice.control("error")).toMatchObject({ message: "The host did not reconnect", fatal: true });
  });

  it("enforces network, participant, and rate limits", async () => {
    const { open, host: createHost } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const { host, created } = await createHost();
    const second = await open("/v3/host");
    second.send({ t: "create" });
    expect(await second.control("error")).toMatchObject({ message: expect.stringMatching(/already has 1 open room/) });

    const alice = await open(`/v3/rooms/${created.code}`);
    await host.control("open");
    const bob = await open(`/v3/rooms/${created.code}`);
    expect(await bob.control("error")).toMatchObject({ message: expect.stringMatching(/participant limit of 1/) });

    for (let index = 0; index < 400; index += 1) alice.socket.send(bytes(index % 256));
    expect((await alice.closed).reason).toBe("Rate limit exceeded");
    // Ending the room frees the network's room slot.
    host.socket.close(1000, "Host stopped room");
    await host.closed;
    await expect.poll(async () => {
      const retry = await open("/v3/host");
      retry.send({ t: "create" });
      return (await retry.next<{ t?: string }>((value) => "text" in value)).t;
    }, { timeout: 3_000 }).toBe("created");
  });

  it("refuses participant frames that would not fit in the host's frame once the pipe header is added", async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;

    alice.socket.send(new Uint8Array(maxSealedPayloadBytes).fill(1));
    const largest = decodePipeData(await host.binary());
    expect(largest.conn).toBe(aliceConn);
    expect(largest.payload.byteLength).toBe(maxSealedPayloadBytes);

    alice.socket.send(new Uint8Array(maxSealedPayloadBytes + 1));
    expect((await alice.closed).reason).toBe("Message is too large");
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: aliceConn });
    // The host is still connected and still gets frames.
    const bob = await open(`/v3/rooms/${created.code}`);
    const bobConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    bob.socket.send(bytes(4));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: bobConn, payload: bytes(4) });
  });

  it("refuses a JSON null from a host and keeps serving rooms", async () => {
    const { open, host: createHost } = await relay();
    const hello = await open("/v3/host");
    hello.socket.send("null");
    expect(await hello.control("error")).toMatchObject({ message: "Expected a room create or resume request", fatal: true });
    await hello.closed;

    const { host, created } = await createHost();
    host.socket.send("null");
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    alice.socket.send(bytes(2));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(2) });
  });

  it("answers pings, so clients can notice a dead connection", async () => {
    const { host: createHost } = await relay();
    const { host } = await createHost();
    const pong = new Promise<Buffer>((resolve) => host.socket.once("pong", resolve));
    host.socket.ping(Buffer.from("are you there"));
    expect((await pong).toString()).toBe("are you there");
  });

  it("tells clients from before the pipe protocol to update", async () => {
    const { open } = await relay();
    for (const path of ["/host", "/rooms/K7MNP-4XQ2R"]) {
      const legacy = await open(path);
      expect(await legacy.next()).toMatchObject({ type: "room.error", fatal: true, message: expect.stringMatching(/Update the MultiCode extension/) });
    }
  });
}
