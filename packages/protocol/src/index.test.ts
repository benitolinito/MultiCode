import { describe, expect, it } from "vitest";
import { checkpointChunkBytes, parseApprovalRequestId, roomClientMessageSchema, sessionHelloSchema, workspaceCheckpointChunkSchema, workspaceCheckpointDescriptorSchema, workspaceDiffSchema } from "./index.js";

describe("room protocol", () => {
  it("preserves numeric approval request IDs across CLI input", () => {
    expect(parseApprovalRequestId("91")).toBe(91);
    expect(parseApprovalRequestId("approval-91")).toBe("approval-91");
    expect(parseApprovalRequestId("091")).toBe("091");
  });

  it("accepts model and reasoning overrides on a prompt", () => {
    expect(roomClientMessageSchema.parse({
      type: "prompt.submit",
      promptId: "prompt_1",
      text: "Refactor the parser",
      model: "gpt-5.6-sol",
      effort: "high",
    })).toMatchObject({ model: "gpt-5.6-sol", effort: "high" });
  });

  it("accepts queued prompt edit, remove, and steer actions", () => {
    expect(roomClientMessageSchema.parse({ type: "prompt.update", promptId: "prompt_1", text: "Use a narrower fix" })).toMatchObject({ type: "prompt.update" });
    expect(roomClientMessageSchema.parse({ type: "prompt.remove", promptId: "prompt_1" })).toEqual({ type: "prompt.remove", promptId: "prompt_1" });
    expect(roomClientMessageSchema.parse({ type: "prompt.steer", promptId: "prompt_1" })).toEqual({ type: "prompt.steer", promptId: "prompt_1" });
  });

  it("negotiates managed workspace mirrors", () => {
    expect(sessionHelloSchema.parse({
      type: "session.hello",
      challenge: "c".repeat(32),
      sid: "s".repeat(22),
      name: "Grace",
      protocolCapabilities: ["workspace-mirror-v1"],
    })).toMatchObject({ type: "session.hello", protocolCapabilities: ["workspace-mirror-v1"] });
  });

  it("accepts structured per-file workspace statistics", () => {
    expect(workspaceDiffSchema.parse({
      revision: "turn-1",
      text: "diff --git a/a.ts b/a.ts",
      truncated: false,
      createdAt: new Date(0).toISOString(),
      additions: 6,
      deletions: 5,
      files: [{ path: "apps/vscode/src/chat-view.ts", additions: 6, deletions: 5 }],
    })).toMatchObject({ additions: 6, deletions: 5, files: [{ path: "apps/vscode/src/chat-view.ts" }] });
  });

  it("bounds checkpoint chunks and accepts explicit late-join requests", () => {
    expect(workspaceCheckpointDescriptorSchema.parse({
      sequence: 1,
      baseCommit: "base",
      commit: "checkpoint",
      ref: "refs/multicode/checkpoints/room",
      bundleBytes: checkpointChunkBytes,
      bundleHash: "a".repeat(64),
      chunkCount: 1,
      createdAt: new Date().toISOString(),
    }).chunkCount).toBe(1);
    expect(workspaceCheckpointChunkSchema.safeParse({ sequence: 1, index: 0, data: "a".repeat(checkpointChunkBytes * 2) }).success).toBe(false);
    expect(roomClientMessageSchema.parse({ type: "workspace.checkpoint.request", sequence: 1 }).type).toBe("workspace.checkpoint.request");
  });
});
