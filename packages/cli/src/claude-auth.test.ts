import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeAuthMode, claudeEnvironment, parseClaudeAuthStatus, readClaudeAuthStatus, resolveClaudeApiKeySource } from "./claude-auth.js";

/** Writes a stand-in `claude` executable that prints the given `auth status --json` output. */
async function stubClaudeCli(status: object | string, exitCode = 0): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-claude-cli-stub-"));
  const executable = path.join(directory, "claude");
  await writeFile(executable, `#!/bin/sh\necho '${typeof status === "string" ? status : JSON.stringify(status)}'\nexit ${exitCode}\n`);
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

  it.skipIf(process.platform === "win32")("finds an API key in the environment or the Claude CLI's Console login", async () => {
    await expect(resolveClaudeApiKeySource("/nonexistent/claude", { ANTHROPIC_API_KEY: "sk-ant-x" })).resolves.toBe("environment");
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: true, authMethod: "api_key" }), { PATH: "/bin" })).resolves.toBe("claude-cli");
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), { PATH: "/bin" })).rejects.toThrow(/signed in with a Claude.ai plan/);
    await expect(resolveClaudeApiKeySource(await stubClaudeCli({ loggedIn: false, authMethod: "none" }), { PATH: "/bin" })).rejects.toThrow(/No Anthropic API key found/);
  });

  it.skipIf(process.platform === "win32")("reads the status the same way detection does: past a banner, and with Claude's error when it printed none", async () => {
    await expect(readClaudeAuthStatus(await stubClaudeCli(`Update available\n${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" })}`), { PATH: "/bin" }))
      .resolves.toMatchObject({ loggedIn: true, source: "subscription", subscriptionType: "pro" });
    await expect(readClaudeAuthStatus(await stubClaudeCli("unknown command auth", 2), { PATH: "/bin" })).rejects.toThrow("unknown command auth");
    await expect(readClaudeAuthStatus(await stubClaudeCli("no json here"), { PATH: "/bin" })).resolves.toEqual({ loggedIn: false, source: "unknown" });
    // A warning on stderr with a brace in it doesn't run into the status on stdout.
    await expect(readClaudeAuthStatus(await stubClaudeCli(`${JSON.stringify({ loggedIn: true, authMethod: "api_key" })}'\necho 'warning: {retrying}' >&2\necho '`), { PATH: "/bin" }))
      .resolves.toMatchObject({ loggedIn: true, source: "api-key" });
  });
});
