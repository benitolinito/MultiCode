import { createDecipheriv } from "node:crypto";
import { publicRelayUrl, type WatchFrame } from "@multicode/protocol";
import { maxViewerFrame, viewerLifetimeMs, ViewerFeed } from "@multicode/protocol/viewer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserShare } from "./browser-share.js";

const prompt = { promptId: "1", participantId: "internal-id", participantName: "Luis", text: "Use message IDs.", submittedAt: "now" };
const diff = { revision: "abc", text: "+ const key = m.id", truncated: false, createdAt: "now" };
const item = { threadId: "internal-id", turnId: "turn", itemId: "item" };

function start(patches = false, relayUrl = publicRelayUrl) {
  const sent: WatchFrame[] = [];
  const share = new BrowserShare({
    code: "ABCDE-23456", relayUrl, host: "Ben", agent: "Codex", patches,
    people: () => ["Ben", "Luis"], label: ({ id, name }) => id === "other-id" ? `${name} (other-id)` : name, send: frame => sent.push(frame),
  });
  const url = new URL(share.url);
  const [, code, id, secret] = url.hash.split("/");
  const snapshot = () => {
    const bytes = Buffer.from(sent.at(-1)!.data!, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", Buffer.from(secret!, "base64url"), bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from("multicode/watch/v1/" + code + "/" + id));
    cipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString()) as Record<string, unknown>;
  };
  return { share, url, sent, snapshot };
}

function dispatch(share: BrowserShare, next = { ...prompt, promptId: "host-1", participantId: "host", participantName: "Ben", text: "Check duplicates." }) {
  share.observe({ type: "prompt.queued", prompt: next, position: 1 });
  share.observe({ type: "prompt.started", prompt: next });
}

describe("browser guests", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("names the authors as the room does, and who edited their prompt, however long the names", () => {
    const { share, snapshot } = start();
    const name = "L".repeat(64), next = { ...prompt, participantId: "other-id", participantName: name, editedBy: [{ participantId: "internal-id", participantName: "Luis" }] };
    share.observe({ type: "prompt.queued", prompt: next, position: 1 });
    vi.advanceTimersByTime(500);
    expect(snapshot().queued).toEqual([`${name} (other-id) (edited by Luis)`]);
    share.observe({ type: "prompt.started", prompt: next });
    vi.advanceTimersByTime(500);
    expect(snapshot().rows).toMatchObject([{ name: `${name} (other-id) (edited by Luis)` }]);
  });

  it("encrypts an allowlist of live activity, keeping private events, tools and workspace data out", () => {
    const { share, url, sent, snapshot } = start();
    expect(url.origin + url.pathname + url.search).toBe("https://multicode.party/watch/");
    expect(snapshot().rows).toEqual([]);
    dispatch(share);
    share.observe({ type: "prompt.queued", prompt: { ...prompt, text: "secret draft" }, position: 1 });
    share.observe({ type: "agent.event", event: { type: "agent.reasoning.delta", ...item, text: "secret thought" } });
    share.observe({ type: "agent.event", event: { type: "approval.requested", requestId: "x", approvalKind: "run", details: { command: "secret command" } } });
    share.observe({ type: "agent.event", event: { type: "command.exited", ...item, exitCode: 0, output: "secret terminal" } });
    share.observe({ type: "workspace.diff", diff });
    vi.advanceTimersByTime(500);
    expect(snapshot()).toMatchObject({ patch: "", queued: ["Luis"], patches: false });
    expect(JSON.stringify(snapshot())).not.toMatch(/secret|internal-id|m\.id/);
    share.observe({ type: "prompt.steered", prompt });
    share.observe({ type: "agent.event", event: { type: "agent.message.delta", ...item, text: "One " } });
    share.observe({ type: "agent.event", event: { type: "agent.message.delta", ...item, text: "reply" } });
    share.observe({ type: "agent.event", event: { type: "agent.message.completed", ...item, text: "One reply." } });
    vi.advanceTimersByTime(500);
    expect(snapshot()).toMatchObject({ queued: [], rows: [
      { kind: "prompt", host: true }, { kind: "review" }, { kind: "result" }, { name: "Luis", kind: "steer", text: prompt.text },
      { name: "Codex", kind: "reply", text: "One reply." },
    ] });
    expect(JSON.stringify(sent)).not.toContain("One reply.");
    share.stop();
  });

  it("includes patches only by explicit choice, bounds encoded bytes and discards the key on stop", () => {
    const { share, url, snapshot, sent } = start(true, "ws://127.0.0.1:3456");
    expect(url.origin).toBe("http://127.0.0.1:3456");
    dispatch(share);
    share.observe({ type: "workspace.diff", diff });
    share.flush();
    expect(snapshot().patch).toBe(diff.text);
    for (let i = 0; i < 55; i++) dispatch(share, { ...prompt, promptId: String(i), text: "🤝\u0000".repeat(2000) });
    share.flush();
    expect(sent.at(-1)!.data!.length).toBeLessThanOrEqual(maxViewerFrame);
    expect(snapshot().shortened).toBe(true);
    share.stop();
    expect(share.url).toBe("");
    expect(sent.at(-1)).toEqual({ t: "watch", id: sent[0]!.id, expires: 0 });
    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(4);
    expect(() => start(false, "ws://example.org")).toThrow(/secure relay/);
  });

  it("keeps pre-link work private and uses participant IDs for the host label", () => {
    const { share, snapshot } = start(true);
    const reply = { type: "agent.message.completed", ...item, text: "private earlier reply" } as const;
    share.observe({ type: "agent.event", event: reply });
    share.observe({ type: "prompt.updated", prompt });
    share.observe({ type: "prompt.started", prompt });
    share.observe({ type: "agent.event", event: reply });
    share.observe({ type: "workspace.diff", diff });
    share.flush();
    expect(snapshot()).toMatchObject({ rows: [], queued: [], patch: "" });
    dispatch(share, { ...prompt, participantName: "Ben", promptId: "new" });
    share.flush();
    expect(snapshot().rows).toEqual([{ name: "Ben", kind: "prompt", text: prompt.text }]);
    share.stop();
  });

  it("drops revoked data immediately, forgets old link IDs and limits reads independently", () => {
    const { share, sent } = start();
    const feed = new ViewerFeed();
    const frame = sent[0]!;
    feed.publish(frame);
    for (let i = 0; i < 96; i++) expect(feed.read(frame.id, null, "network").status).toBe(200);
    expect(feed.read(frame.id, null, "network").status).toBe(429);
    share.stop();
    feed.publish(sent.at(-1)!);
    feed.publish(frame);
    expect(feed.read(frame.id, null, "network")).toEqual({ status: 410 });
    vi.advanceTimersByTime(26_000);
    expect(feed.read(frame.id, null, "network")).toEqual({ status: 404 });
  });

  it("expires without an explicit stop and keeps stale and malformed snapshots off the relay", () => {
    const { share, sent } = start();
    const feed = new ViewerFeed();
    const frame = sent[0]!;
    feed.publish({ ...frame, data: "a".repeat(maxViewerFrame + 1) });
    feed.publish({ ...frame, expires: Date.now() - 1 });
    expect(feed.read(frame.id, null, "network").status).toBe(404);
    feed.publish(frame);
    expect(feed.read(frame.id, null, "network").status).toBe(200);
    vi.advanceTimersByTime(26_000);
    expect(feed.read(frame.id, null, "network").status).toBe(404);
    expect(sent.at(-1)?.data).not.toBe(frame.data);
    vi.advanceTimersByTime(viewerLifetimeMs);
    expect(share.active).toBe(false);
    expect(sent.at(-1)?.expires).toBe(0);
  });
});
