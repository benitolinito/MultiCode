import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type AgentDiagnosticSink, redactSecrets } from "@multicode/agent-adapters";
import { err } from "./output.js";
import { sanitizeTerminalText } from "./terminal-text.js";

/**
 * The host's agent log: what Codex and Claude Code print on stderr, and the
 * details of their failures. Host-local by design; none of it reaches the
 * room. It holds no room content, only the agents' own diagnostics.
 */
const defaultDataDirectory = () => path.join(homedir(), ".multicode");

export function agentLogPath(dataDirectory = defaultDataDirectory()): string {
  return path.join(dataDirectory, "logs", "agent.log");
}

/** The log rotates to agent.log.1 once it would pass this size. */
const agentLogMaxBytes = 2 * 1024 * 1024;
/** A notice identical to one shown this recently is logged but not shown again. */
const noticeRepeatMs = 30_000;

interface AgentDiagnosticsOptions {
  roomId?: string;
  dataDirectory?: string;
  maxBytes?: number;
  now?: () => number;
  /** Where notices are shown; the host's stderr by default. */
  writeNotice?: (line: string) => void;
}

interface AgentDiagnosticsLog {
  sink: AgentDiagnosticSink;
  path: string;
  /** Resolves once every entry so far has been written (or dropped). */
  flush(): Promise<void>;
}

/**
 * A diagnostic sink for one agent. Every entry is appended to the agent log;
 * notices are also shown on the host's stderr. Raw `log` lines never are,
 * because the terminal UI turns each stderr line into a transcript entry.
 */
export function agentDiagnostics(provider: string, options: AgentDiagnosticsOptions = {}): AgentDiagnosticsLog {
  const file = agentLogPath(options.dataDirectory);
  const directory = path.dirname(file);
  const maxBytes = options.maxBytes ?? agentLogMaxBytes;
  const now = options.now ?? Date.now;
  const writeNotice = options.writeNotice ?? ((line: string) => { console.error(line); });
  const label = options.roomId ? `${provider} ${options.roomId}` : provider;
  const shownNotices = new Map<string, number>();
  let prepared = false;
  let queue: Promise<void> = Promise.resolve();

  const append = async (text: string): Promise<void> => {
    if (!prepared) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
      prepared = true;
    }
    const size = await stat(file).then((entry) => entry.size, () => 0);
    if (size > 0 && size + Buffer.byteLength(text) > maxBytes) await rename(file, `${file}.1`);
    await appendFile(file, text, { mode: 0o600 });
  };

  const sink: AgentDiagnosticSink = (entry) => {
    // It can carry names and output an agent chose, so no escape sequence reaches the terminal: not in a notice, and not
    // when the host prints the log.
    const text = sanitizeTerminalText(redactSecrets(entry.text));
    const time = new Date(now()).toISOString();
    const lines = text.split("\n").map((line) => `${time} [${label}] ${line}\n`).join("");
    // Serialized so rotation never races an append; a failed write is dropped, never thrown.
    queue = queue.then(() => append(lines)).catch(() => undefined);

    if (entry.level !== "notice") return;
    const at = now();
    const shownAt = shownNotices.get(text);
    if (shownAt !== undefined && at - shownAt < noticeRepeatMs) return;
    shownNotices.set(text, at);
    for (const [notice, seenAt] of shownNotices) if (at - seenAt >= noticeRepeatMs) shownNotices.delete(notice);
    writeNotice(err.muted(`[${provider}] ${text}`));
  };

  return { sink, path: file, flush: () => queue };
}
