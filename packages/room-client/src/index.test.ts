import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseInvite, roomContentKeys, type RoomServerMessage } from "@multicode/protocol";
import { RoomClient, oversizedMessage, wrongSecretMessage, type RoomClientNotice, type RoomClientStatus } from "./index.js";
import { startTestHost, testRoomCode } from "./test-host.js";

const secret = randomBytes(32).toString("base64url");

function client(url: string, inviteSecret = secret) {
  const messages: RoomServerMessage[] = [];
  const statuses: RoomClientStatus[] = [];
  const notices: RoomClientNotice[] = [];
  const fatal: string[] = [];
  const room = new RoomClient({
    invite: parseInvite(`${testRoomCode}.${inviteSecret}`, url),
    hello: { name: "Grace" },
    onMessage: (message) => { messages.push(message); },
    onStatus: (status) => statuses.push(status),
    onNotice: (notice) => notices.push(notice),
    onFatal: (message) => { fatal.push(message); },
    reconnectDelayMs: 20,
  });
  cleanups.push(() => room.close());
  return { room, messages, statuses, notices, fatal };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("RoomClient", () => {
  it("is admitted through the encrypted handshake and seals what it sends", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, statuses } = client(host.url);

    expect(room.send({ type: "agent.interrupt.request" })).toBe(false);
    room.start();
    await vi.waitFor(() => expect(messages.map((message) => message.type)).toEqual(["room.welcome"]));
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);

    expect(room.send({ type: "prompt.submit", promptId: "p1", text: "fix the bug" })).toBe(true);
    await vi.waitFor(() => expect(host.received).toEqual([{ type: "prompt.submit", promptId: "p1", text: "fix the bug" }]));
  });

  it("refuses a message too large for the relay and keeps the connection", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, notices } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    expect(room.send({ type: "prompt.submit", promptId: "big", text: "x".repeat(300_000) })).toBe(false);
    expect(notices).toEqual([{ kind: "error", message: oversizedMessage }]);
    expect(room.send({ type: "prompt.submit", promptId: "p1", text: "fix the bug" })).toBe(true);
    await vi.waitFor(() => expect(host.received).toEqual([{ type: "prompt.submit", promptId: "p1", text: "fix the bug" }]));
    expect(host.paths).toHaveLength(1);
  });

  it("derives the same content keys as the host", () => {
    const { room } = client("ws://127.0.0.1:1");
    expect(room.contentKeys).toEqual(roomContentKeys(secret, testRoomCode));
  });

  it("reconnects with a fresh session after the connection drops", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, statuses, notices } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sockets[0]?.close(1011, "Relay restarting");
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(host.paths).toHaveLength(2);
    expect(statuses).toEqual(["connecting", "connected", "reconnecting", "reconnecting", "connected"]);
    expect(notices).toEqual([{ kind: "error", message: "Relay restarting" }]);
    expect(room.send({ type: "agent.interrupt.request" })).toBe(true);
  });

  it("passes on the host's presence from relay notices", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, notices } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "away" }));
    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "back" }));
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Slow down" }));
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Slow down" }));
    await vi.waitFor(() => expect(notices).toEqual([{ kind: "host-away" }, { kind: "host-back" }, { kind: "error", message: "Slow down" }]));
  });

  it("stops for good when the room ends", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, fatal, statuses } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sendToLatest({ type: "room.error", message: "The host ended the room", fatal: true });
    await vi.waitFor(() => expect(fatal).toEqual(["The host ended the room"]));
    expect(messages).toHaveLength(1);
    expect(statuses.at(-1)).toBe("closed");
    expect(room.closed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(host.paths).toHaveLength(1);
  });

  it("treats a close reason that names an ended room as final", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, fatal } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sockets[0]?.close(1000, "Room closed");
    await vi.waitFor(() => expect(fatal).toEqual(["Room closed"]));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(host.paths).toHaveLength(1);
  });

  it("stops with a clear error when the invite's secret is wrong", async () => {
    const host = await startTestHost(randomBytes(32).toString("base64url"));
    cleanups.push(host.close);
    const { room, fatal } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(fatal).toEqual([wrongSecretMessage]));
    expect(host.paths).toHaveLength(1);
  });
});
