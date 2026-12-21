import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitRaw, runningGitProcesses } from "@multicode/workspace";
import { exitOnceGitHasExited } from "./host.js";

const execFileAsync = promisify(execFile);
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 3 })));
});

async function repository(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-host-exit-"));
  directories.push(directory);
  await execFileAsync("git", ["init", "--quiet", directory]);
  return directory;
}

/** A git that runs on for about a second (its alias runs `sleep`), as a checkpoint's or a preview's git can at stop. Resolves once it runs. */
async function lingeringGit(cwd: string): Promise<{ done: Promise<string> }> {
  const done = gitRaw(cwd, ["-c", "alias.linger=!sleep 1", "linger"]);
  await vi.waitFor(() => { expect(runningGitProcesses()).toBe(1); });
  return { done };
}

describe("a host that is done", () => {
  it("exits only once the git it started has exited, so none runs on in the checkout after it", async () => {
    const lingering = await lingeringGit(await repository());
    const exits: number[] = [];
    const exiting = exitOnceGitHasExited(0, (code) => { exits.push(code); });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exits).toEqual([]);
    await lingering.done;
    await exiting;
    expect(exits).toEqual([0]);
    expect(runningGitProcesses()).toBe(0);
  });

  it("exits anyway once its wait runs out", async () => {
    const lingering = await lingeringGit(await repository());
    const exits: number[] = [];
    await exitOnceGitHasExited(0, (code) => { exits.push(code); }, 100);
    expect(exits).toEqual([0]);
    expect(runningGitProcesses()).toBe(1);
    await lingering.done;
    expect(runningGitProcesses()).toBe(0);
  });

  it("exits at once when no git is running", async () => {
    const exits: number[] = [];
    await exitOnceGitHasExited(2, (code) => { exits.push(code); });
    expect(exits).toEqual([2]);
  });
});
