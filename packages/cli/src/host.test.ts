import { describe, expect, it } from "vitest";
import type { AgentConfig } from "@multicode/protocol";
import { agentPolicySummary } from "@multicode/agent-adapters";
import { printPolicyStatement } from "./room/host-reporter.js";

describe("printPolicyStatement", () => {
  const config: AgentConfig = {
    provider: "codex", displayName: "Codex", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
    policy: agentPolicySummary("codex", undefined, "partial"),
  };

  it("prints what runs without approval and warns on stderr", () => {
    const logged: string[] = [];
    const warned: string[] = [];
    printPolicyStatement(config, (line) => logged.push(line), (line) => warned.push(line));
    expect(logged.join("\n")).toContain("Codex runs without approval: File edits inside the workspace");
    expect(logged.join("\n")).toContain("Codex asks the room first for:");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("update Codex to restore the read sandbox");
  });

  it("prints nothing for an adapter that publishes no statement", () => {
    const { policy: _policy, ...older } = config;
    const lines: string[] = [];
    printPolicyStatement(older, (line) => lines.push(line), (line) => lines.push(line));
    expect(lines).toEqual([]);
  });
});
