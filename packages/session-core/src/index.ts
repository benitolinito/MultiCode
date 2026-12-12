import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { hostCommandTimeoutMs, roleChange, unsupportedHostCommand, type GrantableCapability, type HostCommand, type HostCommandResult, type RoomParticipant } from "@multicode/protocol";

// Host-local session plumbing: where a room's host keeps its session, the room secret on disk, and the token-gated socket the CLI and the
// VS Code extension use to control a running host. Hosts, the CLI and the VS Code extension all derive the session paths here.

export interface SessionEndpoint { roomId: string; directory: string; socketPath: string; tokenPath: string }

export function sessionsRoot(home = homedir()): string {
  return path.join(home, ".multicode", "sessions");
}

/** A room id as it names a session directory: lower case, `[a-z0-9_-]`, at most 64 characters. */
export function sanitizeSessionId(id: string): string {
  const sanitized = id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!sanitized) throw new Error("Room ID must contain at least one letter or number");
  return sanitized;
}

/** The endpoint of a session directory: a named pipe on Windows (case-insensitive, so either case of the room code reaches the host), `daemon.sock` elsewhere. */
export function endpointAt(roomId: string, directory: string, platform: NodeJS.Platform = process.platform): SessionEndpoint {
  const socketPath = platform === "win32" ? `\\\\.\\pipe\\multicode-${roomId}` : path.join(directory, "daemon.sock");
  return { roomId, directory, socketPath, tokenPath: path.join(directory, "token") };
}

export function sessionEndpoint(roomId: string, options: { root?: string | undefined; platform?: NodeJS.Platform } = {}): SessionEndpoint {
  const id = sanitizeSessionId(roomId);
  return endpointAt(id, path.join(options.root ?? sessionsRoot(), id), options.platform);
}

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

async function hasLiveDaemon(directory: string, roomId: string): Promise<boolean> {
  const { socketPath, tokenPath } = endpointAt(roomId, directory);
  try {
    const status = await requestLocalIpc<{ roomId?: unknown }>(socketPath, (await readFile(tokenPath, "utf8")).trim(), { type: "status" }, 500);
    // Hosts report the room code's form (`HH5U4LJM3N`); session directories are named in lower case.
    return typeof status.roomId === "string" && status.roomId.toLowerCase() === roomId.toLowerCase();
  } catch { return false; }
}

/** Find the one live room associated with a checkout, ignoring historical markers. */
export async function discoverLiveSession(cwd: string, options: { root?: string | undefined; probe?: (directory: string, roomId: string) => Promise<boolean> } = {}): Promise<SessionEndpoint> {
  const root = options.root ?? sessionsRoot(); const probe = options.probe ?? hasLiveDaemon; const resolvedCwd = path.resolve(cwd);
  const matches: SessionEndpoint[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    try {
      const marker = JSON.parse(await readFile(path.join(directory, ".multicode-session.json"), "utf8")) as { repositoryRoot?: string; sharedPath?: string; agentPath?: string; roomId?: string };
      if (![marker.repositoryRoot, marker.sharedPath, marker.agentPath].some((candidate) => candidate && path.resolve(candidate) === resolvedCwd)) continue;
      const roomId = marker.roomId ?? entry.name;
      if (await probe(directory, roomId)) matches.push(endpointAt(roomId, directory));
    } catch {
      // Ignore unrelated and incomplete historical session directories.
    }
  }
  if (matches.length === 0) throw new Error("No live MultiCode session is associated with this checkout; specify --session <room-id>");
  if (matches.length > 1) throw new Error(`Multiple live MultiCode sessions are associated with this checkout (${matches.map((match) => match.roomId).join(", ")}); specify --session <room-id>`);
  return matches[0] as SessionEndpoint;
}

/** Sends typed host commands to a running room's control socket. */
export class HostControlClient {
  private resolved: SessionEndpoint | undefined;
  constructor(private readonly locate: SessionEndpoint | (() => Promise<SessionEndpoint>)) {}

  /** A client for `roomId`, or without one for the one live room hosted from `cwd`, found on first use. */
  static forSession(roomId?: string, cwd = process.cwd(), options: { root?: string } = {}): HostControlClient {
    return new HostControlClient(roomId ? sessionEndpoint(roomId, options) : () => discoverLiveSession(cwd, options));
  }

  async endpoint(): Promise<SessionEndpoint> {
    return this.resolved ??= typeof this.locate === "function" ? await this.locate() : this.locate;
  }

  /** Reads the token on every call, so a restarted host's new token is picked up. */
  async request<C extends HostCommand>(command: C, timeoutMs = hostCommandTimeoutMs(command.type)): Promise<HostCommandResult<C["type"]>> {
    const { socketPath, tokenPath } = await this.endpoint();
    return requestLocalIpc(socketPath, (await readFile(tokenPath, "utf8")).trim(), command, timeoutMs);
  }

  /** Grant or revoke one capability of a participant named by id, or else by exact name. */
  async setRole(participant: string, capability: GrantableCapability, grant: boolean): Promise<RoomParticipant> {
    try {
      return (await this.request({ type: "role", participant, capability, grant })).participant;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== unsupportedHostCommand) throw error;
    }
    // legacy: remove with the minimum-host-version gate (protocol-evolution). Hosts without `role` take the whole capability set.
    const changed = roleChange((await this.request({ type: "status" })).participants, { participant, capability, grant });
    await this.request({ type: "capabilities", participantId: changed.id, capabilities: changed.capabilities });
    return changed;
  }
}
