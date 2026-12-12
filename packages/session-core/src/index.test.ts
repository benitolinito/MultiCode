import { existsSync } from "node:fs";
import { mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { endpointAt, LocalIpcServer, loadOrCreateRoomSecret, requestLocalIpc, roomSecret } from "./index.js";

/** The control endpoint a host would use for a fresh session directory: a named pipe on Windows (named after the directory, so unique), a Unix socket elsewhere. */
async function freshEndpoint(): Promise<{ directory: string; socketPath: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-ipc-"));
  return { directory, socketPath: endpointAt(path.basename(directory).toLowerCase(), directory).socketPath };
}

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
    const { socketPath } = await freshEndpoint();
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
    const { socketPath } = await freshEndpoint();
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

  // The Windows binding, driven on every OS (in-place bind of a Unix socket elsewhere; a real named pipe on Windows).
  describe("a host that takes over a pipe on Windows", () => {
    const serve = async (socketPath: string, name: string, takeoverWaitMs?: number) => {
      const server = new LocalIpcServer("token", async () => name, { platform: "win32", ...(takeoverWaitMs === undefined ? {} : { takeoverWaitMs }) });
      await server.listen(socketPath);
      return server;
    };

    it("waits for the previous host to release the pipe, then serves it", async () => {
      const { socketPath } = await freshEndpoint();
      const first = await serve(socketPath, "first");
      const second = serve(socketPath, "second");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await requestLocalIpc(socketPath, "token", "status")).toBe("first");
      await first.close();
      const successor = await second;
      try {
        expect(await requestLocalIpc(socketPath, "token", "status")).toBe("second");
      } finally {
        await successor.close();
      }
    });

    it("still fails with EADDRINUSE when the previous host keeps the pipe", async () => {
      const { socketPath } = await freshEndpoint();
      const first = await serve(socketPath, "first");
      try {
        await expect(serve(socketPath, "second", 300)).rejects.toMatchObject({ code: "EADDRINUSE" });
        expect(await requestLocalIpc(socketPath, "token", "status")).toBe("first");
      } finally {
        await first.close();
      }
    });
  });

  // Named pipes are not files; the takeover and ownership rules are about the Unix socket file.
  describe.skipIf(process.platform === "win32")("a host that takes over the session socket", () => {
    const serve = async (socketPath: string, name: string) => { const server = new LocalIpcServer("token", async () => name); await server.listen(socketPath); return server; };

    it("claims the path from a live server, and the old server's close leaves the successor reachable", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "multicode-ipc-"));
      const socketPath = path.join(directory, "daemon.sock");
      const first = await serve(socketPath, "first");
      const second = await serve(socketPath, "second");
      try {
        expect(await requestLocalIpc(socketPath, "token", "status")).toBe("second");
        expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
        await first.close();
        expect(existsSync(socketPath)).toBe(true);
        expect(await requestLocalIpc(socketPath, "token", "status")).toBe("second");
      } finally {
        await second.close();
      }
      expect(existsSync(socketPath)).toBe(false);
      expect(await readdir(directory)).toEqual([]);
    });

    it("claims the path over a stale socket file", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "multicode-ipc-"));
      const socketPath = path.join(directory, "daemon.sock");
      // A host that died without closing leaves its socket file behind, where a plain bind fails with EADDRINUSE. Moving the file aside
      // while the server closes keeps it from being unlinked.
      const crashed = createServer(); await new Promise<void>((resolve) => crashed.listen(socketPath, resolve));
      await rename(socketPath, `${socketPath}.kept`); await new Promise<void>((resolve) => crashed.close(() => resolve())); await rename(`${socketPath}.kept`, socketPath);
      await expect(requestLocalIpc(socketPath, "token", "status")).rejects.toThrow(/ECONNREFUSED/);
      const live = await serve(socketPath, "live");
      try {
        expect(await requestLocalIpc(socketPath, "token", "status")).toBe("live");
      } finally {
        await live.close();
      }
      expect(await readdir(directory)).toEqual([]);
    });

    it("closes without throwing when its socket file was already replaced or removed", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "multicode-ipc-"));
      const socketPath = path.join(directory, "daemon.sock");
      const removed = await serve(socketPath, "removed");
      await rm(socketPath);
      await expect(removed.close()).resolves.toBeUndefined();
      await expect(removed.close()).resolves.toBeUndefined();
      const replaced = await serve(socketPath, "replaced");
      await rm(socketPath);
      await writeFile(socketPath, "not a socket");
      await expect(replaced.close()).resolves.toBeUndefined();
      expect(existsSync(socketPath)).toBe(true);
    });
  });
});
