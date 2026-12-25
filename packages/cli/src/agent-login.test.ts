import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyClaudeLogin, classifyCodexLogin, claudeEffectiveEnvironment, claudeStatusFields, detectAgentLogin, hasPlanConsent, rememberPlanConsent, loginFolder } from "./agent-login.js";
import { preflightAgentAuthentication } from "./agent.js";
import { agentLoginCommand } from "./doctor.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "multicode-login-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", directory);
  vi.stubEnv("MULTICODE_CLAUDE_AUTH", "");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

/**
 * A stand-in agent CLI that prints fixed output for any arguments, at the
 * returned path. Elsewhere it is a script with a node shebang; on Windows, as
 * npm installs an agent there, a `.cmd` shim beside it runs the script, and
 * the extensionless path finds the shim through PATHEXT.
 */
async function fakeCli(name: string, output: string, exitCode = 0, script = `process.stdout.write(${JSON.stringify(output)});\nprocess.exit(${exitCode});\n`): Promise<string> {
  const executable = path.join(directory, name);
  if (process.platform === "win32") {
    await writeFile(`${executable}.js`, script);
    await writeFile(`${executable}.cmd`, `@"${process.execPath}" "${executable}.js" %*\r\n`);
    return executable;
  }
  await writeFile(executable, `#!/usr/bin/env node\n${script}`);
  await chmod(executable, 0o755);
  return executable;
}

describe("Claude sign-in detection", () => {
  it("tells API keys, plans, cloud providers, and gateways apart", () => {
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" }, {}))
      .toEqual({ provider: "claude", kind: "api-key", label: "Anthropic API key", claudeAuth: "api-key" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "api_key", apiKeySource: "apiKeyHelper" }, {})).toMatchObject({ kind: "api-key", label: "API key from apiKeyHelper" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "enterprise" }, {}))
      .toEqual({ provider: "claude", kind: "plan", label: "Claude Enterprise plan", claudeAuth: "subscription" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }, {})).toMatchObject({ kind: "plan", label: "Claude Max plan" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "oauth_token" }, {})).toMatchObject({ kind: "plan", claudeAuth: "auto" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" }, {})).toEqual({ provider: "claude", kind: "cloud", label: "Amazon Bedrock", claudeAuth: "auto" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "third_party", apiProvider: "vertex" }, {})).toMatchObject({ kind: "cloud", label: "Google Vertex AI" });
    // Claude reports the stored Claude.ai login even when a gateway serves the requests.
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }, { ANTHROPIC_BASE_URL: "https://llm.corp.example/v1", ANTHROPIC_AUTH_TOKEN: "x" }))
      .toEqual({ provider: "claude", kind: "gateway", label: "company gateway (llm.corp.example)", claudeAuth: "auto" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "api_key" }, { ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toMatchObject({ kind: "api-key" });
    expect(classifyClaudeLogin({ loggedIn: false }, { CLAUDE_CODE_USE_FOUNDRY: "1" })).toMatchObject({ kind: "cloud", label: "Microsoft Foundry" });
    expect(classifyClaudeLogin({ loggedIn: false }, { CLAUDE_CODE_USE_BEDROCK: "0" })).toMatchObject({ kind: "signed-out" });
    expect(classifyClaudeLogin({ loggedIn: true, authMethod: "something_new" }, {})).toMatchObject({ kind: "unknown", claudeAuth: "auto" });
    expect(classifyClaudeLogin(undefined, {})).toMatchObject({ kind: "signed-out" });
  });

  it("reads gateway and cloud settings from Claude's settings files", async () => {
    const settings = path.join(directory, "settings.json");
    await writeFile(settings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_VERTEX: "1", IGNORED: 3 } }));
    const environment = claudeEffectiveEnvironment({ PATH: "/bin" }, [settings, path.join(directory, "missing.json")]);
    expect(environment).toMatchObject({ PATH: "/bin", ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_VERTEX: "1" });
    expect(environment.IGNORED).toBeUndefined();
  });

  it("asks the Claude CLI and reports a clear error when it cannot run", async () => {
    const executable = await fakeCli("claude", JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "team" }));
    await expect(detectAgentLogin("claude", executable, { PATH: process.env.PATH }, [])).resolves.toMatchObject({ kind: "plan", label: "Claude Team plan" });
    await expect(detectAgentLogin("claude", path.join(directory, "missing"), {}, [])).rejects.toThrow(/Could not run/);
    // A path relative to this folder still finds it, though it is run in the home folder.
    await expect(detectAgentLogin("claude", path.relative(process.cwd(), executable), { PATH: process.env.PATH }, [])).resolves.toMatchObject({ kind: "plan" });
  });

  it("asks from the home folder, so the repository's own settings don't change the answer", async () => {
    const executable = await fakeCli("claude", "", 0, "console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: process.cwd() }))");
    const login = await detectAgentLogin("claude", executable, { PATH: process.env.PATH }, []);
    expect(login.label).toBe(`Claude ${await realpath(homedir())} plan`);
    // A room that loads those settings signs in with what they say.
    expect((await detectAgentLogin("claude", executable, { PATH: process.env.PATH }, [], loginFolder(true))).label).toBe(`Claude ${await realpath(process.cwd())} plan`);
  });
});

describe("Claude status facts for the VS Code extension", () => {
  it("relays loggedIn and authMethod only when they have the right type", () => {
    expect(claudeStatusFields({ status: { loggedIn: true, authMethod: "api_key", subscriptionType: "max" }, output: "", exitCode: 0 })).toEqual({ claudeStatus: { loggedIn: true, authMethod: "api_key" } });
    expect(claudeStatusFields({ status: { loggedIn: "yes", authMethod: 3 }, output: "", exitCode: 1 })).toEqual({ claudeStatus: {} });
  });

  it("says why when the status is not a JSON object", () => {
    expect(claudeStatusFields({ status: undefined, output: "garbage", exitCode: 0 })).toEqual({ claudeStatusError: "Claude returned an unreadable authentication status" });
    expect(claudeStatusFields({ status: undefined, output: "  unknown command auth\n", exitCode: 2 })).toEqual({ claudeStatusError: "unknown command auth" });
    expect(claudeStatusFields({ status: undefined, output: "", exitCode: 2 })).toEqual({ claudeStatusError: "Claude exited with code 2" });
    expect(claudeStatusFields({ status: ["loggedIn"], output: "", exitCode: 0 })).toMatchObject({ claudeStatusError: expect.any(String) });
  });

  it("adds them to `multicode agent-login --agent claude` and leaves Codex's report as it was", async () => {
    // The plan consent is read from ~/.multicode: a temporary home, never the real one. os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
    vi.stubEnv("HOME", directory);
    vi.stubEnv("USERPROFILE", directory);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const report = async (agent: string, executable: string): Promise<Record<string, unknown>> => {
      write.mockClear();
      await agentLoginCommand({ agent, agentExecutable: executable });
      return JSON.parse(String(write.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    };

    const signedOut = await fakeCli("claude", JSON.stringify({ loggedIn: false, authMethod: "none" }), 1);
    const claude = await report("claude", signedOut);
    expect(Object.keys(claude).sort()).toEqual(["claudeStatus", "consented", "kind", "label", "provider"]);
    expect(claude).toMatchObject({ provider: "claude", kind: "signed-out", label: "not signed in", consented: false, claudeStatus: { loggedIn: false, authMethod: "none" } });

    const plan = await fakeCli("claude-plan", JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }));
    expect(await report("claude", plan)).toMatchObject({ kind: "plan", claudeAuth: "subscription", consented: false, consent: expect.any(Object), claudeStatus: { loggedIn: true, authMethod: "claude.ai" } });
    await rememberPlanConsent("claude", path.join(directory, ".multicode"));
    expect(await report("claude", plan)).toMatchObject({ kind: "plan", consented: true });

    const unreadable = await fakeCli("claude-old", "Unknown command: auth\n", 1);
    expect(await report("claude", unreadable)).toMatchObject({ kind: "signed-out", claudeStatusError: "Unknown command: auth" });

    const codex = await report("codex", await fakeCli("codex", "Logged in using an API key - sk-***\n"));
    expect(Object.keys(codex).sort()).toEqual(["consented", "kind", "label", "provider"]);
    expect(codex).toMatchObject({ provider: "codex", kind: "api-key", label: "OpenAI API key" });
  });
});

describe("Codex sign-in detection", () => {
  it("reads codex login status", async () => {
    expect(classifyCodexLogin("Logged in using ChatGPT", 0)).toEqual({ provider: "codex", kind: "plan", label: "ChatGPT plan" });
    expect(classifyCodexLogin("Logged in using an API key - sk-proj-***ABCDE", 0)).toMatchObject({ kind: "api-key", label: "OpenAI API key" });
    expect(classifyCodexLogin("Not logged in", 1)).toMatchObject({ kind: "signed-out" });
    expect(classifyCodexLogin("", 0)).toMatchObject({ kind: "unknown" });
    await expect(detectAgentLogin("codex", await fakeCli("codex", "Not logged in\n", 1))).resolves.toMatchObject({ kind: "signed-out" });
  });
});

describe("plan consent", () => {
  it("is remembered per agent", async () => {
    expect(await hasPlanConsent("claude", directory)).toBe(false);
    await rememberPlanConsent("claude", directory, new Date("2026-12-07T00:00:00Z"));
    expect(await hasPlanConsent("claude", directory)).toBe(true);
    expect(await hasPlanConsent("codex", directory)).toBe(false);
    expect(JSON.parse(await readFile(path.join(directory, "plan-consent.json"), "utf8"))).toEqual({ claude: { acceptedAt: "2026-12-07T00:00:00.000Z" } });
  });
});

describe("hosting preflight", () => {
  const plan = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" });

  it("starts right away with an API key, warning that it bills per token and how to use the plan", async () => {
    const executable = await fakeCli("claude", JSON.stringify({ loggedIn: true, authMethod: "api_key" }));
    const consent = vi.fn();
    const warned = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(preflightAgentAuthentication("claude", executable, undefined, consent, directory)).resolves.toBe("api-key");
      expect(warned.mock.calls.map(([line]) => String(line)).join("\n")).toMatch(/billed per token to your Anthropic API key.*unset ANTHROPIC_API_KEY or pass --claude-auth subscription/);
    } finally {
      warned.mockRestore();
    }
    expect(consent).not.toHaveBeenCalled();
  });

  it("asks once before using a Claude.ai plan and remembers the answer", async () => {
    const executable = await fakeCli("claude", plan);
    const consent = vi.fn(async () => true);
    await expect(preflightAgentAuthentication("claude", executable, undefined, consent, directory)).resolves.toBe("subscription");
    expect(consent).toHaveBeenCalledWith(expect.objectContaining({ title: "Host with your Claude Max plan?" }));
    await expect(preflightAgentAuthentication("claude", executable, undefined, consent, directory)).resolves.toBe("subscription");
    expect(consent).toHaveBeenCalledTimes(1);
  });

  it("refuses a Claude.ai plan it cannot ask about, and stops when the host declines", async () => {
    const executable = await fakeCli("claude", plan);
    await expect(preflightAgentAuthentication("claude", executable, undefined, async () => undefined, directory)).rejects.toThrow(/--claude-auth subscription/);
    await expect(preflightAgentAuthentication("claude", executable, undefined, async () => false, directory)).rejects.toThrow(/cancelled/);
    expect(await hasPlanConsent("claude", directory)).toBe(false);
  });

  it("stops with sign-in instructions when Claude is signed out", async () => {
    const executable = await fakeCli("claude", JSON.stringify({ loggedIn: false, authMethod: "none" }));
    await expect(preflightAgentAuthentication("claude", executable, undefined, vi.fn(), directory)).rejects.toThrow(/claude auth login/);
  });

  it("only warns about a ChatGPT plan when no one can be asked, and never blocks a signed-out Codex", async () => {
    const chatgpt = await fakeCli("codex", "Logged in using ChatGPT\n");
    await expect(preflightAgentAuthentication("codex", chatgpt, undefined, async () => undefined, directory)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("ChatGPT plan"));
    await expect(preflightAgentAuthentication("codex", chatgpt, undefined, async () => false, directory)).rejects.toThrow(/cancelled/);
    const signedOut = await fakeCli("codex-signed-out", "Not logged in\n", 1);
    await expect(preflightAgentAuthentication("codex", signedOut, undefined, vi.fn(), directory)).resolves.toBeUndefined();
  });

  it("uses an explicit mode without asking", async () => {
    const executable = await fakeCli("claude", plan);
    const consent = vi.fn();
    await expect(preflightAgentAuthentication("claude", executable, "subscription", consent, directory)).resolves.toBe("subscription");
    vi.stubEnv("MULTICODE_CLAUDE_AUTH", "auto");
    await expect(preflightAgentAuthentication("claude", executable, undefined, consent, directory)).resolves.toBe("auto");
    expect(consent).not.toHaveBeenCalled();
  });
});
