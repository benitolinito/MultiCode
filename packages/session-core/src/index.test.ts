import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalIpcServer, loadOrCreateRoomSecret, requestLocalIpc, roomSecret } from "./index.js";

describe("room secret", () => {
  it("persists the room secret and rejects configuration drift", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-session-identity-"));
    const secretFile = path.join(directory, "secret");
    const secret = await loadOrCreateRoomSecret(secretFile);
    expect(await loadOrCreateRoomSecret(secretFile, secret)).toBe(secret);
    await expect(loadOrCreateRoomSecret(secretFile, roomSecret())).rejects.toThrow(/does not match/);
  });
});

describe("authenticated room IPC", () => {
  it("accepts the private token and rejects another token", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-ipc-"));
    const socketPath = path.join(directory, "room.sock");
    const server = new LocalIpcServer("correct-token", async (payload) => ({ echo: payload }));
    await server.listen(socketPath);
    try {
      expect(await requestLocalIpc(socketPath, "correct-token", "hello")).toEqual({ echo: "hello" });
      await expect(requestLocalIpc(socketPath, "wrong-token", "hello")).rejects.toThrow(/Unauthorized/);
    } finally {
      await server.close();
    }
  });

  it("survives a client that hangs up before it reads a large response", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-ipc-"));
    const socketPath = path.join(directory, "room.sock");
    const server = new LocalIpcServer("correct-token", async (payload) => payload === "big" ? "x".repeat(1024 * 1024) : { echo: payload });
    await server.listen(socketPath);
    try {
      const client = createConnection(socketPath);
      client.on("error", () => undefined);
      await new Promise<void>((resolve) => client.once("connect", () => resolve()));
      client.pause();
      client.write(`${JSON.stringify({ token: "correct-token", id: "1", payload: "big" })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      client.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await requestLocalIpc(socketPath, "correct-token", "hello")).toEqual({ echo: "hello" });
    } finally {
      await server.close();
    }
  });
});
