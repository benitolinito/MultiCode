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
const credentialVariables = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"] as const;

/** Headers whose value is a credential. */
const credentialHeader = /auth|cookie|credential|key|password|secret|token/i;

/** The credentials among the headers Claude Code adds to its requests (`Name: value` lines), and each without its scheme. */
const customHeaderCredentials = (environment: NodeJS.ProcessEnv): string[] => (environment.ANTHROPIC_CUSTOM_HEADERS ?? "").split(/[\r\n]+/).flatMap((line) => {
  const colon = line.indexOf(":");
  if (colon < 0 || !credentialHeader.test(line.slice(0, colon))) return [];
  const value = line.slice(colon + 1).trim();
  return [value, value.replace(/^[A-Za-z][\w-]*\s+/, "")];
});

/** Shorter values are not credentials, and replacing them would mangle ordinary text. */
const minimumCredentialLength = 8;

/**
 * An HTTP header's name up to its value, as a request, a shell argument, JSON or code writes it: `Name: `, `"Name": "`,
 * `["Name"] = "`, `("Name", "`.
 */
export const headerStart = (name: string): string => String.raw`${name}(?:["'\\\]]{0,4}\s{0,4}[:=]|["'\\]{1,3}\s{0,4},)\s{0,4}["'\\]{0,3}`;
/** What follows `basic` or `bearer` in an Authorization header, whatever it is. */
const authorizationHeader = new RegExp(String.raw`(${headerStart("authorization")}(?:basic|bearer)\s{1,4})[^\s"'\\]+`, "gi");
/** A long value under any other scheme or none; "authorization: required" is too short. */
const schemelessHeader = new RegExp(String.raw`(${headerStart("authorization")}(?:[a-z][a-z0-9-]{0,30}\s{1,4})?)([a-z0-9._~+/=-]{16,})[^\s"'\\]*`, "gi");

/**
 * Whether a long value reads as a credential rather than prose, code or a path. A credential nearly always has a digit
 * in it. Code and paths are made of words (`docs/v2/authentication.md`, `getAuthorizationV2`): their runs of letters or
 * digits are several characters long, and random text's one or two.
 */
function readsAsCredential(value: string): boolean {
  if (!/\d/.test(value)) return false;
  if (!/[./]|[a-z][A-Z]/.test(value) || /[+=~]|\d{5}/.test(value)) return true;
  const runs = value.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/g) ?? [];
  return runs.join("").length < runs.length * 3.5;
}

/**
 * Removes credentials from text that leaves the agent process: API keys by
 * shape (Anthropic `sk-ant-…`, OpenAI `sk-…` and `sk-proj-…`), bearer tokens,
 * the credentials of an Authorization header, and the literal values of the
 * credential variables and custom headers in `environment`. Takes linear time: other people's
 * text goes through it, tens of thousands of characters at once.
 */
export function redactSecrets(text: string, environment: NodeJS.ProcessEnv = process.env): string {
  let redacted = text;
  const credentials = [...credentialVariables.map((name) => environment[name]?.trim()), ...customHeaderCredentials(environment)]
    .filter((value): value is string => Boolean(value) && (value as string).length >= minimumCredentialLength)
    .sort((left, right) => right.length - left.length);
  // Literal values first, so a key that also matches a pattern is not left half-replaced.
  for (const credential of credentials) redacted = redacted.split(credential).join("[REDACTED]");
  return redacted
    // No word boundary for Anthropic keys: they can follow encoded text such as `%3D`.
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(authorizationHeader, "$1[REDACTED]")
    // A value in quotes of its own is no code, so a digit is enough.
    .replace(schemelessHeader, (match: string, start: string, value: string) => (/["']$/.test(start) ? /\d/.test(value) : readsAsCredential(value)) ? `${start}[REDACTED]` : match)
    .replace(/(\bbearer\s{1,4})([A-Za-z0-9._~+/=-]{16,})/gi, (match: string, start: string, value: string) => readsAsCredential(value) ? `${start}[REDACTED]` : match)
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
    .replace(/([?&][^=&#?]*=)[^&#]*/g, "$1[REDACTED]"));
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
