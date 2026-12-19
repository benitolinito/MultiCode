import { describe, expect, it } from "vitest";
import { AsyncQueue } from "./async-queue.js";

describe("AsyncQueue", () => {
  it("drains buffered events in order before ending the stream", async () => {
    const queue = new AsyncQueue<string>();
    queue.push("turn.completed");
    queue.push("agent.exited");
    queue.close();
    const events: string[] = [];
    for await (const event of queue) events.push(event);
    expect(events).toEqual(["turn.completed", "agent.exited"]);
  });

  it("serves the oldest pending read and ends all remaining reads on close", async () => {
    const queue = new AsyncQueue<string>();
    const iterator = queue[Symbol.asyncIterator]();
    const reads = [iterator.next(), iterator.next(), iterator.next()];
    queue.push("turn.started");
    queue.close();
    queue.close();
    expect(await Promise.all(reads)).toEqual([
      { value: "turn.started", done: false },
      { value: undefined, done: true },
      { value: undefined, done: true },
    ]);
  });

  it("rejects a late write to an input stream", () => {
    const input = new AsyncQueue<string>("Claude input stream is closed");
    input.close();
    expect(input.isClosed).toBe(true);
    expect(() => input.push("prompt")).toThrow("Claude input stream is closed");
  });

  it("drops a late event, so nothing follows the end of the stream", async () => {
    const events = new AsyncQueue<string>();
    events.push("agent.exited");
    events.close();
    events.push("approval.resolved");
    const seen: string[] = [];
    for await (const event of events) seen.push(event);
    expect(seen).toEqual(["agent.exited"]);
  });
});
