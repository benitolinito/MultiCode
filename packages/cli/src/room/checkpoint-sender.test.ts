import { createHash, randomBytes } from "node:crypto";
import { checkpointChunkBytes, checkpointWindowChunks, type RoomServerMessage, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckpointSender, checkpointPacing, type CheckpointRequest } from "./checkpoint-sender.js";
import type { RoomTransport } from "./room-host.js";
import { HostBudget } from "./transports.js";

const mib = 1024 * 1024;

beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
afterEach(() => { vi.useRealTimers(); });

function request(conn: number, sequence: number, chunks: number, windowed: boolean): CheckpointRequest {
  const bundle = randomBytes(chunks * checkpointChunkBytes);
  const descriptor: WorkspaceCheckpointDescriptor = {
    sequence, baseCommit: "a".repeat(40), commit: "b".repeat(40), ref: "refs/x", bundleBytes: bundle.byteLength,
    bundleHash: createHash("sha256").update(bundle).digest("hex"), chunkCount: chunks, createdAt: new Date(0).toISOString(),
  };
  return { conn, descriptor, bundle, windowed };
}

type Sent = { conn: number; at: number; message: RoomServerMessage };

/** A transport stub with the pacing hooks, and a sender that records what it sends. */
function harness(transport: Partial<RoomTransport> = {}, onSend?: (sent: Sent, sender: CheckpointSender) => void) {
  const sent: Sent[] = [];
  // Copied with descriptors, so a getter such as `connected` stays live.
  const stub = Object.defineProperties({ attach: () => undefined, send: () => undefined, broadcast: () => undefined, kick: () => undefined }, Object.getOwnPropertyDescriptors(transport)) as RoomTransport;
  const sender: CheckpointSender = new CheckpointSender({
    transport: stub,
    send: (conn, message) => { const entry = { conn, at: Date.now(), message }; sent.push(entry); onSend?.(entry, sender); },
  });
  const of = (conn: number, type: RoomServerMessage["type"]) => sent.filter((entry) => entry.conn === conn && entry.message.type === type);
  const chunks = (conn: number) => of(conn, "workspace.checkpoint.chunk").map((entry) => entry.message as Extract<RoomServerMessage, { type: "workspace.checkpoint.chunk" }>);
  const starts = (conn: number) => of(conn, "workspace.checkpoint.start").map((entry) => (entry.message as Extract<RoomServerMessage, { type: "workspace.checkpoint.start" }>).checkpoint);
  const completes = (conn: number) => of(conn, "workspace.checkpoint.complete").map((entry) => (entry.message as Extract<RoomServerMessage, { type: "workspace.checkpoint.complete" }>).sequence);
  return { sender, sent, chunks, starts, completes };
}

/** A client that reports progress every `ackEvery` chunks and at the last one, `delayMs` after the chunk arrives. */
function acking(delayMs: number, check?: (entry: Sent, received: number) => void) {
  const state = new Map<number, { transferId: string; sequence: number; received: number; ackEvery: number; chunkCount: number }>();
  return (entry: Sent, sender: CheckpointSender) => {
    const { message, conn } = entry;
    if (message.type === "workspace.checkpoint.start" && message.checkpoint.transferId) {
      state.set(conn, { transferId: message.checkpoint.transferId, sequence: message.checkpoint.sequence, received: 0, ackEvery: message.checkpoint.ackEvery ?? 4, chunkCount: message.checkpoint.chunkCount });
    }
    if (message.type !== "workspace.checkpoint.chunk") return;
    const transfer = state.get(conn);
    if (!transfer || transfer.sequence !== message.chunk.sequence) return;
    check?.(entry, transfer.received);
    const received = message.chunk.index + 1;
    if (received % transfer.ackEvery !== 0 && received !== transfer.chunkCount) return;
    const report = { sequence: transfer.sequence, transferId: transfer.transferId, received };
    const deliver = () => { transfer.received = received; sender.progress(conn, report); };
    if (delayMs === 0) deliver(); else setTimeout(deliver, delayMs);
  };
}

describe("CheckpointSender", () => {
  it("never has more than `window` chunks beyond what the reader reported", async () => {
    let violations = 0;
    const { sender, chunks, completes, starts } = harness({ kind: "relay", bulkDelayMs: () => 0 }, acking(30, (entry, received) => {
      const index = (entry.message as Extract<RoomServerMessage, { type: "workspace.checkpoint.chunk" }>).chunk.index;
      if (index >= received + checkpointWindowChunks) violations += 1;
    }));
    sender.request(request(1, 1, 40, true));
    expect(starts(1)[0]).toMatchObject({ window: 12, ackEvery: 4, transferId: expect.any(String) });
    expect(chunks(1)).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(chunks(1).map((chunk) => chunk.chunk.index)).toEqual([...Array(40).keys()]);
    expect(completes(1)).toEqual([1]);
    expect(violations).toBe(0);
  });

  it("paces a legacy reader on a relay to 2 MiB/s", async () => {
    const { sender, sent, completes } = harness({ kind: "relay", bulkDelayMs: () => 0 });
    sender.request(request(1, 1, 40, false));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(completes(1)).toEqual([1]);
    let bytes = 0;
    for (const entry of sent) {
      if (entry.message.type !== "workspace.checkpoint.chunk") continue;
      bytes += entry.message.chunk.data.length;
      expect(bytes).toBeLessThanOrEqual(checkpointPacing.legacyRelayBurstBytes + (entry.at / 1_000) * checkpointPacing.legacyRelayBytesPerSecond);
    }
    // 5 MiB of chunks (6.7 MiB of base64) takes over three seconds at 2 MiB/s.
    expect(sent.at(-1)?.at).toBeGreaterThan(3_000);
  });

  it("holds chunks for a direct reader while its socket is backed up", async () => {
    let backlog = 2 * mib;
    const { sender, chunks, completes } = harness({ kind: "direct", bufferedAmount: (conn) => (conn === 1 ? backlog : 0) });
    sender.request(request(1, 1, 8, false));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(chunks(1)).toEqual([]);
    backlog = 0;
    await vi.advanceTimersByTimeAsync(checkpointPacing.pollMs);
    // Unpaced otherwise: the socket's own backlog is the signal.
    expect(chunks(1)).toHaveLength(8);
    expect(completes(1)).toEqual([1]);
  });

  it("holds chunks while the uplink is backed up or the transport is down", async () => {
    let buffered = 3 * mib, connected = false;
    const { sender, chunks } = harness({ kind: "relay", bulkDelayMs: () => 0, bufferedAmount: () => buffered, get connected() { return connected; } });
    sender.request(request(1, 1, 2, false));
    await vi.advanceTimersByTimeAsync(500);
    expect(chunks(1)).toEqual([]);
    connected = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(chunks(1)).toEqual([]);
    buffered = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(chunks(1)).toHaveLength(2);
  });

  it("keeps the host budget's reserve across five transfers while broadcasts are charged too", async () => {
    const budget = new HostBudget({ capacity: 4 * mib, refillPerSecond: 2 * mib, reserve: 1 * mib });
    let belowReserve = 0;
    const ack = acking(0);
    const { sender, completes } = harness({ kind: "relay", bulkDelayMs: (bytes) => budget.delayMs(bytes) }, (entry, own) => {
      const size = JSON.stringify(entry.message).length + 64;
      if (entry.message.type === "workspace.checkpoint.chunk" && budget.delayMs(size) > 0) belowReserve += 1;
      budget.charge(size);
      ack(entry, own);
    });
    // 1.25 MiB/s of broadcasts against a 2 MiB/s refill.
    const broadcasts = setInterval(() => budget.charge(64 * 1024), 50);
    for (let conn = 1; conn <= 5; conn += 1) sender.request(request(conn, 1, 16, conn % 2 === 0));
    await vi.advanceTimersByTimeAsync(30_000);
    clearInterval(broadcasts);
    for (let conn = 1; conn <= 5; conn += 1) expect(completes(conn)).toEqual([1]);
    expect(belowReserve).toBe(0);
  });

  it("STARVATION REGRESSION: finishes a transfer while newer checkpoints keep coming, then starts only the newest", async () => {
    // A slow reader: each report arrives 1.5 s after its chunk, so 40 chunks take 6 s.
    const { sender, chunks, completes, starts } = harness({ kind: "relay", bulkDelayMs: () => 0 }, acking(1_500));
    sender.request(request(1, 1, 40, true));
    let sequence = 1;
    const newer = setInterval(() => { sequence += 1; sender.request(request(1, sequence, 2, true)); }, 2_000);
    await vi.advanceTimersByTimeAsync(5_000);
    // All sent, but the reader hasn't reported the last of them: the transfer still holds its place.
    expect(chunks(1)).toHaveLength(40);
    expect(starts(1).map((checkpoint) => checkpoint.sequence)).toEqual([1]);
    clearInterval(newer);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chunks(1).filter((chunk) => chunk.chunk.sequence === 1)).toHaveLength(40);
    // 1 ran to the end; of the newer ones, only the latest at that moment started.
    expect(starts(1).map((checkpoint) => checkpoint.sequence)).toEqual([1, 3]);
    expect(completes(1)).toEqual([1, 3]);
  });

  it("restarts with a new transfer ID when the reader asks again for the same sequence", () => {
    const { sender, starts, chunks } = harness({ kind: "relay", bulkDelayMs: () => 0 });
    sender.request(request(1, 5, 40, true));
    sender.request(request(1, 5, 40, true));
    const [first, second] = starts(1);
    expect(first?.transferId).toBeDefined();
    expect(second?.transferId).toBeDefined();
    expect(second?.transferId).not.toBe(first?.transferId);
    expect(chunks(1).map((chunk) => chunk.chunk.index)).toEqual([...[...Array(12).keys()], ...[...Array(12).keys()]]);
    // An older request is dropped.
    sender.request(request(1, 3, 2, true));
    expect(starts(1)).toHaveLength(2);
  });

  it("stops a transfer when its connection closes, and every transfer an outage affects", async () => {
    const { sender, sent } = harness({ kind: "relay", bulkDelayMs: () => 0 });
    sender.request(request(1, 1, 40, false));
    sender.request(request(2, 1, 40, false));
    sender.request(request(3, 1, 40, false));
    sender.cancel(1);
    sender.cancelAll((conn) => conn === 2);
    const before = sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.slice(before).every((entry) => entry.conn === 3)).toBe(true);
    sender.cancelAll();
    const after = sent.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.length).toBe(after);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores progress for another transfer, going backwards, or beyond what was sent, and tells the reader nothing", async () => {
    const { sender, sent, starts } = harness({ kind: "relay", bulkDelayMs: () => 0 });
    sender.request(request(1, 1, 40, true));
    const transferId = starts(1)[0]?.transferId as string;
    const before = sent.length;
    sender.progress(1, { sequence: 1, transferId: "other", received: 4 });
    sender.progress(1, { sequence: 2, transferId, received: 4 });
    sender.progress(1, { sequence: 1, transferId, received: 13 });
    sender.progress(2, { sequence: 1, transferId, received: 4 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent.length).toBe(before);
    sender.progress(1, { sequence: 1, transferId, received: 8 });
    expect(sent.length).toBe(before + 8);
    sender.progress(1, { sequence: 1, transferId, received: 4 });
    expect(sent.length).toBe(before + 8);
  });

  it("drops a windowed transfer after 60 s without progress, then starts the pending one", async () => {
    const { sender, chunks, starts } = harness({ kind: "relay", bulkDelayMs: () => 0 });
    sender.request(request(1, 1, 40, true));
    sender.request(request(1, 2, 2, true));
    const transferId = starts(1)[0]?.transferId as string;
    await vi.advanceTimersByTimeAsync(checkpointPacing.noProgressMs - 1);
    expect(starts(1)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts(1).map((checkpoint) => checkpoint.sequence)).toEqual([1, 2]);
    sender.progress(1, { sequence: 1, transferId, received: 12 });
    expect(chunks(1).filter((chunk) => chunk.chunk.sequence === 1)).toHaveLength(12);
  });
});
