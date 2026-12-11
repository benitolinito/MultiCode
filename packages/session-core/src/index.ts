import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import path from "node:path";

// Host-local session plumbing: the room secret on disk, and the token-gated socket the CLI and the VS Code extension use to control a running host.
export * from "./endpoint.js";
export * from "./discovery.js";
export * from "./host-control.js";

export function roomSecret(): string {
  return randomBytes(32).toString("base64url");
}

export class LocalIpcServer {
  private server: Server | undefined;
  constructor(private readonly token: string, private readonly onMessage: (message: unknown) => Promise<unknown>) {}
  async listen(socketPath: string): Promise<void> {
    await mkdir(path.dirname(socketPath), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      this.server = createServer((socket) => this.accept(socket));
      this.server.once("error", reject); this.server.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
  }
  async close(): Promise<void> { if (this.server) await new Promise<void>((resolve) => this.server?.close(() => resolve())); }
  private accept(socket: Socket): void {
    socket.setEncoding("utf8"); let buffer = "";
    // A client that hangs up mid-response (or after timing out) makes the write fail; that must not crash the host.
    socket.on("error", () => socket.destroy());
    socket.on("data", (data: string) => { buffer += data; const lines = buffer.split("\n"); buffer = lines.pop() ?? ""; for (const line of lines) void this.receive(socket, line); });
  }
  private async receive(socket: Socket, line: string): Promise<void> {
    let response: string;
    try {
      const request = JSON.parse(line) as { token?: string; id?: string; payload?: unknown };
      if (request.token !== this.token) throw new Error("Unauthorized local IPC request");
      response = JSON.stringify({ id: request.id, ok: true, result: await this.onMessage(request.payload) });
    } catch (error) { response = JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    if (!socket.destroyed && socket.writable) socket.write(`${response}\n`);
  }
}

export async function requestLocalIpc<T = unknown>(socketPath: string, token: string, payload: unknown, timeoutMs = 5_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const socket = createConnection(socketPath); let buffer = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("Session daemon request timed out")); }, timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify({ token, id: randomUUID(), payload })}\n`));
    socket.on("data", (data: string) => {
      buffer += data; const newline = buffer.indexOf("\n"); if (newline < 0) return;
      clearTimeout(timer); socket.end();
      try { const response = JSON.parse(buffer.slice(0, newline)) as { ok?: boolean; result?: T; error?: string }; response.ok ? resolve(response.result as T) : reject(new Error(response.error ?? "Session daemon request failed")); }
      catch (error) { reject(error); }
    });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    // After a reply (or an error) this is a no-op; before one, the host hung up and waiting for the timeout gains nothing.
    socket.once("close", () => { clearTimeout(timer); reject(new Error("The room's host closed the connection")); });
  });
}

export async function writeSessionToken(file: string, token = randomBytes(32).toString("base64url")): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, `${token}\n`, { mode: 0o600 }); await chmod(file, 0o600); return token;
}

async function loadOrCreatePrivateValue(options: {
  file: string;
  configured?: string;
  create: () => string;
  label: string;
  validate: (value: string) => boolean;
}): Promise<string> {
  await mkdir(path.dirname(options.file), { recursive: true, mode: 0o700 });
  try {
    const existing = (await readFile(options.file, "utf8")).trim();
    if (!options.validate(existing)) throw new Error(`Persisted ${options.label} is invalid`);
    if (options.configured && options.configured !== existing) throw new Error(`Configured ${options.label} does not match the persisted session`);
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const value = options.configured ?? options.create();
  if (!options.validate(value)) throw new Error(`Configured ${options.label} is invalid`);
  try {
    const handle = await open(options.file, "wx", 0o600);
    try {
      await handle.writeFile(`${value}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = (await readFile(options.file, "utf8")).trim();
    if (!options.validate(existing) || (options.configured && options.configured !== existing)) {
      throw new Error(`Persisted ${options.label} does not match the requested session`);
    }
    return existing;
  }
}

export function loadOrCreateRoomSecret(file: string, configured?: string): Promise<string> {
  return loadOrCreatePrivateValue({
    file,
    ...(configured ? { configured } : {}),
    create: roomSecret,
    label: "room secret",
    validate: (value) => /^[A-Za-z0-9_-]{40,}$/.test(value) && Buffer.from(value, "base64url").byteLength >= 32,
  });
}
