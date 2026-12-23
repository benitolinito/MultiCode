/**
 * Process-level e2e harness: an in-process relay, a throwaway git repository,
 * the real CLI host launched the way the VS Code extension launches it (fd 3
 * status pipe, stdin pipe), a fake Codex, and real RoomClient participants.
 *
 * Everything a test starts is registered here, and `cleanup` (run it in
 * afterEach) kills the processes and removes the temporary directories.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { newRejoinIdentity, parseInvite, parseSessionStatusEvent, type ProtocolCapability, type RejoinIdentity, type RoomClientMessage, type RoomServerMessage, type SessionStatusEvent } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { RoomClient, type RoomClientNotice, type RoomClientStatus } from "@multicode/room-client";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");

/** The fake Codex CLI; see the comment at its top. tsc does not copy it to dist, so it is always the source file. */
const fakeCodexPath = path.join(repositoryRoot, "packages/e2e/src/harness/fake-codex.mjs");

/** The CLI under test: MULTICODE_E2E_CLI (e.g. apps/vscode/dist/multicode-cli.mjs), or the tsc output. */
export function cliPath(): string {
  const configured = process.env.MULTICODE_E2E_CLI?.trim();
  return configured ? path.resolve(repositoryRoot, configured) : path.join(repositoryRoot, "packages/cli/dist/index.js");
}

const defaultTimeoutMs = 10_000;

// ---------------------------------------------------------------------------
// Waiting

/** Items in arrival order; `waitFor` resolves with the first match, including ones already seen. */
export class EventLog<T> {
  readonly items: T[] = [];
  private readonly waiters = new Set<{ from: number; predicate: (item: T) => boolean; resolve: (item: T) => void }>();

  push(item: T): void {
    this.items.push(item);
    const index = this.items.length - 1;
    for (const waiter of [...this.waiters]) {
      if (index >= waiter.from && waiter.predicate(item)) { this.waiters.delete(waiter); waiter.resolve(item); }
    }
  }

  /** The first item (at or after index `from`) that matches. */
  waitFor(predicate: (item: T) => boolean, options: { from?: number | undefined; timeoutMs?: number | undefined; what?: string | undefined } = {}): Promise<T> {
    const from = options.from ?? 0;
    const found = this.items.slice(from).find(predicate);
    if (found !== undefined) return Promise.resolve(found);
    return new Promise<T>((resolve, reject) => {
      const waiter = {
        from,
        predicate,
        resolve: (item: T) => { clearTimeout(timer); resolve(item); },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`Timed out waiting for ${options.what ?? "an event"}; saw ${this.items.length} item(s): ${describe(this.items.slice(-8))}`));
      }, options.timeoutMs ?? defaultTimeoutMs);
      this.waiters.add(waiter);
    });
  }
}

function describe(items: unknown[]): string {
  return items.map((item) => JSON.stringify(item)?.slice(0, 300)).join(" | ");
}

// ---------------------------------------------------------------------------
// Cleanup registry

const children = new Set<ChildProcess>();
const directories = new Set<string>();
const relays = new Set<RelayServer>();
const clients = new Set<RoomClient>();
const codexLogs = new Set<string>();

/** Kill every process, close every client and relay, and remove every temporary directory a test made. */
export async function cleanup(): Promise<void> {
  for (const client of clients) client.close();
  clients.clear();
  const exits = [...children].map((child) => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    return exited;
  });
  await Promise.all(exits);
  children.clear();
  // A fake Codex exits when its host's pipe closes; make sure of it. Only a pid
  // that still runs the fake is killed: a logged pid may since have been reused.
  for (const log of codexLogs) {
    for (const pid of await fakeCodexRunning(log)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  codexLogs.clear();
  await Promise.all([...relays].map((relay) => relay.close().catch(() => undefined)));
  relays.clear();
  await Promise.all([...directories].map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 })));
  directories.clear();
}

/**
 * What may be holding `directory`, for an EBUSY message: the node, git, codex and shell processes running (on Windows
 * with their parents and start times), this test process's open resources, and, when MULTICODE_E2E_HANDLE names
 * Sysinternals handle.exe, every process with a handle under the folder (a process's working folder is one). A holder
 * that exits within a few milliseconds, as a git left running by a host that exited did, may be gone before this looks.
 */
export async function holdersOf(directory: string): Promise<string> {
  const run = async (file: string, args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(file, args, { encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      return `${stdout}${stderr}`.trim();
    } catch (error) {
      const { stdout = "", stderr = "", message } = error as { stdout?: string; stderr?: string; message?: string };
      return `${stdout}${stderr}`.trim() || `(${file} failed: ${message ?? String(error)})`;
    }
  };
  const processes = process.platform === "win32"
    ? run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(node|git|git-.*|codex|cmd|sh|bash|conhost|taskkill)\\.exe$' } | Sort-Object CreationDate | ForEach-Object { '{0} (parent {1}, started {2:HH:mm:ss.fff}) {3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate, $_.CommandLine }"])
    : run("ps", ["-eo", "pid,ppid,command"]);
  const handleExe = process.env.MULTICODE_E2E_HANDLE?.trim();
  const handles = handleExe ? run(handleExe, ["-accepteula", "-nobanner", directory]) : Promise.resolve(undefined);
  const [listed, held] = await Promise.all([processes, handles]);
  return [
    ...(held === undefined ? [] : [`Handles under ${directory}:\n${held}`]),
    `This test process: pid ${process.pid}, open resources ${process.getActiveResourcesInfo().join(", ")}`,
    `Processes running:\n${listed}`,
  ].join("\n");
}

/** The command line of a running process, or undefined if it is gone. */
async function commandOf(pid: number): Promise<string | undefined> {
  try { process.kill(pid, 0); } catch { return undefined; }
  try {
    if (process.platform !== "win32") return (await execFileAsync("ps", ["-p", String(pid), "-o", "command="])).stdout;
    const query = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
    return (await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], { encoding: "utf8", windowsHide: true })).stdout || undefined;
  } catch { return undefined; }
}

/**
 * The pids in a fake Codex log whose process still runs the fake. A logged pid that is alive is not enough: Windows
 * soon reuses the pid of a fake that exited, such as the one that answered `codex login status`.
 */
export async function fakeCodexRunning(codexLog: string): Promise<number[]> {
  const shim = path.join(path.dirname(codexLog), "bin", "codex");
  const pids = [...new Set((await readCodexLog(codexLog)).map((entry) => entry.pid))];
  const commands = await Promise.all(pids.map(async (pid) => ({ pid, command: await commandOf(pid) })));
  return commands.filter(({ command }) => command && (command.includes(fakeCodexPath) || command.includes(shim))).map(({ pid }) => pid);
}

/**
 * Short on purpose: the host's control socket lives under HOME, and a Unix
 * socket path must fit in about 104 bytes, which macOS's per-user TMPDIR
 * alone nearly uses up.
 */
const temporaryRoot = process.platform === "win32" ? tmpdir() : "/tmp";

export async function temporaryDirectory(prefix = "mc-e2e-"): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(temporaryRoot, prefix)));
  directories.add(directory);
  return directory;
}

// ---------------------------------------------------------------------------
// Relay

export interface TestRelay {
  url: string;
  server: RelayServer;
  /** Rooms the relay has open (its /health count). */
  rooms(): Promise<number>;
}

export async function startRelay(options: { hostResumeWindowMs?: number } = {}): Promise<TestRelay> {
  const server = new RelayServer({ ...(options.hostResumeWindowMs ? { hostResumeWindowMs: options.hostResumeWindowMs } : {}), logger: () => undefined });
  relays.add(server);
  const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
  const url = `ws://127.0.0.1:${port}`;
  return {
    url,
    server,
    rooms: async () => ((await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { rooms: number }).rooms,
  };
}

// ---------------------------------------------------------------------------
// Machine: an isolated home, git config and repository

/** Git settings for every process: no system or user config, a fixed identity. */
export interface Machine {
  home: string;
  codexHome: string;
  /** JSON lines: every message the fake Codex processes received, with their pids. */
  codexLog: string;
  env: Record<string, string>;
}

/** A fresh HOME, CODEX_HOME and empty global git config, and the allowlisted environment built from them. */
export async function makeMachine(): Promise<Machine> {
  const home = await temporaryDirectory("mc-home-");
  const codexHome = path.join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
  const gitConfig = path.join(home, "gitconfig");
  await writeFile(gitConfig, "");
  // `codex` on PATH is the fake too, so a CLI that ignores MULTICODE_CODEX_EXECUTABLE never runs the real one.
  // Windows runs no script by its shebang: there the fake is an npm-style shim, which the host starts as
  // `node <script>` (see npmShimTarget in agent-adapters), as it starts the real Codex's.
  const bin = path.join(home, "bin");
  await mkdir(bin, { recursive: true });
  const codex = process.platform === "win32" ? path.join(bin, "codex.cmd") : path.join(bin, "codex");
  if (process.platform === "win32") await writeFile(codex, `@"${process.execPath}" "${fakeCodexPath}" %*\r\n`);
  else await symlink(fakeCodexPath, codex);
  const codexLog = path.join(home, "fake-codex.log");
  codexLogs.add(codexLog);
  const env: Record<string, string> = {
    // The fake Codex runs `node` from its shebang.
    PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ""].filter(Boolean).join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codexHome,
    MULTICODE_CODEX_EXECUTABLE: process.platform === "win32" ? codex : fakeCodexPath,
    FAKE_CODEX_LOG: codexLog,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_AUTHOR_NAME: "E2E Author",
    GIT_AUTHOR_EMAIL: "author@e2e.invalid",
    GIT_COMMITTER_NAME: "E2E Committer",
    GIT_COMMITTER_EMAIL: "committer@e2e.invalid",
  };
  // What Windows programs need to start and to find their temporary folder: git, node and cmd.exe fail without them.
  if (process.platform === "win32") {
    for (const name of ["SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
  }
  return { home, codexHome, codexLog, env };
}

/** A temporary git repository with one commit, made with the machine's isolated git config. */
export async function makeRepo(machine: Machine): Promise<string> {
  const repo = await temporaryDirectory("mc-repo-");
  const git = (...args: string[]) => execFileAsync("git", ["-C", repo, ...args], { env: machine.env });
  await git("init", "--quiet", "--initial-branch=main");
  await writeFile(path.join(repo, "README.md"), "# e2e\n");
  await git("add", "README.md");
  await git("commit", "--quiet", "-m", "Initial commit");
  return repo;
}

// ---------------------------------------------------------------------------
// Saved room state, as the host keeps it under HOME

/** Paths of every saved room state and every per-checkout pointer under the machine's HOME. */
export async function savedRoomFiles(machine: Machine): Promise<{ states: string[]; pointers: string[] }> {
  const data = path.join(machine.home, ".multicode");
  const list = async (directory: string) => { try { return await readdir(directory); } catch { return []; } };
  const states = (await list(path.join(data, "sessions")))
    .map((room) => path.join(data, "sessions", room, "room-state.json"))
    .filter((file) => existsSync(file));
  const pointers = (await list(path.join(data, "rooms"))).filter((name) => name.endsWith(".json")).map((name) => path.join(data, "rooms", name));
  return { states, pointers };
}

/** The one saved room state, parsed, or undefined. */
export async function readSavedRoom(machine: Machine): Promise<SavedRoomFile | undefined> {
  const { states } = await savedRoomFiles(machine);
  if (states.length !== 1) return undefined;
  try { return JSON.parse(await readFile(states[0] as string, "utf8")) as SavedRoomFile; } catch { return undefined; }
}

/** The parts of the saved room (room-state.json, version 1) the tests look at. */
interface SavedRoomFile {
  version: number;
  roomId: string;
  code: string;
  pid: number;
  checkpoint: { sequence: number; parent: string };
  agent: { provider: string; threadId?: string };
  room: { epoch: string; queue: Array<{ promptId: string; text: string }>; transcript: unknown; returning?: unknown[] };
}

// ---------------------------------------------------------------------------
// The fake Codex's log

interface CodexLogEntry {
  pid: number;
  at: number;
  argv?: string[];
  message?: { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown };
}

export async function readCodexLog(file: string): Promise<CodexLogEntry[]> {
  let text: string;
  try { text = await readFile(file, "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as CodexLogEntry]; } catch { return []; }
  });
}

/** The pids of fake Codex app-servers, in the order they started. */
export function appServerPids(entries: CodexLogEntry[]): number[] {
  return entries.filter((entry) => entry.argv?.[0] === "app-server").map((entry) => entry.pid);
}

/** Requests the fake Codex received with this method. */
export function codexRequests(entries: CodexLogEntry[], method: string): CodexLogEntry[] {
  return entries.filter((entry) => entry.message?.method === method);
}

// ---------------------------------------------------------------------------
// The host process

export interface HostProcess {
  child: ChildProcess;
  pid: number;
  /** Status events from fd 3, parsed with parseSessionStatusEvent. */
  status: EventLog<SessionStatusEvent>;
  stdout(): string;
  stderr(): string;
  stdin: Writable;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  signal(signal: NodeJS.Signals): void;
  /** The invite status event (waits for it). */
  invite(options?: { timeoutMs?: number }): Promise<Extract<SessionStatusEvent, { kind: "invite" }>>;
}

/**
 * Run the CLI like the extension does: `node <cli> ...args` in `cwd`, with
 * MULTICODE_STATUS_FD=3 and a pipe on fd 3. The environment comes only from
 * the machine's allowlist, never from the developer's.
 */
export function spawnHost(
  args: string[],
  options: {
    machine: Machine;
    cwd: string;
    script?: unknown;
    /** Another checkout's CLI, for compatibility runs; defaults to `cliPath()`. */
    cli?: string;
  },
): HostProcess {
  const env: Record<string, string> = {
    ...options.machine.env,
    MULTICODE_STATUS_FD: "3",
    ...(options.script ? { FAKE_CODEX_SCRIPT: JSON.stringify(options.script) } : {}),
  };
  const child = spawn(process.execPath, [options.cli ?? cliPath(), ...args], { cwd: options.cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe"] });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const status = new EventLog<SessionStatusEvent>();
  createInterface({ input: child.stdio[3] as Readable }).on("line", (line) => {
    const event = parseSessionStatusEvent(line);
    if (event) status.push(event);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const host: HostProcess = {
    child,
    pid: child.pid as number,
    status,
    stdout: () => stdout,
    stderr: () => stderr,
    stdin: child.stdin as Writable,
    exited,
    signal: (signal) => {
      // On Windows any signal ends the process at once, so its room is ended as VS Code ends it: over stdin.
      if (process.platform === "win32" && signal === "SIGINT") child.stdin?.write("/end\n");
      else child.kill(signal);
    },
    invite: async (waitOptions = {}) => {
      const what = `the host's invite (stderr: ${stderr.slice(-500)})`;
      return await status.waitFor((event) => event.kind === "invite", { timeoutMs: waitOptions.timeoutMs ?? 20_000, what }) as Extract<SessionStatusEvent, { kind: "invite" }>;
    },
  };
  return host;
}

/**
 * `multicode host` arguments as the VS Code extension builds them
 * (extension.ts hostArguments) with default settings and a relay URL set.
 */
export function vscodeHostArgs(provider: "codex" | "claude", name: string, relayUrl?: string): string[] {
  const args = ["host", "--agent", provider, "--name", name];
  if (provider === "claude") args.push("--claude-auth", "api-key");
  if (relayUrl) args.push("--relay", relayUrl);
  return args;
}

// ---------------------------------------------------------------------------
// Participants

export interface Participant {
  name: string;
  client: RoomClient;
  /** Every room message, in order. */
  messages: EventLog<RoomServerMessage>;
  statuses: EventLog<RoomClientStatus>;
  notices: EventLog<RoomClientNotice>;
  fatal: EventLog<string>;
  rejoin: RejoinIdentity;
  /** The latest welcome's selfId. */
  selfId(): string | undefined;
  /** Waits for the next welcome at or after message index `from`. */
  welcome(from?: number | undefined): Promise<Extract<RoomServerMessage, { type: "room.welcome" }>>;
  send(message: RoomClientMessage): boolean;
}

/** A real RoomClient that joins with `invite` through `relayUrl` and records what it sees. */
export function participant(invite: string, name: string, options: { relayUrl: string; rejoin?: RejoinIdentity; protocolCapabilities?: ProtocolCapability[] }): Participant {
  const messages = new EventLog<RoomServerMessage>();
  const statuses = new EventLog<RoomClientStatus>();
  const notices = new EventLog<RoomClientNotice>();
  const fatal = new EventLog<string>();
  const rejoin = options.rejoin ?? newRejoinIdentity();
  let selfId: string | undefined;
  const client = new RoomClient({
    invite: parseInvite(invite, options.relayUrl),
    hello: { name, rejoin, protocolCapabilities: ["agent-config-v1", "generic-tools-v1", "structured-input-v1", ...(options.protocolCapabilities ?? [])] },
    reconnectDelayMs: 100,
    onMessage: (message) => {
      if (message.type === "room.welcome") selfId = message.selfId;
      messages.push(message);
    },
    onStatus: (status) => statuses.push(status),
    onNotice: (notice) => notices.push(notice),
    onFatal: (message) => fatal.push(message),
  });
  clients.add(client);
  client.start();
  return {
    name,
    client,
    messages,
    statuses,
    notices,
    fatal,
    rejoin,
    selfId: () => selfId,
    welcome: async (from = 0) => await messages.waitFor((message) => message.type === "room.welcome", { from, what: `${name}'s welcome` }) as Extract<RoomServerMessage, { type: "room.welcome" }>,
    send: (message) => client.send(message),
  };
}

/**
 * The conversation as a participant saw it: every message with a seq, live or
 * inside room.history, in arrival order, starting at message index `from`.
 */
export function conversation(messages: RoomServerMessage[], from = 0): Array<{ seq: number; message: RoomServerMessage }> {
  return messages.slice(from).flatMap((message) => {
    if (message.type === "room.history") return message.entries.map((entry) => ({ seq: entry.seq, message: entry.message }));
    return typeof message.seq === "number" ? [{ seq: message.seq, message }] : [];
  });
}

/** The highest seq a participant has seen. */
export function lastSeq(messages: RoomServerMessage[]): number {
  return Math.max(0, ...conversation(messages).map((entry) => entry.seq));
}
