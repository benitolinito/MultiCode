import { describe, expect, it } from "vitest";
import { claudeStatusFacts, parseAgentLoginReport } from "./agent-login.js";

describe("agent-login report", () => {
  it("reads what the CLI writes", () => {
    const report = { provider: "claude", kind: "plan", label: "Claude Max plan", claudeAuth: "subscription", claudeStatus: { loggedIn: true, authMethod: "claude.ai" }, consented: false, consent: { title: "Host?", detail: "Teammates' prompts…" } };
    expect(parseAgentLoginReport(JSON.stringify(report), "claude")).toEqual(report);
  });

  it("tolerates older and custom CLIs: only kind and label are required, and wrong types are dropped", () => {
    expect(parseAgentLoginReport(JSON.stringify({ kind: "api-key", label: "OpenAI API key" }), "codex")).toEqual({ provider: "codex", kind: "api-key", label: "OpenAI API key", consented: false });
    expect(parseAgentLoginReport(JSON.stringify({ kind: "plan", label: "x", claudeAuth: "everything", claudeStatus: "yes", claudeStatusError: 3, consented: "true", consent: { title: 1 } }), "claude"))
      .toEqual({ provider: "claude", kind: "plan", label: "x", consented: false });
    expect(parseAgentLoginReport(JSON.stringify({ kind: "quantum", label: "x" }), "claude")).toMatchObject({ kind: "unknown" });
    for (const line of ["", "not json", "null", "[]", JSON.stringify({ kind: "plan" }), JSON.stringify({ label: "x" })]) expect(parseAgentLoginReport(line, "claude"), line).toBeUndefined();
  });

  it("keeps only the Claude status fields with the right type", () => {
    expect(claudeStatusFacts({ loggedIn: true, authMethod: "api_key", email: "private@example.com" })).toEqual({ loggedIn: true, authMethod: "api_key" });
    expect(claudeStatusFacts({ loggedIn: "yes" })).toEqual({});
    for (const value of [undefined, null, "x", ["loggedIn"]]) expect(claudeStatusFacts(value)).toBeUndefined();
  });
});
