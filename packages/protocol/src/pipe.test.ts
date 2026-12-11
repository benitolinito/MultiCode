import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkpointChunkBytes, maxCheckpointChunks, type RoomServerMessage } from "./index.js";
import { closeReason, maxCloseReasonBytes, pipeDataHeaderBytes, relayReaderInFlightBudgetBytes } from "./pipe.js";
import { HostChannel } from "./session.js";

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

describe("closeReason", () => {
  it("keeps short ASCII reasons unchanged", () => {
    expect(closeReason("Invalid room key")).toBe("Invalid room key");
    expect(closeReason("")).toBe("");
    const exact = "x".repeat(maxCloseReasonBytes);
    expect(closeReason(exact)).toBe(exact);
    expect(closeReason(`${exact}y`)).toBe(exact);
  });

  it("cuts multibyte text by bytes, not characters", () => {
    const reason = closeReason("é".repeat(119));
    expect(reason).toBe("é".repeat(61));
    expect(utf8Bytes(reason)).toBeLessThanOrEqual(maxCloseReasonBytes);
  });

  it("never splits a four-byte character at the boundary", () => {
    for (let prefix = 0; prefix < 8; prefix += 1) {
      const text = `${"a".repeat(prefix)}${"😀".repeat(40)}`;
      const reason = closeReason(text);
      expect(utf8Bytes(reason)).toBeLessThanOrEqual(maxCloseReasonBytes);
      expect(utf8Bytes(reason)).toBeGreaterThan(maxCloseReasonBytes - 4);
      expect(text.startsWith(reason)).toBe(true);
      expect(reason).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  it("always fits, whatever the text", () => {
    const samples = ["ü".repeat(500), "中".repeat(100), "a😀é中".repeat(50), "\uD800".repeat(60), "x\uDC00".repeat(70)];
    for (const text of samples) {
      const reason = closeReason(text);
      expect(Buffer.byteLength(reason, "utf8")).toBeLessThanOrEqual(maxCloseReasonBytes);
      expect(text.startsWith(reason)).toBe(true);
    }
    expect(utf8Bytes(closeReason("é".repeat(20), 9))).toBe(8);
  });
});

describe("relayReaderInFlightBudgetBytes", () => {
  // The windowed checkpoint sender's default window (workspace-perf:paced-windowed-transfer).
  const checkpointWindowChunks = 12;

  it("holds a full window of the largest checkpoint chunk frames", () => {
    const channel = new HostChannel(randomBytes(32), "s".repeat(16));
    const message: RoomServerMessage = {
      type: "workspace.checkpoint.chunk",
      chunk: { sequence: Number.MAX_SAFE_INTEGER, index: maxCheckpointChunks - 1, data: randomBytes(checkpointChunkBytes).toString("base64") },
    };
    const frameBytes = channel.seal(message).byteLength + pipeDataHeaderBytes;
    expect(frameBytes).toBeGreaterThan(checkpointChunkBytes);
    expect(checkpointWindowChunks * frameBytes).toBeLessThanOrEqual(relayReaderInFlightBudgetBytes);
    // And leaves room for broadcasts under the Node relay's 4 MiB reader backlog.
    expect(relayReaderInFlightBudgetBytes).toBeLessThan(4 * 1024 * 1024);
  });
});
