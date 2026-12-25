import { homedir } from "node:os";
import * as vscode from "vscode";
import { type AgentLoginReport, type AgentProvider, type ClaudeAuthMode, type ClaudeStatusFacts, claudeStatusFacts, parseAgentLoginReport } from "@multicode/protocol";
import { type AgentCredentials, CliTimeoutError, type MultiCodeCli } from "./cli.js";
import { errorText, notify } from "./notify.js";
import { saveSetting, setting } from "./settings.js";

/**
 * How the host's agent is signed in, and so who pays for every teammate's
 * prompt. Before a room starts this finds out (asking only when it must), and
 * returns the credentials for that one launch. Keys live in SecretStorage and
 * are never kept on the controller.
 */

type ClaudeAuthentication = "auto" | "subscription" | "apiKey";
type ClaudeAuthArgument = ClaudeAuthMode;

/**
 * Who pays for the room's prompts, as the sidebar and status bar show it: a plan, or usage billed per token
 * (`metered`: an API key, a cloud provider or a gateway).
 */
export interface HostBilling {
  label: string;
  metered: boolean;
}

/** What the host process needs to start: its `--claude-auth` value (Claude only), its credentials, and who pays. */
export interface HostLaunch {
  claudeAuth?: ClaudeAuthArgument;
  credentials: AgentCredentials;
  billing?: HostBilling;
}

/** The billing an agent-login report found; none when it couldn't tell. */
export function loginBilling(login: Pick<AgentLoginReport, "kind" | "label">): HostBilling | undefined {
  if (login.kind === "signed-out" || login.kind === "unknown") return undefined;
  return { label: login.label, metered: login.kind !== "plan" };
}

const apiKeyBilling: HostBilling = { label: "Anthropic API key", metered: true };

/** What `claude auth status --json` said: whether Claude is signed in, and how. */
type ClaudeAuthStatus = ClaudeStatusFacts;

const claudeApiKeySecret = "multicode.claude-api-key";
const claudeSubscriptionWarning = "Teammates' prompts will run on your Claude account and count against its usage limits. Anthropic doesn't allow third-party tools to use Claude.ai sign-in without its approval, so check this is allowed for your account. An Anthropic API key avoids both.";

/**
 * The Claude status relayed in an agent-login report, keeping only fields of
 * the right type. Throws, so the caller treats the sign-in as unverified, when
 * the CLI could not read it, or when the CLI predates the field (a
 * `multicode.executable` older than this extension).
 */
export function claudeAuthStatus(report: { claudeStatus?: unknown; claudeStatusError?: unknown }): ClaudeAuthStatus {
  const status = claudeStatusFacts(report.claudeStatus);
  if (status) return status;
  if (typeof report.claudeStatusError === "string" && report.claudeStatusError.trim()) throw new Error(report.claudeStatusError.trim());
  throw new Error("the MultiCode CLI set in multicode.executable is too old to report it. Update that CLI, or clear the setting to use the one built into the extension.");
}

/** The advice the CLI gives when it cannot run the agent, which names a flag only terminal users can pass. */
const terminalRunAdvice = "Install it or pass --agent-executable.";

/**
 * An agent-login failure as VS Code shows it. When the CLI could not run the
 * agent, its advice names --agent-executable; here the agent's executable
 * setting takes that place. The CLI's own words stay as they are for the
 * terminal (and in older CLIs), so this rewords the known sentence.
 */
export function agentLoginFailure(provider: AgentProvider, message: string): string {
  const [name, setting] = provider === "claude" ? ["Claude Code", "multicode.claudeExecutable"] : ["Codex", "multicode.codexExecutable"];
  return message.replace(terminalRunAdvice, `Install ${name}, or set ${setting} in your User settings to the full path of its executable.`);
}

/** The CLI could not run the agent at all: nothing about its sign-in is worth asking. */
class AgentNotRunError extends Error {
  constructor(message: string, readonly notFound: boolean) { super(message); }
}

const installGuides: Record<AgentProvider, string> = { claude: "https://code.claude.com/docs/en/setup", codex: "https://github.com/openai/codex" };

/** API-key mode: the Claude CLI is signed in with an Anthropic Console account, so it has API-billed credentials and there is no key to pass. */
export function claudeHasConsoleLogin(status: ClaudeAuthStatus | undefined): boolean {
  return status?.loggedIn === true && status.authMethod === "api_key";
}

/**
 * Subscription mode: why a status rules out hosting with a Claude.ai plan, if
 * it does. Undefined status means it could not be verified and the host chose
 * to continue anyway, leaving the Agent SDK to check the sign-in.
 */
export function claudeSubscriptionProblem(status: ClaudeAuthStatus | undefined): "signed-out" | "api-key" | undefined {
  if (!status) return undefined;
  if (status.loggedIn !== true) return "signed-out";
  return status.authMethod === "api_key" ? "api-key" : undefined;
}

/** How the status bar describes a Claude host's billing. */
export function claudeAuthLabel(claudeAuth: ClaudeAuthArgument | undefined): string {
  return claudeAuth === "api-key" ? "Anthropic API key" : claudeAuth === "subscription" ? "Claude.ai plan" : "the Claude CLI's own sign-in";
}

export class AgentSignIn {
  /** Whether the room being prepared loads the repository's Claude settings, which can hold a sign-in of their own (`apiKeyHelper`). */
  private projectSettings = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly cli: MultiCodeCli,
    private readonly output: vscode.OutputChannel,
    private readonly workspaceDirectory: () => string,
    /** How long `multicode agent-login` may take; tests shorten it. */
    private readonly agentLoginTimeoutMs = 20_000,
  ) {}

  /** Checks the agent's sign-in before hosting. Undefined means the host backed out or must sign in first. */
  async prepareHost(provider: AgentProvider, configuredExecutable: string | undefined, projectSettings = false): Promise<HostLaunch | undefined> {
    this.projectSettings = projectSettings;
    try {
      return await (provider === "codex" ? this.prepareCodex(configuredExecutable) : this.prepareClaude(configuredExecutable));
    } catch (error) {
      if (!(error instanceof AgentNotRunError)) throw error;
      this.output.appendLine(error.message);
      this.reportNotRun(provider, error, configuredExecutable);
      return undefined;
    }
  }

  /** The agent isn't installed, or its setting names a file that can't run: say what to do, with a way to do it. */
  private reportNotRun(provider: AgentProvider, error: AgentNotRunError, configuredExecutable: string | undefined): void {
    const [name, setting] = provider === "claude" ? ["Claude Code", "multicode.claudeExecutable"] : ["Codex", "multicode.codexExecutable"];
    const message = error.notFound && !configuredExecutable
      ? `${name} isn't installed, or VS Code can't find it. Install it and restart VS Code, or set ${setting} to its full path.`
      : error.message;
    const install = `Install ${name}`, openSettings = "Open Settings";
    void notify.error(message, install, openSettings).then((choice) => {
      if (choice === install) void vscode.env.openExternal(vscode.Uri.parse(installGuides[provider]));
      if (choice === openSettings) void vscode.commands.executeCommand("workbench.action.openSettings", setting);
    });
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
    await saveSetting("claudeAuthentication", "apiKey");
    void notify.info("Claude API key stored securely for local MultiCode hosting.");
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
      const proceed = await notify.warn("Host Claude rooms with your Claude.ai plan?", { modal: true, detail: claudeSubscriptionWarning }, "Use My Plan");
      if (proceed !== "Use My Plan") return;
    }

    await saveSetting("claudeAuthentication", selected.value);
    void notify.info(
      selected.value === "auto" ? "MultiCode will use however the Claude CLI is signed in, and ask before using a Claude.ai plan."
        : selected.value === "subscription" ? "MultiCode will use the Claude.ai plan signed in through the Claude CLI."
        : "MultiCode will use an Anthropic API key: one stored in VS Code, ANTHROPIC_API_KEY, or the Claude CLI's Console login.",
    );
  }

  async forgetClaudeApiKey(): Promise<void> {
    await this.context.secrets.delete(claudeApiKeySecret);
    void notify.info("MultiCode's stored Anthropic API key was removed.");
  }

  private configuredAuthentication(): ClaudeAuthentication {
    return setting<ClaudeAuthentication>("claudeAuthentication", "auto");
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
    return key ? { claudeAuth: "api-key", credentials: { claudeApiKey: key }, billing: apiKeyBilling } : undefined;
  }

  /**
   * Asks the MultiCode CLI how the agent CLI is signed in; with acceptPlan,
   * also records the host's consent. The CLI runs the agent (on Windows,
   * through its npm `.cmd` shim, and stopping the whole process tree on a
   * timeout), so the extension never spawns the agent itself.
   *
   * By default the agent sees VS Code's whole environment, as detect mode's
   * host does. passThrough false gives it the environment a fixed API-key or
   * Claude.ai host runs with: the CLI removes ANTHROPIC_API_KEY,
   * ANTHROPIC_AUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN in those modes too.
   */
  private async agentLogin(provider: AgentProvider, executable: string | undefined, options: { acceptPlan?: boolean; passThrough?: boolean } = {}): Promise<AgentLoginReport> {
    const args = ["agent-login", "--agent", provider, ...(executable ? ["--agent-executable", executable] : []), ...(options.acceptPlan ? ["--accept-plan"] : [])];
    const run = (flags: string[]) => this.cli.run([...args, ...flags], this.workspaceDirectory(), { echo: "none", credentials: { passThrough: options.passThrough ?? true }, timeoutMs: this.agentLoginTimeoutMs, maxBytes: 64 * 1024 });
    const projectSettings = "--claude-project-settings";
    let stdout: string;
    try {
      stdout = await run(provider === "claude" && this.projectSettings ? [projectSettings] : []).catch((error: unknown) => {
        // A CLI from before 0.8.0 (`multicode.executable`) knows the flag only for `host`.
        if (error instanceof Error && error.message.includes(`unknown option '${projectSettings}'`)) return run([]);
        throw error;
      });
    } catch (error) {
      if (!(error instanceof Error) || error instanceof CliTimeoutError || "code" in error) throw error;
      const said = error.message.replace(/\u001B\[[0-9;]*m/g, "").replace(/^\s*✗\s*Error\s*/, "").trim();
      const message = agentLoginFailure(provider, said) || error.message;
      throw said.includes(terminalRunAdvice) ? new AgentNotRunError(message, said.includes("(ENOENT)")) : new Error(message);
    }
    const report = parseAgentLoginReport(stdout.trim().split("\n").at(-1) ?? "", provider);
    if (report) return report;
    throw new Error("MultiCode exited with code 0");
  }

  /** Claude's own sign-in status, read with the environment a fixed API-key or Claude.ai host runs with. */
  private async readClaudeStatus(configuredExecutable: string | undefined): Promise<ClaudeAuthStatus> {
    return (await this.readClaudeLogin(configuredExecutable)).status;
  }

  /** The same, with the plan's name when it is one ("Claude Max plan"). */
  private async readClaudeLogin(configuredExecutable: string | undefined): Promise<{ status: ClaudeAuthStatus; plan?: string }> {
    const report = await this.agentLogin("claude", configuredExecutable, { passThrough: false });
    return { status: claudeAuthStatus(report), ...(report.kind === "plan" ? { plan: report.label } : {}) };
  }

  /**
   * Detect mode follows the Claude CLI's own sign-in: an API key, cloud
   * provider, or gateway starts right away, and a Claude.ai plan needs the
   * host's one-time agreement. A fixed choice in settings skips detection.
   */
  private async prepareClaude(configuredExecutable: string | undefined): Promise<HostLaunch | undefined> {
    const authentication = this.configuredAuthentication();
    if (authentication === "apiKey") {
      const key = await this.prepareClaudeApiKey(configuredExecutable);
      return key ? { claudeAuth: "api-key", credentials: this.withKey(key.key), billing: apiKeyBilling } : undefined;
    }
    if (authentication === "subscription") {
      const plan = await this.prepareClaudeSubscription(configuredExecutable);
      return plan === undefined ? undefined : { claudeAuth: "subscription", credentials: {}, billing: { label: plan || "Claude.ai plan", metered: false } };
    }

    const storedKey = await this.storedClaudeApiKey();
    if (storedKey) return { claudeAuth: "api-key", credentials: { claudeApiKey: storedKey }, billing: { label: "Anthropic API key stored in VS Code", metered: true } };

    let login: AgentLoginReport;
    try {
      login = await this.agentLogin("claude", configuredExecutable);
    } catch (error) {
      if (error instanceof AgentNotRunError) throw error;
      void notify.error(`Could not check how Claude is signed in: ${errorText(error)}`);
      return undefined;
    }
    this.output.appendLine(`Claude sign-in: ${login.label}`);

    if (login.kind === "signed-out") {
      const choice = await notify.warn(
        "Claude isn't signed in on this machine.",
        { modal: true, detail: "Sign the Claude CLI in, start VS Code with ANTHROPIC_API_KEY set, or enter a key for MultiCode to keep in VS Code SecretStorage." },
        "Sign In to Claude CLI",
        "Enter API Key",
      );
      if (choice === "Sign In to Claude CLI") this.openSignInTerminal("claude", configuredExecutable);
      return choice === "Enter API Key" ? this.enterApiKey() : undefined;
    }

    if (login.kind === "plan" && !login.consented) {
      const choice = await notify.warn(
        login.consent?.title ?? `Host with your ${login.label}?`,
        { modal: true, detail: `${login.consent?.detail ?? claudeSubscriptionWarning}\n\nMultiCode remembers your answer.` },
        "Host with My Plan",
        "Use an API Key",
      );
      if (choice === "Use an API Key") return this.enterApiKey();
      if (choice !== "Host with My Plan") return undefined;
      await this.agentLogin("claude", configuredExecutable, { acceptPlan: true }).catch(() => undefined);
    }

    const claudeAuth = login.claudeAuth ?? "auto", billing = loginBilling(login);
    const launch: HostLaunch = claudeAuth === "api-key" ? { claudeAuth, credentials: this.withKey(await this.existingClaudeApiKey()) }
      : claudeAuth === "auto" ? { claudeAuth, credentials: { passThrough: true } }
      : { claudeAuth, credentials: {} };
    // A cloud provider or a company gateway is a deliberate setup; an API key in the environment often is not.
    if (billing && login.kind === "api-key") this.offerPlanInstead(billing);
    return billing ? { ...launch, billing } : launch;
  }

  /**
   * Detection found per-token billing (an API key, say, from ANTHROPIC_API_KEY) while a host may well have meant
   * their plan: say so as the room starts, with a way to use the plan from the next room on. A host who chose the API
   * key in the setting is not asked.
   */
  private offerPlanInstead(billing: HostBilling): void {
    void notify.warn(`This room bills your ${billing.label} per token, not a Claude.ai plan.`, "Use My Claude Plan", "Keep Using It").then(async (choice) => {
      if (choice === "Keep Using It") await saveSetting("claudeAuthentication", "apiKey");
      if (choice !== "Use My Claude Plan") return;
      const proceed = await notify.warn("Host Claude rooms with your Claude.ai plan?", { modal: true, detail: `${claudeSubscriptionWarning}\n\nThis applies from your next room; end this one and host again to switch now.` }, "Use My Plan");
      if (proceed !== "Use My Plan") return;
      await saveSetting("claudeAuthentication", "subscription");
      void notify.info("MultiCode will host Claude rooms with your Claude.ai plan from the next room on.");
    });
  }

  /** Codex is never blocked for its sign-in, as a signed-out CLI may still use a custom model provider; only when it can't run. */
  private async prepareCodex(configuredExecutable: string | undefined): Promise<HostLaunch | undefined> {
    let login: AgentLoginReport;
    try {
      login = await this.agentLogin("codex", configuredExecutable);
    } catch (error) {
      if (error instanceof AgentNotRunError) throw error;
      this.output.appendLine(`Could not check how Codex is signed in: ${errorText(error)}`);
      return { credentials: {} };
    }
    const billing = loginBilling(login);
    const launch: HostLaunch = { credentials: {}, ...(billing ? { billing } : {}) };
    this.output.appendLine(`Codex sign-in: ${login.label}`);
    if (login.kind === "signed-out") {
      const choice = await notify.warn(
        "Codex isn't signed in on this machine.",
        { modal: true, detail: "Sign in with `codex login`, or host anyway if Codex is set up with another model provider." },
        "Sign In to Codex",
        "Host Anyway",
      );
      if (choice === "Sign In to Codex") this.openSignInTerminal("codex", configuredExecutable);
      return choice === "Host Anyway" ? launch : undefined;
    }
    if (login.kind === "plan" && !login.consented) {
      const choice = await notify.warn(
        login.consent?.title ?? `Host with your ${login.label}?`,
        { modal: true, detail: `${login.consent?.detail ?? "Teammates' prompts will count against your plan's usage limits."}\n\nMultiCode remembers your answer.` },
        "Host with My Plan",
      );
      if (choice !== "Host with My Plan") return undefined;
      await this.agentLogin("codex", configuredExecutable, { acceptPlan: true }).catch(() => undefined);
    }
    return launch;
  }

  /**
   * Finds API-billed Claude credentials without asking when possible: a stored
   * key, ANTHROPIC_API_KEY, or a Claude CLI signed in with an Anthropic Console
   * account (no key to pass, then). The user is asked for a key only when none
   * of those exist. Undefined means hosting should not start.
   */
  private async prepareClaudeApiKey(configuredExecutable: string | undefined): Promise<{ key?: string } | undefined> {
    const existing = await this.existingClaudeApiKey();
    if (existing) return { key: existing };
    const status = await this.readClaudeStatus(configuredExecutable).catch((error: unknown) => {
      if (error instanceof AgentNotRunError) throw error;
      return undefined;
    });
    if (claudeHasConsoleLogin(status)) return {};
    const choice = await notify.warn(
      "MultiCode needs an Anthropic API key to host Claude.",
      { modal: true, detail: "Sign the Claude CLI in with an Anthropic Console account, start VS Code with ANTHROPIC_API_KEY set, or enter a key for MultiCode to keep in VS Code SecretStorage." },
      "Sign In to Claude CLI",
      "Enter API Key",
    );
    if (choice === "Sign In to Claude CLI") { this.openSignInTerminal("claude", configuredExecutable); return undefined; }
    if (choice !== "Enter API Key" || !await this.configureClaudeApiKey()) return undefined;
    const key = await this.storedClaudeApiKey();
    return key ? { key } : undefined;
  }

  /** Undefined: the host backed out. Otherwise the plan's name, or "" when it couldn't be read. */
  private async prepareClaudeSubscription(configuredExecutable: string | undefined): Promise<string | undefined> {
    let status: ClaudeAuthStatus | undefined, plan = "";
    try {
      ({ status, plan = "" } = await this.readClaudeLogin(configuredExecutable));
    } catch (error) {
      if (error instanceof AgentNotRunError) throw error;
      const selection = await notify.warn(
        `MultiCode could not verify the local Claude login: ${errorText(error)}`,
        { modal: true, detail: "You can continue and let the Agent SDK validate the login, or open a terminal to sign in first." },
        "Continue",
        "Open Sign-In Terminal",
      );
      if (selection === "Open Sign-In Terminal") this.openSignInTerminal("claude", configuredExecutable);
      if (selection !== "Continue") return undefined;
    }

    const problem = claudeSubscriptionProblem(status);
    if (problem === "signed-out") {
      const selection = await notify.error("Claude is not signed in on this machine. Sign in before hosting with your subscription.", "Open Sign-In Terminal");
      if (selection === "Open Sign-In Terminal") this.openSignInTerminal("claude", configuredExecutable);
      return undefined;
    }
    if (problem === "api-key") {
      const selection = await notify.error("Claude resolved an API key instead of a subscription login. Sign in with your Claude account, or select API-key authentication explicitly.", "Open Sign-In Terminal", "Select Authentication");
      if (selection === "Open Sign-In Terminal") this.openSignInTerminal("claude", configuredExecutable);
      if (selection === "Select Authentication") await this.selectClaudeAuthentication();
      return undefined;
    }

    const accepted = await notify.warn(
      "This room will use your locally signed-in Claude account. Prompts submitted by allowed collaborators will count against that account's limits.",
      { modal: true, detail: "Room prompts and shared workspace content are sent to Anthropic under the host account's data settings. Claude tool actions still require the configured approvals." },
      "Host Room",
    );
    return accepted === "Host Room" ? plan : undefined;
  }

  /**
   * The agent's own sign-in, in a terminal. VS Code looks for a bare shellPath on PATH and then in the terminal's
   * folder, which is the workspace unless another is given, so the program is found first (npm's `claude.cmd` starts
   * here without a shell) and runs in the home folder, where nothing the repository holds is read.
   */
  private openSignInTerminal(provider: AgentProvider, configuredExecutable: string | undefined): void {
    const shellPath = this.cli.agentProgram(provider, configuredExecutable);
    if (!shellPath) {
      this.reportNotRun(provider, new AgentNotRunError(`MultiCode could not find ${configuredExecutable}.`, true), configuredExecutable);
      return;
    }
    const [name, shellArgs] = provider === "claude" ? ["Claude Sign In", ["auth", "login"]] : ["Codex Sign In", ["login"]];
    vscode.window.createTerminal({ name, shellPath, shellArgs, cwd: homedir(), env: this.cli.environment() }).show();
  }
}
