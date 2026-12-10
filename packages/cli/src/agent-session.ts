import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentProvider } from "@multicode/protocol";

/**
 * Remembers the last agent conversation hosted from each workspace, per agent,
 * so a restarted host can continue it with `--resume`. Only the conversation's
 * ID is stored; the transcript stays in the agent's own session storage.
 */
interface AgentSessionRecord {
  sessionId: string;
  updatedAt: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idPatterns: Record<AgentProvider, RegExp> = { claude: uuidPattern, codex: /^[A-Za-z0-9_-]{8,128}$/ };
const defaultDataDirectory = () => path.join(homedir(), ".multicode");

async function recordPath(provider: AgentProvider, workspace: string, dataDirectory: string): Promise<string> {
  const key = createHash("sha256").update(await realpath(workspace)).digest("hex");
  return path.join(dataDirectory, `${provider}-sessions`, `${key}.json`);
}

export async function readLastAgentSession(provider: AgentProvider, workspace: string, dataDirectory = defaultDataDirectory()): Promise<string | undefined> {
  try {
    const record = JSON.parse(await readFile(await recordPath(provider, workspace, dataDirectory), "utf8")) as Partial<AgentSessionRecord>;
    return typeof record.sessionId === "string" && idPatterns[provider].test(record.sessionId) ? record.sessionId : undefined;
  } catch {
    return undefined;
  }
}

export async function recordAgentSession(provider: AgentProvider, workspace: string, sessionId: string, dataDirectory = defaultDataDirectory(), now = Date.now()): Promise<void> {
  if (!idPatterns[provider].test(sessionId)) throw new Error(provider === "claude" ? "Claude session ID must be a UUID" : "Unexpected Codex thread ID");
  const file = await recordPath(provider, workspace, dataDirectory);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const record: AgentSessionRecord = { sessionId, updatedAt: now };
  await writeFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
