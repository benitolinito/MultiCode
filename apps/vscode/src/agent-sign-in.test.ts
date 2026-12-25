import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, OutputChannel } from "vscode";
import { AgentSignIn, agentLoginFailure, loginBilling, claudeAuthStatus, claudeHasConsoleLogin, claudeSubscriptionProblem } from "./agent-sign-in.js";
import { type AgentCredentials, MultiCodeCli } from "./cli.js";

const { settings, showWarningMessage, showErrorMessage, createTerminal, openExternal, executeCommand } = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  showWarningMessage: vi.fn((..._args: unknown[]) => Promise.resolve<string | undefined>(undefined)),
  showErrorMessage: vi.fn((..._args: unknown[]) => Promise.resolve<string | undefined>(undefined)),
  createTerminal: vi.fn((..._args: unknown[]) => ({ show: () => undefined })),
  openExternal: vi.fn(),
  executeCommand: vi.fn(),
}));

vi.mock("vscode", () => ({
  ConfigurationTarget: { Global: 1 },
  Uri: { parse: (value: string) => value },
  env: { openExternal },
  commands: { executeCommand },
  window: {
    showWarningMessage,
    showErrorMessage,
    showInformationMessage: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
    showQuickPick: () => Promise.resolve(undefined),
    createTerminal,
  },
  workspace: {
    getConfiguration: () => ({
      inspect: (key: string) => ({ globalValue: settings.get(key) }),
      update: () => Promise.resolve(),
    }),
  },
}));

describe("Claude status from `multicode agent-login`", () => {
  it("keeps only fields of the right type", () => {
    expect(claudeAuthStatus({ claudeStatus: { loggedIn: true, authMethod: "claude.ai", extra: 1 } })).toEqual({ loggedIn: true, authMethod: "claude.ai" });
    expect(claudeAuthStatus({ claudeStatus: { loggedIn: "yes", authMethod: 7 } })).toEqual({});
  });

  it("is unverified, with the CLI's reason, when Claude's status could not be read", () => {
    expect(() => claudeAuthStatus({ claudeStatusError: "Claude exited with code 2" })).toThrow("Claude exited with code 2");
  });

  it("is unverified, saying why, when the CLI is too old to relay it", () => {
    expect(() => claudeAuthStatus({})).toThrow(/too old to report it/);
    expect(() => claudeAuthStatus({ claudeStatus: ["loggedIn"] })).toThrow(/too old to report it/);
  });

  it("finds an API-billed Console login for API-key mode", () => {
    expect(claudeHasConsoleLogin({ loggedIn: true, authMethod: "api_key" })).toBe(true);
    expect(claudeHasConsoleLogin({ loggedIn: true, authMethod: "claude.ai" })).toBe(false);
    expect(claudeHasConsoleLogin({ loggedIn: false, authMethod: "api_key" })).toBe(false);
    expect(claudeHasConsoleLogin(undefined)).toBe(false);
  });

  it("rules out a Claude.ai host only when signed out or on an API key", () => {
    expect(claudeSubscriptionProblem(undefined)).toBeUndefined();
    expect(claudeSubscriptionProblem({ loggedIn: true, authMethod: "claude.ai" })).toBeUndefined();
    expect(claudeSubscriptionProblem({ loggedIn: true })).toBeUndefined();
    expect(claudeSubscriptionProblem({ loggedIn: false, authMethod: "none" })).toBe("signed-out");
    expect(claudeSubscriptionProblem({ authMethod: "claude.ai" })).toBe("signed-out");
    expect(claudeSubscriptionProblem({ loggedIn: true, authMethod: "api_key" })).toBe("api-key");
  });
});

describe("agent-login failures in VS Code", () => {
  it("names the executable setting where the CLI names --agent-executable", () => {
    expect(agentLoginFailure("claude", "Could not run claude (ENOENT). Install it or pass --agent-executable."))
      .toBe("Could not run claude (ENOENT). Install Claude Code, or set multicode.claudeExecutable in your User settings to the full path of its executable.");
    expect(agentLoginFailure("codex", "Could not run C:\\tools\\codex.cmd (EINVAL). Install it or pass --agent-executable."))
      .toBe("Could not run C:\\tools\\codex.cmd (EINVAL). Install Codex, or set multicode.codexExecutable in your User settings to the full path of its executable.");
  });

  it("leaves other failures as the CLI wrote them", () => {
    expect(agentLoginFailure("claude", "claude did not answer within 10s")).toBe("claude did not answer within 10s");
    expect(agentLoginFailure("claude", "")).toBe("");
  });
});

describe("fixed Claude authentication checks", () => {
  let directory: string;
  let config: string;
  /** Where the sign-in terminal finds an agent; undefined when it isn't on PATH. */
  const agentProgram = vi.fn((provider: string, _configured?: string): string | undefined => `/usr/bin/${provider}`);
  let environment: ReturnType<typeof vi.fn<(credentials?: AgentCredentials) => NodeJS.ProcessEnv>>;

  /** A stand-in MultiCode CLI: records its arguments and pid, then prints `report`, fails as the CLI does with `fail`, or never answers. */
  async function fakeCli(behaviour: { report?: unknown; hang?: boolean; fail?: string; unknown?: string }) {
    await writeFile(config, JSON.stringify(behaviour));
    environment = vi.fn((_credentials?: AgentCredentials) => ({ ...process.env }));
    // The real run(), so the timeout and output limits under test are MultiCodeCli's own.
    const cli = { command: () => ({ executable: process.execPath, prefixArgs: [path.join(directory, "cli.cjs"), config] }), environment, run: MultiCodeCli.prototype.run, agentProgram } as unknown as MultiCodeCli;
    const context = { secrets: { get: () => Promise.resolve(undefined) } } as unknown as ExtensionContext;
    const output = { appendLine: () => undefined } as unknown as OutputChannel;
    return new AgentSignIn(context, cli, output, () => directory, 1_000);
  }

  const calls = async () => (await readFile(`${config}.calls`, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; pid: number });

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "multicode-sign-in-"));
    config = path.join(directory, "behaviour.json");
    await writeFile(path.join(directory, "cli.cjs"), [
      "const fs = require('node:fs');",
      "const [config, ...args] = process.argv.slice(2);",
      "fs.appendFileSync(`${config}.calls`, JSON.stringify({ args, pid: process.pid }) + '\\n');",
      "const behaviour = JSON.parse(fs.readFileSync(config, 'utf8'));",
      "if (behaviour.hang) setInterval(() => undefined, 1000);",
      "else if (args.includes(behaviour.unknown)) { process.stderr.write(`error: unknown option '${behaviour.unknown}'\\n`); process.exitCode = 1; }",
      "else if (behaviour.fail) { process.stderr.write(`\\u001b[31m✗ Error\\u001b[39m ${behaviour.fail}\\n`); process.exitCode = 1; }",
      "else process.stdout.write(JSON.stringify(behaviour.report) + '\\n');",
    ].join("\n"));
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    settings.clear();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    // Windows keeps a stopped process's working folder locked for a moment after it exits.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const report = (claudeStatus?: unknown) => ({ kind: "unknown", label: "unverified sign-in", consented: false, ...(claudeStatus ? { claudeStatus } : {}) });

  describe("API-key mode", () => {
    beforeEach(() => { settings.set("claudeAuthentication", "apiKey"); });

    it("uses a Console login without asking for a key, checked through the CLI with a fixed-mode environment", async () => {
      const signIn = await fakeCli({ report: report({ loggedIn: true, authMethod: "api_key" }) });
      await expect(signIn.prepareHost("claude", "/opt/claude")).resolves.toEqual({ claudeAuth: "api-key", credentials: {}, billing: { label: "Anthropic API key", metered: true } });
      expect(showWarningMessage).not.toHaveBeenCalled();
      expect((await calls())[0]?.args).toEqual(["agent-login", "--agent", "claude", "--agent-executable", "/opt/claude"]);
      expect(environment).toHaveBeenCalledWith({ passThrough: false });
    });

    it("checks the sign-in the room's project settings give, and without them where the CLI is too old to", async () => {
      for (const unknown of [undefined, "--claude-project-settings"]) {
        await rm(`${config}.calls`, { force: true });
        const signIn = await fakeCli({ report: report({ loggedIn: true, authMethod: "api_key" }), ...(unknown ? { unknown } : {}) });
        await expect(signIn.prepareHost("claude", undefined, true)).resolves.toMatchObject({ claudeAuth: "api-key" });
        expect((await calls()).map(({ args }) => args.includes("--claude-project-settings"))).toEqual(unknown ? [true, false] : [true]);
      }
    });

    it("asks for a key when Claude is on a plan, signed out, or could not be checked", async () => {
      for (const behaviour of [{ report: report({ loggedIn: true, authMethod: "claude.ai" }) }, { report: report({ loggedIn: false }) }, { report: report() }]) {
        showWarningMessage.mockClear();
        const signIn = await fakeCli(behaviour);
        await expect(signIn.prepareHost("claude", undefined)).resolves.toBeUndefined();
        expect(showWarningMessage).toHaveBeenCalledWith("MultiCode needs an Anthropic API key to host Claude.", expect.anything(), "Sign In to Claude CLI", "Enter API Key");
      }
    });
  });

  describe("Claude.ai plan mode", () => {
    beforeEach(() => { settings.set("claudeAuthentication", "subscription"); });

    it("hosts after the usual confirmation when Claude is signed in with a plan", async () => {
      showWarningMessage.mockResolvedValueOnce("Host Room");
      const signIn = await fakeCli({ report: report({ loggedIn: true, authMethod: "claude.ai" }) });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "subscription", credentials: {}, billing: { label: "Claude.ai plan", metered: false } });
      expect(showWarningMessage).toHaveBeenCalledTimes(1);
      expect(showErrorMessage).not.toHaveBeenCalled();
      expect(environment).toHaveBeenCalledWith({ passThrough: false });
    });

    it("names the plan it hosts with", async () => {
      showWarningMessage.mockResolvedValueOnce("Host Room");
      const signIn = await fakeCli({ report: { kind: "plan", label: "Claude Max plan", consented: true, claudeStatus: { loggedIn: true, authMethod: "claude.ai" } } });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "subscription", credentials: {}, billing: { label: "Claude Max plan", metered: false } });
    });

    it("stops when Claude is signed out, and offers the sign-in terminal", async () => {
      showErrorMessage.mockResolvedValueOnce("Open Sign-In Terminal");
      const signIn = await fakeCli({ report: report({ loggedIn: false, authMethod: "none" }) });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toBeUndefined();
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/not signed in/), "Open Sign-In Terminal");
      expect(createTerminal).toHaveBeenCalledWith(expect.objectContaining({ shellPath: "/usr/bin/claude", shellArgs: ["auth", "login"], cwd: homedir() }));
    });

    it("stops when Claude resolved an API key", async () => {
      const signIn = await fakeCli({ report: report({ loggedIn: true, authMethod: "api_key" }) });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toBeUndefined();
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/resolved an API key/), "Open Sign-In Terminal", "Select Authentication");
      expect(showWarningMessage).not.toHaveBeenCalled();
    });

    it("lets the host continue unverified when the CLI is too old to report Claude's status", async () => {
      showWarningMessage.mockResolvedValueOnce("Continue").mockResolvedValueOnce("Host Room");
      const signIn = await fakeCli({ report: report() });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "subscription", credentials: {}, billing: { label: "Claude.ai plan", metered: false } });
      expect(showWarningMessage).toHaveBeenNthCalledWith(1, expect.stringMatching(/^MultiCode could not verify the local Claude login: .*too old/), expect.anything(), "Continue", "Open Sign-In Terminal");
    });

    it("stops a CLI that never answers and reports it as unverified", async () => {
      const signIn = await fakeCli({ hang: true });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toBeUndefined();
      expect(showWarningMessage).toHaveBeenCalledWith("MultiCode could not verify the local Claude login: MultiCode did not answer within 1s", expect.anything(), "Continue", "Open Sign-In Terminal");
      const pid = (await calls())[0]?.pid ?? 0;
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    });
  });

  describe("an agent that can't be run", () => {
    const missing = (name: string) => ({ fail: `Could not run ${name} (ENOENT). Install it or pass --agent-executable.` });

    it.each(["auto", "apiKey", "subscription"])("says Claude Code isn't installed, whatever the sign-in setting (%s), and asks nothing else", async (authentication) => {
      settings.set("claudeAuthentication", authentication);
      const signIn = await fakeCli(missing("claude"));
      await expect(signIn.prepareHost("claude", undefined)).resolves.toBeUndefined();
      expect(showErrorMessage).toHaveBeenCalledExactlyOnceWith("Claude Code isn't installed, or VS Code can't find it. Install it and restart VS Code, or set multicode.claudeExecutable to its full path.", "Install Claude Code", "Open Settings");
      expect(showWarningMessage).not.toHaveBeenCalled();
    });

    it("stops for a missing Codex too, and opens its install page or the setting", async () => {
      showErrorMessage.mockResolvedValueOnce("Install Codex").mockResolvedValueOnce("Open Settings");
      const signIn = await fakeCli(missing("codex"));
      await expect(signIn.prepareHost("codex", undefined)).resolves.toBeUndefined();
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/^Codex isn't installed/), "Install Codex", "Open Settings");
      await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://github.com/openai/codex"));
      await signIn.prepareHost("codex", undefined);
      await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledWith("workbench.action.openSettings", "multicode.codexExecutable"));
    });

    it("names the file when a setting points at one that can't run", async () => {
      const signIn = await fakeCli(missing("/opt/codex"));
      await expect(signIn.prepareHost("codex", "/opt/codex")).resolves.toBeUndefined();
      expect(showErrorMessage).toHaveBeenCalledWith("Could not run /opt/codex (ENOENT). Install Codex, or set multicode.codexExecutable in your User settings to the full path of its executable.", "Install Codex", "Open Settings");
    });

    it.each(["claude", "codex"] as const)("opens no sign-in terminal for a %s that isn't on PATH", async (provider) => {
      settings.delete("claudeAuthentication");
      const signIn = await fakeCli({ report: { kind: "signed-out", label: "not signed in", consented: false } });
      showWarningMessage.mockResolvedValueOnce(provider === "claude" ? "Sign In to Claude CLI" : "Sign In to Codex");
      agentProgram.mockReturnValueOnce(undefined);
      await expect(signIn.prepareHost(provider, undefined)).resolves.toBeUndefined();
      expect(createTerminal).not.toHaveBeenCalled();
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("isn't installed, or VS Code can't find it"), expect.any(String), "Open Settings");

      showWarningMessage.mockResolvedValueOnce(provider === "claude" ? "Sign In to Claude CLI" : "Sign In to Codex");
      await signIn.prepareHost(provider, undefined);
      expect(createTerminal).toHaveBeenCalledWith(expect.objectContaining({ shellPath: `/usr/bin/${provider}`, cwd: homedir() }));
    });

    it("still hosts with a Codex whose sign-in couldn't be read", async () => {
      const signIn = await fakeCli({ fail: "codex did not answer within 10s" });
      await expect(signIn.prepareHost("codex", undefined)).resolves.toEqual({ credentials: {} });
      expect(showErrorMessage).not.toHaveBeenCalled();
    });
  });

  describe("detect mode", () => {
    beforeEach(() => { settings.delete("claudeAuthentication"); });

    it("says when the room will bill an API key per token, and offers the plan", async () => {
      const signIn = await fakeCli({ report: { kind: "api-key", label: "Anthropic API key (ANTHROPIC_API_KEY)", claudeAuth: "api-key", consented: false } });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "api-key", credentials: {}, billing: { label: "Anthropic API key (ANTHROPIC_API_KEY)", metered: true } });
      expect(showWarningMessage).toHaveBeenCalledWith("This room bills your Anthropic API key (ANTHROPIC_API_KEY) per token, not a Claude.ai plan.", "Use My Claude Plan", "Keep Using It");
    });

    it("hosts on a plan the host agreed to without a word about billing", async () => {
      const signIn = await fakeCli({ report: { kind: "plan", label: "Claude Enterprise plan", claudeAuth: "subscription", consented: true } });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "subscription", credentials: {}, billing: { label: "Claude Enterprise plan", metered: false } });
      expect(showWarningMessage).not.toHaveBeenCalled();
    });
  });
});

describe("loginBilling", () => {
  it("calls a plan a plan, and everything else per token; says nothing when it couldn't tell", () => {
    expect(loginBilling({ kind: "plan", label: "ChatGPT plan" })).toEqual({ label: "ChatGPT plan", metered: false });
    expect(loginBilling({ kind: "cloud", label: "Amazon Bedrock" })).toEqual({ label: "Amazon Bedrock", metered: true });
    expect(loginBilling({ kind: "gateway", label: "company gateway (llm.example.com)" })).toEqual({ label: "company gateway (llm.example.com)", metered: true });
    expect(loginBilling({ kind: "unknown", label: "unverified sign-in" })).toBeUndefined();
    expect(loginBilling({ kind: "signed-out", label: "not signed in" })).toBeUndefined();
  });
});
