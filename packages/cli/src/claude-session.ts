import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Remembers the last Claude conversation hosted from each workspace so a
 * restarted host can continue it with `--resume-claude`. Only the session ID
 * is stored; the transcript stays in Claude's own session storage.
 */
interface ClaudeSessionRecord {
  sessionId: string;
  updatedAt: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function recordPath(workspace: string, dataDirectory: string): Promise<string> {
  const key = createHash("sha256").update(await realpath(workspace)).digest("hex");
  return path.join(dataDirectory, "claude-sessions", `${key}.json`);
}

export async function readLastClaudeSession(workspace: string, dataDirectory = path.join(homedir(), ".multicode")): Promise<string | undefined> {
  try {
    const record = JSON.parse(await readFile(await recordPath(workspace, dataDirectory), "utf8")) as Partial<ClaudeSessionRecord>;
    return typeof record.sessionId === "string" && uuidPattern.test(record.sessionId) ? record.sessionId : undefined;
  } catch {
    return undefined;
  }
}

export async function recordClaudeSession(workspace: string, sessionId: string, dataDirectory = path.join(homedir(), ".multicode"), now = Date.now()): Promise<void> {
  if (!uuidPattern.test(sessionId)) throw new Error("Claude session ID must be a UUID");
  const file = await recordPath(workspace, dataDirectory);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const record: ClaudeSessionRecord = { sessionId, updatedAt: now };
  await writeFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
