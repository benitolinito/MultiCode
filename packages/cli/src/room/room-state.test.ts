import { mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RoomStateStore, resumableForMs, type SavedRoom } from "./room-state.js";

async function setUp(): Promise<{ store: RoomStateStore; data: string; workspace: string; room: SavedRoom }> {
  const data = await mkdtemp(path.join(tmpdir(), "multicode-state-"));
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-checkout-")));
  const room: SavedRoom = {
    version: 1,
    roomId: "abc12345",
    code: "K7MNP-4XQ2R",
    secret: "s".repeat(43),
    transport: { kind: "relay", url: "wss://relay.example", resumeToken: "r".repeat(43) },
    workspace: workspace,
    baseCommit: "0".repeat(40),
    agent: { provider: "codex", threadId: "thread-1234" },
    hostName: "Ada",
    pid: 1,
    checkpoint: { sequence: 3, parent: "1".repeat(40) },
    room: { epoch: "epoch-1234", transcript: { seq: 0, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null },
    turns: { turns: [], completed: [] },
  };
  return { store: new RoomStateStore(data), data, workspace, room };
}

describe("RoomStateStore", () => {
  it("saves a room only its owner can read and loads it for the same checkout", async () => {
    const { store, data, workspace, room } = await setUp();
    await store.save(room, 1_000);
    const file = path.join(data, "sessions", room.roomId, "room-state.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await store.load(workspace, 2_000))?.room).toEqual(room);
    const other = await mkdtemp(path.join(tmpdir(), "multicode-other-"));
    expect(await store.load(other, 2_000)).toBeUndefined();
  });

  it("forgets a room whose host has been gone longer than the relay waits", async () => {
    const { store, data, workspace, room } = await setUp();
    await store.save(room, 1_000);
    await store.touch(workspace, room.roomId, 5_000);
    expect(await store.load(workspace, 5_000 + resumableForMs)).toBeDefined();
    expect(await store.load(workspace, 5_001 + resumableForMs)).toBeUndefined();
    await expect(readFile(path.join(data, "sessions", room.roomId, "room-state.json"))).rejects.toThrow();
  });

  it("deletes a room when it ends, and prunes rooms nobody resumed", async () => {
    const { store, data, workspace, room } = await setUp();
    await store.save(room, 1_000);
    await store.delete(workspace, room.roomId);
    expect(await store.load(workspace, 1_000)).toBeUndefined();

    await store.save(room, 1_000);
    await store.prune(1_000 + resumableForMs + 1);
    await expect(readFile(path.join(data, "sessions", room.roomId, "room-state.json"))).rejects.toThrow();
  });

  it("ignores a damaged state file", async () => {
    const { store, data, workspace, room } = await setUp();
    await store.save(room, 1_000);
    await writeFile(path.join(data, "sessions", room.roomId, "room-state.json"), "{\"version\":1,");
    expect(await store.load(workspace, 1_000)).toBeUndefined();
  });
});
