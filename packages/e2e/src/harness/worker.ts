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
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");
const workerDirectory = path.join(repositoryRoot, "apps/relay-worker");
const wrangler = path.join(repositoryRoot, "node_modules/.bin/wrangler");

/** The Worker's tunable limits, passed as `--var`s; the same names as the conformance suite's RelayUnderTestOptions. */
export interface WorkerOptions {
  hostResumeWindowMs?: number;
  maxRoomsPerIp?: number;
  maxParticipantsPerRoom?: number;
}

export interface TestWorker {
  /** Such as `ws://127.0.0.1:8787`. */
  base: string;
  stop(): Promise<void>;
}

/** Whether wrangler is installed (npm ci of the whole workspace installs it). */
export function wranglerAvailable(): boolean {
  return existsSync(wrangler);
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
  const port = await freePort();
  const state = await mkdtemp(path.join(tmpdir(), "multicode-relay-worker-"));
  const vars = {
    MAX_ROOMS_PER_IP: options.maxRoomsPerIp,
    MAX_PARTICIPANTS_PER_ROOM: options.maxParticipantsPerRoom,
    HOST_RESUME_WINDOW_MS: options.hostResumeWindowMs,
  };
  const args = ["dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state, "--show-interactive-dev-session=false", "--log-level", "error"];
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) args.push("--var", `${name}:${value}`);
  const child: ChildProcess = spawn(wrangler, args, { cwd: workerDirectory, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (data: Buffer) => { output += data.toString(); });
  child.stderr?.on("data", (data: Buffer) => { output += data.toString(); });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 3_000).unref(); });
      child.kill("SIGTERM");
      await exited;
    }
    await rm(state, { recursive: true, force: true });
  };
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { base: `ws://127.0.0.1:${port}`, stop };
    } catch { /* not ready yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${output}`);
}
