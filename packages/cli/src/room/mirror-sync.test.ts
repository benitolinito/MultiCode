import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseInvite, roomContentKeys, sessionKey, type RoomClientMessage, type RoomServerMessage } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { RoomClient } from "@multicode/room-client";
import { createMirrorBundle, createMirrorCommit, createWorkspaceCheckpoint, MirrorReceiver, type MirroredWorkspaceState } from "@multicode/workspace";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorPublisher } from "./mirror-publisher.js";
import { RoomHost } from "./room-host.js";
import { RelayTransport } from "./transports.js";

vi.mock("@multicode/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multicode/workspace")>();
  return { ...actual, createMirrorBundle: vi.fn(actual.createMirrorBundle) };
});

/**
 * End-to-end workspace mirroring over real sockets: a RoomHost and its
 * MirrorPublisher behind an in-process relay, and participants that join with
 * RoomClient and feed the room messages to a MirrorReceiver, the way the VS
 * Code extension does.
 */

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** The harness: relay, host room over a real repository, and mirroring participants. */
async function mirrorSyncHarness(options: { olderHost?: boolean } = {}) {
  const secret = randomBytes(32).toString("base64url");
  const relayLog: string[] = [];
  const relay = new RelayServer({ logger: (_level, event) => { relayLog.push(event); } });
  const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
  const relayUrl = `ws://127.0.0.1:${port}`;
  const transport = new RelayTransport(relayUrl);
  const { code } = await transport.open();
  cleanups.push(() => relay.close(), () => transport.close());

  const repository = await temporaryDirectory("multicode-mirror-sync-host-");
  await execFileAsync("git", ["init", "-q", repository]);
  await git(repository, "config", "user.email", "multicode@example.invalid");
  await git(repository, "config", "user.name", "MultiCode");
  await writeFile(path.join(repository, "file.txt"), "base\n");
  await git(repository, "add", "file.txt");
  await git(repository, "commit", "-qm", "base");
  const baseCommit = await git(repository, "rev-parse", "HEAD");

  let parentCommit: string | undefined;
  let mirror: MirrorPublisher | undefined;
  const checkpointRequests: Array<{ participantId: string; sequence: number }> = [];
  const hostEvents: RoomServerMessage[] = [];
  const room = new RoomHost({
    roomId: code,
    hostName: "Ada",
    key: sessionKey(secret, code),
    transport,
    onPrompt: async () => undefined,
    onSteer: async () => undefined,
    onInterrupt: async () => undefined,
    onWorkspaceAction: async () => undefined,
    onApproval: async () => undefined,
    onInput: async () => undefined,
    onCheckpointRequest: (participantId, sequence) => {
      checkpointRequests.push({ participantId, sequence });
      // An older host's request schema strips `windowed`, so it never offers a window.
      return mirror?.bundleFor(participantId, sequence, options.olderHost ? { windowed: false } : {});
    },
    onMirrorParticipant: () => mirror?.demand(),
    onRoomEvent: (message) => hostEvents.push(message),
  });
  cleanups.push(() => room.close());
  mirror = new MirrorPublisher({
    root: repository, roomId: code, baseCommit, checkpointKey: roomContentKeys(secret, code).checkpoint, room,
    hasMirrorDemand: () => room.hasMirrorParticipants(), warn: (message) => { throw new Error(message); },
  });

  /**
   * Write `files` into the host repository, then checkpoint it and hand it to
   * the mirror, as the CLI host does after a turn. Resolves with the version
   * mirrors get, once it is announced (when anyone mirrors).
   */
  const publish = async (sequence: number, files: Record<string, string | Buffer>): Promise<{ sequence: number; commit: string }> => {
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(repository, name), content);
    const internal = await createWorkspaceCheckpoint({ cwd: repository, roomId: code, sequence, baseCommit, ...(parentCommit ? { parentCommit } : {}) });
    if (!internal) throw new Error("Expected a checkpoint");
    parentCommit = internal.commit;
    await mirror?.update({ sequence, sourceTree: internal.commit, createdAt: internal.createdAt });
    // Mirror commits are deterministic, so this is the version mirrors get, announced yet or not.
    return { sequence, commit: (await createMirrorCommit({ root: repository, baseCommit, sourceTree: internal.commit })).commit };
  };

  /** Join as a participant that mirrors the workspace into its own data directory. */
  const join = async (name: string, joinOptions: { windowed?: boolean; mirrors?: boolean; onChunk?: (index: number, client: RoomClient) => Promise<void> | void } = {}) => {
    const dataDirectory = await temporaryDirectory("multicode-mirror-sync-data-");
    const messages: RoomServerMessage[] = [];
    const sent: RoomClientMessage[] = [];
    const statuses: string[] = [];
    const applied: MirroredWorkspaceState[] = [];
    const errors: Error[] = [];
    let roomId: string | undefined;
    let client: RoomClient | undefined;
    const mirror = new MirrorReceiver({
      dataDirectory,
      roomId: () => roomId,
      checkpointKey: () => client?.contentKeys.checkpoint,
      send: (message) => { sent.push(message); return client?.send(message) ?? false; },
      onApplied: (state) => { applied.push(state); },
      features: { windowed: joinOptions.windowed ?? true },
    });
    client = new RoomClient({
      invite: parseInvite(`${code}.${secret}`, relayUrl),
      hello: { name, protocolCapabilities: joinOptions.mirrors === false ? [] : ["workspace-mirror-v1"] },
      onMessage: async (message) => {
        messages.push(message);
        switch (message.type) {
          case "room.welcome":
            roomId = message.roomId;
            if (message.latestCheckpoint) await mirror.announced(message.latestCheckpoint);
            return;
          case "workspace.checkpoint.available": await mirror.announced(message.checkpoint); return;
          case "workspace.checkpoint.start": mirror.start(message.checkpoint); return;
          case "workspace.checkpoint.chunk": mirror.chunk(message.chunk); await joinOptions.onChunk?.(message.chunk.index, client as RoomClient); return;
          case "workspace.checkpoint.complete": await mirror.complete(message.sequence); return;
          default: return;
        }
      },
      onStatus: (status) => { statuses.push(status); if (status === "reconnecting") mirror.reset(); },
      onNotice: (notice) => {
        if (notice.kind === "host-away") mirror.reset();
        else if (notice.kind === "host-back") mirror.hostBack();
      },
      onError: (error) => { errors.push(error); mirror.reset(); },
    });
    cleanups.push(() => client?.close());
    client.start();
    await vi.waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true), { timeout: 5_000 });
    const selfId = (messages.find((message) => message.type === "room.welcome") as Extract<RoomServerMessage, { type: "room.welcome" }>).selfId;
    return { client, mirror, messages, sent, statuses, applied, errors, dataDirectory, selfId };
  };

  return { relay, relayLog, code, room, repository, publish, join, checkpointRequests, hostEvents };
}

describe("workspace mirror sync over the relay", () => {
  it("syncs the checkpoint named in the welcome, acknowledges it, and the host marks the participant synced", async () => {
    const { publish, join, checkpointRequests, hostEvents } = await mirrorSyncHarness();
    const checkpoint = await publish(1, { "file.txt": "host version 1\n", "new.txt": "added\n" });

    const grace = await join("Grace");
    await vi.waitFor(() => expect(grace.applied).toHaveLength(1), { timeout: 10_000 });
    expect(grace.errors).toEqual([]);
    expect(checkpointRequests).toEqual([{ participantId: grace.selfId, sequence: 1 }]);
    expect(grace.applied[0]).toMatchObject({ sequence: 1, commit: checkpoint.commit });
    expect(await readFile(path.join(grace.applied[0]?.root as string, "file.txt"), "utf8")).toBe("host version 1\n");
    expect(await readFile(path.join(grace.applied[0]?.root as string, "new.txt"), "utf8")).toBe("added\n");
    await vi.waitFor(() => expect(hostEvents).toContainEqual({ type: "participant.synced", participantId: grace.selfId, sequence: 1, commit: checkpoint.commit }));
  });

  it("syncs announced checkpoints after joining, updating the same mirror", async () => {
    const { publish, join, hostEvents } = await mirrorSyncHarness();
    const grace = await join("Grace");

    const first = await publish(1, { "file.txt": "one\n" });
    await vi.waitFor(() => expect(grace.applied).toHaveLength(1), { timeout: 10_000 });
    const second = await publish(2, { "file.txt": "two\n" });
    await vi.waitFor(() => expect(grace.applied).toHaveLength(2), { timeout: 10_000 });

    expect(grace.errors).toEqual([]);
    expect(grace.applied.map(({ sequence, commit }) => ({ sequence, commit }))).toEqual([
      { sequence: 1, commit: first.commit },
      { sequence: 2, commit: second.commit },
    ]);
    expect(grace.applied[1]?.root).toBe(grace.applied[0]?.root);
    expect(await readFile(path.join(grace.applied[1]?.root as string, "file.txt"), "utf8")).toBe("two\n");
    await vi.waitFor(() => expect(hostEvents).toContainEqual({ type: "participant.synced", participantId: grace.selfId, sequence: 2, commit: second.commit }));
  });

  it("builds no bundle and announces nothing while only participants that don't mirror (CLI joiners) are in the room", async () => {
    const { publish, join, hostEvents } = await mirrorSyncHarness();
    vi.mocked(createMirrorBundle).mockClear();
    const alan = await join("Alan", { mirrors: false });
    await publish(1, { "file.txt": "one\n" });
    await publish(2, { "file.txt": "two\n" });
    expect(createMirrorBundle).not.toHaveBeenCalled();
    expect(hostEvents.filter((message) => message.type === "workspace.checkpoint.available")).toEqual([]);
    expect(alan.sent.filter((message) => message.type === "workspace.checkpoint.request")).toEqual([]);

    // A mirror joining brings the latest version, and only it, into being.
    const grace = await join("Grace");
    await vi.waitFor(() => expect(grace.applied).toHaveLength(1), { timeout: 10_000 });
    expect(grace.applied[0]?.sequence).toBe(2);
    expect(hostEvents.filter((message) => message.type === "workspace.checkpoint.available").map((message) => message.type === "workspace.checkpoint.available" && message.checkpoint.sequence)).toEqual([2]);
  });
});

describe("paced checkpoint transfer over the relay", () => {
  const types = (sent: RoomClientMessage[]) => sent.map((message) => message.type);
  /** The TCP socket under a RoomClient, to stop reading from the relay as a stalled reader would. */
  const tcp = (client: RoomClient) => (client as unknown as { socket: { _socket: { pause(): void; resume(): void } } }).socket._socket;

  it("delivers 8 MiB to a reader that stalls for 5 s mid-transfer, with no close", { timeout: 60_000 }, async () => {
    const { publish, join, relayLog } = await mirrorSyncHarness();
    const checkpoint = await publish(1, { "big.bin": randomBytes(8 * 1024 * 1024) });
    let paused = false;
    const grace = await join("Grace", {
      onChunk: async (index, client) => {
        if (paused || index !== 16) return;
        paused = true;
        tcp(client).pause();
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        tcp(client).resume();
      },
    });
    await vi.waitFor(() => expect(grace.applied).toHaveLength(1), { timeout: 40_000 });
    expect(paused).toBe(true);
    expect(grace.applied[0]?.commit).toBe(checkpoint.commit);
    expect(grace.statuses).not.toContain("reconnecting");
    expect(grace.errors).toEqual([]);
    expect(types(grace.sent).filter((type) => type === "workspace.checkpoint.progress").length).toBeGreaterThanOrEqual(16);
    expect(relayLog).not.toContain("host.rate_limited");
  });

  it("serves three readers that ask at once (as after a host restart) without tripping the relay's host bucket", { timeout: 60_000 }, async () => {
    const { publish, join, relayLog } = await mirrorSyncHarness();
    await publish(1, { "big.bin": randomBytes(8 * 1024 * 1024) });
    const readers = await Promise.all(["Grace", "Alan", "Barbara"].map((name) => join(name)));
    await vi.waitFor(() => { for (const reader of readers) expect(reader.applied).toHaveLength(1); }, { timeout: 40_000 });
    for (const reader of readers) {
      expect(reader.statuses).not.toContain("reconnecting");
      expect(reader.errors).toEqual([]);
    }
    expect(relayLog).not.toContain("host.rate_limited");
  });

  it("paces an older reader (no window), and one told of N mid-transfer of N-1 ends synced at N", { timeout: 60_000 }, async () => {
    const harness = await mirrorSyncHarness();
    const first = await harness.publish(1, { "big.bin": randomBytes(2 * 1024 * 1024) });
    let second: Promise<{ sequence: number; commit: string }> | undefined;
    const startedAt = Date.now();
    const grace = await harness.join("Grace", {
      windowed: false,
      onChunk: (index) => { if (index === 2 && !second) second = harness.publish(2, { "file.txt": "two\n" }); },
    });
    await vi.waitFor(() => expect(grace.applied).toHaveLength(2), { timeout: 40_000 });
    const latest = await second;
    // 2 MiB of chunks (2.7 MiB of base64) at 2 MiB/s, past a 512 KiB burst.
    expect(Date.now() - startedAt).toBeGreaterThan(900);
    expect(grace.applied.map(({ sequence, commit }) => ({ sequence, commit }))).toEqual([{ sequence: 1, commit: first.commit }, { sequence: 2, commit: latest?.commit }]);
    expect(types(grace.sent)).not.toContain("workspace.checkpoint.progress");
    expect(grace.sent.filter((message) => message.type === "workspace.checkpoint.request")).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }, { type: "workspace.checkpoint.request", sequence: 2 }]);
    expect(grace.errors).toEqual([]);
    expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
    await vi.waitFor(() => expect(harness.hostEvents).toContainEqual({ type: "participant.synced", participantId: grace.selfId, sequence: 2, commit: latest?.commit }));
  });

  it("syncs a windowed reader through a host whose request schema strips `windowed`, sending no progress", { timeout: 30_000 }, async () => {
    const { publish, join } = await mirrorSyncHarness({ olderHost: true });
    const checkpoint = await publish(1, { "big.bin": randomBytes(1024 * 1024) });
    const grace = await join("Grace");
    await vi.waitFor(() => expect(grace.applied).toHaveLength(1), { timeout: 20_000 });
    expect(grace.applied[0]?.commit).toBe(checkpoint.commit);
    expect(grace.sent.filter((message) => message.type === "workspace.checkpoint.request")).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]);
    expect(types(grace.sent)).not.toContain("workspace.checkpoint.progress");
    const start = grace.messages.find((message) => message.type === "workspace.checkpoint.start");
    expect(start?.type === "workspace.checkpoint.start" ? start.checkpoint.transferId : "no start").toBeUndefined();
  });
});
