import { afterAll, afterEach, describe } from "vitest";
import { relayConformance } from "../../../packages/relay/src/conformance.js";
import { startWorker, type TestWorker } from "../../../packages/e2e/src/harness/worker.js";

describe("Cloudflare Worker relay", { timeout: 90_000 }, () => {
  const workers = new Map<string, Promise<TestWorker>>();
  afterAll(async () => { await Promise.all([...workers.values()].map(async (worker) => (await worker).stop())); }, 30_000);

  // A shared Worker that stopped serving fails the test it stopped in, with wrangler's exit and last output, and is
  // dropped: the next test with its options starts a new one instead of failing on ECONNREFUSED as well. (Registered
  // before the conformance suite's own afterEach, so it runs after that one has closed the test's connections.)
  afterEach(async () => {
    const problems: string[] = [];
    await Promise.all([...workers].map(async ([key, starting]) => {
      const worker = await starting.catch(() => undefined);
      // A Worker that never started fails each test that asks for it, with its startup error.
      if (!worker) return;
      const problem = await worker.problem();
      if (problem === undefined) return;
      problems.push(problem);
      workers.delete(key);
      await worker.stop();
    }));
    if (problems.length) throw new Error(`A shared local Worker stopped serving during this test:\n${problems.join("\n\n")}`);
  }, 30_000);

  // One local Worker per set of options; tests with the same options share it.
  relayConformance((options) => {
    const key = JSON.stringify(options);
    let worker = workers.get(key);
    if (!worker) { worker = startWorker(options); workers.set(key, worker); }
    return worker;
  });
});
