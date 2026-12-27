import { closeCode, generateRoomCode, maxPipeFrameBytes, type RelayControl } from "@multicode/protocol";
import { resumeProof, resumeProofHeader } from "@multicode/protocol/relay-rules";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Peer } from "../../../packages/relay/src/conformance.js";
import { expectWorkersServing, startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

/** Bounds only the Worker needs: the Node relay ends a socket itself, and counts rooms it holds rather than claims on them. */
type Created = Extract<RelayControl, { t: "created" }>;

describe("Cloudflare Worker relay bounds", { timeout: 90_000 }, () => {
  const workers: TestWorker[] = [];
  const peers: Peer[] = [];
  afterEach(async () => { await expectWorkersServing(workers); }, 30_000);
  afterAll(async () => {
    for (const peer of peers) peer.socket.terminate();
    await Promise.all(workers.map((worker) => worker.stop()));
  }, 30_000);

  const open = async (worker: TestWorker, path: string, from = "192.0.2.1", headers: Record<string, string> = {}) => {
    // closeTimeout: see conformance.ts; local workerd ends a closed socket's TCP connection late.
    const socket = new WebSocket(`${worker.base}${path}`, { maxPayload: maxPipeFrameBytes, closeTimeout: 1_000, headers: { "cf-connecting-ip": from, ...headers } } as WebSocket.ClientOptions);
    const peer = new Peer(socket);
    peers.push(peer);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    return peer;
  };

  it("takes no more connections from a network that leaves many of its closed ones unanswered", async () => {
    const worker = await startWorker();
    workers.push(worker);
    const host = await open(worker, "/v3/host");
    host.send({ t: "create" });
    const { code, resumeToken } = await host.control<Created>("created");
    // Each is refused, and reads nothing, so it never answers the close: the runtime keeps it attached to the room. Half
    // come as hosts and half as participants, since a network may make only so many of either at once.
    const idle: Peer[] = [];
    for (let index = 0; index < 128; index += 1) {
      const peer = await open(worker, index % 2 ? `/v3/rooms/${code}` : `/v3/host?room=${code}`, "198.51.100.1");
      (peer.socket as unknown as { _socket: import("node:net").Socket })._socket.pause();
      peer.send({ t: "resume", code, resumeToken: "wrong" });
      idle.push(peer);
    }
    // A participant counts once the relay has dropped it, which it tells the host; a host counts from the start.
    await expect.poll(() => host.log.filter((control) => (control as RelayControl).t === "close").length, { timeout: 20_000 }).toBe(64);
    const busy = { code: closeCode.busy, reason: "The relay is still clearing this room's old connections" };
    expect(await (await open(worker, `/v3/host?room=${code}`, "198.51.100.1")).closed).toEqual(busy);
    expect(await (await open(worker, `/v3/rooms/${code}`, "198.51.100.1")).closed).toEqual(busy);
    expect(await (await open(worker, `/v3/host?room=${code}`, "198.51.100.1", { [resumeProofHeader]: await resumeProof("wrong") })).closed).toEqual(busy);
    // The host itself gets in even from there: it shows it holds the room before it is let in.
    const own = await open(worker, `/v3/host?room=${code}`, "198.51.100.1", { [resumeProofHeader]: await resumeProof(resumeToken) });
    own.send({ t: "resume", code, resumeToken });
    await own.control("resumed");
    // Another network's are let in, and the host's connection is not disturbed.
    await open(worker, `/v3/rooms/${code}`, "203.0.113.1");
    await own.control("open");
    const back = await open(worker, `/v3/host?room=${code}`, "203.0.113.2");
    back.send({ t: "resume", code, resumeToken });
    expect((await back.control<Extract<RelayControl, { t: "resumed" }>>("resumed")).conns).toHaveLength(1);

    for (const peer of idle) peer.socket.terminate();
    await expect.poll(async () => {
      const peer = await open(worker, `/v3/rooms/${code}`, "198.51.100.1");
      return await Promise.race([peer.closed.then(() => "refused"), back.control("open").then(() => "joined")]);
    }, { timeout: 20_000, interval: 500 }).toBe("joined");
  });

  it("lets one network make only so many connections a minute, before a room is woken for them", async () => {
    const worker = await startWorker();
    workers.push(worker);
    const outcome = async (from: string) => {
      const peer = await open(worker, "/v3/rooms/23456-789AB", from);
      const { code } = await peer.closed;
      peer.socket.terminate();
      return code;
    };
    // 600 a minute; Cloudflare's count, and so the local one, may start anew once meanwhile.
    const codes: number[] = [];
    while (codes.length < 1_300 && !codes.includes(closeCode.busy)) codes.push(...await Promise.all(Array.from({ length: 50 }, () => outcome("198.51.100.9"))));
    expect(new Set(codes)).toEqual(new Set([closeCode.notFound, closeCode.busy]));
    expect(await outcome("203.0.113.9")).toBe(closeCode.notFound);
  });

  it("lets a room's host back in however many connections its network makes, and not everyone who says they hold a room", async () => {
    const worker = await startWorker();
    workers.push(worker);
    const [home, neighbour] = ["2001:db8:1:1::1", "2001:db8:1:2::1"];
    const host = await open(worker, "/v3/host", home);
    host.send({ t: "create" });
    const { code, resumeToken } = await host.control<Created>("created");
    const resume = async (room: string, token: string) => {
      const peer = await open(worker, `/v3/host?room=${room}`, home, { [resumeProofHeader]: await resumeProof(token) });
      peer.send({ t: "resume", code: room, resumeToken: token });
      return await Promise.race([peer.closed.then((close) => close.code), peer.control("resumed").then(() => "resumed" as const, () => 0)]);
    };
    // Each names another room, since a room itself also limits how often one network may ask.
    const flood = () => Promise.all(Array.from({ length: 50 }, () => resume(generateRoomCode(), "made up")));
    const results: Array<number | string> = [];
    for (let round = 0; round < 40 && !results.includes(closeCode.busy); round += 1) results.push(...await flood());
    expect(new Set(results)).toEqual(new Set([closeCode.notFound, closeCode.busy]));
    // The rest of the /48 is not held to what one /64 did.
    const other = await open(worker, "/v3/rooms/23456-789AB", neighbour);
    expect((await other.closed).code).toBe(closeCode.notFound);
    await expect.poll(() => resume(code, resumeToken), { timeout: 15_000, interval: 50 }).toBe("resumed");
  });

  it("goes on counting an open room against its network, however old its claim", async () => {
    const roomClaimMs = 2_000;
    const worker = await startWorker({ maxRoomsPerIp: 1, roomClaimMs });
    workers.push(worker);
    const create = async () => {
      const peer = await open(worker, "/v3/host");
      peer.send({ t: "create" });
      return { peer, reply: await peer.next<{ t: string; message?: string }>((value) => "text" in value) };
    };
    const { peer: host, reply } = await create();
    expect(reply.t).toBe("created");
    await new Promise((resolve) => setTimeout(resolve, roomClaimMs * 2.5));
    expect((await create()).reply).toMatchObject({ t: "error", message: "This network already has 1 open rooms" });
    host.socket.close(1000, "Test finished");
    await expect.poll(async () => (await create()).reply.t, { timeout: 10_000, interval: 250 }).toBe("created");
  });
});
