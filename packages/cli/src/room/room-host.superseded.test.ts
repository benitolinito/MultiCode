import { RelayServer } from "@multicode/relay";
import { afterEach, describe, expect, it } from "vitest";
import { RelayTransport, RoomSuperseded } from "./transports.js";

const quiet = { open: () => undefined, data: () => undefined, close: () => undefined };

describe("a relay host whose room another host resumed", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it("gets RoomSuperseded once and does not resume the room back", async () => {
    const events: string[] = [];
    const relay = new RelayServer({ logger: (_level, event) => { events.push(event); } });
    const url = `ws://127.0.0.1:${(await relay.listen({ host: "127.0.0.1", port: 0 })).port}`;
    cleanups.push(() => relay.close());

    const statuses: string[] = [];
    const first = new RelayTransport(url, (message) => statuses.push(message));
    first.attach(quiet);
    const lost: Error[] = [];
    let resumes = 0;
    first.onLost((error) => lost.push(error));
    first.onResumed(() => { resumes += 1; });
    const { code } = await first.open();
    cleanups.push(() => first.close());

    const second = new RelayTransport(url);
    second.attach(quiet);
    const secondLost: Error[] = [];
    second.onLost((error) => secondLost.push(error));
    let secondClose: number | undefined;
    await second.reopen(code, first.credentials.resumeToken);
    cleanups.push(() => second.close());
    (second as unknown as { socket: { once(event: "close", listener: (code: number) => void): void } }).socket.once("close", (closed) => { secondClose = closed; });

    await expect.poll(() => lost.length).toBe(1);
    expect(lost[0]).toBeInstanceOf(RoomSuperseded);
    expect(first.superseded).toBe(true);
    // Longer than the first resume backoff (1 s): a ping-pong would have resumed by now, closing the second host with 4000.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(lost).toHaveLength(1);
    expect(resumes).toBe(0);
    expect(statuses).not.toContain("Relay connection interrupted; resuming the room…");
    expect(events.filter((event) => event === "room.host_resumed")).toHaveLength(1);
    expect(second.connected).toBe(true);
    expect(secondClose).toBeUndefined();
    expect(secondLost).toEqual([]);
    // Frames the superseded host still writes are dropped rather than held for a resume.
    first.broadcast(new Uint8Array([1]));
    expect((first as unknown as { pending: unknown[] }).pending).toHaveLength(0);
  });

  it("still resumes after any other close", async () => {
    const relay = new RelayServer({ logger: () => undefined });
    const url = `ws://127.0.0.1:${(await relay.listen({ host: "127.0.0.1", port: 0 })).port}`;
    cleanups.push(() => relay.close());
    const host = new RelayTransport(url);
    host.attach(quiet);
    let resumes = 0;
    host.onResumed(() => { resumes += 1; });
    await host.open();
    cleanups.push(() => host.close());
    // A dropped connection (close 1006) is not a takeover.
    (host as unknown as { socket: { terminate(): void } }).socket.terminate();
    await expect.poll(() => resumes, { timeout: 5_000 }).toBe(1);
    expect(host.superseded).toBe(false);
  });
});
