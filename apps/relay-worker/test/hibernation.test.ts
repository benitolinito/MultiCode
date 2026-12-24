import { closeCode, decodePipeData, encodePipeData, maxPipeFrameBytes, pipeOp, type RelayControl } from "@multicode/protocol";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Peer, admit } from "../../../packages/relay/src/conformance.js";
import { expectWorkersServing, startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

/**
 * A room's Durable Object waking from hibernation with its sockets still open,
 * which is what a production room does after a quiet spell. The woken object is
 * new: it must restore the room (code, resume token, next connection number)
 * from storage and find its host and participants through getWebSockets() and
 * their attachments. Only the Worker hibernates, so this is not part of the
 * shared conformance suite.
 *
 * Local workerd hibernates a Durable Object whose sockets are all idle about
 * 10 s after its last event. The room's last event is the alarm for the host's
 * setup deadline, 5 s after it connects, so the test idles 18 s: the idle is the
 * stimulus, like the conformance suite's stalled reader. (With a log line in
 * Room's constructor, a woken object with both sockets showed up after idles of
 * 15 s and more, never after 14 s or less.) The conformance clients close
 * quickly enough that the shared suite never gets this far.
 */
const setupDeadlineMs = 5_000;
const idleMs = setupDeadlineMs + 13_000;

const bytes = (...values: number[]) => new Uint8Array(values);
type Created = Extract<RelayControl, { t: "created" }>;

describe("Cloudflare Worker relay after hibernation", { timeout: 45_000 }, () => {
  let worker: TestWorker | undefined;
  const peers: Peer[] = [];
  afterEach(async () => { await expectWorkersServing(worker ? [worker] : []); }, 30_000);
  afterAll(async () => {
    for (const peer of peers) peer.socket.terminate();
    await worker?.stop();
  }, 30_000);

  const open = async (path: string) => {
    if (!worker) throw new Error("the Worker has not started");
    // closeTimeout: see conformance.ts; local workerd ends a closed socket's TCP connection late.
    const socket = new WebSocket(`${worker.base}${path}`, { maxPayload: maxPipeFrameBytes, closeTimeout: 1_000 } as WebSocket.ClientOptions);
    const peer = new Peer(socket);
    peers.push(peer);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return peer;
  };
  const openConn = async (host: Peer) => (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;

  it("keeps serving a room whose sockets stayed open while it hibernated", async () => {
    worker = await startWorker();
    const host = await open("/v3/host");
    host.send({ t: "create" });
    const created = await host.control<Created>("created");
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);
    await admit(host, alice, aliceConn);
    alice.socket.send(bytes(1));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(1) });

    await new Promise((resolve) => setTimeout(resolve, idleMs));

    // The host's and the participant's roles come back from their attachments, and that the host admitted it.
    alice.socket.send(bytes(2));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(2) });
    host.socket.send(encodePipeData(pipeOp.direct, aliceConn, bytes(3)));
    expect(await alice.binary()).toEqual(bytes(3));

    // The room comes back from storage: the next participant gets the next connection number.
    const bob = await open(`/v3/rooms/${created.code}`);
    const bobConn = await openConn(host);
    expect(bobConn).toBe(aliceConn + 1);
    await admit(host, bob, bobConn);
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(4)));
    expect(await alice.binary()).toEqual(bytes(4));
    expect(await bob.binary()).toEqual(bytes(4));

    // So does the resume token: the host pauses and resumes with the token it got before hibernation.
    host.socket.close(4020, "The host is restarting");
    expect(await alice.control("host")).toMatchObject({ t: "host", status: "away" });
    expect((await host.closed).code).toBe(4020);
    const resumed = await open(`/v3/host?room=${created.code}`);
    resumed.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    const hello = await resumed.control<Extract<RelayControl, { t: "resumed" }>>("resumed");
    expect({ ...hello, conns: [...hello.conns].sort((a, b) => a - b) }).toEqual({ t: "resumed", watch: 1, code: created.code, conns: [aliceConn, bobConn] });
    expect(await alice.control("host")).toEqual({ t: "host", status: "back" });

    resumed.send({ t: "kick", conn: bobConn, reason: "Kicked for the test" });
    expect(await bob.closed).toEqual({ code: closeCode.kicked, reason: "Kicked for the test" });
    expect(await resumed.control("close")).toEqual({ t: "close", conn: bobConn });
    alice.socket.send(bytes(5));
    expect(decodePipeData(await resumed.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(5) });

    resumed.socket.close(1000, "Host stopped room");
    expect(await alice.closed).toEqual({ code: closeCode.ended, reason: "The host ended the room" });
  });
});
