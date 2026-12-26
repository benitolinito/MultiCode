import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type AgentLogin, type AgentLoginKind, type AgentProvider, type ClaudeAuthMode, claudeStatusFacts } from "@multicode/protocol";
import { programLeftOut } from "@multicode/protocol/search-path";
import { execAgentFile } from "./agent-exec.js";

const cloudProviders: Record<string, string> = { bedrock: "Amazon Bedrock", vertex: "Google Vertex AI", foundry: "Microsoft Foundry" };
const cloudFlags: Record<string, string> = { CLAUDE_CODE_USE_BEDROCK: "bedrock", CLAUDE_CODE_USE_VERTEX: "vertex", CLAUDE_CODE_USE_FOUNDRY: "foundry" };
const planNames: Record<string, string> = { pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise" };

const truthy = (value: string | undefined) => Boolean(value?.trim()) && !/^(0|false|no|off)$/i.test(value?.trim() ?? "");

/** Settings files whose `env` block Claude Code applies to itself, lowest precedence first. */
function claudeSettingsFiles(source: NodeJS.ProcessEnv = process.env, platform = process.platform): string[] {
  const configDirectory = source.CLAUDE_CONFIG_DIR?.trim() || path.join(homedir(), ".claude");
  const managed = platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json"
    : platform === "win32" ? "C:\\Program Files\\ClaudeCode\\managed-settings.json"
    : "/etc/claude-code/managed-settings.json";
  return [path.join(configDirectory, "settings.json"), managed];
}

/** The environment Claude Code ends up with: the process environment plus the settings files' `env` blocks. */
export function claudeEffectiveEnvironment(source: NodeJS.ProcessEnv = process.env, files = claudeSettingsFiles(source)): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...source };
  for (const file of files) {
    try {
      const settings = JSON.parse(readFileSync(file, "utf8")) as { env?: unknown };
      if (!settings.env || typeof settings.env !== "object") continue;
      for (const [key, value] of Object.entries(settings.env)) if (typeof value === "string") environment[key] = value;
    } catch { /* A missing or unreadable settings file contributes nothing. */ }
  }
  return environment;
}

function gatewayHost(environment: NodeJS.ProcessEnv): string | undefined {
  const value = environment.ANTHROPIC_BASE_URL?.trim();
  if (!value) return undefined;
  try {
    const host = new URL(value).host;
    return /(^|\.)anthropic\.com$/i.test(host) ? undefined : host;
  } catch {
    return value;
  }
}

function apiKeyLabel(apiKeySource: unknown): string {
  if (apiKeySource === "apiKeyHelper") return "API key from apiKeyHelper";
  if (typeof apiKeySource === "string" && /login|console/i.test(apiKeySource)) return "Anthropic Console login";
  return "Anthropic API key";
}

/**
 * Classifies Claude's sign-in from `claude auth status --json` together with
 * the environment it runs in. Bedrock, Vertex and Foundry show up as the
 * status's apiProvider; a gateway only shows up as ANTHROPIC_BASE_URL.
 */
export function classifyClaudeLogin(status: unknown, environment: NodeJS.ProcessEnv): AgentLogin {
  const record = status && typeof status === "object" ? status as Record<string, unknown> : {};
  const login = (kind: AgentLoginKind, label: string, claudeAuth?: ClaudeAuthMode): AgentLogin => ({ provider: "claude", kind, label, ...(claudeAuth ? { claudeAuth } : {}) });

  const flagged = Object.entries(cloudFlags).find(([flag]) => truthy(environment[flag]))?.[1];
  const provider = typeof record.apiProvider === "string" && record.apiProvider !== "firstParty" ? record.apiProvider : flagged;
  if (provider) return login("cloud", cloudProviders[provider] ?? provider, "auto");
  const gateway = gatewayHost(environment);
  if (gateway) return login("gateway", `company gateway (${gateway})`, "auto");

  if (record.loggedIn !== true) return login("signed-out", "not signed in");
  const authMethod = typeof record.authMethod === "string" ? record.authMethod : undefined;
  const subscription = typeof record.subscriptionType === "string" ? record.subscriptionType : undefined;
  if (authMethod === "api_key") return login("api-key", apiKeyLabel(record.apiKeySource), "api-key");
  if (authMethod === "claude.ai" || subscription) {
    const plan = subscription ? planNames[subscription.toLowerCase()] ?? subscription : undefined;
    return login("plan", plan ? `Claude ${plan} plan` : "Claude.ai plan", "subscription");
  }
  // `claude setup-token` creates CLAUDE_CODE_OAUTH_TOKEN from a Claude.ai plan; subscription mode would strip it.
  if (authMethod === "oauth_token") return login("plan", "Claude.ai plan (CLAUDE_CODE_OAUTH_TOKEN)", "auto");
  if (authMethod === "third_party") return login("cloud", "third-party provider", "auto");
  return login("unknown", authMethod ? `unverified sign-in (${authMethod})` : "unverified sign-in", "auto");
}

/** Classifies `codex login status` output. */
export function classifyCodexLogin(output: string, exitCode: number | null): AgentLogin {
  const login = (kind: AgentLoginKind, label: string): AgentLogin => ({ provider: "codex", kind, label });
  if (/chatgpt/i.test(output)) return login("plan", "ChatGPT plan");
  if (/api key/i.test(output)) return login("api-key", "OpenAI API key");
  if (/not logged in|logged out|not signed in/i.test(output) || (exitCode !== null && exitCode !== 0 && !output.trim())) return login("signed-out", "not signed in");
  return login("unknown", "unverified sign-in");
}

/** Why `executable`, a program looked up by name, isn't run when the one there is lies in the project (see `leaveWorkspaceOutOfPath`). */
export function onlyInProject(executable: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = programLeftOut(executable, environment);
  return file && `The one in this project (${file}) isn't used, because people in a room can have files in the project changed.`;
}

/** An agent that can't be started, with the system's `code` for why. VS Code rewords the advice (agentLoginFailure there). */
export function agentRunError(executable: string, code: string): Error & { code: string } {
  const project = code === "ENOENT" ? onlyInProject(executable) : undefined;
  return Object.assign(new Error(`Could not run ${executable} (${code}). ${project ? `${project} ` : ""}Install it or pass --agent-executable.`), { code });
}

/**
 * The folder to ask Claude Code from how it is signed in. It applies that folder's `.claude/settings.json` even to this
 * answer, so a repository could have its host told of another sign-in than the one that is billed: the home folder,
 * unless the room loads the repository's settings, whose `apiKeyHelper` is then what it signs in with.
 */
export const loginFolder = (projectSettings = false): string => projectSettings ? process.cwd() : homedir();

/** `output` is stdout and stderr together, for messages; `stdout` alone, for what the CLI printed as its answer. */
function run(executable: string, args: string[], environment: NodeJS.ProcessEnv, timeoutMs: number, cwd = loginFolder()): Promise<{ output: string; stdout: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    // A relative path names a file in the folder MultiCode was started in.
    const file = /[\\/]/.test(executable) ? path.resolve(executable) : executable;
    execAgentFile(file, args, { encoding: "utf8", cwd, env: environment, timeout: timeoutMs, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException).code === "string" ? (error as NodeJS.ErrnoException).code : undefined;
      // EINVAL: Windows refused to start the file.
      if (code === "ENOENT" || code === "EACCES" || code === "EINVAL") { reject(agentRunError(executable, code)); return; }
      if (error?.killed) { reject(new Error(`${executable} did not answer within ${Math.round(timeoutMs / 1000)}s`)); return; }
      resolve({ output: `${stdout}\n${stderr}`.trim(), stdout, exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0 });
    });
  });
}

/** What `claude auth status --json` printed: the parsed status, if any, with the output and exit code it came from. */
export interface ClaudeStatusProbe {
  /** The JSON object in the output (a banner before or after it is skipped); undefined when there was none. */
  status: unknown;
  output: string;
  exitCode: number | null;
}

/**
 * Runs `claude auth status --json`: the one place MultiCode asks Claude how it is signed in. Throws only when
 * Claude cannot be run or does not answer in time.
 */
export async function probeClaudeStatus(executable: string, environment: NodeJS.ProcessEnv, cwd?: string, timeoutMs = 10_000): Promise<ClaudeStatusProbe> {
  const { output, stdout, exitCode } = await run(executable, ["auth", "status", "--json"], environment, timeoutMs, cwd);
  // The status is on stdout; a `}` in a warning on stderr must not run into it.
  return { status: jsonObjectIn(stdout) ?? jsonObjectIn(output), output, exitCode };
}

/** The JSON object in `text` from its first `{` to its last `}`, skipping a banner around it; undefined when there is none. */
function jsonObjectIn(text: string): unknown {
  try { return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { return undefined; }
}

/** Why a probe found no status: Claude's own output if it failed, else that the status was unreadable. */
export function claudeStatusFailure(probe: Omit<ClaudeStatusProbe, "status">): string {
  return probe.exitCode !== 0 ? probe.output.trim().slice(0, 1_000) || `Claude exited with code ${probe.exitCode ?? "unknown"}` : "Claude returned an unreadable authentication status";
}

/** A probe's raw facts for an agent-login report, or why there are none. */
export function claudeStatusFields(probe: ClaudeStatusProbe): Pick<AgentLogin, "claudeStatus" | "claudeStatusError"> {
  const facts = claudeStatusFacts(probe.status);
  return facts ? { claudeStatus: facts } : { claudeStatusError: claudeStatusFailure(probe) };
}

/** Asks the agent CLI how it is signed in. Throws only when the CLI cannot be run. */
export async function detectAgentLogin(provider: AgentProvider, executable: string, source: NodeJS.ProcessEnv = process.env, settingsFiles?: string[], cwd?: string): Promise<AgentLogin> {
  if (provider === "codex") {
    const { output, exitCode } = await run(executable, ["login", "status"], source, 10_000);
    return classifyCodexLogin(output, exitCode);
  }
  const probe = await probeClaudeStatus(executable, source, cwd);
  return { ...classifyClaudeLogin(probe.status, claudeEffectiveEnvironment(source, settingsFiles)), ...claudeStatusFields(probe) };
}

/** What a host agrees to when a room runs on their chat plan. */
export function planConsentText(login: AgentLogin): { title: string; detail: string } {
  if (login.provider === "claude") {
    return {
      title: `Host with your ${login.label}?`,
      detail: "Teammates' prompts will run on your Claude account and count against its usage limits. Anthropic doesn't allow third-party tools to use Claude.ai sign-in without its approval, so check this is allowed for your account. An Anthropic API key avoids both: set ANTHROPIC_API_KEY.",
    };
  }
  return {
    title: `Host with your ${login.label}?`,
    detail: "Teammates' prompts will run on your ChatGPT account and count against its Codex usage limits. To bill an API key instead, run `codex login --with-api-key`.",
  };
}

/* ── Remembered consent ─────────────────────────────────────────────── */

type ConsentRecord = Partial<Record<AgentProvider, { acceptedAt: string }>>;

const consentFile = (dataDirectory: string) => path.join(dataDirectory, "plan-consent.json");
const defaultDataDirectory = () => path.join(homedir(), ".multicode");

export async function hasPlanConsent(provider: AgentProvider, dataDirectory = defaultDataDirectory()): Promise<boolean> {
  try {
    const record = JSON.parse(await readFile(consentFile(dataDirectory), "utf8")) as ConsentRecord;
    return typeof record[provider]?.acceptedAt === "string";
  } catch {
    return false;
  }
}

export async function rememberPlanConsent(provider: AgentProvider, dataDirectory = defaultDataDirectory(), now = new Date()): Promise<void> {
  let record: ConsentRecord = {};
  try { record = JSON.parse(await readFile(consentFile(dataDirectory), "utf8")) as ConsentRecord; } catch { /* Start a new record. */ }
  record[provider] = { acceptedAt: now.toISOString() };
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  await writeFile(consentFile(dataDirectory), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}
