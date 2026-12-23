import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig, HostStatus, UsageReport } from "@multicode/protocol";
import { pullRequestHiddenCharactersWarning } from "@multicode/protocol";
import { agentPolicySummary } from "@multicode/agent-adapters";
import { parseSlashCommand, renderForTerminal, usageLines } from "./host-commands.js";
import { hostReporter, printPolicyStatement } from "./room/host-reporter.js";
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

describe("participant names on the host's terminal", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  /** A display name that would set the window title, erase the line and move the cursor if printed raw. */
  const name = "\u001b]0;PWNED\u0007\u001b[2K\u001b[1AMallory";
  /** What reaches the terminal, less this CLI's own colours. */
  const controls = (lines: string[]) => lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "").match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g) ?? [];

  it("strips terminal control sequences from warnings and errors", () => {
    const printed: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { printed.push(String(line)); });
    hostReporter.warn(`Turned away ${name}: their MultiCode is too old for this room.`);
    hostReporter.warn(`Ignored a room frame from ${name}: Could not decrypt a room message.`);
    hostReporter.error(`Workspace action from ${name} failed: no such file`);
    expect(controls(printed)).toEqual([]);
    expect(printed.join("\n")).toContain("Turned away Mallory: their MultiCode is too old");
  });

  it("strips them from /participants and /usage", () => {
    const status = { participants: [{ id: "p1", name, joinedAt: "", host: false, synced: true, capabilities: ["viewer", "prompter"] }] } as unknown as HostStatus;
    const participants = renderForTerminal({ type: "status" }, status, "participants");
    expect(participants).toEqual(["p1  Mallory  [viewer, prompter]"]);
    const report: UsageReport = { usage: [{ name, prompts: 1, tokens: 0 }, { name: "Ada", prompts: 2, tokens: 0 }], promptLimit: null };
    const usage = renderForTerminal({ type: "usage" }, report);
    expect(controls(usage)).toEqual([]);
    expect(usage).toEqual(usageLines(report));
    // Padded to the printed name, not the raw one.
    expect(usage[0]?.startsWith("Mallory  ")).toBe(true);
    expect(usage[1]?.startsWith("Ada      ")).toBe(true);
  });

  it("spells out control characters from prompts in /pr --preview, which publishes them as written", () => {
    // Prompts become the title and the description. A backspace could erase text on screen, BEL rings, and ESC X hides what follows on some terminals.
    const preview = { previewId: "id", base: "main", title: "fix it\b\b\b\b\b\bdelete prod", body: "## Prompts\n\n1. **Mallory:** ring\u0007 the bell", commitMessage: "fix it\n\nhide\u001bXsecret" };
    const lines = renderForTerminal({ type: "pr-preview" }, preview);
    expect(controls(lines)).toEqual([]);
    expect(lines).toEqual([`Preview for main (nothing pushed)\n\n${pullRequestHiddenCharactersWarning}\n\nfix it${"<U+0008>".repeat(6)}delete prod\n\n## Prompts\n\n1. **Mallory:** ring<U+0007> the bell\n\nCommit message\n\nfix it\n\nhide<U+001B>Xsecret`]);
  });
});
