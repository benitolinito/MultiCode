import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlAddress, discoverLiveSession, endpointAt, LocalIpcServer, writeSessionToken } from "./index.js";

// Short on purpose: the Windows client, driven with a Unix socket elsewhere, adds a suffix, and a Unix socket path must fit in about 104 bytes.
const temporaryRoot = process.platform === "win32" ? tmpdir() : "/tmp";
const temporaryDirectories: string[] = [];

async function session(root: string, roomId: string, repositoryRoot: string): Promise<string> {
  const directory = path.join(root, roomId);
  await mkdir(directory);
  await writeFile(path.join(directory, ".multicode-session.json"), JSON.stringify({ roomId, repositoryRoot }));
  return directory;
}

async function sessionsRoot(): Promise<string> {
  const root = await mkdtemp(path.join(temporaryRoot, "multicode-live-")); temporaryDirectories.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("discoverLiveSession", () => {
  it("ignores stale matching rooms and returns the live room", async () => {
    const root = await sessionsRoot();
    const repository = "/repo/project";
    await session(root, "stale-room", repository);
    const live = await session(root, "live-room", repository);

    await expect(discoverLiveSession(repository, { root, probe: async (directory) => directory === live }))
      .resolves.toEqual(endpointAt("live-room", live));
  });

  it("finds the room from a folder inside its checkout, and not a repository nested in it", async () => {
    const root = await sessionsRoot();
    const repository = await sessionsRoot();
    await mkdir(path.join(repository, ".git"));
    await mkdir(path.join(repository, "packages", "app"), { recursive: true });
    await mkdir(path.join(repository, "vendor", "lib"), { recursive: true });
    await writeFile(path.join(repository, "vendor", ".git"), "gitdir: ../.git/modules/vendor\n");
    const live = await session(root, "live-room", repository);

    await expect(discoverLiveSession(path.join(repository, "packages", "app"), { root, probe: async () => true })).resolves.toEqual(endpointAt("live-room", live));
    await expect(discoverLiveSession(path.join(repository, "vendor", "lib"), { root, probe: async () => true })).rejects.toThrow("No live MultiCode session");
  });

  it("on Windows finds the room whatever the case the folder is spelled in", async () => {
    const root = await sessionsRoot();
    const live = await session(root, "live-room", "/repo/Project");
    const find = (platform: NodeJS.Platform) => discoverLiveSession("/repo/project", { root, probe: async () => true, platform });
    expect((await find("win32")).tokenPath).toBe(endpointAt("live-room", live).tokenPath);
    await expect(find("linux")).rejects.toThrow("No live MultiCode session");
  });

  it("rejects ambiguous live rooms instead of selecting by directory order", async () => {
    const root = await sessionsRoot();
    const repository = "/repo/project";
    await session(root, "room-one", repository);
    await session(root, "room-two", repository);

    await expect(discoverLiveSession(repository, { root, probe: async () => true }))
      .rejects.toThrow("Multiple live MultiCode sessions");
  });

  it("reports when only historical matching rooms remain", async () => {
    const root = await sessionsRoot();
    const repository = "/repo/project";
    await session(root, "stale-room", repository);

    await expect(discoverLiveSession(repository, { root, probe: async () => false }))
      .rejects.toThrow("No live MultiCode session");
  });

  it("probes with a status request over the default endpoint, so a dead socket is not live", async () => {
    const root = await sessionsRoot();
    const repository = "/repo/project";
    const directory = await session(root, "dead-room", repository);
    await writeFile(path.join(directory, "token"), "token\n");

    await expect(discoverLiveSession(repository, { root })).rejects.toThrow("No live MultiCode session");
  });

  it("does not take a process that answers with the room's id, but can't prove it holds the token, for the live room", async () => {
    const root = await sessionsRoot();
    const repository = "/repo/project";
    const directory = await session(root, "held", repository);
    await writeFile(path.join(directory, "token"), "token\n");
    const received: string[] = [];
    const stranger = createServer((socket) => socket.on("data", (data) => { received.push(String(data)); socket.write(`${JSON.stringify({ ok: true, result: { roomId: "held" } })}\n`); }));
    // Where a client with this token looks: on Windows, a pipe name an earlier host with the same token held, taken once it exited.
    await new Promise<void>((resolve) => stranger.listen(controlAddress(endpointAt("held", directory).socketPath, "token"), resolve));
    try {
      await expect(discoverLiveSession(repository, { root })).rejects.toThrow("No live MultiCode session");
      expect(received.join("")).not.toContain("token");
    } finally {
      await new Promise((resolve) => stranger.close(resolve));
    }
  });

  // The Windows client, driven on every OS with a Unix socket standing in for the bare pipe name.
  it("says the room's host is from an older version, rather than that no room is live, when that is the only room on Windows", async () => {
    const root = await sessionsRoot();
    const repository = "/repo/project";
    const directory = await session(root, "older", repository);
    await writeFile(path.join(directory, "token"), "token\n");
    const received: string[] = [];
    const older = createServer((socket) => socket.on("data", (data) => { received.push(String(data)); }));
    await new Promise<void>((resolve) => older.listen(endpointAt("older", directory).socketPath, resolve));
    try {
      await expect(discoverLiveSession(repository, { root, platform: "win32" })).rejects.toThrow("The room's host runs an older version of MultiCode");
      // A live room from this version is still found next to it.
      const live = await session(root, "live", repository);
      const host = new LocalIpcServer(await writeSessionToken(path.join(live, "token")), async () => ({ roomId: "LIVE" }), { platform: "win32" });
      await host.listen(endpointAt("live", live).socketPath);
      try {
        await expect(discoverLiveSession(repository, { root, platform: "win32" })).resolves.toEqual(endpointAt("live", live));
      } finally {
        await host.close();
      }
      expect(received).toEqual([]);
    } finally {
      await new Promise((resolve) => older.close(resolve));
    }
  });
});
