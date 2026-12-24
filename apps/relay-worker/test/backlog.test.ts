import { randomBytes } from "node:crypto";
import { closeCode, closeDisposition, encodePipeData, maxPipeFrameBytes, pipeOp, type RelayControl } from "@multicode/protocol";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Peer, admit } from "../../../packages/relay/src/conformance.js";
import { expectWorkersServing, startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

/**
 * Connections the Worker closed, or that closed themselves, while data was
 * still queued for them. workerd sends a close behind whatever is already
 * queued and keeps that backlog for as long as the TCP connection lasts, even
 * once the other end has answered the close without reading, so the room
 * charges each such backlog against its places until it is delivered, the
 * connection drops, or 15 minutes pass. The Node relay ends a closing
 * connection after 30 s, so these are not part of the shared conformance
 * suite (which has the participant case for both relays).
 */
/**
 * A full room, flooded in two halves. Each participant's 2 MiB byte allowance covers one flood, so the two floods come
 * from different participants: the test once flooded twice from the same 16 and slept 4.5 s for their allowance to
 * refill (4 s from empty), but the relay may still be reading the first flood when the test starts that wait, and a
 * participant rate-limited out of the room left a place free, so the resume that must be refused was let in.
 */
const participantCount = 24;
type Created = Extract<RelayControl, { t: "created" }>;
type Opened = Extract<RelayControl, { t: "open" }>;
type Resumed = Extract<RelayControl, { t: "resumed" }>;
const clearing = "The relay is still clearing this room's old connections";

/** Stop reading a peer's TCP socket, as a reader that wants the relay to hold its backlog would. Returns what reads again. */
function stall(peer: Peer): () => void {
  const raw = (peer.socket as unknown as { _socket: import("node:net").Socket })._socket;
  let stalled = true;
  raw.on("resume", () => { if (stalled) raw.pause(); });
  raw.pause();
  return () => { stalled = false; raw.resume(); };
}

/** Write a close frame straight to the socket: the peer still reads nothing, and its TCP connection stays open. */
function answerClose(peer: Peer): void {
  (peer.socket as unknown as { _sender: { close(code: number, reason: string, mask: boolean, done: () => void): void } })._sender.close(4000, "bye", true, () => {});
}

describe("Cloudflare Worker relay with stalled connections", { timeout: 90_000 }, () => {
  const workers: TestWorker[] = [];
  const peers: Peer[] = [];
  afterEach(async () => { await expectWorkersServing(workers); }, 30_000);
  afterAll(async () => {
    for (const peer of peers) peer.socket.terminate();
    await Promise.all(workers.map((worker) => worker.stop()));
  }, 30_000);

  const start = async (maxParticipantsPerRoom: number) => {
    const worker = await startWorker({ maxParticipantsPerRoom });
    workers.push(worker);
    const open = async (path: string) => {
      // closeTimeout: see conformance.ts; local workerd ends a closed socket's TCP connection late.
      const socket = new WebSocket(`${worker.base}${path}`, { maxPayload: maxPipeFrameBytes, closeTimeout: 1_000 } as WebSocket.ClientOptions);
      const peer = new Peer(socket);
      peers.push(peer);
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return peer;
    };
    const host = await open("/v3/host");
    host.send({ t: "create" });
    const created = await host.control<Created>("created");
    const tryResume = async () => {
      const peer = await open(`/v3/host?room=${created.code}`);
      peer.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
      return { peer, reply: await peer.next<{ t?: string; message?: string; code?: number }>((value) => "text" in value) };
    };
    return { open, host, created, tryResume };
  };

  /**
   * Push a stalled host past the 4 MiB bound: each of `senders` sends its whole 2 MiB burst allowance, 24 MiB from 12,
   * well past what loopback buffers absorb (about 4 MiB on Linux runners). Every participant is then told the host is away.
   */
  const flood = async (senders: Peer[], everyone: Peer[]) => {
    for (const participant of senders) for (let index = 0; index < 12; index += 1) participant.socket.send(randomBytes(170 * 1024));
    for (const participant of everyone) expect(await participant.control("host")).toMatchObject({ t: "host", status: "away" });
  };

  it("lets a host closed for falling behind resume a full room, but not pile up one backlog per connection", async () => {
    const { open, host, created, tryResume } = await start(participantCount);
    const participants: Peer[] = [];
    for (let index = 0; index < participantCount; index += 1) {
      const participant = await open(`/v3/rooms/${created.code}`);
      participants.push(participant);
      await admit(host, participant, (await host.control<Opened>("open")).conn);
    }

    // A host whose network died while the room was full: its own old connection's backlog does not keep it out.
    const [firstFlood, secondFlood] = [participants.slice(0, participantCount / 2), participants.slice(participantCount / 2)];
    stall(host);
    await flood(firstFlood, participants);
    const { peer: second, reply: first } = await tryResume();
    expect(first).toMatchObject({ t: "resumed" });
    expect((first as unknown as Resumed).conns).toHaveLength(participantCount);
    for (const participant of participants) expect(await participant.control("host")).toEqual({ t: "host", status: "back" });

    // The same host stalls again. Now the first connection's backlog is an older one, and counts.
    stall(second);
    await flood(secondFlood, participants);
    const { peer: refused, reply } = await tryResume();
    // The room is full only if every participant is still in it.
    const left = participants.flatMap((participant, index) => (participant.socket.readyState === WebSocket.OPEN ? [] : [index]));
    expect(reply, `participants no longer open: [${left.join(", ")}]`).toMatchObject({ t: "error", message: clearing, fatal: true, code: closeCode.busy });
    expect((await refused.closed).code).toBe(closeCode.busy);

    // Once that connection is gone, so is its backlog, and the host's retry gets the room back with everyone in it.
    host.socket.terminate();
    let resumed: Resumed | undefined;
    await expect.poll(async () => {
      const { reply: next } = await tryResume();
      if (next.t === "resumed") resumed = next as unknown as Resumed;
      return next.t;
    }, { timeout: 20_000, interval: 500 }).toBe("resumed");
    expect(resumed?.conns).toHaveLength(participantCount);
  });

  it("refuses a participant as busy, which it retries, while only a closed reader's backlog fills the room", async () => {
    const { open, host, created } = await start(2);
    const alice = await open(`/v3/rooms/${created.code}`);
    await admit(host, alice, (await host.control<Opened>("open")).conn);
    const reader = await open(`/v3/rooms/${created.code}`);
    const readerConn = (await host.control<Opened>("open")).conn;
    await admit(host, reader, readerConn);
    const read = stall(reader);
    const size = 170 * 1024;
    for (let sent = 0; sent < 24 * 1024 * 1024; sent += size) host.socket.send(encodePipeData(pipeOp.direct, readerConn, randomBytes(size)));
    host.socket.send(new Uint8Array([pipeOp.direct]));
    expect(await host.control("error")).toMatchObject({ message: "Invalid data frame" });
    answerClose(reader);

    const bob = await open(`/v3/rooms/${created.code}`);
    const closed = await bob.closed;
    expect(closed).toEqual({ code: closeCode.busy, reason: clearing });
    expect(closeDisposition(closed).kind).toBe("reconnect");
    expect(bob.texts()).toEqual([]);

    // The runtime does not say when a connection that answered its close drops later, so the place frees once the
    // backlog is delivered (or after 15 minutes). A room full of open connections still refuses for good. A join is
    // told apart by the host's `open`, not by a wait: `ws` reports a refusal's close only once the relay ends TCP or
    // `closeTimeout` (1 s) passes, so a 1 s timer took some refusals for joins and carol then joined unrefused.
    read();
    let last: Peer | undefined;
    await expect.poll(async () => {
      // Listen before connecting: the room tells the host while it accepts the connection.
      let onMessage: ((data: WebSocket.RawData, isBinary: boolean) => void) | undefined;
      const opened = new Promise<string>((resolve) => {
        onMessage = (data, isBinary) => { if (!isBinary && (JSON.parse(data.toString()) as { t?: string }).t === "open") resolve("joined"); };
        host.socket.on("message", onMessage);
      });
      try {
        const peer = last = await open(`/v3/rooms/${created.code}`);
        return await Promise.race([peer.closed.then(() => "refused"), opened]);
      } finally {
        if (onMessage) host.socket.off("message", onMessage);
      }
    }, { timeout: 20_000, interval: 500 }).toBe("joined");
    await admit(host, last as Peer, (await host.control<Opened>("open")).conn);
    const carol = await open(`/v3/rooms/${created.code}`);
    expect(await carol.control("error")).toMatchObject({ message: "Room participant limit of 2 reached", fatal: true, code: closeCode.full });
    expect((await carol.closed).code).toBe(closeCode.full);
    expect(alice.socket.readyState).toBe(WebSocket.OPEN);
  });
});
