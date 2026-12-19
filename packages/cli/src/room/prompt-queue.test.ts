import type { PromptImage, QueuedPrompt } from "@multicode/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PromptQueue, defaultQueueLimits, promptAttachments, queueFullMessage, queuedBytes, resetPhrase, type PromptQueueOptions } from "./prompt-queue.js";

beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
afterEach(() => { vi.useRealTimers(); });

const image: PromptImage = { mediaType: "image/png", data: Buffer.from("png").toString("base64") };
const author = { name: "Ana", email: "ana@example.com" };

function prompt(promptId: string, participantId = "p1", text = "hello", participantName = "Ana"): QueuedPrompt {
  return { promptId, participantId, participantName, text, submittedAt: new Date(0).toISOString() };
}

function harness(options: Partial<PromptQueueOptions> = {}) {
  const notices: Array<{ kind: string; text: string; tone: string }> = [];
  const released = vi.fn();
  const queue = new PromptQueue({ notice: (kind, text, tone) => notices.push({ kind, text, tone }), released, ...options });
  return { queue, notices, released };
}

describe("PromptQueue", () => {
  it("refuses a participant's prompt past their share, the room's count, or its bytes", () => {
    const { queue } = harness({ limits: { perParticipant: 2, prompts: 3 } });
    queue.add(prompt("a"));
    queue.add(prompt("b"));
    expect(queue.refusal(prompt("c"))).toMatch(/already have 2 prompts waiting/);
    queue.add(prompt("c", "p2"));
    expect(queue.refusal(prompt("d", "p3"))).toBe(queueFullMessage);
    const small = harness({ limits: { bytes: queuedBytes(prompt("a")) * 2 } }).queue;
    small.add(prompt("a"));
    expect(small.refusal(prompt("b", "p2"))).toBeUndefined();
    expect(small.refusal(prompt("b", "p2", "longer than the rest"))).toBe(queueFullMessage);
  });

  it("restores a saved queue under the live limits, keeping the host's prompts and their authors", () => {
    const { queue } = harness({ limits: { perParticipant: 1 } });
    const dropped = queue.restore([prompt("a"), prompt("b"), prompt("h1", "host"), prompt("h2", "host")], [["a", author], ["b", author]]);
    expect(dropped).toBe(1);
    expect(queue.list().map((entry) => entry.promptId)).toEqual(["a", "h1", "h2"]);
    expect(queue.hasSeen("a") && !queue.hasSeen("b")).toBe(true);
    expect(queue.authorsSnapshot()).toEqual([["a", author]]);
  });

  it("refuses an empty prompt without keeping anything of it", () => {
    const { queue } = harness();
    expect(() => queue.add(prompt("a", "p1", ""), { images: [image], author })).toThrow(/empty/);
    expect(queue.length).toBe(0);
    expect(queue.hasSeen("a")).toBe(false);
    expect(queue.authorsSnapshot()).toEqual([]);
  });

  it("hands each prompt's images to whoever runs it, once, and keeps its author until credited", () => {
    const { queue } = harness();
    queue.add(prompt("a"), { images: [image], author });
    queue.add(prompt("b"));
    expect(queue.next()).toEqual({ prompt: prompt("a"), images: [image] });
    expect(queue.next()).toEqual({ prompt: prompt("b") });
    expect(queue.next()).toBeUndefined();
    expect(queue.takeAuthor("a")).toEqual(author);
    expect(queue.takeAuthor("a")).toBeUndefined();
  });

  it("starts nothing while its first prompt is steering, and lets a failed steer wait its turn", () => {
    const { queue } = harness();
    queue.add(prompt("a"), { images: [image], author });
    queue.add(prompt("b"));
    expect(queue.startSteering("a")).toEqual([image]);
    expect(queue.isSteering("a")).toBe(true);
    expect(queue.next()).toBeUndefined();
    queue.steerFailed("a");
    expect(queue.isSteering("a")).toBe(false);
    queue.startSteering("a");
    queue.steered("a");
    expect(queue.list().map((entry) => entry.promptId)).toEqual(["b"]);
    expect(queue.takeAuthor("a")).toEqual(author);
  });

  it("refuses only an edit that grows the queue past its bytes", () => {
    const { queue } = harness({ limits: { bytes: queuedBytes(prompt("a", "p1", "x".repeat(100))) } });
    queue.add(prompt("a", "p1", "x".repeat(100)));
    expect(queue.update(prompt("a", "p1", "x".repeat(101)))).toBe(false);
    expect(queue.update(prompt("a", "p1", "short"))).toBe(true);
    expect(queue.find("a")?.text).toBe("short");
    expect(queue.update(prompt("missing"))).toBe(false);
  });

  it("removes a prompt with its images and author", () => {
    const { queue } = harness();
    queue.add(prompt("a"), { images: [image], author });
    expect(queue.remove("a")?.promptId).toBe("a");
    expect(queue.remove("a")).toBeUndefined();
    expect(queue.authorsSnapshot()).toEqual([]);
  });

  it("counts a person's waiting prompts by name, as the prompt limit does", () => {
    const { queue } = harness();
    queue.add(prompt("a", "p1", "x", "Ana"));
    queue.add(prompt("b", "p2", "x", "ANA"));
    queue.add(prompt("c", "p3", "x", "Bo"));
    expect(queue.countBy("ana")).toBe(2);
  });

  it("holds the queue until a usage limit resets, then releases it", () => {
    const { queue, notices, released } = harness();
    queue.add(prompt("a"));
    queue.pause({ reason: "rate-limited", until: 30 * 60_000 });
    expect(queue.holdState()).toEqual({ reason: "rate-limited", until: 30 * 60_000 });
    expect(queue.next()).toBeUndefined();
    expect(notices).toEqual([{ kind: "queue-paused", text: expect.stringMatching(/The queued prompt waits\. The queue starts again in about 30 minutes/), tone: "warning" }]);
    // The same hold again says nothing more.
    queue.pause({ reason: "rate-limited", until: 30 * 60_000 });
    expect(notices).toHaveLength(1);
    vi.advanceTimersByTime(30 * 60_000);
    expect(queue.holdState()).toBeUndefined();
    expect(notices[1]).toEqual({ kind: "queue-resumed", text: "The usage limit has reset, so the queue is running again.", tone: "muted" });
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("retries a limit with no reset time after a wait that doubles until a turn completes", () => {
    const { queue, notices } = harness();
    queue.pause({ reason: "rate-limited" });
    expect(notices[0]?.text).toMatch(/tries the queue again in about 5 minutes/);
    vi.advanceTimersByTime(5 * 60_000);
    expect(notices[1]?.text).toMatch(/Trying the queue again/);
    queue.pause({ reason: "rate-limited" });
    expect(notices[2]?.text).toMatch(/in about 10 minutes/);
    // A completed turn while held keeps the longer wait; one after the release starts over.
    queue.turnCompleted();
    queue.release("lifted");
    queue.turnCompleted();
    queue.pause({ reason: "rate-limited" });
    expect(notices.at(-1)?.text).toMatch(/in about 5 minutes/);
  });

  it("lets an exited agent outrank a usage limit, and releases only when asked", () => {
    const { queue, notices, released } = harness();
    queue.pause({ reason: "rate-limited", until: 60_000 });
    queue.pause({ reason: "agent-exited" });
    queue.pause({ reason: "rate-limited", until: 120_000 });
    expect(queue.holdState()).toEqual({ reason: "agent-exited" });
    expect(notices.map((notice) => notice.kind)).toEqual(["queue-paused", "queue-paused"]);
    vi.advanceTimersByTime(10 * 60_000);
    expect(released).not.toHaveBeenCalled();
    queue.release("back");
    queue.release("again");
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("describes attachments without carrying the images", () => {
    expect(promptAttachments([])).toEqual({});
    expect(promptAttachments([image])).toEqual({ attachments: [{ kind: "image", mediaType: "image/png", bytes: 3 }] });
  });

  it("phrases a wait without a time of day", () => {
    expect(resetPhrase(1)).toBe("in about a minute");
    expect(resetPhrase(90 * 60_000)).toBe("in about 2 hours");
    expect(resetPhrase(72 * 3_600_000)).toBe("in about 3 days");
    expect(defaultQueueLimits.perParticipant).toBeGreaterThan(0);
  });
});
