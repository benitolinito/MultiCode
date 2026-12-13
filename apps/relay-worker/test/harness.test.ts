import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stopCommand, wranglerAvailable, wranglerEntry } from "../../../packages/e2e/src/harness/worker.js";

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
