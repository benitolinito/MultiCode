import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { relayConformance } from "./conformance.js";
import { RelayServer } from "./server.js";

describe("Node relay", () => {
  const servers: RelayServer[] = [];
  afterAll(async () => { await Promise.all(servers.map((server) => server.close())); });

  async function start(options: ConstructorParameters<typeof RelayServer>[0] = {}) {
    const server = new RelayServer({ logger: () => undefined, ...options });
    servers.push(server);
    const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
    return { base: `ws://127.0.0.1:${port}`, port };
  }

  relayConformance((options) => start(options), { measuresReaderBacklog: true });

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
});
