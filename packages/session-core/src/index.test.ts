import { existsSync } from "node:fs";
import { mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { controlAddress, endpointAt, LocalIpcServer, loadOrCreateRoomSecret, replaceFile, requestLocalIpc, roomSecret } from "./index.js";

// Short on purpose: the Windows path, driven with a Unix socket elsewhere, adds a suffix, and a Unix socket path must fit in about 104 bytes.
const temporaryRoot = process.platform === "win32" ? tmpdir() : "/tmp";
const directories: string[] = [];
afterAll(async () => { await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))); });

/** The control endpoint a host would use for a fresh session directory: a named pipe on Windows (named after the directory, so unique), a Unix socket elsewhere. */
async function freshEndpoint(): Promise<{ directory: string; socketPath: string }> {
  const directory = await mkdtemp(path.join(temporaryRoot, "multicode-ipc-")); directories.push(directory);
  return { directory, socketPath: endpointAt(path.basename(directory).toLowerCase(), directory).socketPath };
}

/** A process other than the room's host listening at `address`: it records each line it receives and answers it with `answer`. */
async function stranger(address: string, answer: (request: { token?: string; id?: string }) => unknown): Promise<{ received: string[]; close: () => Promise<void> }> {
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8"); let buffer = "";
    socket.on("data", (data: string) => {
      buffer += data; const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
      for (const line of lines) { received.push(line); socket.write(`${JSON.stringify(answer(JSON.parse(line) as { token?: string; id?: string }))}\n`); }
    });
  });
  await new Promise<void>((resolve) => server.listen(address, resolve));
  return { received, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A host from before challenges, as 0.5.7 answered: the result for a request with its token, a refusal for anything else. */
const olderHost = (token: string) => (request: { token?: string; id?: string }) => request.token === token ? { id: request.id, ok: true, result: "older" } : { ok: false, error: "Unauthorized local IPC request" };

/** Send one raw line to `address` and resolve with the first line it answers. */
async function rawRequest(address: string, request: unknown): Promise<unknown> {
  const client = createConnection(address); client.setEncoding("utf8"); let buffer = "";
  client.write(`${JSON.stringify(request)}\n`);
  return new Promise((resolve, reject) => {
    client.on("data", (data: string) => { buffer += data; const newline = buffer.indexOf("\n"); if (newline >= 0) { client.destroy(); resolve(JSON.parse(buffer.slice(0, newline))); } });
    client.once("error", reject);
  });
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
      // A client with another token can't check the host's proof, so it sends nothing; on Windows it looks for another pipe name and finds none.
      if (process.platform === "win32") await expect(requestLocalIpc(socketPath, "wrong-token", "hello")).rejects.toMatchObject({ code: "ENOENT" });
      else await expect(requestLocalIpc(socketPath, "wrong-token", "hello")).rejects.toThrow("could not prove it is the room's host");
      // The host refuses a request with the wrong token.
      expect(await rawRequest(controlAddress(socketPath, "correct-token"), { token: "wrong-token", id: "1", payload: "hello" })).toEqual({ ok: false, error: "Unauthorized local IPC request" });
    } finally {
      await server.close();
    }
  });

  it("sends neither the token nor the command to a process that can't prove it is the host, and takes none of its answers", async () => {
    const { socketPath } = await freshEndpoint();
    // Where a client with this token looks: on Windows, a pipe name an earlier host with the same token held, taken once it exited.
    const forger = await stranger(controlAddress(socketPath, "secret-token"), (request) => ({ id: request.id, ok: true, result: { roomId: "room", ending: true } }));
    try {
      await expect(requestLocalIpc(socketPath, "secret-token", { type: "end" })).rejects.toThrow("could not prove it is the room's host");
      expect(forger.received).toHaveLength(1);
      expect(forger.received.join("\n")).not.toMatch(/secret-token|end/);
    } finally {
      await forger.close();
    }
  });

  it("stops reading a process that sends data without end instead of a proof", async () => {
    const { socketPath } = await freshEndpoint();
    const address = controlAddress(socketPath, "secret-token");
    let sent = 0, stopped = false;
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("close", () => { stopped = true; });
      // No newline ever comes, so the line never ends.
      const chunk = "x".repeat(64 * 1024);
      const pour = () => { while (!stopped && sent < 256 * 1024 * 1024) { sent += chunk.length; if (!socket.write(chunk)) { socket.once("drain", pour); return; } } };
      pour();
    });
    await new Promise<void>((resolve) => server.listen(address, resolve));
    try {
      await expect(requestLocalIpc(socketPath, "secret-token", { type: "end" })).rejects.toThrow("could not prove it is the room's host");
      expect(sent).toBeLessThan(16 * 1024 * 1024);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses an answer that isn't an object instead of crashing", async () => {
    const { socketPath } = await freshEndpoint();
    const forger = await stranger(controlAddress(socketPath, "secret-token"), () => null);
    try {
      await expect(requestLocalIpc(socketPath, "secret-token", { type: "end" })).rejects.toThrow("could not prove it is the room's host");
    } finally {
      await forger.close();
    }
  });

  it.skipIf(process.platform === "win32")("still reaches a host from before challenges on a Unix socket, which only the user could have put there", async () => {
    const { socketPath } = await freshEndpoint();
    const older = await stranger(socketPath, olderHost("token"));
    try {
      expect(await requestLocalIpc(socketPath, "token", "status")).toBe("older");
      expect(JSON.parse(older.received[1] as string)).toMatchObject({ token: "token", payload: "status" });
    } finally {
      await older.close();
    }
  });

  it("survives a client that hangs up before it reads a large response", async () => {
    const { socketPath } = await freshEndpoint();
    const server = new LocalIpcServer("correct-token", async (payload) => payload === "big" ? "x".repeat(1024 * 1024) : { echo: payload });
    await server.listen(socketPath);
    try {
      const client = createConnection(controlAddress(socketPath, "correct-token"));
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
  describe("a host's pipe on Windows", () => {
    const win32 = { platform: "win32" } as const;
    const serve = async (socketPath: string, token: string, name: string) => {
      const server = new LocalIpcServer(token, async () => name, win32);
      await server.listen(socketPath);
      return server;
    };
    const request = (socketPath: string, token: string) => requestLocalIpc(socketPath, token, "status", 5_000, win32);

    it("is not the bare name another process could guess and hold, so a resumed host still starts and its clients reach it", async () => {
      const { socketPath } = await freshEndpoint();
      const squatter = await stranger(socketPath, (line) => ({ id: line.id, ok: true, result: "forged" }));
      try {
        const host = await serve(socketPath, "token", "host");
        try {
          expect(await request(socketPath, "token")).toBe("host");
          expect(squatter.received).toEqual([]);
        } finally {
          await host.close();
        }
      } finally {
        await squatter.close();
      }
    });

    it("is named for its host's token, so a successor with a new token starts while its predecessor still holds its own", async () => {
      const { socketPath } = await freshEndpoint();
      const first = await serve(socketPath, "first-token", "first");
      const second = await serve(socketPath, "second-token", "second");
      try {
        expect(await request(socketPath, "first-token")).toBe("first");
        expect(await request(socketPath, "second-token")).toBe("second");
        // A name that is held still fails at once.
        await expect(serve(socketPath, "first-token", "again")).rejects.toMatchObject({ code: "EADDRINUSE" });
      } finally {
        await first.close();
        await second.close();
      }
    });

    it("sends nothing to a host from before suffixes on the bare name, and says to restart it", async () => {
      const { socketPath } = await freshEndpoint();
      const older = await stranger(socketPath, olderHost("token"));
      try {
        await expect(request(socketPath, "token")).rejects.toThrow("The room's host runs an older version of MultiCode");
        expect(older.received).toEqual([]);
      } finally {
        await older.close();
      }
    });

    it("fails as before when no host is there", async () => {
      const { socketPath } = await freshEndpoint();
      await expect(request(socketPath, "token")).rejects.toMatchObject({ code: "ENOENT" });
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

describe("replaceFile", () => {
  it("replaces a file that something else is still reading, once it lets go", async () => {
    const directory = await mkdtemp(path.join(temporaryRoot, "multicode-replace-")); directories.push(directory);
    const file = path.join(directory, "state.json");
    await writeFile(file, "old");
    await writeFile(`${file}.tmp`, "new");
    const reader = await open(file, "r");
    const replaced = replaceFile(`${file}.tmp`, file);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await reader.close();
    await replaced;
    expect(await readFile(file, "utf8")).toBe("new");
    expect(await readdir(directory)).toEqual(["state.json"]);
  });

  it("fails when there is nothing to put in place", async () => {
    const directory = await mkdtemp(path.join(temporaryRoot, "multicode-replace-")); directories.push(directory);
    await expect(replaceFile(path.join(directory, "missing"), path.join(directory, "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
