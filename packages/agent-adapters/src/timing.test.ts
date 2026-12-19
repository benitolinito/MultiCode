import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rejectAfter, settlesWithin, withinDeadline } from "./timing.js";

describe("timing", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("withinDeadline gives the value in time, \"late\" after, and passes a rejection on", async () => {
    await expect(withinDeadline(Promise.resolve("done"), 1_000)).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);

    const late = withinDeadline(new Promise(() => undefined), 1_000);
    await vi.advanceTimersByTimeAsync(999);
    let settled = false;
    void late.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(late).resolves.toBe("late");

    await expect(withinDeadline(Promise.reject(new Error("refused")), 1_000)).rejects.toThrow("refused");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("withinDeadline treats a deadline already passed as an immediate one", async () => {
    const late = withinDeadline(new Promise(() => undefined), -50);
    await vi.advanceTimersByTimeAsync(1);
    await expect(late).resolves.toBe("late");
  });

  it("rejectAfter rejects with its own error only when the promise is too slow", async () => {
    await expect(rejectAfter(Promise.resolve(7), 1_000, () => new Error("too slow"))).resolves.toBe(7);
    await expect(rejectAfter(Promise.reject(new Error("refused")), 1_000, () => new Error("too slow"))).rejects.toThrow("refused");
    expect(vi.getTimerCount()).toBe(0);

    const error = vi.fn(() => new Error("too slow"));
    const slow = rejectAfter(new Promise(() => undefined), 1_000, error);
    const outcome = slow.catch((reason: unknown) => reason);
    expect(error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toEqual(new Error("too slow"));
    expect(error).toHaveBeenCalledOnce();
  });

  it("settlesWithin counts a rejection as settling and clears its timer", async () => {
    await expect(settlesWithin(Promise.resolve(), 1_000)).resolves.toBe(true);
    await expect(settlesWithin(Promise.reject(new Error("exit failed")), 1_000)).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const stuck = settlesWithin(new Promise(() => undefined), 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(stuck).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
