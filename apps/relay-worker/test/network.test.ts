import { closeCode, maxPipeFrameBytes, type RelayControl } from "@multicode/protocol";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Peer } from "../../../packages/relay/src/conformance.js";
import { startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

/**
 * A network's count of open rooms on the Worker (the `Network` Durable Object). A network forgets a room's claim
 * that nobody refreshes, so an open room refreshes it from its alarm and counts for as long as it is open, as on the
 * Node relay. Before that, a room open longer than a day stopped counting toward `maxRoomsPerIp`. The test shortens
 * the claim to two seconds; the Node relay has no claims, so this is not part of the shared conformance suite.
 */
const claimMs = 2_000;
const from = "198.51.100.77";

type Reply = { t?: string; code?: number } & Partial<Extract<RelayControl, { t: "created" }>>;

describe("Cloudflare Worker relay network limits", { timeout: 60_000 }, () => {
  let worker: TestWorker | undefined;
  const peers: Peer[] = [];
  afterAll(async () => {
    for (const peer of peers) peer.socket.terminate();
    await worker?.stop();
  }, 30_000);

  const open = async (path: string) => {
    if (!worker) throw new Error("the Worker has not started");
    // closeTimeout: see conformance.ts; local workerd ends a closed socket's TCP connection late.
    const socket = new WebSocket(`${worker.base}${path}`, { maxPayload: maxPipeFrameBytes, closeTimeout: 1_000, headers: { "cf-connecting-ip": from } } as WebSocket.ClientOptions);
    const peer = new Peer(socket);
    peers.push(peer);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return peer;
  };
  const create = async () => {
    const peer = await open("/v3/host");
    peer.send({ t: "create" });
    return { peer, reply: await peer.next<Reply>((value) => "text" in value) };
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("counts a room against its network for as long as it is open, and not after it ends", async () => {
    worker = await startWorker({ maxRoomsPerIp: 1, networkClaimMs: claimMs });
    const first = await create();
    expect(first.reply.t).toBe("created");
    const created = first.reply as Extract<RelayControl, { t: "created" }>;

    // Twice the claim's lifetime with the host connected, then with the host away: the room still holds the slot.
    await wait(2 * claimMs);
    expect((await create()).reply).toMatchObject({ t: "error", code: closeCode.busy });
    first.peer.socket.close(closeCode.hostPaused, "The host is restarting");
    await first.peer.closed;
    await wait(2 * claimMs);
    expect((await create()).reply).toMatchObject({ t: "error", code: closeCode.busy });

    // Ending the room frees the slot, and no refresh brings the claim back.
    const ender = await open(`/v3/host?room=${created.code}`);
    ender.send({ t: "resume", code: created.code, resumeToken: created.resumeToken, end: true });
    expect(await ender.control("error")).toMatchObject({ code: closeCode.ended });
    await wait(claimMs);
    expect((await create()).reply.t).toBe("created");
  });
});
