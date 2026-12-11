import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseInvite, roomContentKeys, sessionKey, type RoomServerMessage, type WorkspaceCheckpoint } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { RoomClient } from "@multicode/room-client";
import { createPortableWorkspaceCheckpoint, createWorkspaceCheckpoint, MirrorReceiver, type MirroredWorkspaceState } from "@multicode/workspace";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptedWorkspaceCheckpoint } from "../checkpoint-transfer.js";
import { RoomHost } from "./room-host.js";
import { RelayTransport } from "./transports.js";

/**
 * End-to-end workspace mirroring over real sockets: a RoomHost behind an
 * in-process relay, and participants that join with RoomClient and feed the
 * room messages to a MirrorReceiver, the way the VS Code extension does.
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
async function mirrorSyncHarness() {
  const secret = randomBytes(32).toString("base64url");
  const relay = new RelayServer({ logger: () => undefined });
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

  let latest: WorkspaceCheckpoint | undefined;
  let parentCommit: string | undefined;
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
      if (latest) room.publishWorkspaceCheckpoint(latest, participantId);
    },
    onRoomEvent: (message) => hostEvents.push(message),
  });
  cleanups.push(() => room.close());

  /** Write `files` into the host repository, then checkpoint and announce it, as the CLI host does after a turn. */
  const publish = async (sequence: number, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(repository, name), content);
    const internal = await createWorkspaceCheckpoint({ cwd: repository, roomId: code, sequence, baseCommit, ...(parentCommit ? { parentCommit } : {}) });
    if (!internal) throw new Error("Expected a checkpoint");
    parentCommit = internal.commit;
    const portable = await createPortableWorkspaceCheckpoint({ cwd: repository, roomId: code, sequence, baseCommit, sourceCommit: internal.commit });
    latest = encryptedWorkspaceCheckpoint(roomContentKeys(secret, code).checkpoint, portable);
    room.publishWorkspaceCheckpoint(latest);
    return latest;
  };

  /** Join as a participant that mirrors the workspace into its own data directory. */
  const join = async (name: string) => {
    const dataDirectory = await temporaryDirectory("multicode-mirror-sync-data-");
    const messages: RoomServerMessage[] = [];
    const applied: MirroredWorkspaceState[] = [];
    const errors: Error[] = [];
    let roomId: string | undefined;
    let client: RoomClient | undefined;
    const mirror = new MirrorReceiver({
      dataDirectory,
      roomId: () => roomId,
      checkpointKey: () => client?.contentKeys.checkpoint,
      send: (message) => client?.send(message) ?? false,
      onApplied: (state) => { applied.push(state); },
    });
    client = new RoomClient({
      invite: parseInvite(`${code}.${secret}`, relayUrl),
      hello: { name, protocolCapabilities: ["workspace-mirror-v1"] },
      onMessage: async (message) => {
        messages.push(message);
        switch (message.type) {
          case "room.welcome":
            roomId = message.roomId;
            if (message.latestCheckpoint) await mirror.announced(message.latestCheckpoint);
            return;
          case "workspace.checkpoint.available": await mirror.announced(message.checkpoint); return;
          case "workspace.checkpoint.start": mirror.start(message.checkpoint); return;
          case "workspace.checkpoint.chunk": mirror.chunk(message.chunk); return;
          case "workspace.checkpoint.complete": await mirror.complete(message.sequence); return;
          default: return;
        }
      },
      onStatus: (status) => { if (status === "reconnecting") mirror.reset(); },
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
    return { client, mirror, messages, applied, errors, dataDirectory, selfId };
  };

  return { relay, code, room, repository, publish, join, checkpointRequests, hostEvents };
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
});
