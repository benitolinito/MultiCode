import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The real execFile, recording what it was asked to run.
const { ran } = vi.hoisted(() => ({ ran: [] as string[] }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFile: (file: string, ...rest: unknown[]) => { ran.push(file); return (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest); } };
});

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
    expect(nodeMissing(enoent, true)).toBe(true);
    // A custom multicode.executable that is missing is not about Node.
    expect(nodeMissing(enoent, false)).toBe(false);
    expect(nodeMissing(Object.assign(new Error("spawn node EACCES"), { code: "EACCES" }), true)).toBe(false);
  });
});

describe("nodeVersion", () => {
  it("reads the version of the node on PATH, and nothing when there is none", async () => {
    expect(await nodeVersion({ ...process.env, PATH: path.dirname(process.execPath) })).toBe(process.version);
    const empty = await mkdtemp(path.join(tmpdir(), "multicode-no-node-"));
    cleanups.push(empty);
    expect(await nodeVersion({ PATH: empty })).toBeUndefined();
  });

  it("asks the node.exe on PATH on Windows, never one in the working directory, and nothing when PATH has none", async () => {
    const env = { Path: ".;C:\\Program Files\\nodejs" };
    ran.length = 0;
    // The path cannot run here; what matters is that it is the one asked.
    await nodeVersion(env, 5_000, { platform: "win32", exists: (candidate) => ["node.exe", "C:\\Program Files\\nodejs\\node.exe"].includes(candidate) });
    expect(ran).toEqual(["C:\\Program Files\\nodejs\\node.exe"]);
    ran.length = 0;
    expect(await nodeVersion(env, 5_000, { platform: "win32", exists: (candidate) => candidate === "node.exe" })).toBeUndefined();
    expect(ran).toEqual([]);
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
