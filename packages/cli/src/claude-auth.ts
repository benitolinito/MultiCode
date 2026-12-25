import type { ClaudeAuthMode } from "@multicode/protocol";
import { claudeStatusFailure, probeClaudeStatus } from "./agent-login.js";

export type { ClaudeAuthMode };

type ClaudeAuthSource = "subscription" | "api-key" | "oauth" | "signed-out" | "unknown";

interface ClaudeAuthStatus {
  loggedIn: boolean;
  source: ClaudeAuthSource;
  authMethod?: string;
  subscriptionType?: string;
}

/**
 * Anthropic does not allow third-party products to offer Claude.ai login or
 * subscription rate limits without prior approval, so MultiCode never picks a
 * Claude.ai plan silently: detection asks the host first, and an explicit
 * `--claude-auth subscription` counts as that consent.
 * https://code.claude.com/docs/en/agent-sdk/overview
 */
export const claudeSubscriptionNotice = "Hosting on your Claude.ai plan: teammates' prompts count against its usage limits, and Anthropic doesn't allow third-party tools to use Claude.ai sign-in without its approval. Set ANTHROPIC_API_KEY to bill an API key instead.";

/** Reads an explicit mode; undefined means MultiCode detects how Claude is signed in. */
export function explicitClaudeAuthMode(value: string | undefined, source: NodeJS.ProcessEnv = process.env): ClaudeAuthMode | undefined {
  const chosen = value?.trim() || source.MULTICODE_CLAUDE_AUTH?.trim();
  return chosen ? claudeAuthMode(chosen) : undefined;
}

export function claudeAuthMode(value: string | undefined): ClaudeAuthMode {
  if (value === undefined) return "api-key";
  if (value === "subscription" || value === "api-key" || value === "auto") return value;
  throw new Error(`Unsupported Claude authentication mode: ${value}. Use subscription, api-key, or auto.`);
}

export function claudeEnvironment(mode: ClaudeAuthMode, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment = { ...source };
  if (mode === "auto") return environment;

  const apiKey = environment.ANTHROPIC_API_KEY?.trim();
  delete environment.ANTHROPIC_API_KEY;
  delete environment.ANTHROPIC_AUTH_TOKEN;
  delete environment.CLAUDE_CODE_OAUTH_TOKEN;

  // Without ANTHROPIC_API_KEY, API-key mode falls back to the Claude CLI's own
  // stored credential; preflight verifies that it is API-billed.
  if (mode === "api-key" && apiKey) environment.ANTHROPIC_API_KEY = apiKey;
  return environment;
}

const claudeApiKeyMissingMessage = "No Anthropic API key found. Set ANTHROPIC_API_KEY, or sign the Claude CLI in with an Anthropic Console account (`claude auth login`), then try again.";

/**
 * Resolves where API-key mode gets its credential: ANTHROPIC_API_KEY when it
 * is set, otherwise the Claude CLI's own login if that login is API-billed.
 */
export async function resolveClaudeApiKeySource(executable: string, source: NodeJS.ProcessEnv = process.env): Promise<"environment" | "claude-cli"> {
  if (source.ANTHROPIC_API_KEY?.trim()) return "environment";
  let status: ClaudeAuthStatus;
  try {
    status = await readClaudeAuthStatus(executable, claudeEnvironment("api-key", source));
  } catch (error) {
    throw new Error(`${claudeApiKeyMissingMessage} (Could not check the Claude CLI: ${error instanceof Error ? error.message : String(error)})`);
  }
  if (status.loggedIn && status.source === "api-key") return "claude-cli";
  if (status.loggedIn && status.source === "subscription") throw new Error(`${claudeApiKeyMissingMessage} The Claude CLI is signed in with a Claude.ai plan; pass --claude-auth subscription to host with it.`);
  throw new Error(claudeApiKeyMissingMessage);
}

export function parseClaudeAuthStatus(value: unknown): ClaudeAuthStatus {
  if (!value || typeof value !== "object") return { loggedIn: false, source: "unknown" };
  const record = value as Record<string, unknown>;
  const loggedIn = record.loggedIn === true;
  const authMethod = typeof record.authMethod === "string" ? record.authMethod : undefined;
  const subscriptionType = typeof record.subscriptionType === "string" ? record.subscriptionType : undefined;
  if (!loggedIn) return { loggedIn: false, source: authMethod === "none" ? "signed-out" : "unknown", ...(authMethod ? { authMethod } : {}) };
  if (authMethod === "claude.ai" || subscriptionType) return { loggedIn: true, source: "subscription", ...(authMethod ? { authMethod } : {}), ...(subscriptionType ? { subscriptionType } : {}) };
  if (authMethod === "api_key") return { loggedIn: true, source: "api-key", authMethod };
  if (authMethod === "oauth_token") return { loggedIn: true, source: "oauth", authMethod };
  return { loggedIn: true, source: "unknown", ...(authMethod ? { authMethod } : {}) };
}

/**
 * How Claude is signed in, read the same way as detection (probeClaudeStatus). Throws when Claude cannot be run, or
 * when it failed without printing a status.
 */
export async function readClaudeAuthStatus(executable: string, environment: NodeJS.ProcessEnv, cwd?: string): Promise<ClaudeAuthStatus> {
  const probe = await probeClaudeStatus(executable, environment, cwd);
  if (probe.status === undefined && probe.exitCode !== 0) throw new Error(claudeStatusFailure(probe));
  return parseClaudeAuthStatus(probe.status);
}

/** A ClaudeAuthStatus for people: where the credential comes from, with `detail` (a plan or how an API key was found). */
export function claudeAuthDetail(source: ClaudeAuthSource, detail?: string): string {
  if (source === "subscription") return detail ? `Claude subscription (${detail})` : "Claude subscription";
  if (source === "api-key") return detail === "claude_cli_api_key" ? "Anthropic API key from the Claude CLI login" : "Anthropic API key";
  if (source === "oauth") return "OAuth credential (billing source unverified)";
  if (source === "signed-out") return "not signed in";
  return "credential source could not be verified";
}

export async function preflightClaudeAuthentication(executable: string, mode: ClaudeAuthMode, source: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<ClaudeAuthStatus | undefined> {
  const environment = claudeEnvironment(mode, source);
  if (mode === "api-key") {
    const keySource = await resolveClaudeApiKeySource(executable, source);
    return { loggedIn: true, source: "api-key", authMethod: keySource === "environment" ? "api_key" : "claude_cli_api_key" };
  }
  if (mode === "auto") return undefined;

  let status: ClaudeAuthStatus;
  try {
    status = await readClaudeAuthStatus(executable, environment, cwd);
  } catch (error) {
    throw new Error(`Could not check Claude authentication with ${executable}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!status.loggedIn) throw new Error("Claude is not signed in. Run `claude auth login`, then try again.");
  if (status.source === "api-key") throw new Error("Claude resolved an API key instead of a subscription login. Run `claude auth login` or select API-key authentication explicitly.");
  return status;
}
