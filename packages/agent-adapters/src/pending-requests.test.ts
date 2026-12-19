import { describe, expect, it } from "vitest";
import { PendingRequests } from "./pending-requests.js";

describe("PendingRequests", () => {
  it("lets each request leave once, whichever of answer, abort or withdrawal comes first", () => {
    const pending = new PendingRequests<string, { tool: string }>();
    const aborted: string[] = [];
    const first = new AbortController();
    const second = new AbortController();
    pending.add("a", { tool: "Bash" }, { signal: first.signal, onAbort: (value) => aborted.push(value.tool) });
    pending.add("b", { tool: "Write" }, { signal: second.signal, onAbort: (value) => aborted.push(value.tool) });

    // Answered: its abort listener goes with it.
    expect(pending.take("a")).toEqual({ tool: "Bash" });
    expect(pending.take("a")).toBeUndefined();
    first.abort();
    expect(aborted).toEqual([]);

    second.abort();
    second.abort();
    expect(aborted).toEqual(["Write"]);
    expect(pending.has("b")).toBe(false);
  });

  it("withdraws the matching requests oldest first and keeps the rest", () => {
    const pending = new PendingRequests<number, string>();
    const signal = new AbortController();
    const aborted: string[] = [];
    pending.add(3, "c", { signal: signal.signal, onAbort: (value) => aborted.push(value) });
    pending.add(1, "a");
    pending.add(2, "b");
    const withdrawn: Array<[number, string]> = [];
    pending.withdraw((id, value) => withdrawn.push([id, value]), (id) => id !== 2);
    expect(withdrawn).toEqual([[3, "c"], [1, "a"]]);
    expect([...pending.keys()]).toEqual([2]);
    expect([...pending]).toEqual([[2, "b"]]);
    // A withdrawn request's abort listener is gone too.
    signal.abort();
    expect(aborted).toEqual([]);
  });

  it("can be emptied while it is iterated", () => {
    const pending = new PendingRequests<string, number>();
    pending.add("x", 1);
    pending.add("y", 2);
    const seen: string[] = [];
    for (const [id] of pending) { seen.push(id); pending.take(id); }
    expect(seen).toEqual(["x", "y"]);
    expect([...pending.keys()]).toEqual([]);
  });
});
