import { randomBytes } from "node:crypto";
import { closeCode, maxPipeFrameBytes, type RelayControl } from "@multicode/protocol";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Peer } from "../../../packages/relay/src/conformance.js";
import { startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

/**
 * A host closed for falling behind. workerd sends a close behind whatever is
 * already queued and keeps that backlog for as long as the TCP connection
 * lasts, so a host that resumed and stalled over and over would leave one
 * behind each time. The Worker refuses a resume (as busy, which hosts retry)
 * while the room's participants and the backlogs of its closed connections
 * take more than its participant limit plus one place. The Node relay ends a
 * closing connection after 30 s, so this is not part of the shared
 * conformance suite.
 */
const participantCount = 16;
type Created = Extract<RelayControl, { t: "created" }>;

describe("Cloudflare Worker relay with a stalled host", { timeout: 60_000 }, () => {
  let worker: TestWorker | undefined;
  const peers: Peer[] = [];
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

  it("refuses a resume while the room still holds a closed host's backlog, and accepts it once that connection ends", async () => {
    worker = await startWorker({ maxParticipantsPerRoom: participantCount });
    const host = await open("/v3/host");
    host.send({ t: "create" });
    const created = await host.control<Created>("created");
    const participants: Peer[] = [];
    for (let index = 0; index < participantCount; index += 1) {
      participants.push(await open(`/v3/rooms/${created.code}`));
      await host.control("open");
    }

    // The host stops reading for good, as one that wants the relay to hold its backlog would.
    const raw = (host.socket as unknown as { _socket: import("node:net").Socket })._socket;
    raw.on("resume", () => raw.pause());
    raw.pause();
    // Each participant sends its whole 2 MiB burst allowance: 32 MiB in all, well past the 4 MiB bound and what
    // loopback socket buffers absorb.
    for (const participant of participants) for (let index = 0; index < 12; index += 1) participant.socket.send(randomBytes(170 * 1024));
    for (const participant of participants) expect(await participant.control("host")).toMatchObject({ t: "host", status: "away" });

    const refused = await open(`/v3/host?room=${created.code}`);
    refused.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    expect(await refused.control("error")).toMatchObject({ message: "The relay is still clearing this room's old connections", fatal: true, code: closeCode.busy });
    expect((await refused.closed).code).toBe(closeCode.busy);

    // Once the old connection is gone, so is its backlog, and the host's retry gets the room back with everyone in it.
    host.socket.terminate();
    let resumed: Extract<RelayControl, { t: "resumed" }> | undefined;
    await expect.poll(async () => {
      const peer = await open(`/v3/host?room=${created.code}`);
      peer.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
      const reply = await peer.next<{ t?: string }>((value) => "text" in value);
      if (reply.t === "resumed") resumed = reply as Extract<RelayControl, { t: "resumed" }>;
      return reply.t;
    }, { timeout: 20_000, interval: 500 }).toBe("resumed");
    expect(resumed?.conns).toHaveLength(participantCount);
    for (const participant of participants) expect(await participant.control("host")).toEqual({ t: "host", status: "back" });
  });
});
