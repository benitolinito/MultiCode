import { describe, expect, it } from "vitest";
import { fitAgentEvent, maxAgentEventBytes, maxToolPreviewBytes, truncateUtf8 } from "./fit.js";
import { HostSession, maxSealedPayloadBytes, type AgentEvent } from "./index.js";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const marker = /\n…\[\d+ KB not shown\]$/;

const writeApproval = (content: string): AgentEvent => ({
  type: "approval.requested",
  requestId: "toolu_01",
  approvalKind: "claude.tool",
  details: { title: "Write file", summary: "Write file: src/big.ts", toolName: "Write", input: { file_path: "src/big.ts", content } },
});

describe("fitAgentEvent", () => {
  it("returns an event that already fits as the same reference", () => {
    const event: AgentEvent = { type: "agent.message.completed", threadId: "t", turnId: "u", itemId: "i", text: "hello" };
    expect(fitAgentEvent(event)).toBe(event);
    const approval = writeApproval("x".repeat(1000));
    expect(fitAgentEvent(approval)).toBe(approval);
  });

  it("keeps the 60,000-character cap on text and output", () => {
    const fitted = fitAgentEvent({ type: "command.exited", threadId: "t", turnId: "u", itemId: "i", exitCode: 0, output: "y".repeat(70_000) }) as { output: string; truncated?: boolean };
    expect(fitted.output).toHaveLength(60_000);
    expect(fitted.truncated).toBe(true);
  });

  it("fits a 1 MiB Write approval, keeping what identifies it and marking the cut", () => {
    const content = "a".repeat(1024 * 1024);
    const fitted = fitAgentEvent(writeApproval(content)) as Extract<AgentEvent, { type: "approval.requested" }>;
    expect(bytes(fitted)).toBeLessThanOrEqual(maxAgentEventBytes);
    expect(fitted).toMatchObject({ requestId: "toolu_01", approvalKind: "claude.tool", truncated: true, details: { title: "Write file", summary: "Write file: src/big.ts", toolName: "Write" } });
    const cut = (fitted.details.input as { content: string }).content;
    expect(cut).toMatch(marker);
    const kept = cut.replace(marker, "");
    expect(fitted.omittedBytes).toBe(content.length - kept.length);
  });

  it("cuts CJK and emoji on code-point boundaries and counts bytes, not characters", () => {
    for (const unit of ["漢字かな", "😀🧪", "a😀漢"]) {
      const fitted = fitAgentEvent(writeApproval(unit.repeat(200_000)));
      expect(bytes(fitted)).toBeLessThanOrEqual(maxAgentEventBytes);
      const content = ((fitted as unknown as { details: { input: { content: string } } }).details.input.content);
      expect(loneSurrogate.test(content)).toBe(false);
      expect((fitted as { truncated?: boolean }).truncated).toBe(true);
    }
    expect(truncateUtf8("a😀", 3)).toBe("a");
    expect(truncateUtf8("a😀", 5)).toBe("a😀");
  });

  it("caps a huge array", () => {
    const event: AgentEvent = { type: "plan.updated", threadId: "t", turnId: "u", items: Array.from({ length: 100_000 }, (_, index) => ({ text: `step ${index}`, status: "pending" as const })) };
    const fitted = fitAgentEvent(event) as Extract<AgentEvent, { type: "plan.updated" }> & { truncated?: boolean; omittedBytes?: number };
    expect(bytes(fitted)).toBeLessThanOrEqual(maxAgentEventBytes);
    expect(fitted.items).toHaveLength(200);
    expect(fitted.truncated).toBe(true);
    expect(fitted.omittedBytes).toBeGreaterThan(0);
  });

  it("falls back to a stub for pathological input, keeping the request ID", () => {
    const details: Record<string, unknown> = { title: "Run it", toolName: "Bash" };
    for (let index = 0; index < 100_000; index += 1) details[`key${index}`] = `value ${index}`;
    const fitted = fitAgentEvent({ type: "approval.requested", requestId: 42, approvalKind: "claude.tool", details });
    expect(bytes(fitted)).toBeLessThanOrEqual(maxAgentEventBytes);
    expect(fitted).toEqual({ type: "approval.requested", requestId: 42, approvalKind: "claude.tool", details: { title: "Run it", toolName: "Bash" }, truncated: true, omittedBytes: expect.any(Number) });
  });

  it("is deterministic", () => {
    const event = writeApproval("é😀".repeat(150_000));
    expect(fitAgentEvent(event)).toEqual(fitAgentEvent(event));
  });

  it("fits a large tool preview to its own budget and leaves the rest alone", () => {
    const event: AgentEvent = { type: "tool.started", threadId: "t", turnId: "u", itemId: "i", toolName: "Write", displayName: "Write", summary: "Write src/a.ts", preview: { file_path: "src/a.ts", content: "p".repeat(200 * 1024) } };
    const fitted = fitAgentEvent(event) as typeof event & { truncated?: boolean };
    expect(bytes(fitted.preview)).toBeLessThanOrEqual(maxToolPreviewBytes);
    expect(fitted.truncated).toBe(true);
    const { preview: _preview, truncated: _truncated, omittedBytes: _omitted, ...rest } = fitted as typeof fitted & { omittedBytes?: number };
    const { preview: _original, ...expected } = event as typeof event;
    expect(rest).toEqual(expected);
  });

  it("leaves room for a room.history wrapper inside one sealed frame", () => {
    // Escape-heavy text grows when stringified, so it is the worst case for the budget.
    const fitted = fitAgentEvent(writeApproval("\"\\\n".repeat(400_000)));
    const history = { type: "room.history" as const, epoch: "e".repeat(64), entries: [{ seq: Number.MAX_SAFE_INTEGER, at: Date.now(), message: { type: "agent.event" as const, event: fitted, seq: Number.MAX_SAFE_INTEGER } }], done: true, truncated: true };
    const frame = new HostSession(Buffer.alloc(32, 7)).broadcast(history as never);
    expect(frame.byteLength).toBeLessThanOrEqual(maxSealedPayloadBytes);
  });
});
