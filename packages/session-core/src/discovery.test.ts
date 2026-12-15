import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverLiveSession, endpointAt } from "./index.js";

const temporaryDirectories: string[] = [];

async function session(root: string, roomId: string, repositoryRoot: string): Promise<string> {
  const directory = path.join(root, roomId);
  await mkdir(directory);
  await writeFile(path.join(directory, ".multicode-session.json"), JSON.stringify({ roomId, repositoryRoot }));
  return directory;
}

async function sessionsRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "multicode-live-session-")); temporaryDirectories.push(root);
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
    await new Promise<void>((resolve) => stranger.listen(endpointAt("held", directory).socketPath, resolve));
    try {
      await expect(discoverLiveSession(repository, { root })).rejects.toThrow("No live MultiCode session");
      expect(received.join("")).not.toContain("token");
    } finally {
      await new Promise((resolve) => stranger.close(resolve));
    }
  });
});
