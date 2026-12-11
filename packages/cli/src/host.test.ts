import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RoomStateStore, type LoadedRoom, type SavedRoom } from "./room/room-state.js";
import type { AgentConfig } from "@multicode/protocol";
import { agentPolicySummary } from "@multicode/agent-adapters";
import { endPausedRoom, loadAfterPausingHost, printPolicyStatement, restoringPausedRoom, waitForExit } from "./host.js";

/** A fake clock: sleeping advances it, so a timeout is reached without waiting. */
function fakeClock() {
  let time = 0;
  const slept: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => { slept.push(ms); time += ms; },
    slept,
  };
}

describe("waitForExit", () => {
  it("returns at once when the process is already gone", async () => {
    const clock = fakeClock();
    await expect(waitForExit(42, { timeoutMs: 15_000, isAlive: () => false, sleep: clock.sleep, now: clock.now })).resolves.toBe(true);
    expect(clock.slept).toEqual([]);
  });

  it("returns once the process dies, polling every 250 ms", async () => {
    const clock = fakeClock();
    let checks = 0;
    const isAlive = (pid: number) => { expect(pid).toBe(42); checks += 1; return checks <= 3; };
    await expect(waitForExit(42, { timeoutMs: 15_000, isAlive, sleep: clock.sleep, now: clock.now })).resolves.toBe(true);
    expect(clock.slept).toEqual([250, 250, 250]);
  });

  it("gives up at the timeout while the process is still running", async () => {
    const clock = fakeClock();
    await expect(waitForExit(42, { timeoutMs: 15_000, isAlive: () => true, sleep: clock.sleep, now: clock.now })).resolves.toBe(false);
    expect(clock.now()).toBe(15_000);
    expect(clock.slept).toHaveLength(60);
  });
});

describe("loadAfterPausingHost", () => {
  const savedBy = (pid: unknown): Extract<LoadedRoom, { status: "ok" }> => ({ status: "ok", room: { pid } as unknown as SavedRoom, aliveAt: 0, warnings: [] });

  it("reloads the room once the host that saved it has finished pausing", async () => {
    const results = [savedBy(1234), { ...savedBy(1234), aliveAt: 1 }];
    let loads = 0;
    let alive = true;
    const sleep = async () => { alive = false; };
    const loaded = await loadAfterPausingHost(async () => results[loads++] as LoadedRoom, { isAlive: () => alive, sleep, selfPid: 1 });
    expect(loads).toBe(2);
    expect(loaded.status === "ok" && loaded.aliveAt).toBe(1);
  });

  it("loads once when the saving host has already exited", async () => {
    let loads = 0;
    const loaded = await loadAfterPausingHost(async () => { loads += 1; return savedBy(1234); }, { isAlive: () => false, selfPid: 1 });
    expect(loads).toBe(1);
    expect(loaded.status === "ok" && loaded.room.pid).toBe(1234);
  });

  it("does not wait for itself or for a pid that is not a positive integer", async () => {
    for (const pid of [1, 0, -5, 1.5, "1234", undefined]) {
      let loads = 0;
      let checked = false;
      await loadAfterPausingHost(async () => { loads += 1; return savedBy(pid); }, { isAlive: () => { checked = true; return true; }, selfPid: 1, sleep: async () => { throw new Error("should not wait"); } });
      expect(loads).toBe(1);
      expect(checked).toBe(false);
    }
  });

  it("keeps the first result when the host is still running after the wait", async () => {
    let loads = 0;
    let slept = 0;
    const first = savedBy(1234);
    const loaded = await loadAfterPausingHost(async () => { loads += 1; return first; }, { isAlive: () => true, timeoutMs: 0, sleep: async () => { slept += 1; }, selfPid: 1 });
    expect(loads).toBe(1);
    expect(slept).toBe(0);
    expect(loaded).toBe(first);
  });

  it("waits for the host of an unreadable or newer room too, using its envelope", async () => {
    const envelope = { version: 2, roomId: "abc12345", code: "K7MNP-4XQ2R", workspace: "/w", pid: 1234, transport: { kind: "local" as const, listen: "127.0.0.1", port: 4000 } };
    for (const first of [{ status: "newer", version: 2, envelope, aliveAt: 0 }, { status: "unreadable", reason: "secret: bad", roomId: "abc12345", envelope, aliveAt: 0 }] satisfies LoadedRoom[]) {
      let loads = 0;
      let alive = true;
      await loadAfterPausingHost(async () => { loads += 1; return first; }, { isAlive: () => alive, sleep: async () => { alive = false; }, selfPid: 1 });
      expect(loads).toBe(2);
    }
  });

  it("treats a load that fails as no saved room", async () => {
    await expect(loadAfterPausingHost(async () => { throw new Error("unreadable"); })).resolves.toEqual({ status: "none" });
  });
});

/** A paused local room saved in a throwaway data directory. */
async function pausedLocalRoom(pid?: number): Promise<{ store: RoomStateStore; file: string; room: SavedRoom }> {
  const data = await mkdtemp(path.join(tmpdir(), "multicode-host-state-"));
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-host-checkout-")));
  const room: SavedRoom = {
    version: 1,
    roomId: "K7MNP4XQ2R",
    code: "K7MNP-4XQ2R",
    secret: "s".repeat(43),
    transport: { kind: "local", listen: "127.0.0.1", port: 4000 },
    workspace,
    baseCommit: "0".repeat(40),
    agent: { provider: "codex" },
    hostName: "Ada",
    ...(pid === undefined ? {} : { pid }),
    checkpoint: { sequence: 0, parent: "0".repeat(40) },
    room: { epoch: "epoch-1234", transcript: { seq: 0, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null },
    turns: { turns: [], completed: [] },
  };
  const store = new RoomStateStore(data);
  await store.save(room);
  return { store, file: path.join(data, "sessions", room.roomId, "room-state.json"), room };
}

describe("endPausedRoom", () => {
  it("treats a room saved without a pid as not running, and ends it", async () => {
    const { store, file, room } = await pausedLocalRoom();
    const loaded = await store.load(room.workspace);
    expect(loaded.status === "ok" && loaded.room.pid).toBeUndefined();
    let checked = false;
    await expect(endPausedRoom(store, room, () => { checked = true; return true; })).resolves.toBe(true);
    expect(checked).toBe(false);
    await expect(readFile(file)).rejects.toThrow();
  });

  it("leaves a room whose host is still running", async () => {
    const { store, file, room } = await pausedLocalRoom(4242);
    await expect(endPausedRoom(store, room, (pid) => pid === 4242)).resolves.toBe(false);
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
  });
});

describe("restoringPausedRoom", () => {
  it("ends a paused room whose restore throws, instead of leaving it stuck paused", async () => {
    const { store, file, room } = await pausedLocalRoom();
    await expect(restoringPausedRoom(store, room, () => { throw new Error("bad transcript"); })).rejects.toThrow(/Could not restore paused room K7MNP-4XQ2R \(bad transcript\), so it was ended/);
    await expect(readFile(file)).rejects.toThrow();
  });

  it("passes the result through, and runs a new room's step unguarded", async () => {
    const { store, file, room } = await pausedLocalRoom();
    await expect(restoringPausedRoom(store, room, async () => 7)).resolves.toBe(7);
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
    await expect(restoringPausedRoom(store, undefined, () => { throw new Error("new room"); })).rejects.toThrow("new room");
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
  });
});

describe("printPolicyStatement", () => {
  const config: AgentConfig = {
    provider: "codex", displayName: "Codex", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
    policy: agentPolicySummary("codex", undefined, "partial"),
  };

  it("prints what runs without approval and warns on stderr", () => {
    const logged: string[] = [];
    const warned: string[] = [];
    printPolicyStatement(config, (line) => logged.push(line), (line) => warned.push(line));
    expect(logged.join("\n")).toContain("Codex runs without approval: File edits inside the workspace");
    expect(logged.join("\n")).toContain("Codex asks the room first for:");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("update Codex to restore the read sandbox");
  });

  it("prints nothing for an adapter that publishes no statement", () => {
    const { policy: _policy, ...older } = config;
    const lines: string[] = [];
    printPolicyStatement(older, (line) => lines.push(line), (line) => lines.push(line));
    expect(lines).toEqual([]);
  });
});
