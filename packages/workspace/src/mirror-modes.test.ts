import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyPortableWorkspaceCheckpoint } from "./index.js";
import { checkpointKey, execFileAsync, gitOutput, initHostRepository, mirrorCheckpoint, origin } from "./mirror-test-support.js";

/** A host whose trees are staged by hand, so they hold what a Mac or Linux host's do whatever system runs the test. */
async function room(roomId: string, files?: Record<string, string>, storageLength = 0) {
  const { host, baseCommit } = await initHostRepository(`multicode-${roomId}-`, files);
  let dataDirectory = await mkdtemp(path.join(tmpdir(), `multicode-${roomId}-data-`));
  if (storageLength > dataDirectory.length + 1) {
    dataDirectory = path.join(dataDirectory, "s".repeat(storageLength - dataDirectory.length - 1));
    await mkdir(dataDirectory);
  }
  let sequence = 0;
  const git = (...args: string[]) => gitOutput(host, args);
  const sync = async () => applyPortableWorkspaceCheckpoint({
    checkpointKey, origin, dataDirectory, roomId, checkpoint: await mirrorCheckpoint({ cwd: host, roomId, sequence: ++sequence, baseCommit, sourceCommit: await git("write-tree") }),
  });
  return { host, git, sync };
}

describe("mirrors where git can't read file modes or make links", () => {
  it("keeps syncing after the host makes files executable or adds a link", async () => {
    const { host, git, sync } = await room("modes", { "build.sh": "echo hi\n" });
    await sync();
    await writeFile(path.join(host, "run.sh"), "#!/bin/sh\n");
    await git("add", "run.sh");
    await git("update-index", "--chmod=+x", "build.sh", "run.sh");
    await writeFile(path.join(host, "target"), "build.sh");
    await git("update-index", "--add", "--cacheinfo", `120000,${await git("hash-object", "-w", "target")},link.sh`);
    await sync();

    await writeFile(path.join(host, "later.txt"), "later\n");
    await git("add", "later.txt");
    const synced = await sync();
    expect(synced.sequence).toBe(3);

    // A change made in the mirror itself is still refused.
    await writeFile(path.join(synced.root, "run.sh"), "edited here\n");
    await writeFile(path.join(host, "later.txt"), "later still\n");
    await git("add", "later.txt");
    await expect(sync()).rejects.toThrow("Shared workspace mirror has local changes");
  });

  it("syncs a path that is too long for Windows once inside the mirror", async () => {
    // As long as VS Code's storage folder for an eight-letter user name.
    const { host, git, sync } = await room("long-paths", undefined, "C:\\Users\\username\\AppData\\Roaming\\Code\\User\\globalStorage\\benitolinito.multicode".length);
    const file = `services/checkout/src/main/java/com/example/platform/checkout/application/usecases/payments/${"ProcessRecurringPayment".repeat(3)}.java`;
    await git("config", "core.longpaths", "true");
    await mkdir(path.dirname(path.join(host, file)), { recursive: true });
    await writeFile(path.join(host, file), "class A {}\n");
    await git("add", "-A");
    const { root } = await sync();
    expect((await execFileAsync("git", ["-C", root, "ls-files", "--others", "--exclude-standard"])).stdout.trim()).toBe(file);
  });

  it.runIf(process.platform === "win32")("writes a link as a file on Windows, also where git can make links", async () => {
    const { host, git, sync } = await room("no-links");
    const { root } = await sync();
    // As git config looks where Git for Windows was installed with symbolic links on.
    await execFileAsync("git", ["-C", root, "config", "core.symlinks", "true"]);
    await writeFile(path.join(host, "target"), "file.txt");
    await git("update-index", "--add", "--cacheinfo", `120000,${await git("hash-object", "-w", "target")},link`);
    await sync();
    expect((await lstat(path.join(root, "link"))).isFile()).toBe(true);
    expect(await readFile(path.join(root, "link"), "utf8")).toBe("file.txt");
    await writeFile(path.join(host, "later.txt"), "later\n");
    await git("add", "later.txt");
    await expect(sync()).resolves.toMatchObject({ sequence: 3 });
    expect(await gitOutput(root, ["config", "core.symlinks"])).toBe("false");
  });
});
