/**
 * Host-local output from an agent process: its stderr, anything it printed
 * that is not protocol, and short notices about faults. Diagnostics never
 * become room events, because they can hold paths, config and credentials.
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
export const maximumDiagnosticLineLength = 2_000;

export function capDiagnosticLine(line: string): string {
  return line.length > maximumDiagnosticLineLength ? `${line.slice(0, maximumDiagnosticLineLength)}…` : line;
}
