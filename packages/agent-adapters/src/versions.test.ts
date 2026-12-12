import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentVersionContracts, checkAgentVersion, compareVersions, parseAgentVersion } from "./versions.js";

const { claude, codex } = agentVersionContracts;

describe("parseAgentVersion", () => {
  it("takes the first version number from --version output", () => {
    expect(parseAgentVersion("2.1.341 (Claude Code)")).toBe("2.1.341");
    expect(parseAgentVersion("codex-cli 0.157.0")).toBe("0.157.0");
    expect(parseAgentVersion("codex-cli 0.177.0-alpha.2.1\n")).toBe("0.177.0-alpha.2.1");
  });

  it("gives undefined for output without a version", () => {
    expect(parseAgentVersion("command not found")).toBeUndefined();
    expect(parseAgentVersion("")).toBeUndefined();
    expect(parseAgentVersion("v2.1")).toBeUndefined();
  });
});

describe("compareVersions", () => {
  it("compares numerically, not as text", () => {
    expect(compareVersions("0.157.0", "0.99.0")).toBe(1);
    expect(compareVersions("2.1.239", "2.1.341")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("10.0.0", "9.9.9")).toBe(1);
  });

  it("sorts a prerelease before its release and after the previous one", () => {
    expect(compareVersions("0.158.0-alpha.1", "0.158.0")).toBe(-1);
    expect(compareVersions("0.158.0", "0.158.0-alpha.1")).toBe(1);
    expect(compareVersions("0.158.0-alpha.1", "0.157.0")).toBe(1);
    expect(compareVersions("0.158.0-alpha.2", "0.158.0-alpha.10")).toBe(-1);
    expect(compareVersions("0.158.0-alpha.1", "0.158.0-alpha.1.1")).toBe(-1);
    expect(compareVersions("0.158.0-alpha.1", "0.158.0-beta.1")).toBe(-1);
  });
});

describe("checkAgentVersion", () => {
  it("is ok from the minimum through testedThrough", () => {
    expect(checkAgentVersion("claude", `${claude.minimum} (Claude Code)`)).toEqual({ status: "ok", version: claude.minimum });
    expect(checkAgentVersion("claude", `${claude.testedThrough} (Claude Code)`)).toEqual({ status: "ok", version: claude.testedThrough });
    expect(checkAgentVersion("codex", `codex-cli ${codex.testedThrough}`)).toEqual({ status: "ok", version: codex.testedThrough });
  });

  it("warns about a version below the minimum and says how to update", () => {
    const result = checkAgentVersion("claude", "2.0.1 (Claude Code)", "/usr/local/bin/claude");
    expect(result).toMatchObject({ status: "older", version: "2.0.1" });
    expect(result.message).toBe(`Claude Code 2.0.1 (/usr/local/bin/claude) is older than MultiCode supports (minimum ${claude.minimum}). Update it with \`claude update\`.`);
    expect(checkAgentVersion("codex", "codex-cli 0.1.0", "/opt/homebrew/bin/codex").message).toContain("`npm i -g @openai/codex@latest`");
  });

  it("tells a ChatGPT-extension Codex to update the extension instead of npm", () => {
    const executable = "/Users/me/.vscode/extensions/openai.chatgpt-26.1120.50957-darwin-arm64/bin/macos-aarch64/codex";
    const result = checkAgentVersion("codex", "codex-cli 0.1.0", executable);
    expect(result.status).toBe("older");
    expect(result.message).toContain(executable);
    expect(result.message).toContain("update that extension");
    expect(result.message).not.toContain("npm");
  });

  it("notes a version above testedThrough", () => {
    const result = checkAgentVersion("codex", "codex-cli 99.0.0");
    expect(result).toMatchObject({ status: "newer", version: "99.0.0" });
    expect(result.message).toContain(`through ${codex.testedThrough}`);
  });

  it("is unknown for output without a version", () => {
    expect(checkAgentVersion("claude", "garbage")).toMatchObject({ status: "unknown" });
    expect(checkAgentVersion("claude", "garbage").version).toBeUndefined();
  });
});

describe("version contract tripwires", () => {
  it("builds against the Claude Code version the Agent SDK pins", () => {
    // The SDK's exports map has no ./package.json entry, so read it beside the resolved entry point.
    const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    const manifest = JSON.parse(readFileSync(path.join(path.dirname(entry), "package.json"), "utf8")) as { name: string; claudeCodeVersion: string };
    expect(manifest.name).toBe("@anthropic-ai/claude-agent-sdk");
    expect(
      manifest.claudeCodeVersion,
      `The Agent SDK now pins Claude Code ${manifest.claudeCodeVersion}. Update agentVersionContracts.claude in packages/agent-adapters/src/versions.ts (builtAgainst, and minimum if it changes) and re-record the Claude fixtures (npm run fixtures:record -w @multicode/agent-adapters).`,
    ).toBe(claude.builtAgainst);
    expect(compareVersions(claude.minimum, claude.builtAgainst), "agentVersionContracts.claude.minimum must not be newer than builtAgainst").toBeLessThanOrEqual(0);
    expect(compareVersions(claude.builtAgainst, claude.testedThrough)).toBeLessThanOrEqual(0);
  });

  it("tests Codex through the vendored app-server schema version", () => {
    const vendored = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "generated/codex/VERSION"), "utf8").trim();
    expect(vendored, "Regenerated Codex types: update agentVersionContracts.codex.testedThrough in versions.ts and re-record the Codex fixtures.").toBe(codex.testedThrough);
    expect(compareVersions(codex.minimum, codex.testedThrough)).toBeLessThanOrEqual(0);
  });
});
