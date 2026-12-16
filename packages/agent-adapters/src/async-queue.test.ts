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

  it("keeps the adapters' different handling of late writes", async () => {
    const claude = new AsyncQueue<string>("Claude input stream is closed");
    claude.close();
    expect(claude.isClosed).toBe(true);
    expect(() => claude.push("prompt")).toThrow("Claude input stream is closed");

    const codex = new AsyncQueue<string>();
    codex.close();
    codex.push("agent.exited");
    const iterator = codex[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: "agent.exited", done: false });
    expect((await iterator.next()).done).toBe(true);
  });
});
