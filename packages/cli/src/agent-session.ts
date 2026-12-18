import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseSandboxDomains } from "@multicode/agent-adapters";
import type { AgentProvider } from "@multicode/protocol";
import { isCheckedDomainList } from "./room/room-state-schema.js";

/**
 * Remembers the agent conversations hosted from each workspace, per agent, so
 * a restarted host can continue the last one with `--resume`, or an earlier
 * one with `--resume-conversation`. Only each conversation's ID, when it was
 * last used, how its first prompt began and for Claude the sandbox it ran in
 * are stored; the transcript stays in the agent's own session storage.
 */
interface AgentSessionRecord extends RecentConversationRecord {
  /**
   * The workspace's recent conversations, newest first, this one included.
   * Additive (0.6.0): older versions read only the top-level fields, and drop
   * this when they record a conversation of their own.
   */
  recent?: RecentConversationRecord[];
}

interface RecentConversationRecord {
  sessionId: string;
  updatedAt: number;
  /** How the conversation's first prompt began. Additive (0.6.0). */
  title?: string;
  /**
   * Claude only: the conversation ran with --claude-sandbox, letting sandboxed
   * commands reach these domains. Additive: 0.4.18 and earlier read only
   * sessionId (and drop this when they record a conversation of their own).
   */
  claudeSandbox?: { allowedDomains: string[] };
}

/** A conversation hosted from the workspace before, as `multicode conversations` lists it. */
export interface RecentAgentConversation extends LastAgentSession {
  updatedAt: number;
  title?: string;
}

/** How many conversations a workspace remembers per agent. */
export const recentConversationLimit = 20;
const titleLength = 120;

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

async function readRecord(provider: AgentProvider, workspace: string, dataDirectory: string): Promise<Record<string, unknown> | undefined> {
  try {
    const record = JSON.parse(await readFile(await recordPath(provider, workspace, dataDirectory), "utf8")) as unknown;
    return record && typeof record === "object" && !Array.isArray(record) ? record as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** One recorded conversation as read back, or undefined when it has no ID to continue. */
function recordedConversation(provider: AgentProvider, record: unknown): RecentAgentConversation | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const entry = record as Record<string, unknown>;
  if (typeof entry.sessionId !== "string" || !idPatterns[provider].test(entry.sessionId)) return undefined;
  // Present at all (JSON has no undefined) means the conversation was sandboxed; a Codex record never is.
  const sandboxed = provider === "claude" && Object.hasOwn(entry, "claudeSandbox");
  const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
  const title = typeof entry.title === "string" ? conversationTitle(entry.title) : "";
  return { sessionId: entry.sessionId, updatedAt, ...(title ? { title } : {}), ...(sandboxed ? { claudeSandbox: recordedSandbox(entry.claudeSandbox) } : {}) };
}

/** The workspace's recorded conversations, newest first: the last one, then the earlier ones a 0.6.0 or newer host remembered. */
function recordedConversations(provider: AgentProvider, record: Record<string, unknown> | undefined): RecentAgentConversation[] {
  if (!record) return [];
  const last = recordedConversation(provider, record);
  const earlier = Array.isArray(record.recent) ? record.recent.map((entry) => recordedConversation(provider, entry)) : [];
  const seen = new Set<string>();
  const listed: RecentAgentConversation[] = [];
  for (const conversation of [last, ...earlier]) {
    if (!conversation || seen.has(conversation.sessionId)) continue;
    seen.add(conversation.sessionId);
    // The top-level record is the one an older host may have written alone: a title only the list kept still counts.
    listed.push(conversation === last && !last.title ? { ...last, ...titleOf(earlier, last.sessionId) } : conversation);
  }
  // Stable: an older host's record has no times to order by, and its one conversation comes first.
  return listed.sort((left, right) => right.updatedAt - left.updatedAt).slice(0, recentConversationLimit);
}

const titleOf = (conversations: (RecentAgentConversation | undefined)[], sessionId: string) => {
  const title = conversations.find((conversation) => conversation?.sessionId === sessionId)?.title;
  return title ? { title } : {};
};

/** A prompt's first line, trimmed to a title; empty when it has no text. */
export function conversationTitle(prompt: string): string {
  const line = prompt.split(/\r?\n/).map((text) => text.trim()).find(Boolean) ?? "";
  // Control characters would rewrite the terminal that lists it; bidi controls and invisible characters would make it
  // read as something else (any participant's prompt can name a conversation).
  const clean = line.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").replace(/\s+/g, " ").trim();
  return clean.length > titleLength ? `${clean.slice(0, titleLength - 1).trimEnd()}…` : clean;
}

const withoutDetails = ({ sessionId, claudeSandbox }: RecentAgentConversation): LastAgentSession => ({ sessionId, ...(claudeSandbox ? { claudeSandbox } : {}) });

/** The workspace's last conversation for `provider`, with the Claude sandbox it ran in; undefined when there is none to continue. */
export async function readLastAgentConversation(provider: AgentProvider, workspace: string, dataDirectory = defaultDataDirectory()): Promise<LastAgentSession | undefined> {
  const last = recordedConversation(provider, await readRecord(provider, workspace, dataDirectory));
  return last ? withoutDetails(last) : undefined;
}

/** The conversations hosted from the workspace with `provider`, newest first. */
export async function listAgentConversations(provider: AgentProvider, workspace: string, dataDirectory = defaultDataDirectory()): Promise<RecentAgentConversation[]> {
  return recordedConversations(provider, await readRecord(provider, workspace, dataDirectory));
}

/** One of the workspace's recorded conversations, with the Claude sandbox it ran in; undefined when the workspace has no such conversation. */
export async function readAgentConversation(provider: AgentProvider, workspace: string, sessionId: string, dataDirectory = defaultDataDirectory()): Promise<LastAgentSession | undefined> {
  const found = (await listAgentConversations(provider, workspace, dataDirectory)).find((conversation) => conversation.sessionId === sessionId);
  return found ? withoutDetails(found) : undefined;
}

/** Each record file's last write, so the read-and-write of one never loses another's. */
const writes = new Map<string, Promise<void>>();

/**
 * Records `sessionId` as the workspace's last conversation, with the Claude
 * sandbox it runs in; a conversation without one records none, so turning
 * the sandbox off sticks. Codex never records one. `title` (the prompt that
 * started it) is kept only while the conversation has none. Earlier
 * conversations stay listed, up to recentConversationLimit.
 */
export async function recordAgentSession(provider: AgentProvider, workspace: string, sessionId: string, conversation: { claudeSandbox?: { allowedDomains: readonly string[] }; title?: string } = {}, dataDirectory = defaultDataDirectory(), now = Date.now()): Promise<void> {
  if (!idPatterns[provider].test(sessionId)) throw new Error(provider === "claude" ? "Claude session ID must be a UUID" : "Unexpected Codex thread ID");
  const sandbox = provider === "claude" && conversation.claudeSandbox ? { claudeSandbox: { allowedDomains: parseSandboxDomains(conversation.claudeSandbox.allowedDomains) } } : {};
  const file = await recordPath(provider, workspace, dataDirectory);
  const write = (writes.get(file) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const earlier = recordedConversations(provider, await readRecord(provider, workspace, dataDirectory));
    const title = earlier.find((entry) => entry.sessionId === sessionId)?.title || conversationTitle(conversation.title ?? "");
    const current: RecentConversationRecord = { sessionId, updatedAt: now, ...(title ? { title } : {}), ...sandbox };
    const recent = [current, ...earlier.filter((entry) => entry.sessionId !== sessionId).map(recentRecord)].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, recentConversationLimit);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const record: AgentSessionRecord = { ...current, recent };
    await writeFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  });
  writes.set(file, write);
  try {
    await write;
  } finally {
    if (writes.get(file) === write) writes.delete(file);
  }
}

/** A listed conversation as written back. A damaged sandbox stays on, with no domains, as it was read. */
const recentRecord = ({ sessionId, updatedAt, title, claudeSandbox }: RecentAgentConversation): RecentConversationRecord => ({
  sessionId,
  updatedAt,
  ...(title ? { title } : {}),
  ...(claudeSandbox ? { claudeSandbox: { allowedDomains: [...claudeSandbox.allowedDomains] } } : {}),
});

/** When a conversation was last used, as the list shows it. */
export function conversationAge(updatedAt: number, now = Date.now()): string {
  if (!updatedAt) return "some time ago";
  const minutes = Math.max(0, Math.round((now - updatedAt) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days} d ago` : new Date(updatedAt).toISOString().slice(0, 10);
}
