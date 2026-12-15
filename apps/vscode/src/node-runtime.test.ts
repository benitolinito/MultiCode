import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fromSourceCheckout, nodeMissing, nodeTooOld, nodeVersion } from "./node-runtime.js";

const cleanups: string[] = [];
afterEach(async () => { for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("nodeTooOld", () => {
  it("compares against Node.js 22.5", () => {
    expect(nodeTooOld("v22.4.1")).toBe(true);
    expect(nodeTooOld("v20.18.0")).toBe(true);
    expect(nodeTooOld("v18.0.0\n")).toBe(true);
    expect(nodeTooOld("v22.5.0")).toBe(false);
    expect(nodeTooOld("22.12.0")).toBe(false);
    expect(nodeTooOld("v24.1.0")).toBe(false);
    expect(nodeTooOld("not a version")).toBe(false);
  });
});

describe("nodeMissing", () => {
  it("is a node launch that found no executable", () => {
    const enoent = Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" });
    expect(nodeMissing(enoent, "node")).toBe(true);
    // A custom multicode.executable that is missing is not about Node.
    expect(nodeMissing(enoent, "/opt/multicode")).toBe(false);
    expect(nodeMissing(Object.assign(new Error("spawn node EACCES"), { code: "EACCES" }), "node")).toBe(false);
  });
});

describe("nodeVersion", () => {
  it("reads the version of the node on PATH, and nothing when there is none", async () => {
    expect(await nodeVersion({ ...process.env, PATH: path.dirname(process.execPath) })).toBe(process.version);
    const empty = await mkdtemp(path.join(tmpdir(), "multicode-no-node-"));
    cleanups.push(empty);
    expect(await nodeVersion({ PATH: empty })).toBeUndefined();
  });
});

describe("fromSourceCheckout", () => {
  async function layout(files: string[]): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "multicode-layout-"));
    cleanups.push(root);
    for (const file of files) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), "");
    }
    return path.join(root, "apps/vscode");
  }

  it("is a repository checkout without a bundled CLI, or a development host", async () => {
    expect(fromSourceCheckout(await layout(["apps/vscode/package.json", "packages/cli/package.json"]), false)).toBe(true);
    expect(fromSourceCheckout(await layout(["apps/vscode/dist/multicode-cli.mjs", "packages/cli/package.json"]), false)).toBe(false);
    expect(fromSourceCheckout(await layout(["apps/vscode/dist/multicode-cli.mjs"]), false)).toBe(false);
    expect(fromSourceCheckout(await layout(["apps/vscode/dist/multicode-cli.mjs"]), true)).toBe(true);
  });
});
