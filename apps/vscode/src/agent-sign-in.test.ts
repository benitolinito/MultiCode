import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, OutputChannel } from "vscode";
import { AgentSignIn, claudeAuthStatus, claudeHasConsoleLogin, claudeSubscriptionProblem } from "./agent-sign-in.js";
import type { AgentCredentials, MultiCodeCli } from "./cli.js";

const { settings, showWarningMessage, showErrorMessage, createTerminal } = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  showWarningMessage: vi.fn((..._args: unknown[]) => Promise.resolve<string | undefined>(undefined)),
  showErrorMessage: vi.fn((..._args: unknown[]) => Promise.resolve<string | undefined>(undefined)),
  createTerminal: vi.fn((..._args: unknown[]) => ({ show: () => undefined })),
}));

vi.mock("vscode", () => ({
  ConfigurationTarget: { Global: 1 },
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
      get: (key: string, fallback?: unknown) => settings.has(key) ? settings.get(key) : fallback,
      inspect: () => undefined,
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

describe("fixed Claude authentication checks", () => {
  let directory: string;
  let config: string;
  let environment: ReturnType<typeof vi.fn<(credentials?: AgentCredentials) => NodeJS.ProcessEnv>>;

  /** A stand-in MultiCode CLI: records its arguments and pid, then prints `report` or never answers. */
  async function fakeCli(behaviour: { report?: unknown; hang?: boolean }) {
    await writeFile(config, JSON.stringify(behaviour));
    environment = vi.fn((_credentials?: AgentCredentials) => ({ ...process.env }));
    const cli = { command: () => ({ executable: process.execPath, prefixArgs: [path.join(directory, "cli.cjs"), config] }), environment } as unknown as MultiCodeCli;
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
      "if (behaviour.hang) setInterval(() => undefined, 1000); else process.stdout.write(JSON.stringify(behaviour.report) + '\\n');",
    ].join("\n"));
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    settings.clear();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  const report = (claudeStatus?: unknown) => ({ kind: "unknown", label: "unverified sign-in", consented: false, ...(claudeStatus ? { claudeStatus } : {}) });

  describe("API-key mode", () => {
    beforeEach(() => { settings.set("claudeAuthentication", "apiKey"); });

    it("uses a Console login without asking for a key, checked through the CLI with a fixed-mode environment", async () => {
      const signIn = await fakeCli({ report: report({ loggedIn: true, authMethod: "api_key" }) });
      await expect(signIn.prepareHost("claude", "/opt/claude")).resolves.toEqual({ claudeAuth: "api-key", credentials: {} });
      expect(showWarningMessage).not.toHaveBeenCalled();
      expect((await calls())[0]?.args).toEqual(["agent-login", "--agent", "claude", "--agent-executable", "/opt/claude"]);
      expect(environment).toHaveBeenCalledWith({ passThrough: false });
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
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "subscription", credentials: {} });
      expect(showWarningMessage).toHaveBeenCalledTimes(1);
      expect(showErrorMessage).not.toHaveBeenCalled();
      expect(environment).toHaveBeenCalledWith({ passThrough: false });
    });

    it("stops when Claude is signed out, and offers the sign-in terminal", async () => {
      showErrorMessage.mockResolvedValueOnce("Open Sign-In Terminal");
      const signIn = await fakeCli({ report: report({ loggedIn: false, authMethod: "none" }) });
      await expect(signIn.prepareHost("claude", undefined)).resolves.toBeUndefined();
      expect(showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/not signed in/), "Open Sign-In Terminal");
      expect(createTerminal).toHaveBeenCalledWith(expect.objectContaining({ shellPath: "claude", shellArgs: ["auth", "login"] }));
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
      await expect(signIn.prepareHost("claude", undefined)).resolves.toEqual({ claudeAuth: "subscription", credentials: {} });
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
});
