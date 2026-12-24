import { describe, expect, it } from "vitest";
import { RoomUsage } from "./room-usage.js";

const person = (name: string, id = `id-${name}`) => ({ id, name });
const prompted = (usage: RoomUsage, name: string, text: string, id?: string) => usage.recordPrompt(person(name, id), { name, text });

describe("room usage", () => {
  it("charges each turn to the person whose prompt started it, and reports by name regardless of case", () => {
    const usage = new RoomUsage(null);
    usage.recordPrompt(person("Ada"), { name: "Ada", text: "one", author: { name: "Ada L", email: "ada@example.com" } });
    usage.turnStarted("t1", person("Ada"));
    prompted(usage, "Bo", "two");
    usage.turnStarted("t2", person("Bo"));
    usage.chargeTurn({ turnId: "t1", tokens: 100, costUsd: 0.5 }, person("Bo"), person("Host"));
    usage.chargeTurn({ turnId: "t2", tokens: 30 }, undefined, person("Host"));
    prompted(usage, "ADA", "three", "another-ada");
    expect(usage.report()).toEqual({
      usage: [
        { name: "Ada", prompts: 2, tokens: 100, costUsd: 0.5, participants: [{ id: "id-Ada", prompts: 1, tokens: 100, costUsd: 0.5 }, { id: "another-ada", prompts: 1, tokens: 0 }] },
        { name: "Bo", prompts: 1, tokens: 30, participants: [{ id: "id-Bo", prompts: 1, tokens: 30 }] },
      ],
      promptLimit: null,
    });
    // Sharing a name costs neither of them an allowance.
    expect([usage.promptsRun("id-Ada"), usage.promptsRun("another-ada"), usage.promptsRun("Ada")]).toEqual([1, 1, 0]);
    expect(usage.history()).toEqual([
      { name: "Ada", text: "one", author: { name: "Ada L", email: "ada@example.com" } },
      { name: "Bo", text: "two" },
      { name: "ADA", text: "three" },
    ]);
  });

  it("counts someone who comes back under another name as the same person", () => {
    const usage = new RoomUsage(3);
    prompted(usage, "Ada", "one", "u1");
    prompted(usage, "Grace", "two", "u1");
    expect(usage.promptsRun("u1")).toBe(2);
    expect(usage.report().usage).toEqual([expect.objectContaining({ name: "Grace", prompts: 2 })]);
  });

  it("gives what an older host saved by name to a person the room recognises, once, and never to a newcomer", () => {
    const saved = { usage: [{ name: "Ada", prompts: 4, tokens: 100, costUsd: 0.5 }], promptRecords: [], promptLimit: 5 };
    const usage = new RoomUsage(null, saved);
    expect(usage.promptsRun("u1")).toBe(0);
    usage.recognised(person("ada", "u1"));
    expect(usage.promptsRun("u1")).toBe(4);
    usage.recognised(person("Ada", "u2"));
    expect(usage.promptsRun("u2")).toBe(0);
    expect(usage.spentUsd()).toBe(0.5);
  });

  it("keeps the totals by name an older host reads, and restores who used what", () => {
    const usage = new RoomUsage(null, { usage: [{ name: "Ada", prompts: 4, tokens: 100, costUsd: 0.5 }], promptRecords: [], promptLimit: 5 });
    prompted(usage, "Ada", "one", "u1");
    usage.chargeTurn({ turnId: "a", tokens: 10, costUsd: 0.1 }, person("Ada", "u1"), person("Host"));
    const saved = usage.snapshot();
    expect(saved.usage).toEqual([{ name: "Ada", prompts: 5, tokens: 110, costUsd: 0.6, participants: [{ id: "u1", prompts: 1, tokens: 10, costUsd: 0.1 }] }]);
    const restored = new RoomUsage(null, saved);
    expect(restored.promptsRun("u1")).toBe(1);
    expect(restored.spentUsd()).toBeCloseTo(0.6);
    expect(restored.snapshot()).toEqual(saved);
  });

  it("charges a turn it never saw start to the running prompt, the last prompter, or the host", () => {
    const usage = new RoomUsage(null);
    usage.chargeTurn({ turnId: "x", tokens: 5 }, undefined, person("Host"));
    usage.chargeTurn({ turnId: "y", tokens: 7 }, person("Cy"), person("Host"));
    prompted(usage, "Di", "hi");
    usage.chargeTurn({ turnId: "z", tokens: 9 }, undefined, person("Host"));
    expect(usage.report().usage.map(({ name, tokens }) => [name, tokens])).toEqual([["Di", 9], ["Cy", 7], ["Host", 5]]);
  });

  it("keeps a whole positive prompt limit and restores what was saved", () => {
    expect(new RoomUsage(2.7).promptLimit).toBe(2);
    for (const limit of [0, -1, Number.NaN, Infinity, undefined, null]) expect(new RoomUsage(limit).promptLimit).toBeNull();
    const usage = new RoomUsage(3);
    prompted(usage, "Ada", "one");
    const restored = new RoomUsage(10, usage.snapshot());
    expect(restored.snapshot()).toEqual({ usage: [{ name: "Ada", prompts: 1, tokens: 0, participants: [{ id: "id-Ada", prompts: 1, tokens: 0 }] }], promptRecords: [{ name: "Ada", text: "one" }], promptLimit: 3, spendLimitUsd: null });
  });

  it("adds up everyone's cost against the spending cap, and reports the cap only when there is one", () => {
    const usage = new RoomUsage(null, undefined, 1.006);
    expect(usage.spendLimitUsd).toBe(1.01);
    prompted(usage, "Ada", "one");
    usage.chargeTurn({ turnId: "a", tokens: 10, costUsd: 0.6 }, person("Ada"), person("Host"));
    expect(usage.overSpendLimit()).toBe(false);
    usage.chargeTurn({ turnId: "b", tokens: 10, costUsd: 0.41 }, person("Grace"), person("Host"));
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
