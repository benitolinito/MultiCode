/**
 * The Cloudflare Worker relay run locally with `wrangler dev`, the same
 * runtime (workerd) Cloudflare uses. Two users: the relay conformance suite
 * (apps/relay-worker/test/worker.test.ts) and the cross-version e2e test
 * (compat/cross-version.test.ts), which reruns its scenario against it.
 *
 * Each Worker gets a free port and its own Durable Object state directory;
 * `stop` kills wrangler and removes the directory. The Worker imports
 * @multicode/protocol, so build it first (`npx tsc -b packages/protocol`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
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
  /** Worker only: how long a network keeps a room's claim that nobody refreshes (`NETWORK_CLAIM_MS`). */
  networkClaimMs?: number;
}

export interface TestWorker {
  /** Such as `ws://127.0.0.1:8787`. */
  base: string;
  stop(): Promise<void>;
}

/** Whether wrangler is installed (npm ci of the whole workspace installs it). */
export function wranglerAvailable(): boolean {
  return wranglerEntry() !== undefined;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") throw new Error("Could not find a free port");
  return address.port;
}

/** Start `wrangler dev` and wait (up to a minute) until its /health answers. */
export async function startWorker(options: WorkerOptions = {}): Promise<TestWorker> {
  const entry = wranglerEntry();
  if (!entry) throw new Error("wrangler is not installed (run npm ci at the repository root)");
  const port = await freePort();
  // realpath expands a Windows 8.3 short name (C:\Users\RUNNER~1\...) before it reaches workerd.
  const state = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-relay-worker-")));
  const vars = {
    MAX_ROOMS_PER_IP: options.maxRoomsPerIp,
    MAX_PARTICIPANTS_PER_ROOM: options.maxParticipantsPerRoom,
    HOST_RESUME_WINDOW_MS: options.hostResumeWindowMs,
    NETWORK_CLAIM_MS: options.networkClaimMs,
  };
  // --inspector-port 0: the devtools socket gets a port from the OS. wrangler's default probes 9229 and
  // takes it if free, so two Workers starting at once (the Worker suite's files run in parallel) both
  // took it, and one failed with "Address already in use".
  const args = [entry, "dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state, "--show-interactive-dev-session=false", "--log-level", "error", "--inspector-port", "0"];
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) args.push("--var", `${name}:${value}`);
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: workerDirectory,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  let failed = false;
  child.stdout?.on("data", (data: Buffer) => { output += data.toString(); });
  child.stderr?.on("data", (data: Buffer) => { output += data.toString(); });
  // A spawn failure is reported in the startup error below, not as an uncaught exception.
  child.on("error", (error) => { failed = true; output += `\n${error.message}`; });
  const stop = async () => {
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
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (failed || child.exitCode !== null) break;
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { base: `ws://127.0.0.1:${port}`, stop };
    } catch { /* not ready yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${output}`);
}
