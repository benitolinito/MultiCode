/**
 * Host-local output from an agent process: its stderr, anything it printed
 * that is not protocol, and short notices about faults. Diagnostics never
 * become room events, because they can hold paths, config and credentials;
 * text that does leave the process goes through `redactSecrets` below.
 *
 * `log` lines are raw (already redacted) output for the host's log file.
 * `notice` entries are short, and worth showing the host as they happen.
 */
export interface AgentDiagnostic {
  level: "log" | "notice";
  text: string;
}

export type AgentDiagnosticSink = (entry: AgentDiagnostic) => void;

/** Used when the embedder supplies no sink: notices reach the host's terminal, raw lines are dropped. */
export function terminalDiagnostics(provider: string): AgentDiagnosticSink {
  return (entry) => {
    if (entry.level === "notice") process.stderr.write(`[${provider}] ${entry.text}\n`);
  };
}

/** Delivers a diagnostic without letting a failing sink break the adapter. */
export function deliverDiagnostic(sink: AgentDiagnosticSink, entry: AgentDiagnostic): void {
  try { sink(entry); } catch { /* A log that cannot be written must not take the agent down. */ }
}

/** Longest single diagnostic line kept; agent logs can carry whole files or payloads. */
const maximumDiagnosticLineLength = 2_000;

export function capDiagnosticLine(line: string): string {
  return line.length > maximumDiagnosticLineLength ? `${line.slice(0, maximumDiagnosticLineLength)}…` : line;
}

/** Environment variables whose values are agent credentials. */
const credentialVariables = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"] as const;

/** Shorter values are not credentials, and replacing them would mangle ordinary text. */
const minimumCredentialLength = 8;

/**
 * Removes credentials from text that leaves the agent process: API keys by
 * shape (Anthropic `sk-ant-…`, OpenAI `sk-…` and `sk-proj-…`), bearer tokens,
 * and the literal values of the credential variables in `environment`.
 */
export function redactSecrets(text: string, environment: NodeJS.ProcessEnv = process.env): string {
  let redacted = text;
  const credentials = credentialVariables
    .map((name) => environment[name]?.trim())
    .filter((value): value is string => Boolean(value) && (value as string).length >= minimumCredentialLength)
    .sort((left, right) => right.length - left.length);
  // Literal values first, so a key that also matches a pattern is not left half-replaced.
  for (const credential of credentials) redacted = redacted.split(credential).join("[REDACTED]");
  return redacted
    // No word boundary for Anthropic keys: they can follow encoded text such as `%3D`.
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/Bearer\s+\S+/g, "Bearer [REDACTED]");
}

/** Variables named for a credential, such as the one a custom provider's `env_key` points at. */
const credentialVariableName = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD)$/i;

/**
 * redactSecrets for an agent's own error text, which quotes the request that failed: also the login and the query values
 * of a URL, where a custom provider's key can be, and the value of any variable named for a credential, which a
 * provider's answer can repeat. Not for text people or commands wrote, whose links it would spoil.
 */
export function redactRequestSecrets(text: string, environment: NodeJS.ProcessEnv = process.env): string {
  const values = Object.entries(environment)
    .flatMap(([name, value]) => credentialVariableName.test(name) && value && value.trim().length >= minimumCredentialLength ? [value.trim()] : [])
    .sort((left, right) => right.length - left.length);
  let redacted = redactSecrets(text, environment);
  for (const value of values) redacted = redacted.split(value).join("[REDACTED]");
  return redacted.replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (url) => url
    .replace(/^([a-z]+:\/\/)[^/?#]*@/i, "$1[REDACTED]@")
    .replace(/([?&][^=&#]*=)[^&#]*/g, "$1[REDACTED]"));
}

/** Terminal colour and cursor sequences, which a log file would otherwise keep verbatim. */
const ansiPattern = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ansiPattern, "");
}

/** One line of an agent's own output as the host's log keeps it: colour codes stripped, secrets redacted, length capped. */
export function diagnosticOutputLine(raw: string, environment: NodeJS.ProcessEnv): string {
  return capDiagnosticLine(redactSecrets(stripAnsi(raw), environment).trimEnd());
}
