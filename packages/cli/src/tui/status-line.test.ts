import React from "react";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { createRoomView } from "@multicode/protocol/room-reducer";
import { initialSession, type SessionState } from "../session-model.js";
import { StatusLine } from "./composer.js";

const person = (id: string, name: string, host = false) => ({ id, name, joinedAt: "", host, synced: true, capabilities: (host ? ["viewer", "prompter", "reviewer", "host"] : ["viewer", "prompter"]) as never });
const agentConfig = { provider: "claude" as const, displayName: "Claude", models: [], model: "opus", permissionMode: "ask" as const, capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true } };

/** A host's session: `names` in the room (the first is the host), `costUsd` spent, and how it is billed. */
function hostState({ names = ["Ada"], costUsd = 1.43, billing, metered = false, spendLimitUsd = null }: { names?: string[]; costUsd?: number; billing?: string; metered?: boolean; spendLimitUsd?: number | null } = {}): SessionState {
  const participants = names.map((name, index) => person(index ? `p${index}` : "host", name, index === 0));
  const room = { ...createRoomView({ localRole: "host" }), selfId: "host", roomCode: "ABCDE-23456", participants, agentConfig, usage: [{ name: names[0] ?? "Ada", prompts: 3, tokens: 41_000, costUsd }], spendLimitUsd };
  return { ...initialSession(), room, connection: "connected", ...(billing ? { billing } : {}), ...(metered ? { billingMetered: true } : {}) };
}

const frame = (state: SessionState, width = 100): string => {
  const instance = render(React.createElement(StatusLine, { state, width }));
  const text = instance.lastFrame() ?? "";
  instance.unmount();
  return text;
};

describe("StatusLine", () => {
  it("shows a plan host no cost: the estimate isn't billed, and /usage has it", () => {
    expect(frame(hostState({ billing: "Claude Max plan" }))).not.toContain("$");
  });

  it("shows the cost when the host pays per token, or when MultiCode can't tell how they are billed", () => {
    const metered = frame(hostState({ billing: "Anthropic API key", metered: true }));
    expect(metered).toContain("≈$1.43");
    expect(metered).toContain("Anthropic\u00a0API\u00a0key");
    expect(frame(hostState())).toContain("≈$1.43");
  });

  it("shows any host the spend against the cap once the room nears it", () => {
    expect(frame(hostState({ billing: "Claude Max plan", costUsd: 4.1, spendLimitUsd: 5 }))).toContain("≈$4.10 of $5.00");
    expect(frame(hostState({ billing: "Claude Max plan", costUsd: 1, spendLimitUsd: 5 }))).not.toContain("$");
  });

  it("names the people in the room when they fit, and counts them when they don't", () => {
    expect(frame(hostState({ names: ["Ada", "Grace"] }))).toContain("Ada · Grace");
    const crowded = frame(hostState({ names: ["Ada", "Grace", "Rita", "Linus"] }), 64);
    expect(crowded).toContain("4 in room");
    expect(crowded).not.toContain("Linus");
  });

  it("never splits the per-token billing label across lines", () => {
    for (const width of [36, 40, 44, 52]) {
      const text = frame(hostState({ billing: "Anthropic API key", metered: true }), width);
      expect(text, `at ${width} columns`).not.toMatch(/API\s*\n\s*key/);
      expect(text, `at ${width} columns`).toMatch(/API\u00a0key/);
    }
  });
});
