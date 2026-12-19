import { runAgentProbe } from "./agent-exec.js";

/** The `claude auth status --json` fields MultiCode reads, each present only when it has the expected type. */
export interface ClaudeAuthFacts {
  loggedIn?: boolean;
  authMethod?: string;
  subscriptionType?: string;
  apiProvider?: string;
  apiKeySource?: string;
}

/** What reading the status found: its facts, or why there are none, in words fit to show the host. */
export type ClaudeStatusReading = { facts: ClaudeAuthFacts; error?: undefined } | { facts?: undefined; error: string };

/** How long `claude auth status` may take to answer; it may refresh a sign-in first. */
export const claudeStatusTimeoutMs = 10_000;

/**
 * Where a signed-in Claude's credential comes from. `authMethod` names the
 * credential Claude will actually use, while `subscriptionType` describes the
 * Claude.ai account it remembers, which Claude still reports when an API key
 * (ANTHROPIC_API_KEY, or a Console login) takes over. So `api_key` wins over a
 * subscription type, for every caller: prompts then bill the API key.
 */
export type ClaudeCredential = "api-key" | "subscription" | "oauth-token" | "third-party" | "unknown";

export function claudeCredential(facts: ClaudeAuthFacts): ClaudeCredential {
  if (facts.authMethod === "api_key") return "api-key";
  if (facts.authMethod === "claude.ai" || facts.subscriptionType) return "subscription";
  if (facts.authMethod === "oauth_token") return "oauth-token";
  if (facts.authMethod === "third_party") return "third-party";
  return "unknown";
}

/** The facts of a parsed status, or undefined when it isn't a JSON object. */
export function claudeAuthFacts(status: unknown): ClaudeAuthFacts | undefined {
  if (!status || typeof status !== "object" || Array.isArray(status)) return undefined;
  const record = status as Record<string, unknown>;
  const facts: ClaudeAuthFacts = typeof record.loggedIn === "boolean" ? { loggedIn: record.loggedIn } : {};
  for (const key of ["authMethod", "subscriptionType", "apiProvider", "apiKeySource"] as const) {
    const value = record[key];
    if (typeof value === "string") facts[key] = value;
  }
  return facts;
}

/** The JSON object in `text`: all of it, or else what lies between its first `{` and last `}` (around a warning Claude printed, say). */
export function statusObject(text: string): unknown {
  for (const candidate of [text.trim(), text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try { return JSON.parse(candidate) as unknown; } catch { /* Try the next candidate. */ }
  }
  return undefined;
}

/**
 * What `claude auth status --json` said, from its parsed status, or, when that
 * is not a JSON object, why: Claude's own output if it failed, else that the
 * status was unreadable.
 */
export function claudeStatusReading(status: unknown, output: string, exitCode: number | null): ClaudeStatusReading {
  const facts = claudeAuthFacts(status);
  if (facts) return { facts };
  return { error: exitCode !== 0 ? output.trim().slice(0, 1_000) || `Claude exited with code ${exitCode ?? "unknown"}` : "Claude returned an unreadable authentication status" };
}

/**
 * Asks the Claude CLI how it is signed in: the one place MultiCode runs
 * `claude auth status`. The status is read from stdout, then from everything
 * Claude printed, so a warning beside it doesn't hide it. Rejects only when
 * Claude cannot be run or does not answer in time.
 */
export async function readClaudeStatus(executable: string, environment: NodeJS.ProcessEnv, timeoutMs = claudeStatusTimeoutMs): Promise<ClaudeStatusReading> {
  const { stdout, stderr, exitCode } = await runAgentProbe(executable, ["auth", "status", "--json"], environment, timeoutMs);
  const output = `${stdout}\n${stderr}`.trim();
  const fromStdout = statusObject(stdout);
  return claudeStatusReading(claudeAuthFacts(fromStdout) ? fromStdout : statusObject(output), output, exitCode);
}
