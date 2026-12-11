import { describe, expect, it } from "vitest";
import type { SavedRoom } from "./room/room-state.js";
import { loadAfterPausingHost, waitForExit } from "./host.js";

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
  const savedBy = (pid: unknown) => ({ room: { pid } as unknown as SavedRoom, aliveAt: 0 });

  it("reloads the room once the host that saved it has finished pausing", async () => {
    const results = [savedBy(1234), { ...savedBy(1234), aliveAt: 1 }];
    let loads = 0;
    let alive = true;
    const sleep = async () => { alive = false; };
    const loaded = await loadAfterPausingHost(async () => results[loads++], { isAlive: () => alive, sleep, selfPid: 1 });
    expect(loads).toBe(2);
    expect(loaded?.aliveAt).toBe(1);
  });

  it("loads once when the saving host has already exited", async () => {
    let loads = 0;
    const loaded = await loadAfterPausingHost(async () => { loads += 1; return savedBy(1234); }, { isAlive: () => false, selfPid: 1 });
    expect(loads).toBe(1);
    expect(loaded?.room.pid).toBe(1234);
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

  it("treats a load that fails as no saved room", async () => {
    await expect(loadAfterPausingHost(async () => { throw new Error("unreadable"); })).resolves.toBeUndefined();
  });
});
