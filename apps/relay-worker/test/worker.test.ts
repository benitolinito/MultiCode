import { afterAll, describe } from "vitest";
import { relayConformance } from "../../../packages/relay/src/conformance.js";
import { startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

describe("Cloudflare Worker relay", { timeout: 90_000 }, () => {
  const workers = new Map<string, Promise<TestWorker>>();
  afterAll(async () => { await Promise.all([...workers.values()].map(async (worker) => (await worker).stop())); }, 30_000);

  // One local Worker per set of options; tests with the same options share it.
  relayConformance((options) => {
    const key = JSON.stringify(options);
    let worker = workers.get(key);
    if (!worker) { worker = startWorker(options); workers.set(key, worker); }
    return worker;
  });
});
