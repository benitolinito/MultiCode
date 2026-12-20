import { z } from "zod";
import { describe, expect, it } from "vitest";
import { agentModesOf, agentStatus, agentStatusMaxText, checkRoomServerMessage, checkpointAckEvery, checkpointChunkBytes, checkpointWindowChunks, maxCheckpointChunks, describeAgentPolicy, describeAgentStatus, describeProjectCommands, maxProjectCommands, projectCommandsOf, type AgentConfig, type AgentPolicySummary, isAgentPermissionMode, parseAgentPermissionMode, productVersion, parseApprovalRequestId, roomClientMessageSchema, sessionHelloSchema, hostCommandSchema, maxPlanFeedbackChars, currentHostFeatures, hostFeature, workspaceCheckpointChunkSchema, workspaceCheckpointDescriptorSchema, workspaceDiffSchema } from "./index.js";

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

  it("keeps the approval and answer shapes it shares with host commands", () => {
    expect(roomClientMessageSchema.parse({ type: "approval.resolve", requestId: 91, decision: "accept" })).toEqual({ type: "approval.resolve", requestId: 91, decision: "accept" });
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: "", decision: "accept" }).success).toBe(false);
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: 1.5, decision: "accept" }).success).toBe(false);
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: "r1", decision: "maybe" }).success).toBe(false);
    expect(roomClientMessageSchema.parse({ type: "approval.resolve", requestId: 91, decision: "accept", scope: "session" })).toEqual({ type: "approval.resolve", requestId: 91, decision: "accept", scope: "session" });
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: 91, decision: "accept", scope: "always" }).success).toBe(false);
    // A plan sent back with changes: trimmed, never empty, at most maxPlanFeedbackChars.
    expect(roomClientMessageSchema.parse({ type: "approval.resolve", requestId: "p", decision: "decline", feedback: "  Use SQLite\n" })).toEqual({ type: "approval.resolve", requestId: "p", decision: "decline", feedback: "Use SQLite" });
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: "p", decision: "decline", feedback: "   " }).success).toBe(false);
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: "p", decision: "decline", feedback: "x".repeat(maxPlanFeedbackChars) }).success).toBe(true);
    expect(roomClientMessageSchema.safeParse({ type: "approval.resolve", requestId: "p", decision: "decline", feedback: "x".repeat(maxPlanFeedbackChars + 1) }).success).toBe(false);
    expect(hostCommandSchema.parse({ type: "approval.resolve", requestId: 3, decision: "decline", feedback: " Fewer steps " })).toEqual({ type: "approval.resolve", requestId: 3, decision: "decline", feedback: "Fewer steps" });
    expect(currentHostFeatures).toContain(hostFeature.planFeedback);
    expect(roomClientMessageSchema.parse({ type: "input.resolve", requestId: "i1", answers: null })).toEqual({ type: "input.resolve", requestId: "i1", answers: null });
    expect(roomClientMessageSchema.safeParse({ type: "input.resolve", requestId: "i1" }).success).toBe(false);
    expect(roomClientMessageSchema.safeParse({ type: "input.resolve", requestId: "i1", answers: { q: Array(21).fill("a") } }).success).toBe(false);
    expect(roomClientMessageSchema.parse({ type: "workspace.action", action: { action: "undo-turn", turnId: "t1" } })).toMatchObject({ action: { turnId: "t1" } });
    expect(roomClientMessageSchema.safeParse({ type: "workspace.action", action: { action: "undo-turn" } }).success).toBe(false);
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

  it("parses windowed requests and progress, tolerating a malformed `windowed`", () => {
    expect(roomClientMessageSchema.parse({ type: "workspace.checkpoint.request", sequence: 2, windowed: true })).toEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true });
    // Anything but `true` reads as a legacy request rather than an invalid message.
    for (const windowed of [false, "yes", 1]) {
      expect(roomClientMessageSchema.parse({ type: "workspace.checkpoint.request", sequence: 2, windowed })).toEqual({ type: "workspace.checkpoint.request", sequence: 2 });
    }
    const progress = { type: "workspace.checkpoint.progress", sequence: 2, transferId: "abc", received: 4 };
    expect(roomClientMessageSchema.parse(progress)).toEqual(progress);
    for (const bad of [{ transferId: "" }, { transferId: "x".repeat(33) }, { received: -1 }, { received: maxCheckpointChunks + 1 }, { sequence: 0 }]) {
      expect(roomClientMessageSchema.safeParse({ ...progress, ...bad }).success).toBe(false);
    }
    expect(checkpointWindowChunks).toBeLessThanOrEqual(64);
  });

  it("parses a request's `have` (a 40 or 64 digit hex commit), reading a malformed one as absent", () => {
    for (const have of ["a".repeat(40), "0123456789abcdef".repeat(4)]) {
      expect(roomClientMessageSchema.parse({ type: "workspace.checkpoint.request", sequence: 2, windowed: true, have })).toEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true, have });
    }
    for (const have of ["A".repeat(40), "a".repeat(39), "a".repeat(41), "a".repeat(63), `${"a".repeat(40)}\n`, 1, null]) {
      expect(roomClientMessageSchema.parse({ type: "workspace.checkpoint.request", sequence: 2, have })).toEqual({ type: "workspace.checkpoint.request", sequence: 2 });
    }
    expect(checkpointAckEvery).toBeLessThanOrEqual(Math.min(32, checkpointWindowChunks));
  });

  it("keeps the windowed fields additive: an older host's request schema strips them", () => {
    const olderRequest = z.object({ type: z.literal("workspace.checkpoint.request"), sequence: z.number().int().positive() });
    expect(olderRequest.parse({ type: "workspace.checkpoint.request", sequence: 3, windowed: true, have: "a".repeat(40) })).toEqual({ type: "workspace.checkpoint.request", sequence: 3 });
    // The descriptor schema a client checks `start` with accepts the transfer parameters.
    const descriptor = { sequence: 1, baseCommit: "base", commit: "c", ref: "refs/x", bundleBytes: 1, bundleHash: "a".repeat(64), chunkCount: 1, createdAt: new Date().toISOString() };
    expect(workspaceCheckpointDescriptorSchema.safeParse({ ...descriptor, transferId: "t", window: 12, ackEvery: 4 }).success).toBe(true);
    // A thin transfer's `prerequisite` passes the client's check, which keeps unknown fields.
    const thin = { type: "workspace.checkpoint.start", checkpoint: { ...descriptor, prerequisite: "b".repeat(40) } };
    expect(checkRoomServerMessage(thin).ok).toBe(true);
  });
});

describe("productVersion", () => {
  it("is a plain x.y.z release number, also in the zod-free version module", async () => {
    expect(productVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect((await import("./version.js")).productVersion).toBe(productVersion);
  });
});

describe("parseAgentPermissionMode", () => {
  it("accepts each mode and rejects anything else", () => {
    for (const mode of ["ask", "auto-edit", "plan", "sandboxed"]) expect(parseAgentPermissionMode(mode)).toBe(mode);
    for (const value of [undefined, null, "", "Ask", "default", 1]) expect(() => parseAgentPermissionMode(value)).toThrow("Mode must be ask, auto-edit, or plan");
    expect(isAgentPermissionMode("plan")).toBe(true);
    expect(isAgentPermissionMode("bogus")).toBe(false);
  });

  it("lists an agent's modes from its config, else the three every agent takes", () => {
    expect(agentModesOf(undefined)).toEqual(["ask", "auto-edit", "plan"]);
    expect(agentModesOf({})).toEqual(["ask", "auto-edit", "plan"]);
    expect(agentModesOf({ permissionModes: [] })).toEqual(["ask", "auto-edit", "plan"]);
    expect(agentModesOf({ permissionModes: ["sandboxed", "ask", "auto-edit", "plan"] })).toEqual(["sandboxed", "ask", "auto-edit", "plan"]);
  });
});

describe("agent.status", () => {
  it("caps the text and drops empty extras", () => {
    const event = agentStatus("thread", "warning", "x".repeat(600), { tone: "warning", transient: undefined });
    expect(event.text).toHaveLength(agentStatusMaxText);
    expect(event).toEqual({ type: "agent.status", threadId: "thread", kind: "warning", text: expect.stringMatching(/…$/), tone: "warning" });
  });

  it("describes a retry countdown and a reset time, and drops a time already past", () => {
    const now = 1_000_000;
    expect(describeAgentStatus({ kind: "retrying", text: "Claude API 529 error", until: now + 11_200 }, now)).toBe("Claude API 529 error · retrying in 12s");
    expect(describeAgentStatus({ kind: "retrying", text: "Retry", until: now + 125_000 }, now)).toBe("Retry · retrying in 2m 5s");
    expect(describeAgentStatus({ kind: "rate-limited", text: "Limit", until: now + 3_600_000 }, now)).toMatch(/^Limit · resets \d/);
    expect(describeAgentStatus({ kind: "retrying", text: "Retry", until: now - 1 }, now)).toBe("Retry");
    expect(describeAgentStatus({ kind: "warning", text: "Plain" }, now)).toBe("Plain");
  });
});

describe("agent policy statement", () => {
  const policy: AgentPolicySummary = {
    version: 1,
    enforcement: "full",
    withoutApproval: ["Reading workspace files"],
    alwaysAsks: ["File edits", "Shell commands"],
    neverAllowed: [],
    warnings: ["A warning"],
  };

  it("describes what runs without approval, what asks, and what is refused, without the warnings", () => {
    expect(describeAgentPolicy(policy, "Claude")).toEqual([
      "Claude runs without approval: Reading workspace files.",
      "Claude asks the room first for: File edits; Shell commands.",
    ]);
  });

  it("carries the statement on agent.config and keeps it through validation", () => {
    const config: AgentConfig = { provider: "claude", displayName: "Claude", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true }, policy };
    const checked = checkRoomServerMessage({ type: "agent.config", config });
    expect(checked.ok && checked.message).toMatchObject({ config: { policy } });
    // Older hosts send no statement.
    const { policy: _policy, ...older } = config;
    expect(checkRoomServerMessage({ type: "agent.config", config: older }).ok).toBe(true);
  });

  it("carries the project commands the room may run, and clients keep only well-formed ones", () => {
    const projectCommands = [
      { name: "review", description: "Review\na change\u001b[2J  now", argumentHint: "<file>" },
      { name: "review", description: "again" },
      { name: "stop" },
      { name: "../x" },
      { name: "fix", description: 7, argumentHint: "" },
      "release",
      { name: "long", description: "x".repeat(300) },
    ];
    const config = { provider: "claude", displayName: "Claude", models: [], capabilities: {}, projectCommands };
    expect(checkRoomServerMessage({ type: "agent.config", config }).ok).toBe(true);
    const kept = projectCommandsOf(config);
    expect(kept.slice(0, 2)).toEqual([{ name: "review", description: "Review a change [2J now", argumentHint: "<file>" }, { name: "fix" }]);
    expect(kept[2]?.description).toHaveLength(200);
    expect(projectCommandsOf({ projectCommands: Array.from({ length: maxProjectCommands + 5 }, (_, index) => ({ name: `c${index}` })) })).toHaveLength(maxProjectCommands);
    expect(projectCommandsOf(undefined)).toEqual([]);
    expect(describeProjectCommands(config, "Claude")).toBe("The room can run the project's commands /review, /fix, /long; Claude's tool calls for them ask the room like any other.");
    expect(describeProjectCommands({ projectCommands: "review" }, "Claude")).toBeUndefined();
  });
});
