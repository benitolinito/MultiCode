import { describe, expect, it } from "vitest";
import type { AgentConfig } from "@multicode/protocol";
import { agentPolicySummary } from "@multicode/agent-adapters";
import { parseSlashCommand } from "./host-commands.js";
import { printPolicyStatement } from "./room/host-reporter.js";
import { withLastTurn } from "./workspace-actions.js";

describe("printPolicyStatement", () => {
  const config: AgentConfig = {
    provider: "codex", displayName: "Codex", models: [], capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
    policy: agentPolicySummary("codex", undefined, "partial", [], "unsandboxed", "unverified"),
  };

  it("prints what runs without approval and warns on stderr", () => {
    const logged: string[] = [];
    const warned: string[] = [];
    printPolicyStatement(config, (line) => logged.push(line), (line) => warned.push(line));
    expect(logged.join("\n")).toContain("Codex runs without approval: File edits inside the workspace");
    expect(logged.join("\n")).toContain("Codex asks the room first for:");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("MultiCode can't verify Codex's read sandbox on Windows");
  });

  it("prints nothing for an adapter that publishes no statement", () => {
    const { policy: _policy, ...older } = config;
    const lines: string[] = [];
    printPolicyStatement(older, (line) => lines.push(line), (line) => lines.push(line));
    expect(lines).toEqual([]);
  });
});

describe("parseSlashCommand /undo", () => {
  it("keeps the turn /undo names, and leaves a bare /undo to the latest turn", () => {
    const named = parseSlashCommand("/undo t1");
    expect(named).toEqual({ command: { type: "workspace.action", action: { action: "undo-turn", turnId: "t1" } } });
    expect(withLastTurn("command" in named && named.command.type === "workspace.action" ? named.command.action : undefined, "t2")).toEqual({ action: "undo-turn", turnId: "t1" });
    expect(parseSlashCommand("/undo")).toEqual({ command: { type: "workspace.action", action: { action: "undo-turn" } } });
    expect(parseSlashCommand("/undo is a word")).toEqual({ prompt: "/undo is a word" });
  });
});
