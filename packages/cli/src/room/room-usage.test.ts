import { describe, expect, it } from "vitest";
import { RoomUsage } from "./room-usage.js";

describe("room usage", () => {
  it("charges each turn to the person whose prompt started it, by name regardless of case", () => {
    const usage = new RoomUsage(null);
    usage.recordPrompt({ participantName: "Ada", text: "one" }, { name: "Ada L", email: "ada@example.com" });
    usage.turnStarted("t1", "Ada");
    usage.recordPrompt({ participantName: "Bo", text: "two" }, undefined);
    usage.turnStarted("t2", "Bo");
    usage.chargeTurn({ turnId: "t1", tokens: 100, costUsd: 0.5 }, "Bo", "Host");
    usage.chargeTurn({ turnId: "t2", tokens: 30 }, undefined, "Host");
    usage.recordPrompt({ participantName: "ADA", text: "three" }, undefined);
    expect(usage.report()).toEqual({
      usage: [{ name: "Ada", prompts: 2, tokens: 100, costUsd: 0.5 }, { name: "Bo", prompts: 1, tokens: 30 }],
      promptLimit: null,
    });
    expect(usage.promptsRun("ada")).toBe(2);
    expect(usage.history()).toEqual([
      { name: "Ada", text: "one", author: { name: "Ada L", email: "ada@example.com" } },
      { name: "Bo", text: "two" },
      { name: "ADA", text: "three" },
    ]);
  });

  it("charges a turn it never saw start to the running prompt, the last prompter, or the host", () => {
    const usage = new RoomUsage(null);
    usage.chargeTurn({ turnId: "x", tokens: 5 }, undefined, "Host");
    usage.chargeTurn({ turnId: "y", tokens: 7 }, "Cy", "Host");
    usage.recordPrompt({ participantName: "Di", text: "hi" }, undefined);
    usage.chargeTurn({ turnId: "z", tokens: 9 }, undefined, "Host");
    expect(usage.report().usage.map(({ name, tokens }) => [name, tokens])).toEqual([["Di", 9], ["Cy", 7], ["Host", 5]]);
  });

  it("keeps a whole positive prompt limit and restores what was saved", () => {
    expect(new RoomUsage(2.7).promptLimit).toBe(2);
    for (const limit of [0, -1, Number.NaN, Infinity, undefined, null]) expect(new RoomUsage(limit).promptLimit).toBeNull();
    const usage = new RoomUsage(3);
    usage.recordPrompt({ participantName: "Ada", text: "one" }, undefined);
    const restored = new RoomUsage(10, usage.snapshot());
    expect(restored.snapshot()).toEqual({ usage: [{ name: "Ada", prompts: 1, tokens: 0 }], promptRecords: [{ name: "Ada", text: "one" }], promptLimit: 3, spendLimitUsd: null });
  });

  it("adds up everyone's cost against the spending cap, and reports the cap only when there is one", () => {
    const usage = new RoomUsage(null, undefined, 1.006);
    expect(usage.spendLimitUsd).toBe(1.01);
    usage.recordPrompt({ participantName: "Ada", text: "one" }, undefined);
    usage.chargeTurn({ turnId: "a", tokens: 10, costUsd: 0.6 }, "Ada", "Host");
    expect(usage.overSpendLimit()).toBe(false);
    usage.chargeTurn({ turnId: "b", tokens: 10, costUsd: 0.41 }, "Grace", "Host");
    expect(usage.spentUsd()).toBeCloseTo(1.01);
    expect(usage.overSpendLimit()).toBe(true);
    expect(usage.report().spendLimitUsd).toBe(1.01);
    usage.setSpendLimit(null);
    expect(usage.overSpendLimit()).toBe(false);
    expect(usage.report()).not.toHaveProperty("spendLimitUsd");
    for (const limit of [0, 0.004, -2, Number.NaN, Infinity]) expect(new RoomUsage(null, undefined, limit).spendLimitUsd).toBeNull();
  });

  it("restores a saved cap, and takes the option's when the save predates caps", () => {
    const saved = new RoomUsage(null, undefined, 3).snapshot();
    expect(new RoomUsage(null, saved, 9).spendLimitUsd).toBe(3);
    expect(new RoomUsage(null, { ...saved, spendLimitUsd: null }, 9).spendLimitUsd).toBeNull();
    const { spendLimitUsd: _, ...older } = saved;
    expect(new RoomUsage(null, older, 9).spendLimitUsd).toBe(9);
  });
});
