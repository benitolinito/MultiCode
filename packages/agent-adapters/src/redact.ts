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

/** Terminal colour and cursor sequences, which a log file would otherwise keep verbatim. */
const ansiPattern = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ansiPattern, "");
}
