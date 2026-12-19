import type { AgentProvider } from "./agent-config.js";

/**
 * What `multicode agent-login` prints for the program that started it (the VS Code extension): how the host's agent
 * CLI is signed in, and therefore who pays for the prompts teammates send to the room. One JSON object on stdout.
 *
 * - api-key: pay-as-you-go API billing (Anthropic Console or OpenAI Platform).
 * - cloud: Amazon Bedrock, Google Vertex AI, or Microsoft Foundry.
 * - gateway: a company LLM gateway set through ANTHROPIC_BASE_URL.
 * - plan: a personal or company chat plan (Claude.ai or ChatGPT). Teammates' prompts count against it, so hosting
 *   with one needs the host's consent.
 * - signed-out / unknown: nothing usable was found, or the CLI did not say.
 */
export type AgentLoginKind = "api-key" | "cloud" | "gateway" | "plan" | "signed-out" | "unknown";

const agentLoginKinds: readonly AgentLoginKind[] = ["api-key", "cloud", "gateway", "plan", "signed-out", "unknown"];

/** The `--claude-auth` modes: bill an API key, use the Claude.ai plan, or let Claude Code choose. */
export type ClaudeAuthMode = "subscription" | "api-key" | "auto";

/** `claude auth status --json` fields, each present only when it has the expected type. */
export interface ClaudeStatusFacts {
  loggedIn?: boolean;
  authMethod?: string;
}

export interface AgentLogin {
  provider: AgentProvider;
  kind: AgentLoginKind;
  /** Short description for status lines, such as "Anthropic API key" or "Claude Max plan". */
  label: string;
  /** For Claude: the --claude-auth mode that uses this login without changing it. */
  claudeAuth?: ClaudeAuthMode;
  /**
   * For Claude: what `claude auth status` itself said. The VS Code extension checks a fixed API-key or Claude.ai
   * choice with these facts rather than this classification, and gets them here so that only the CLI runs Claude.
   */
  claudeStatus?: ClaudeStatusFacts;
  /** For Claude: why `claude auth status` could not be read, when it could not. */
  claudeStatusError?: string;
}

export interface AgentLoginReport extends AgentLogin {
  /** Whether the host has already agreed to host with this provider's plan. */
  consented: boolean;
  /** For a plan: what the host agrees to. */
  consent?: { title: string; detail: string };
}

/** The `claude auth status --json` facts in `value`, keeping only fields of the right type; undefined unless it is an object. */
export function claudeStatusFacts(value: unknown): ClaudeStatusFacts | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.loggedIn === "boolean" ? { loggedIn: record.loggedIn } : {}),
    ...(typeof record.authMethod === "string" ? { authMethod: record.authMethod } : {}),
  };
}

/**
 * Reads one line of `multicode agent-login` output. The CLI may be an older or custom one (`multicode.executable`),
 * so everything but `kind` and `label` is optional, a field of the wrong type is dropped, and a kind this version
 * doesn't know reads as unknown. Undefined when the line is not a report.
 */
export function parseAgentLoginReport(line: string, provider: AgentProvider): AgentLoginReport | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== "string" || typeof record.label !== "string") return undefined;
  const kind = agentLoginKinds.includes(record.kind as AgentLoginKind) ? record.kind as AgentLoginKind : "unknown";
  const claudeAuth = record.claudeAuth === "subscription" || record.claudeAuth === "api-key" || record.claudeAuth === "auto" ? record.claudeAuth : undefined;
  const status = claudeStatusFacts(record.claudeStatus);
  const consent = record.consent && typeof record.consent === "object" ? record.consent as Record<string, unknown> : undefined;
  return {
    provider,
    kind,
    label: record.label,
    consented: record.consented === true,
    ...(claudeAuth ? { claudeAuth } : {}),
    ...(status ? { claudeStatus: status } : {}),
    ...(typeof record.claudeStatusError === "string" ? { claudeStatusError: record.claudeStatusError } : {}),
    ...(typeof consent?.title === "string" && typeof consent.detail === "string" ? { consent: { title: consent.title, detail: consent.detail } } : {}),
  };
}
