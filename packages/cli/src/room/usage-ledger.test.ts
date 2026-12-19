import type { QueuedPrompt } from "@multicode/protocol";
import { describe, expect, it, vi } from "vitest";
import { UsageLedger } from "./usage-ledger.js";

function prompt(participantName: string, text = "hello"): QueuedPrompt {
  return { promptId: `${participantName}-${text}`, participantId: participantName, participantName, text, submittedAt: new Date(0).toISOString() };
}

describe("UsageLedger", () => {
  it("counts prompts per person by name, whatever its case, most active first", () => {
    const ledger = new UsageLedger();
    ledger.record(prompt("Bo"));
    ledger.record(prompt("Ana"));
    ledger.record(prompt("ana"));
    expect(ledger.report()).toEqual({ usage: [{ name: "Ana", prompts: 2, tokens: 0 }, { name: "Bo", prompts: 1, tokens: 0 }], promptLimit: null });
  });

  it("keeps a copy of each prompt with its author's identity, the newest 500", () => {
    const ledger = new UsageLedger();
    const author = { name: "Ana", email: "ana@example.com" };
    ledger.record(prompt("Ana", "first"), author);
    author.name = "changed";
    expect(ledger.history()[0]).toEqual({ name: "Ana", text: "first", author: { name: "Ana", email: "ana@example.com" } });
    for (let index = 0; index < 500; index += 1) ledger.record(prompt("Bo", String(index)));
    expect(ledger.history()).toHaveLength(500);
    expect(ledger.history()[0]?.text).toBe("0");
  });

  it("charges a turn's tokens to whoever owned it, even after the next prompt started", () => {
    const ledger = new UsageLedger();
    ledger.turnStarted("t1", "Ana");
    ledger.record(prompt("Bo"));
    ledger.turnUsage({ turnId: "t1", tokens: 100, costUsd: 0.5 }, "Bo", "Host");
    // A turn not seen starting goes to the active prompt's author, then the last to prompt, then the host.
    ledger.turnUsage({ turnId: "t2", tokens: 10 }, "Cy", "Host");
    ledger.turnUsage({ turnId: "t3", tokens: 1 }, undefined, "Host");
    ledger.turnStarted("t4", undefined);
    ledger.turnUsage({ turnId: "t4", tokens: -5, costUsd: -1 }, undefined, "Host");
    const usage = Object.fromEntries(ledger.report().usage.map((entry) => [entry.name, entry]));
    expect(usage.Ana).toEqual({ name: "Ana", prompts: 0, tokens: 100, costUsd: 0.5 });
    expect(usage.Cy).toEqual({ name: "Cy", prompts: 0, tokens: 10 });
    expect(usage.Bo).toEqual({ name: "Bo", prompts: 1, tokens: 1, costUsd: 0 });
    expect(new UsageLedger().report().usage).toEqual([]);
    const fresh = new UsageLedger();
    fresh.turnUsage({ turnId: "t", tokens: 3 }, undefined, "Host");
    expect(fresh.report().usage).toEqual([{ name: "Host", prompts: 0, tokens: 3 }]);
  });

  it("refuses a prompt past the room's limit, counting what is still waiting", () => {
    const ledger = new UsageLedger({ promptLimit: 2 });
    ledger.record(prompt("Ana"));
    expect(ledger.limitRefusal("ANA", () => 0)).toBeUndefined();
    expect(ledger.limitRefusal("ana", () => 1)).toBe("You've reached this room's limit of 2 prompts per participant. Ask the host to raise it.");
    ledger.setLimit(1);
    expect(ledger.limitRefusal("Bo", () => 1)).toMatch(/limit of 1 prompt per/);
    ledger.setLimit(null);
    const waiting = vi.fn(() => 99);
    expect(ledger.limitRefusal("Ana", waiting)).toBeUndefined();
    expect(waiting).not.toHaveBeenCalled();
  });

  it("treats a limit that isn't a positive number as none, and rounds one down", () => {
    for (const limit of [0, -1, Number.POSITIVE_INFINITY, Number.NaN, null]) expect(new UsageLedger({ promptLimit: limit }).limit).toBeNull();
    expect(new UsageLedger({ promptLimit: 2.7 }).limit).toBe(2);
  });

  it("carries on a saved room's usage, records and limit", () => {
    const ledger = new UsageLedger({ promptLimit: 9 });
    ledger.record(prompt("Ana"), { name: "Ana", email: "a@example.com" });
    ledger.setLimit(3);
    const restored = new UsageLedger({ promptLimit: 9, restore: JSON.parse(JSON.stringify(ledger.snapshot())) as ReturnType<UsageLedger["snapshot"]> });
    expect(restored.snapshot()).toEqual(ledger.snapshot());
    expect(restored.limit).toBe(3);
    restored.record(prompt("ANA"));
    expect(restored.report().usage).toEqual([{ name: "Ana", prompts: 2, tokens: 0 }]);
  });
});
