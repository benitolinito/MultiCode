import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeAuthMode, claudeEnvironment, parseClaudeAuthStatus, preflightClaudeAuthentication, readClaudeAuthStatus, resolveClaudeApiKeySource } from "./claude-auth.js";

/** Writes a stand-in `claude` executable that prints the given `auth status --json` output (a string as it is). */
async function stubClaudeCli(status: object | string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-claude-cli-stub-"));
  const executable = path.join(directory, "claude");
  await writeFile(executable, `#!/bin/sh\necho '${typeof status === "string" ? status : JSON.stringify(status)}'\n`);
  await chmod(executable, 0o755);
  return executable;
}

describe("Claude authentication", () => {
  it("validates authentication modes", () => {
    expect(claudeAuthMode(undefined)).toBe("api-key");
    expect(claudeAuthMode("auto")).toBe("auto");
    expect(claudeAuthMode("subscription")).toBe("subscription");
    expect(claudeAuthMode("api-key")).toBe("api-key");
    expect(() => claudeAuthMode("other")).toThrow(/Unsupported Claude authentication mode/);
  });

  it("isolates subscription authentication from ambient credentials", () => {
    expect(claudeEnvironment("subscription", {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "api-secret",
      ANTHROPIC_AUTH_TOKEN: "auth-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
    })).toEqual({ PATH: "/bin" });
  });

  it("isolates an API key in API-key mode", () => {
    expect(claudeEnvironment("api-key", {
      PATH: "/bin",
      ANTHROPIC_API_KEY: " api-secret ",
      ANTHROPIC_AUTH_TOKEN: "auth-secret",
    })).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "api-secret" });
    // Without a key the Claude CLI's own stored credential is used.
    expect(claudeEnvironment("api-key", { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret" })).toEqual({ PATH: "/bin" });
  });

  it("classifies status responses without depending on account identity fields", () => {
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "private@example.com" })).toEqual({
      loggedIn: true, source: "subscription", authMethod: "claude.ai", subscriptionType: "max",
    });
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "api_key" })).toEqual({ loggedIn: true, source: "api-key", authMethod: "api_key" });
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "oauth_token" })).toEqual({ loggedIn: true, source: "oauth", authMethod: "oauth_token" });
    expect(parseClaudeAuthStatus({ loggedIn: false, authMethod: "none" })).toEqual({ loggedIn: false, source: "signed-out", authMethod: "none" });
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "future_method" })).toEqual({ loggedIn: true, source: "unknown", authMethod: "future_method" });
    expect(parseClaudeAuthStatus("invalid")).toEqual({ loggedIn: false, source: "unknown" });
  });

  it("classifies an API key ahead of the remembered account's subscription type, as detection does", () => {
    expect(parseClaudeAuthStatus({ loggedIn: true, authMethod: "api_key", subscriptionType: "max" })).toEqual({ loggedIn: true, source: "api-key", authMethod: "api_key" });
  });

  it.skipIf(process.platform === "win32")("says the status was unreadable rather than that Claude is signed out", async () => {
    const garbled = await stubClaudeCli("loggedIn: yes");
    await expect(readClaudeAuthStatus(garbled, { PATH: "/bin" })).rejects.toThrow("Claude returned an unreadable authentication status");
    await expect(preflightClaudeAuthentication(garbled, "subscription", { PATH: "/bin" })).rejects.toThrow(/Could not check Claude authentication .*unreadable authentication status/);
    // A warning printed before the status doesn't hide it.
    await expect(readClaudeAuthStatus(await stubClaudeCli(`Update available\n${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" })}`), { PATH: "/bin" }))
      .resolves.toMatchObject({ loggedIn: true, source: "subscription", subscriptionType: "pro" });
  });

  it.skipIf(process.platform === "win32")("finds an API key in the environment or the Claude CLI's Console login", async () => {
    await expect(resolveClaudeApiKeySource("/nonexistent/claude", { ANTHROPIC_API_KEY: "sk-ant-x" })).resolves.toBe("environment");
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: true, authMethod: "api_key" }), { PATH: "/bin" })).resolves.toBe("claude-cli");
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), { PATH: "/bin" })).rejects.toThrow(/signed in with a Claude.ai plan/);
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: false, authMethod: "none" }), { PATH: "/bin" })).rejects.toThrow(/No Anthropic API key found/);
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: true, authMethod: "api_key", subscriptionType: "max" }), { PATH: "/bin" })).resolves.toBe("claude-cli");
  });
});
