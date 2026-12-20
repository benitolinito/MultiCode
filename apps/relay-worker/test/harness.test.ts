import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expectWorkersServing, startWorker, stopCommand, wranglerAvailable, wranglerEntry } from "../../../packages/e2e/src/harness/worker.js";

// How the wrangler dev harness launches and stops wrangler, checked on every OS.
// It once spawned node_modules/.bin/wrangler, npm's sh shim, which Windows cannot run.
describe("wrangler dev harness", () => {
  it("runs wrangler's own launcher script with Node, not the platform's .bin shim", () => {
    const entry = wranglerEntry();
    expect(entry).toBeDefined();
    expect(wranglerAvailable()).toBe(true);
    expect(path.isAbsolute(entry!)).toBe(true);
    expect(existsSync(entry!)).toBe(true);
    expect(entry!).toMatch(/\.[cm]?js$/);
    expect(entry!.split(path.sep)).not.toContain(".bin");
  });

  it("ends wrangler's whole process tree on Windows and signals it elsewhere", () => {
    expect(stopCommand(4242, "win32")).toEqual(["taskkill", ["/pid", "4242", "/T", "/F"]]);
    expect(stopCommand(4242, "linux")).toBeUndefined();
    expect(stopCommand(4242, "darwin")).toBeUndefined();
  });
});

// Two files' Workers once shared a port: the harness picked a free port and closed it, another Worker took it while
// wrangler started, and the harness took that Worker's /health for its own. Its tests then failed with ECONNREFUSED
// once the other file stopped its Worker.
describe.skipIf(!wranglerAvailable())("wrangler dev harness, with Workers", { timeout: 90_000 }, () => {
  it("starts each Worker on the port its own wrangler bound, and says why one stopped serving", async () => {
    const [first, second] = await Promise.all([startWorker(), startWorker()]);
    try {
      expect(first.base).not.toBe(second.base);
      await expectWorkersServing([first, second]);
      await first.stop();
      expect(await second.problem()).toBeUndefined();
      const problem = await first.problem();
      expect(problem).toMatch(/^wrangler dev on port \d+ \(pid \d+\) (?:exited with code \d+|was killed by SIG[A-Z]+) [\d.]+ s ago, after the test stopped it\./);
      expect(problem).toContain("Its output ended with:");
      await expect(expectWorkersServing([second, first])).rejects.toThrow(/A local Worker stopped serving:\nwrangler dev on port/);
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
  });
});
