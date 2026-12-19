import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentProvider } from "@multicode/protocol";
import { runAgentProbe } from "./agent-exec.js";
import type { ClaudeAuthMode } from "./claude-auth.js";
import { claudeAuthFacts, claudeCredential, claudeStatusReading, readClaudeStatus, type ClaudeStatusReading } from "./claude-status.js";

/**
 * How the host's agent CLI is signed in, and therefore who pays for the
 * prompts teammates send to the room.
 *
 * - api-key: pay-as-you-go API billing (Anthropic Console or OpenAI Platform).
 * - cloud: Amazon Bedrock, Google Vertex AI, or Microsoft Foundry.
 * - gateway: a company LLM gateway set through ANTHROPIC_BASE_URL.
 * - plan: a personal or company chat plan (Claude.ai or ChatGPT). Teammates'
 *   prompts count against it, so hosting with one needs the host's consent.
 * - signed-out / unknown: nothing usable was found, or the CLI did not say.
 */
export type AgentLoginKind = "api-key" | "cloud" | "gateway" | "plan" | "signed-out" | "unknown";

export interface AgentLogin {
  provider: AgentProvider;
  kind: AgentLoginKind;
  /** Short description for status lines, such as "Anthropic API key" or "Claude Max plan". */
  label: string;
  /** For Claude: the --claude-auth mode that uses this login without changing it. */
  claudeAuth?: ClaudeAuthMode;
  /**
   * For Claude, from detectAgentLogin: what `claude auth status` itself said.
   * The VS Code extension checks a fixed API-key or Claude.ai choice with
   * these facts rather than this classification, and gets them here so that
   * only the CLI runs Claude (through execAgentFile, which handles Windows).
   */
  claudeStatus?: ClaudeStatusFacts;
  /** For Claude, from detectAgentLogin: why `claude auth status` could not be read, when it could not. */
  claudeStatusError?: string;
}

/** `claude auth status --json` fields, each present only when it has the expected type. */
export interface ClaudeStatusFacts {
  loggedIn?: boolean;
  authMethod?: string;
}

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

function apiKeyLabel(apiKeySource: string | undefined): string {
  if (apiKeySource === "apiKeyHelper") return "API key from apiKeyHelper";
  if (apiKeySource && /login|console/i.test(apiKeySource)) return "Anthropic Console login";
  return "Anthropic API key";
}

/**
 * Classifies Claude's sign-in from `claude auth status --json` together with
 * the environment it runs in. Bedrock, Vertex and Foundry show up as the
 * status's apiProvider; a gateway only shows up as ANTHROPIC_BASE_URL.
 */
export function classifyClaudeLogin(status: unknown, environment: NodeJS.ProcessEnv): AgentLogin {
  const facts = claudeAuthFacts(status) ?? {};
  const login = (kind: AgentLoginKind, label: string, claudeAuth?: ClaudeAuthMode): AgentLogin => ({ provider: "claude", kind, label, ...(claudeAuth ? { claudeAuth } : {}) });

  const flagged = Object.entries(cloudFlags).find(([flag]) => truthy(environment[flag]))?.[1];
  const provider = facts.apiProvider && facts.apiProvider !== "firstParty" ? facts.apiProvider : flagged;
  if (provider) return login("cloud", cloudProviders[provider] ?? provider, "auto");
  const gateway = gatewayHost(environment);
  if (gateway) return login("gateway", `company gateway (${gateway})`, "auto");

  if (facts.loggedIn !== true) return login("signed-out", "not signed in");
  const { authMethod, subscriptionType } = facts;
  switch (claudeCredential(facts)) {
    case "api-key": return login("api-key", apiKeyLabel(facts.apiKeySource), "api-key");
    case "subscription": {
      const plan = subscriptionType ? planNames[subscriptionType.toLowerCase()] ?? subscriptionType : undefined;
      return login("plan", plan ? `Claude ${plan} plan` : "Claude.ai plan", "subscription");
    }
    // `claude setup-token` creates CLAUDE_CODE_OAUTH_TOKEN from a Claude.ai plan; subscription mode would strip it.
    case "oauth-token": return login("plan", "Claude.ai plan (CLAUDE_CODE_OAUTH_TOKEN)", "auto");
    case "third-party": return login("cloud", "third-party provider", "auto");
    case "unknown": return login("unknown", authMethod ? `unverified sign-in (${authMethod})` : "unverified sign-in", "auto");
  }
}

/** Classifies `codex login status` output. */
export function classifyCodexLogin(output: string, exitCode: number | null): AgentLogin {
  const login = (kind: AgentLoginKind, label: string): AgentLogin => ({ provider: "codex", kind, label });
  if (/chatgpt/i.test(output)) return login("plan", "ChatGPT plan");
  if (/api key/i.test(output)) return login("api-key", "OpenAI API key");
  if (/not logged in|logged out|not signed in/i.test(output) || (exitCode !== null && exitCode !== 0 && !output.trim())) return login("signed-out", "not signed in");
  return login("unknown", "unverified sign-in");
}

/**
 * The raw facts of a parsed `claude auth status --json`, or, when it did not
 * parse to an object, why (see `claudeStatusReading`).
 */
export function claudeStatusFacts(status: unknown, output: string, exitCode: number | null): Pick<AgentLogin, "claudeStatus" | "claudeStatusError"> {
  return statusReport(claudeStatusReading(status, output, exitCode));
}

/** The part of a status reading the agent-login report relays: only loggedIn and authMethod, or the error. */
function statusReport(reading: ClaudeStatusReading): Pick<AgentLogin, "claudeStatus" | "claudeStatusError"> {
  if (!reading.facts) return { claudeStatusError: reading.error };
  const { loggedIn, authMethod } = reading.facts;
  return { claudeStatus: { ...(loggedIn !== undefined ? { loggedIn } : {}), ...(authMethod !== undefined ? { authMethod } : {}) } };
}

/** Asks the agent CLI how it is signed in. Throws only when the CLI cannot be run. */
export async function detectAgentLogin(provider: AgentProvider, executable: string, source: NodeJS.ProcessEnv = process.env, settingsFiles?: string[]): Promise<AgentLogin> {
  if (provider === "codex") {
    const { stdout, stderr, exitCode } = await runAgentProbe(executable, ["login", "status"], source, 10_000);
    return classifyCodexLogin(`${stdout}\n${stderr}`.trim(), exitCode);
  }
  const reading = await readClaudeStatus(executable, source);
  return { ...classifyClaudeLogin(reading.facts, claudeEffectiveEnvironment(source, settingsFiles)), ...statusReport(reading) };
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
