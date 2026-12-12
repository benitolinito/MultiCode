import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseSandboxDomains } from "@multicode/agent-adapters";
import type { AgentProvider } from "@multicode/protocol";
import { isCheckedDomainList } from "./room/room-state-schema.js";

/**
 * Remembers the last agent conversation hosted from each workspace, per agent,
 * so a restarted host can continue it with `--resume`. Only the conversation's
 * ID is stored, and for Claude the sandbox it ran in; the transcript stays in
 * the agent's own session storage.
 */
interface AgentSessionRecord {
  sessionId: string;
  updatedAt: number;
  /**
   * Claude only: the conversation ran with --claude-sandbox, letting sandboxed
   * commands reach these domains. Additive: 0.4.18 and earlier read only
   * sessionId (and drop this when they record a conversation of their own).
   */
  claudeSandbox?: { allowedDomains: string[] };
}

/** The conversation `--resume` continues. */
export interface LastAgentSession {
  sessionId: string;
  /**
   * The Claude sandbox the conversation ran in. A recorded sandbox that is
   * damaged keeps the sandbox on with no allowed domains (`damaged`), so
   * damage never turns it off. Never set for Codex.
   */
  claudeSandbox?: { allowedDomains: string[]; damaged?: true };
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idPatterns: Record<AgentProvider, RegExp> = { claude: uuidPattern, codex: /^[A-Za-z0-9_-]{8,128}$/ };
const defaultDataDirectory = () => path.join(homedir(), ".multicode");

async function recordPath(provider: AgentProvider, workspace: string, dataDirectory: string): Promise<string> {
  const key = createHash("sha256").update(await realpath(workspace)).digest("hex");
  return path.join(dataDirectory, `${provider}-sessions`, `${key}.json`);
}

/** A recorded Claude sandbox as written (a checked allowlist), else the fail-closed stand-in: on, with no domains. */
function recordedSandbox(value: unknown): NonNullable<LastAgentSession["claudeSandbox"]> {
  const domains = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).allowedDomains : undefined;
  if (Array.isArray(domains) && domains.every((domain) => typeof domain === "string") && isCheckedDomainList(domains as string[])) return { allowedDomains: [...domains as string[]] };
  return { allowedDomains: [], damaged: true };
}

/** The workspace's last conversation for `provider`, with the Claude sandbox it ran in; undefined when there is none to continue. */
export async function readLastAgentConversation(provider: AgentProvider, workspace: string, dataDirectory = defaultDataDirectory()): Promise<LastAgentSession | undefined> {
  let record: Partial<AgentSessionRecord>;
  try {
    record = JSON.parse(await readFile(await recordPath(provider, workspace, dataDirectory), "utf8")) as Partial<AgentSessionRecord>;
  } catch {
    return undefined;
  }
  if (!record || typeof record !== "object" || typeof record.sessionId !== "string" || !idPatterns[provider].test(record.sessionId)) return undefined;
  // Present at all (JSON has no undefined) means the conversation was sandboxed; a Codex record never is.
  const sandboxed = provider === "claude" && Object.hasOwn(record, "claudeSandbox");
  return { sessionId: record.sessionId, ...(sandboxed ? { claudeSandbox: recordedSandbox(record.claudeSandbox) } : {}) };
}

export async function readLastAgentSession(provider: AgentProvider, workspace: string, dataDirectory = defaultDataDirectory()): Promise<string | undefined> {
  return (await readLastAgentConversation(provider, workspace, dataDirectory))?.sessionId;
}

/**
 * Records `sessionId` as the workspace's last conversation, with the Claude
 * sandbox it runs in; a conversation without one records none, so turning
 * the sandbox off sticks. Codex never records one.
 */
export async function recordAgentSession(provider: AgentProvider, workspace: string, sessionId: string, conversation: { claudeSandbox?: { allowedDomains: readonly string[] } } = {}, dataDirectory = defaultDataDirectory(), now = Date.now()): Promise<void> {
  if (!idPatterns[provider].test(sessionId)) throw new Error(provider === "claude" ? "Claude session ID must be a UUID" : "Unexpected Codex thread ID");
  const sandbox = provider === "claude" && conversation.claudeSandbox ? { claudeSandbox: { allowedDomains: parseSandboxDomains(conversation.claudeSandbox.allowedDomains) } } : {};
  const file = await recordPath(provider, workspace, dataDirectory);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const record: AgentSessionRecord = { sessionId, updatedAt: now, ...sandbox };
  await writeFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
