import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe } from "vitest";
import { relayConformance, type RelayUnderTestOptions } from "../../../packages/relay/src/conformance.js";

const workerDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = path.resolve(workerDirectory, "../../node_modules/.bin/wrangler");

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") throw new Error("Could not find a free port");
  return address.port;
}

/** Run the Worker locally with `wrangler dev`, the same runtime Cloudflare uses. */
async function startWorker(options: RelayUnderTestOptions): Promise<{ base: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const state = await mkdtemp(path.join(os.tmpdir(), "multicode-relay-worker-"));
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
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 3_000).unref(); });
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

describe("Cloudflare Worker relay", { timeout: 90_000 }, () => {
  const workers = new Map<string, Promise<{ base: string; stop: () => Promise<void> }>>();
  afterAll(async () => { await Promise.all([...workers.values()].map(async (worker) => (await worker).stop())); }, 30_000);

  // One local Worker per set of options; tests with the same options share it.
  relayConformance((options) => {
    const key = JSON.stringify(options);
    let worker = workers.get(key);
    if (!worker) { worker = startWorker(options); workers.set(key, worker); }
    return worker;
  });
});
