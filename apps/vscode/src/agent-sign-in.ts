import { spawn } from "node:child_process";
import * as vscode from "vscode";
import type { AgentProvider } from "@multicode/protocol";
import type { AgentCredentials, MultiCodeCli } from "./cli.js";

/**
 * How the host's agent is signed in, and so who pays for every teammate's
 * prompt. Before a room starts this finds out (asking only when it must), and
 * returns the credentials for that one launch. Keys live in SecretStorage and
 * are never kept on the controller.
 */

export type ClaudeAuthentication = "auto" | "subscription" | "apiKey";
export type ClaudeAuthArgument = "api-key" | "subscription" | "auto";

/** What the host process needs to start: its `--claude-auth` value (Claude only) and its credentials. */
export interface HostLaunch {
  claudeAuth?: ClaudeAuthArgument;
  credentials: AgentCredentials;
}

/** `multicode agent-login` output: how the agent CLI is signed in. */
interface AgentLoginReport {
  kind: "api-key" | "cloud" | "gateway" | "plan" | "signed-out" | "unknown";
  label: string;
  claudeAuth?: ClaudeAuthArgument;
  consented: boolean;
  consent?: { title: string; detail: string };
}

const claudeApiKeySecret = "multicode.claude-api-key";
const claudeAuthenticationMigrationKey = "multicode.claude-authentication-migrated.v1";
const claudeSubscriptionWarning = "Teammates' prompts will run on your Claude account and count against its usage limits. Anthropic doesn't allow third-party tools to use Claude.ai sign-in without its approval, so check this is allowed for your account. An Anthropic API key avoids both.";

/** How the status bar describes a Claude host's billing. */
export function claudeAuthLabel(claudeAuth: ClaudeAuthArgument | undefined): string {
  return claudeAuth === "api-key" ? "Anthropic API key" : claudeAuth === "subscription" ? "Claude.ai plan" : "the Claude CLI's own sign-in";
}

export class AgentSignIn {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly cli: MultiCodeCli,
    private readonly output: vscode.OutputChannel,
    private readonly workspaceDirectory: () => string,
  ) {}

  /** Checks the agent's sign-in before hosting. Undefined means the host backed out or must sign in first. */
  async prepareHost(provider: AgentProvider, configuredExecutable: string | undefined): Promise<HostLaunch | undefined> {
    if (provider === "codex") return await this.prepareCodex(configuredExecutable) ? { credentials: {} } : undefined;
    return this.prepareClaude(configuredExecutable);
  }

  /** The `--claude-auth` arguments and credentials `multicode doctor` should check with. */
  async doctorLaunch(provider: AgentProvider): Promise<{ args: string[]; credentials: AgentCredentials }> {
    if (provider !== "claude") return { args: [], credentials: {} };
    const authentication = this.configuredAuthentication();
    let credentials: AgentCredentials = {};
    if (authentication === "apiKey") credentials = this.withKey(await this.existingClaudeApiKey());
    if (authentication === "auto") {
      // A key stored in VS Code wins; otherwise detection should see the environment Claude would run with.
      const stored = await this.storedClaudeApiKey();
      credentials = stored ? { claudeApiKey: stored } : { passThrough: true };
    }
    const args = authentication !== "auto" || credentials.claudeApiKey ? ["--claude-auth", authentication === "subscription" ? "subscription" : "api-key"] : [];
    return { args, credentials };
  }

  async configureClaudeApiKey(): Promise<boolean> {
    const value = await vscode.window.showInputBox({
      title: "Configure Claude API Key",
      prompt: "Enter an Anthropic API key. It is stored in VS Code SecretStorage and only injected into the local host process.",
      password: true,
      ignoreFocusOut: true,
    });
    if (!value?.trim()) return false;
    await this.context.secrets.store(claudeApiKeySecret, value.trim());
    await vscode.workspace.getConfiguration("multicode").update("claudeAuthentication", "apiKey", vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage("Claude API key stored securely for local MultiCode hosting.");
    return true;
  }

  async selectClaudeAuthentication(): Promise<void> {
    const current = this.configuredAuthentication();
    const options = [
      { label: "Detect automatically", description: "Recommended. Use however the Claude CLI is signed in; ask before using a Claude.ai plan", value: "auto" as const },
      { label: "Anthropic API key", description: "ANTHROPIC_API_KEY, the Claude CLI's Console login, or a key stored in VS Code", value: "apiKey" as const },
      { label: "Claude.ai plan", description: "The Pro, Max, Team, or Enterprise plan signed in through the Claude CLI", value: "subscription" as const },
    ];
    options.sort((left, right) => Number(right.value === current) - Number(left.value === current));
    const selected = await vscode.window.showQuickPick(options, { placeHolder: "Choose how MultiCode authenticates Claude", ignoreFocusOut: true });
    if (!selected) return;
    if (selected.value === "subscription") {
      const proceed = await vscode.window.showWarningMessage("Host Claude rooms with your Claude.ai plan?", { modal: true, detail: claudeSubscriptionWarning }, "Use My Plan");
      if (proceed !== "Use My Plan") return;
    }

    await vscode.workspace.getConfiguration("multicode").update("claudeAuthentication", selected.value, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(
      selected.value === "auto" ? "MultiCode will use however the Claude CLI is signed in, and ask before using a Claude.ai plan."
        : selected.value === "subscription" ? "MultiCode will use the Claude.ai plan signed in through the Claude CLI."
        : "MultiCode will use an Anthropic API key: one stored in VS Code, ANTHROPIC_API_KEY, or the Claude CLI's Console login.",
    );
  }

  async forgetClaudeApiKey(): Promise<void> {
    await this.context.secrets.delete(claudeApiKeySecret);
    void vscode.window.showInformationMessage("MultiCode's stored Anthropic API key was removed.");
  }

  /** Earlier versions implied API-key billing by storing a key; make that choice explicit once. */
  async migrateClaudeAuthentication(): Promise<void> {
    if (this.context.globalState.get<boolean>(claudeAuthenticationMigrationKey)) return;
    const config = vscode.workspace.getConfiguration("multicode");
    const inspected = config.inspect<ClaudeAuthentication>("claudeAuthentication");
    const explicitlyConfigured = inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
    if (!explicitlyConfigured && await this.storedClaudeApiKey()) {
      await config.update("claudeAuthentication", "apiKey", vscode.ConfigurationTarget.Global);
    }
    await this.context.globalState.update(claudeAuthenticationMigrationKey, true);
  }

  private configuredAuthentication(): ClaudeAuthentication {
    return vscode.workspace.getConfiguration("multicode").get<ClaudeAuthentication>("claudeAuthentication", "auto");
  }

  private storedClaudeApiKey(): Thenable<string | undefined> {
    return this.context.secrets.get(claudeApiKeySecret);
  }

  /** A key stored in SecretStorage, or ANTHROPIC_API_KEY from the environment VS Code started with. */
  private async existingClaudeApiKey(): Promise<string | undefined> {
    return await this.storedClaudeApiKey() ?? (process.env.ANTHROPIC_API_KEY?.trim() || undefined);
  }

  private withKey(key: string | undefined): AgentCredentials {
    return key ? { claudeApiKey: key } : {};
  }

  /** Ask for a key to keep in SecretStorage; the launch uses it when one was entered. */
  private async enterApiKey(): Promise<HostLaunch | undefined> {
    if (!await this.configureClaudeApiKey()) return undefined;
    const key = await this.storedClaudeApiKey();
    return key ? { claudeAuth: "api-key", credentials: { claudeApiKey: key } } : undefined;
  }

  /** Asks the MultiCode CLI how the agent CLI is signed in; with acceptPlan, also records the host's consent. */
  private agentLogin(provider: AgentProvider, executable: string | undefined, acceptPlan = false): Promise<AgentLoginReport> {
    const command = this.cli.command();
    const args = [...command.prefixArgs, "agent-login", "--agent", provider, ...(executable ? ["--agent-executable", executable] : []), ...(acceptPlan ? ["--accept-plan"] : [])];
    return new Promise((resolve, reject) => {
      const child = spawn(command.executable, args, { cwd: this.workspaceDirectory(), env: this.cli.environment({ passThrough: true }) });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGTERM"), 20_000);
      child.stdout.on("data", (data: Buffer) => { if (stdout.length < 64 * 1024) stdout += data.toString(); });
      child.stderr.on("data", (data: Buffer) => { if (stderr.length < 8 * 1024) stderr += data.toString(); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timer);
        const line = stdout.trim().split("\n").at(-1) ?? "";
        try {
          const report = JSON.parse(line) as AgentLoginReport;
          if (code === 0 && typeof report.kind === "string" && typeof report.label === "string") { resolve(report); return; }
        } catch { /* Report the CLI's error below. */ }
        reject(new Error(stderr.replace(/\u001B\[[0-9;]*m/g, "").replace(/^\s*✗\s*Error\s*/, "").trim() || `MultiCode exited with code ${code ?? "unknown"}`));
      });
    });
  }

  /**
   * Detect mode follows the Claude CLI's own sign-in: an API key, cloud
   * provider, or gateway starts right away, and a Claude.ai plan needs the
   * host's one-time agreement. A fixed choice in settings skips detection.
   */
  private async prepareClaude(configuredExecutable: string | undefined): Promise<HostLaunch | undefined> {
    const executable = configuredExecutable || "claude";
    const authentication = this.configuredAuthentication();
    if (authentication === "apiKey") {
      const key = await this.prepareClaudeApiKey(executable);
      return key ? { claudeAuth: "api-key", credentials: this.withKey(key.key) } : undefined;
    }
    if (authentication === "subscription") return await this.prepareClaudeSubscription(executable) ? { claudeAuth: "subscription", credentials: {} } : undefined;

    const storedKey = await this.storedClaudeApiKey();
    if (storedKey) return { claudeAuth: "api-key", credentials: { claudeApiKey: storedKey } };

    let login: AgentLoginReport;
    try {
      login = await this.agentLogin("claude", configuredExecutable);
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not check how Claude is signed in: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    this.output.appendLine(`Claude sign-in: ${login.label}`);

    if (login.kind === "signed-out") {
      const choice = await vscode.window.showWarningMessage(
        "Claude isn't signed in on this machine.",
        { modal: true, detail: "Sign the Claude CLI in, start VS Code with ANTHROPIC_API_KEY set, or enter a key for MultiCode to keep in VS Code SecretStorage." },
        "Sign In to Claude CLI",
        "Enter API Key",
      );
      if (choice === "Sign In to Claude CLI") this.openClaudeSignInTerminal(executable);
      return choice === "Enter API Key" ? this.enterApiKey() : undefined;
    }

    if (login.kind === "plan" && !login.consented) {
      const choice = await vscode.window.showWarningMessage(
        login.consent?.title ?? `Host with your ${login.label}?`,
        { modal: true, detail: `${login.consent?.detail ?? claudeSubscriptionWarning}\n\nMultiCode remembers your answer.` },
        "Host with My Plan",
        "Use an API Key",
      );
      if (choice === "Use an API Key") return this.enterApiKey();
      if (choice !== "Host with My Plan") return undefined;
      await this.agentLogin("claude", configuredExecutable, true).catch(() => undefined);
    }

    const claudeAuth = login.claudeAuth ?? "auto";
    if (claudeAuth === "api-key") return { claudeAuth, credentials: this.withKey(await this.existingClaudeApiKey()) };
    if (claudeAuth === "auto") return { claudeAuth, credentials: { passThrough: true } };
    return { claudeAuth, credentials: {} };
  }

  /** Codex is never blocked: a signed-out CLI may still use a custom model provider. */
  private async prepareCodex(configuredExecutable: string | undefined): Promise<boolean> {
    let login: AgentLoginReport;
    try {
      login = await this.agentLogin("codex", configuredExecutable);
    } catch (error) {
      this.output.appendLine(`Could not check how Codex is signed in: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
    this.output.appendLine(`Codex sign-in: ${login.label}`);
    if (login.kind === "signed-out") {
      const choice = await vscode.window.showWarningMessage(
        "Codex isn't signed in on this machine.",
        { modal: true, detail: "Sign in with `codex login`, or host anyway if Codex is set up with another model provider." },
        "Sign In to Codex",
        "Host Anyway",
      );
      if (choice === "Sign In to Codex") {
        const terminal = vscode.window.createTerminal({ name: "Codex Sign In", shellPath: configuredExecutable || "codex", shellArgs: ["login"], env: this.cli.environment() });
        terminal.show();
      }
      return choice === "Host Anyway";
    }
    if (login.kind === "plan" && !login.consented) {
      const choice = await vscode.window.showWarningMessage(
        login.consent?.title ?? `Host with your ${login.label}?`,
        { modal: true, detail: `${login.consent?.detail ?? "Teammates' prompts will count against your plan's usage limits."}\n\nMultiCode remembers your answer.` },
        "Host with My Plan",
      );
      if (choice !== "Host with My Plan") return false;
      await this.agentLogin("codex", configuredExecutable, true).catch(() => undefined);
    }
    return true;
  }

  /**
   * Finds API-billed Claude credentials without asking when possible: a stored
   * key, ANTHROPIC_API_KEY, or a Claude CLI signed in with an Anthropic Console
   * account (no key to pass, then). The user is asked for a key only when none
   * of those exist. Undefined means hosting should not start.
   */
  private async prepareClaudeApiKey(executable: string): Promise<{ key?: string } | undefined> {
    const existing = await this.existingClaudeApiKey();
    if (existing) return { key: existing };
    const status = await this.readClaudeAuthStatus(executable).catch(() => undefined);
    if (status?.loggedIn === true && status.authMethod === "api_key") return {};
    const choice = await vscode.window.showWarningMessage(
      "MultiCode needs an Anthropic API key to host Claude.",
      { modal: true, detail: "Sign the Claude CLI in with an Anthropic Console account, start VS Code with ANTHROPIC_API_KEY set, or enter a key for MultiCode to keep in VS Code SecretStorage." },
      "Sign In to Claude CLI",
      "Enter API Key",
    );
    if (choice === "Sign In to Claude CLI") { this.openClaudeSignInTerminal(executable); return undefined; }
    if (choice !== "Enter API Key" || !await this.configureClaudeApiKey()) return undefined;
    const key = await this.storedClaudeApiKey();
    return key ? { key } : undefined;
  }

  private async prepareClaudeSubscription(executable: string): Promise<boolean> {
    let status: { loggedIn?: boolean; authMethod?: string } | undefined;
    try {
      status = await this.readClaudeAuthStatus(executable);
    } catch (error) {
      const selection = await vscode.window.showWarningMessage(
        `MultiCode could not verify the local Claude login: ${error instanceof Error ? error.message : String(error)}`,
        { modal: true, detail: "You can continue and let the Agent SDK validate the login, or open a terminal to sign in first." },
        "Continue",
        "Open Sign-In Terminal",
      );
      if (selection === "Open Sign-In Terminal") this.openClaudeSignInTerminal(executable);
      if (selection !== "Continue") return false;
    }

    if (status && status.loggedIn !== true) {
      const selection = await vscode.window.showErrorMessage("Claude is not signed in on this machine. Sign in before hosting with your subscription.", "Open Sign-In Terminal");
      if (selection === "Open Sign-In Terminal") this.openClaudeSignInTerminal(executable);
      return false;
    }
    if (status?.authMethod === "api_key") {
      const selection = await vscode.window.showErrorMessage("Claude resolved an API key instead of a subscription login. Sign in with your Claude account, or select API-key authentication explicitly.", "Open Sign-In Terminal", "Select Authentication");
      if (selection === "Open Sign-In Terminal") this.openClaudeSignInTerminal(executable);
      if (selection === "Select Authentication") await this.selectClaudeAuthentication();
      return false;
    }

    const accepted = await vscode.window.showWarningMessage(
      "This room will use your locally signed-in Claude account. Prompts submitted by allowed collaborators will count against that account's limits.",
      { modal: true, detail: "Room prompts and shared workspace content are sent to Anthropic under the host account's data settings. Claude tool actions still require the configured approvals." },
      "Host Room",
    );
    return accepted === "Host Room";
  }

  private readClaudeAuthStatus(executable: string): Promise<{ loggedIn?: boolean; authMethod?: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, ["auth", "status", "--json"], { env: this.cli.environment() });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (callback: () => void): void => { if (settled) return; settled = true; clearTimeout(timer); callback(); };
      const timer = setTimeout(() => { child.kill("SIGTERM"); finish(() => reject(new Error("authentication check timed out"))); }, 5_000);
      child.stdout.on("data", (data: Buffer) => { if (stdout.length < 64 * 1024) stdout += data.toString(); });
      child.stderr.on("data", (data: Buffer) => { if (stderr.length < 4 * 1024) stderr += data.toString(); });
      child.once("error", (error) => finish(() => reject(error)));
      child.once("close", (code) => finish(() => {
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          resolve({
            ...(typeof parsed.loggedIn === "boolean" ? { loggedIn: parsed.loggedIn } : {}),
            ...(typeof parsed.authMethod === "string" ? { authMethod: parsed.authMethod } : {}),
          });
        } catch {
          reject(new Error(code !== 0 ? (stderr || `Claude exited with code ${code ?? "unknown"}`).trim() : "Claude returned an unreadable authentication status"));
        }
      }));
    });
  }

  private openClaudeSignInTerminal(executable: string): void {
    const terminal = vscode.window.createTerminal({ name: "Claude Sign In", shellPath: executable, shellArgs: ["auth", "login"], env: this.cli.environment() });
    terminal.show();
  }
}
