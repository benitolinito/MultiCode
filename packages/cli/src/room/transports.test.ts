import { closeCode, maxSealedPayloadBytes, roomJoinUrl } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { DirectTransport } from "./transports.js";

const code = "K7MNP-4XQ2R";
let transport: DirectTransport | undefined;

afterEach(async () => { await transport?.close(); transport = undefined; });

/** A direct room with one raw participant socket, recording what reached the host. */
async function directRoom() {
  transport = new DirectTransport(code);
  const delivered: Uint8Array[] = [];
  transport.attach({ open: () => {}, data: (_conn, frame) => { delivered.push(frame); }, close: () => {} });
  const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
  const socket = new WebSocket(roomJoinUrl(`ws://127.0.0.1:${port}`, code));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.once("close", (closeCodeValue, reason) => resolve({ code: closeCodeValue, reason: reason.toString() })));
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  return { socket, delivered, closed };
}

/** Resolves once the socket has written everything it was given, so the host has had the chance to read it. */
async function flushed(socket: WebSocket): Promise<void> {
  await new Promise<void>((resolve) => socket.send(new Uint8Array(1), () => resolve()));
}

describe("DirectTransport participant limits", () => {
  it("closes a participant that bursts past the relay byte budget", async () => {
    const { socket, delivered, closed } = await directRoom();
    for (let index = 0; index < 12; index += 1) socket.send(new Uint8Array(200 * 1024));
    expect(await closed).toEqual({ code: closeCode.rateLimited, reason: "Rate limit exceeded" });
    expect(delivered.length).toBeLessThanOrEqual(10);
  });

  it("delivers a burst under both the frame and byte budgets", async () => {
    const { socket, delivered } = await directRoom();
    for (let index = 0; index < 149; index += 1) socket.send(new Uint8Array(1024));
    await flushed(socket);
    await expect.poll(() => delivered.length).toBe(150);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it("refuses a frame larger than a sealed payload, like a relay", async () => {
    const { socket, delivered, closed } = await directRoom();
    socket.send(new Uint8Array(maxSealedPayloadBytes + 1));
    expect(await closed).toEqual({ code: closeCode.tooLarge, reason: "Message is too large" });
    expect(delivered).toEqual([]);
  });

  it("refuses text frames", async () => {
    const { socket, delivered, closed } = await directRoom();
    socket.send("hello");
    expect((await closed).code).toBe(closeCode.binaryOnly);
    expect(delivered).toEqual([]);
  });
});
