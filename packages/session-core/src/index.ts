import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { canonicalRoomCode, hostCommandTimeoutMs, roleChange, unsupportedHostCommand, type GrantableCapability, type HostCommand, type HostCommandResult } from "@multicode/protocol";

// Host-local session plumbing: where a room's host keeps its session, the room secret on disk, and the token-gated socket the CLI and the
// VS Code extension use to control a running host. Hosts, the CLI and the VS Code extension all derive the session paths here.

/**
 * The top folder of the checkout `folder` is in, which is what a room's files name: the nearest folder up from it with a
 * `.git` (a file in a worktree or submodule), as git finds it. `folder` itself outside a checkout.
 */
export async function checkoutRoot(folder: string): Promise<string> {
  const start = path.resolve(folder);
  for (let current = start; ; current = path.dirname(current)) {
    if (await lstat(path.join(current, ".git")).then(() => true, () => false)) return current;
    if (current === path.dirname(current)) return start;
  }
}

/** What Windows answers while another program has the file open: antivirus, the search indexer, another `multicode` reading it. */
const heldOpenCodes = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Renames a finished temporary file over `file`. Windows refuses that for as long as anything has `file` open, if only
 * to read it, so there it is tried again for about a second; elsewhere, and for any other error, it fails at once.
 */
export async function replaceFile(temporary: string, file: string): Promise<void> {
  for (let delay = 5; ; delay *= 2) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      if (process.platform !== "win32" || delay > 640 || !heldOpenCodes.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

export interface SessionEndpoint { roomId: string; directory: string; socketPath: string; tokenPath: string }

export function sessionsRoot(home = homedir()): string {
  return path.join(home, ".multicode", "sessions");
}

/**
 * A room id as it names a session directory: lower case, `[a-z0-9_-]`, at most 64 characters. A host names it after its room's code
 * without the dash, so the code as people see it, `K7MNP-4XQ2R`, finds it too.
 */
export function sanitizeSessionId(id: string): string {
  const sanitized = (canonicalRoomCode(id)?.replace("-", "") ?? id).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!sanitized) throw new Error("Room ID must contain at least one letter or number");
  return sanitized;
}

/**
 * The endpoint of a session directory: `daemon.sock` in it, or on Windows the start of the host's named pipe name, which the host and its
 * clients finish with a suffix worked out from the session token (see `controlAddress`). Pipe names are case-insensitive, so either case of
 * the room code reaches the host.
 */
export function endpointAt(roomId: string, directory: string, platform: NodeJS.Platform = process.platform): SessionEndpoint {
  const socketPath = platform === "win32" ? `\\\\.\\pipe\\multicode-${roomId}` : path.join(directory, "daemon.sock");
  return { roomId, directory, socketPath, tokenPath: path.join(directory, "token") };
}

export function sessionEndpoint(roomId: string, options: { root?: string | undefined; platform?: NodeJS.Platform } = {}): SessionEndpoint {
  const id = sanitizeSessionId(roomId);
  return endpointAt(id, path.join(options.root ?? sessionsRoot(), id), options.platform);
}

/**
 * Where the host holding `token` listens. Only the user can put a socket in their session directory, but a Windows pipe name is global:
 * any process can list the names in use and claim one that is free, such as a paused room's while it waits to be resumed. A suffix that
 * only holders of the token can work out keeps another user from guessing or claiming the name, and since each host writes a new token,
 * each host gets a name of its own.
 */
export function controlAddress(socketPath: string, token: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${socketPath}-${createHmac("sha256", token).update("multicode control pipe").digest("hex").slice(0, 32)}` : socketPath;
}

/** A host's answer to a client's challenge, which shows the client that the host holds the session token before the client sends it. */
function hostProof(token: string, challenge: string): string {
  return createHmac("sha256", token).update(`multicode host proof:${challenge}`).digest("base64url");
}

const unprovenHost = "The process on this room's control socket could not prove it is the room's host";

/** What a host before challenges answers one with, as it does any request without the token. */
const legacyRefusal = "Unauthorized local IPC request";

/** The most a client reads from what answers it before that has proved it is the host: a proof, or an old host's refusal, is one short line. */
const maxProofChars = 4 * 1024;
/** The longest line either side reads after that, well above any reply or request, so a peer that never ends its line can't fill the memory. */
const maxLineChars = 64 * 1024 * 1024;

/** Something listens on a Windows room's bare pipe name, where only a host from before pipe names had a suffix would be. */
class OlderHostError extends Error {}

export function roomSecret(): string {
  return randomBytes(32).toString("base64url");
}

export class LocalIpcServer {
  private server: Server | undefined;
  /** The Unix socket file this server put at the session path, so close() removes only that file and never a successor's. */
  private owned: { path: string; dev: number; ino: number } | undefined;
  /** `platform` exists for tests, which drive the Windows path on any OS. */
  constructor(
    private readonly token: string,
    private readonly onMessage: (message: unknown) => Promise<unknown>,
    private readonly options: { platform?: NodeJS.Platform } = {},
  ) {}

  /**
   * Windows named pipes are not files, so they bind in place, under a name taken from the token (see `controlAddress`): a host that takes
   * over a room has a new token, so it never waits for its predecessor's name, and a name another process holds fails at once with
   * EADDRINUSE. A Unix socket binds under a private name in the same directory, is made 0600, then is renamed onto `socketPath`: the
   * session path never exists with looser permissions, and a host that takes over the room (live or stale socket there) replaces the
   * file atomically where a plain bind would fail with EADDRINUSE.
   */
  async listen(socketPath: string): Promise<void> {
    await mkdir(path.dirname(socketPath), { recursive: true });
    if ((this.options.platform ?? process.platform) === "win32") return this.bind(controlAddress(socketPath, this.token, "win32"));
    // No longer than `daemon.sock`, so a session path that fits a socket address also fits its temporary name.
    const temporary = path.join(path.dirname(socketPath), `.${randomBytes(5).toString("hex")}`);
    await this.bind(temporary);
    try {
      await chmod(temporary, 0o600);
      const { dev, ino } = await lstat(temporary);
      await rename(temporary, socketPath);
      this.owned = { path: socketPath, dev, ino };
    } catch (error) {
      await this.close(); // libuv unlinks the bound name, here still the temporary one.
      throw error;
    }
  }

  async close(): Promise<void> {
    const server = this.server; const owned = this.owned;
    this.server = undefined; this.owned = undefined;
    // A successor that took over the room renamed its own socket onto the path; that file is not ours to remove. Checked before the
    // server closes, while our bound socket still holds its inode (so a new file cannot reuse the number), and synchronously, so no
    // other work runs between the check and the unlink.
    try {
      const current = owned && lstatSync(owned.path, { throwIfNoEntry: false });
      if (owned && current?.dev === owned.dev && current.ino === owned.ino) unlinkSync(owned.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      // libuv unlinks the name it bound; after the rename that name is gone, which it ignores.
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private bind(address: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = this.server = createServer((socket) => this.accept(socket));
      server.once("error", reject); server.listen(address, resolve);
    });
  }
  private accept(socket: Socket): void {
    socket.setEncoding("utf8"); let buffer = "";
    // A client that hangs up mid-response (or after timing out) makes the write fail; that must not crash the host.
    socket.on("error", () => socket.destroy());
    socket.on("data", (data: string) => { buffer += data; const lines = buffer.split("\n"); buffer = lines.pop() ?? ""; for (const line of lines) void this.receive(socket, line); if (buffer.length > maxLineChars) socket.destroy(); });
  }
  private async receive(socket: Socket, line: string): Promise<void> {
    let response: string;
    try {
      const request = JSON.parse(line) as { token?: string; id?: string; payload?: unknown; challenge?: unknown };
      // Answering a challenge gives nothing away: the proof is bound to the client's challenge and is no use as the token.
      if (typeof request.challenge === "string") response = JSON.stringify({ proof: hostProof(this.token, request.challenge) });
      else {
        if (request.token !== this.token) throw new Error(legacyRefusal);
        response = JSON.stringify({ id: request.id, ok: true, result: await this.onMessage(request.payload) });
      }
    } catch (error) { response = JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
    if (!socket.destroyed && socket.writable) socket.write(`${response}\n`);
  }
}

/**
 * Send one command to the host at `socketPath`. The client first challenges whatever answers there to prove it holds the session token,
 * and only then sends the token and the command, so a process that is not the room's host learns neither and cannot answer for it.
 * A Unix socket can only have been put in the session directory by the user, so a host from before challenges, which refuses one as it
 * does any request without the token, is still sent the command there. On Windows such a host listens on the bare pipe name, which any
 * process could hold, so it is never sent anything; the user is told to restart it instead. `platform` exists for tests.
 */
export async function requestLocalIpc<T = unknown>(socketPath: string, token: string, payload: unknown, timeoutMs = 5_000, options: { platform?: NodeJS.Platform } = {}): Promise<T> {
  const platform = options.platform ?? process.platform;
  const challenge = randomBytes(32).toString("base64url");
  return new Promise<T>((resolve, reject) => {
    const socket = createConnection(controlAddress(socketPath, token, platform)); let buffer = ""; let verified = false; let failed = false;
    const fail = (error: unknown) => { failed = true; clearTimeout(timer); socket.destroy(); reject(error); };
    const timer = setTimeout(() => fail(new Error("Session daemon request timed out")), timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify({ challenge })}\n`));
    socket.on("data", (data: string) => {
      buffer += data;
      if (!verified && buffer.length > maxProofChars) { fail(new Error(unprovenHost)); return; }
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let response: { ok?: boolean; result?: T; error?: string; proof?: unknown };
        try { response = (JSON.parse(line) ?? {}) as typeof response; } catch (error) { fail(error); return; }
        if (!verified) {
          const legacy = platform !== "win32" && response.ok === false && response.error === legacyRefusal && response.proof === undefined;
          if (!legacy && !provesToken(response.proof, token, challenge)) { fail(new Error(unprovenHost)); return; }
          verified = true;
          socket.write(`${JSON.stringify({ token, id: randomUUID(), payload })}\n`);
          continue;
        }
        clearTimeout(timer); socket.end();
        response.ok ? resolve(response.result as T) : reject(new Error(response.error ?? "Session daemon request failed"));
        return;
      }
      if (buffer.length > maxLineChars) fail(new Error("The room's host sent a longer reply than expected"));
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      failed = true; clearTimeout(timer);
      if (platform !== "win32" || error.code !== "ENOENT") { reject(error); return; }
      // No pipe under this token's name. A host from before pipe names had a suffix would be on the bare name; connecting sends nothing.
      void connects(socketPath).then((older) => reject(older ? new OlderHostError("The room's host runs an older version of MultiCode, which can't prove to this one that it is the room's host. Restart the room's host with this version, or stop it with Ctrl+C in its terminal.") : error));
    });
    // After a reply (or an error) this is a no-op; before one, the host hung up and waiting for the timeout gains nothing.
    socket.once("close", () => { clearTimeout(timer); if (!failed) reject(new Error("The room's host closed the connection")); });
  });
}

function provesToken(proof: unknown, token: string, challenge: string): boolean {
  if (typeof proof !== "string") return false;
  const given = Buffer.from(proof), expected = Buffer.from(hostProof(token, challenge));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether something accepts connections at `address`; nothing is sent to it. */
function connects(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(address);
    const finish = (answer: boolean) => { clearTimeout(timer); socket.destroy(); resolve(answer); };
    const timer = setTimeout(() => finish(false), 1_000);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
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

/** A room id as people know it: a room code with its dash, or an id of another form as it is. */
const shownRoomId = (roomId: string) => canonicalRoomCode(roomId) ?? roomId;

/** The error for a room id with no session on this computer. It keeps `cause`'s code. */
export function unknownRoomError(roomId: string, cause: unknown): Error {
  return Object.assign(new Error(`No room ${shownRoomId(roomId)} is hosted on this computer. Check the room code.`, { cause }), { code: "ENOENT" });
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

async function hasLiveDaemon(directory: string, roomId: string, platform?: NodeJS.Platform): Promise<boolean> {
  const { socketPath, tokenPath } = endpointAt(roomId, directory);
  try {
    const status = await requestLocalIpc<{ roomId?: unknown }>(socketPath, (await readFile(tokenPath, "utf8")).trim(), { type: "status" }, 500, platform ? { platform } : {});
    // Hosts report the room code's form (`HH5U4LJM3N`); session directories are named in lower case.
    return typeof status.roomId === "string" && status.roomId.toLowerCase() === roomId.toLowerCase();
  } catch (error) {
    // Not a live room, since it can't be checked, but the user has to hear why the room they are hosting doesn't answer.
    if (error instanceof OlderHostError) throw error;
    return false;
  }
}

/**
 * Find the one live room associated with the checkout `cwd` is in, ignoring historical markers. When none is live but a room's host is
 * from an older version that can't be checked, that is the error, so a command without `--session` says to restart the host. `platform`
 * exists for tests.
 */
export async function discoverLiveSession(cwd: string, options: { root?: string | undefined; probe?: (directory: string, roomId: string) => Promise<boolean>; platform?: NodeJS.Platform } = {}): Promise<SessionEndpoint> {
  const root = options.root ?? sessionsRoot(); const checkout = await checkoutRoot(cwd);
  // Windows paths compare without case: a terminal can sit in `c:\Repo` for the `C:\repo` the marker names.
  const key = (folder: string) => (options.platform ?? process.platform) === "win32" ? path.resolve(folder).toLowerCase() : path.resolve(folder);
  const probe = options.probe ?? ((directory: string, roomId: string) => hasLiveDaemon(directory, roomId, options.platform));
  const matches: SessionEndpoint[] = []; let older: OlderHostError | undefined;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    try {
      const marker = JSON.parse(await readFile(path.join(directory, ".multicode-session.json"), "utf8")) as { repositoryRoot?: string; sharedPath?: string; agentPath?: string; roomId?: string };
      if (![marker.repositoryRoot, marker.sharedPath, marker.agentPath].some((candidate) => candidate && key(candidate) === key(checkout))) continue;
      const roomId = marker.roomId ?? entry.name;
      if (await probe(directory, roomId)) matches.push(endpointAt(roomId, directory));
    } catch (error) {
      if (error instanceof OlderHostError) older ??= error;
      // Ignore unrelated and incomplete historical session directories.
    }
  }
  if (matches.length === 0 && older) throw older;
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

  /**
   * Reads the token on every call, so a restarted host's new token is picked up. An unknown room, and one whose host isn't there, are
   * errors a person can read, with the system error's `code`, which the VS Code extension goes by.
   */
  async request<C extends HostCommand>(command: C, timeoutMs = hostCommandTimeoutMs(command.type)): Promise<HostCommandResult<C["type"]>> {
    const { roomId, socketPath, tokenPath } = await this.endpoint();
    const token = await readFile(tokenPath, "utf8").catch((error: unknown) => { throw errorCode(error) === "ENOENT" ? unknownRoomError(roomId, error) : error; });
    try {
      return await requestLocalIpc<HostCommandResult<C["type"]>>(socketPath, token.trim(), command, timeoutMs);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
      throw Object.assign(new Error(`Room ${shownRoomId(roomId)} isn't running. If it is paused, multicode host --resume in its folder carries it on.`, { cause: error }), { code });
    }
  }

  /** Grant or revoke one capability of a participant named by id, or else by exact name. `warning`: what the host says the change did not do. */
  async setRole(participant: string, capability: GrantableCapability, grant: boolean): Promise<HostCommandResult<"role">> {
    try {
      const { participant: changed, warning } = await this.request({ type: "role", participant, capability, grant });
      return { participant: changed, ...(warning ? { warning } : {}) };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== unsupportedHostCommand) throw error;
    }
    // legacy: remove with the minimum-host-version gate (protocol-evolution). Hosts without `role` take the whole capability set.
    const changed = roleChange((await this.request({ type: "status" })).participants, { participant, capability, grant });
    const { warning } = await this.request({ type: "capabilities", participantId: changed.id, capabilities: changed.capabilities });
    return { participant: changed, ...(warning ? { warning } : {}) };
  }
}
