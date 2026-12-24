/**
 * The Cloudflare Worker relay run locally with `wrangler dev`, the same
 * runtime (workerd) Cloudflare uses. Two users: the relay conformance suite
 * (apps/relay-worker/test/worker.test.ts) and the cross-version e2e test
 * (compat/cross-version.test.ts), which reruns its scenario against it.
 *
 * Each Worker gets a port wrangler picks and its own Durable Object state
 * directory; `stop` kills wrangler and removes the directory. `problem` says
 * why a Worker stopped serving, for a test to fail with. The Worker imports
 * @multicode/protocol, so build it first (`npx tsc -b packages/protocol`).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");
const workerDirectory = path.join(repositoryRoot, "apps/relay-worker");

/**
 * wrangler's own launcher script (its package.json `bin`), which the harness
 * runs with this Node. Not node_modules/.bin/wrangler: on Windows that file is
 * npm's POSIX sh shim (the runnable shims are .cmd/.ps1, which spawn() cannot
 * start without a shell), so spawning it fails with ENOENT. Undefined when
 * wrangler is not installed.
 */
export function wranglerEntry(): string | undefined {
  let manifest: string;
  try {
    manifest = createRequire(path.join(workerDirectory, "package.json")).resolve("wrangler/package.json");
  } catch {
    return undefined;
  }
  const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin?: string | Record<string, string> };
  const relative = typeof bin === "string" ? bin : bin?.["wrangler"];
  if (!relative) return undefined;
  const entry = path.join(path.dirname(manifest), relative);
  return existsSync(entry) ? entry : undefined;
}

/**
 * The command `stop` runs to end wrangler, or undefined to signal it. On
 * Windows, kill() is TerminateProcess on wrangler's launcher alone, which would
 * orphan its CLI process and workerd (still holding the port, our output pipes
 * and the state directory), so the whole tree is ended with taskkill.
 * Elsewhere SIGTERM reaches the launcher, which forwards it, and wrangler shuts
 * workerd down itself.
 */
export function stopCommand(pid: number, platform: NodeJS.Platform = process.platform): [command: string, args: string[]] | undefined {
  return platform === "win32" ? ["taskkill", ["/pid", String(pid), "/T", "/F"]] : undefined;
}

/** The Worker's tunable limits, passed as `--var`s; the same names as the conformance suite's RelayUnderTestOptions. */
interface WorkerOptions {
  hostResumeWindowMs?: number;
  maxRoomsPerIp?: number;
  maxParticipantsPerRoom?: number;
  roomClaimMs?: number;
}

export interface TestWorker {
  /** Such as `ws://127.0.0.1:8787`. */
  base: string;
  /**
   * Why this Worker can no longer serve, or undefined while its /health answers: whether wrangler exited (its code or
   * signal) or still runs with nothing answering, which of its processes are left, and the tail of its output. A test
   * that finds it set should fail with it, not with the bare ECONNREFUSED its next connection would get.
   */
  problem(): Promise<string | undefined>;
  stop(): Promise<void>;
}

/** Whether wrangler is installed (npm ci of the whole workspace installs it). */
export function wranglerAvailable(): boolean {
  return wranglerEntry() !== undefined;
}

/** How much of wrangler's output a Worker keeps for its failure messages: the end, where a crash's last words are. */
const outputTailChars = 16_384;

/** The descendants of `pid` with their state and command, one per line, for a failure message; undefined on Windows or if `ps` fails. */
function processTree(pid: number): string | undefined {
  if (process.platform === "win32") return undefined;
  let listing: string;
  try {
    listing = execFileSync("ps", ["-A", "-o", "pid=,ppid=,stat=,args="], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
  const rows = listing.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), stat: match[3] as string, args: (match[4] as string).slice(0, 160) }] : [];
  });
  const tree = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) if (tree.has(row.ppid) && !tree.has(row.pid)) { tree.add(row.pid); grew = true; }
  }
  const lines = rows.filter((row) => tree.has(row.pid)).map((row) => `  ${row.pid} (parent ${row.ppid}, ${row.stat}) ${row.args}`);
  return lines.length ? lines.join("\n") : "  (none left)";
}

/**
 * Start `wrangler dev` and wait (up to a minute) until it says it is ready and its /health answers.
 *
 * wrangler picks the port (`--port 0`) and reports it over IPC (its DEV_SERVER_READY message), so the port is the
 * one this wrangler bound. The harness used to pick a free port, close it and pass it on: in the seconds wrangler
 * takes to start, another process could take that port. When the taker was another test file's Worker, the first
 * /health poll got its 200 while this wrangler failed with "Address already in use", and the tests ran against the
 * other file's Worker until that file stopped it, then failed with ECONNREFUSED.
 */
export async function startWorker(options: WorkerOptions = {}): Promise<TestWorker> {
  const entry = wranglerEntry();
  if (!entry) throw new Error("wrangler is not installed (run npm ci at the repository root)");
  // realpath expands a Windows 8.3 short name (C:\Users\RUNNER~1\...) before it reaches workerd.
  const state = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-relay-worker-")));
  const vars = {
    MAX_ROOMS_PER_IP: options.maxRoomsPerIp,
    MAX_PARTICIPANTS_PER_ROOM: options.maxParticipantsPerRoom,
    HOST_RESUME_WINDOW_MS: options.hostResumeWindowMs,
    ROOM_CLAIM_MS: options.roomClaimMs,
  };
  // --inspector-port 0: the devtools socket gets a port from the OS. wrangler's default probes 9229 and
  // takes it if free, so two Workers starting at once (the Worker suite's files run in parallel) both
  // took it, and one failed with "Address already in use".
  // --log-level warn: quiet while all is well, but keeps what explains a failure, such as miniflare's
  // "The Workers runtime crashed unexpectedly and is being restarted".
  const args = [entry, "dev", "--ip", "127.0.0.1", "--port", "0", "--persist-to", state, "--show-interactive-dev-session=false", "--log-level", "warn", "--inspector-port", "0"];
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) args.push("--var", `${name}:${value}`);
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: workerDirectory,
    // Its temporary files go with the state directory: on Windows it is ended without the chance to remove them.
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", ...(process.platform === "win32" ? { TEMP: state, TMP: state } : {}) },
    // The IPC channel carries wrangler's ready message with its port (wrangler's launcher passes it on).
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  let output = "";
  const record = (text: string) => { output = (output + text).slice(-outputTailChars); };
  let spawnError: Error | undefined;
  let exit: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
  let stopped = false;
  let port: number | undefined;
  child.stdout?.on("data", (data: Buffer) => { record(data.toString()); });
  child.stderr?.on("data", (data: Buffer) => { record(data.toString()); });
  // A spawn failure is reported in the startup error below, not as an uncaught exception.
  child.on("error", (error) => { spawnError = error; record(`\n${error.message}`); });
  child.on("exit", (code, signal) => { exit = { code, signal, at: Date.now() }; });
  child.on("message", (message: unknown) => {
    try {
      const ready = (typeof message === "string" ? JSON.parse(message) : message) as { event?: unknown; port?: unknown };
      if (ready.event === "DEV_SERVER_READY" && typeof ready.port === "number") port = ready.port;
    } catch { /* not wrangler's ready message */ }
  });

  /** This Worker's wrangler, what became of it, its processes and its last output: for a failure message. */
  const describe = (what: string) => {
    const tree = child.pid !== undefined && !exit ? processTree(child.pid) : undefined;
    return [
      `wrangler dev ${port === undefined ? "" : `on port ${port} `}(pid ${child.pid ?? "none"}) ${what}.`,
      ...(tree ? [`Its processes:\n${tree}`] : []),
      `Its output ended with:\n${output.trim() || "(nothing)"}`,
    ].join("\n");
  };
  const exitText = () => {
    if (spawnError) return `could not be started: ${spawnError.message}`;
    if (!exit) return "is running";
    const how = exit.signal ? `was killed by ${exit.signal}` : `exited with code ${exit.code}`;
    return `${how} ${((Date.now() - exit.at) / 1_000).toFixed(1)} s ago${stopped ? ", after the test stopped it" : ""}`;
  };
  const health = async (timeoutMs: number): Promise<string | undefined> => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      await response.body?.cancel();
      return response.ok ? undefined : `answered /health with ${response.status}`;
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      return `did not answer /health: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  };

  const stop = async () => {
    stopped = true;
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 3_000).unref(); });
      const command = stopCommand(child.pid);
      if (command) spawn(command[0], command[1], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
      else child.kill("SIGTERM");
      await exited;
    }
    // On Windows workerd's handles on the state directory can outlive it briefly (EBUSY/EPERM).
    await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  const problem = async () => {
    if (spawnError || exit) return describe(exitText());
    const unhealthy = await health(10_000);
    // It may have exited while /health was asked.
    if (spawnError || exit) return describe(exitText());
    return unhealthy ? describe(`is running, but ${unhealthy}`) : undefined;
  };

  const deadline = Date.now() + 60_000;
  let lastHealth = "never said it was ready";
  while (Date.now() < deadline && !spawnError && !exit) {
    if (port !== undefined) {
      const unhealthy = await health(5_000);
      if (!unhealthy) return { base: `ws://127.0.0.1:${port}`, problem, stop };
      lastHealth = `said it was ready, but ${unhealthy}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const failure = describe(spawnError || exit ? exitText() : `${lastHealth} within a minute`);
  await stop();
  throw new Error(`wrangler dev did not start: ${failure}`);
}

/**
 * Throw why any of these Workers stopped serving, if one did. For an afterEach: a test that lost its Worker then fails
 * with the cause (wrangler's exit, signal and last output), not only with the ECONNREFUSED its connections got.
 */
export async function expectWorkersServing(workers: Iterable<TestWorker>): Promise<void> {
  const problems = (await Promise.all([...workers].map(async (worker) => await worker.problem()))).filter((problem) => problem !== undefined);
  if (problems.length) throw new Error(`A local Worker stopped serving:\n${problems.join("\n\n")}`);
}
