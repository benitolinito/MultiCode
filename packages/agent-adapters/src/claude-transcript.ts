/**
 * Moving a Claude conversation to another machine, for a room handoff: read the session's transcript (and its
 * subagents') where the Agent SDK keeps it, and write it where the SDK on the new host looks for it, so the new
 * host resumes the same conversation. The SDK reads what it finds; `installClaudeTranscript` checks it can, and
 * takes the files back out when it can't, so the caller falls back to a summary.
 */
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSessionInfo, importSessionToStore, type SessionKey, type SessionStore, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { agentHome } from "./agent-home.js";

/** One transcript file: the main one (no `subpath`) or a subagent's, as JSON entries. */
export interface ClaudeTranscriptFile { subpath?: string; entries: SessionStoreEntry[] }
/** A session's transcript as it left the old host, with the directory it ran in there. */
export interface ClaudeTranscript { sessionId: string; root: string; files: ClaudeTranscriptFile[] }

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const subpathPattern = /^subagents(\/[A-Za-z0-9._-]+)+$/;
const maxProjectKeyLength = 200;

/** The SDK's portable djb2 hash, so a long path gets the same key as the SDK gives it. */
function djb2(text: string): number {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
  return hash;
}

/** The directory name the SDK keeps a project's sessions under: the path with every other character a dash, cut at 200 with a hash. */
export function claudeProjectKey(directory: string, platform: NodeJS.Platform = process.platform): string {
  const source = platform === "darwin" ? directory.normalize("NFC") : directory;
  const key = source.replace(/[^a-zA-Z0-9]/g, "-");
  return key.length <= maxProjectKeyLength ? key : `${key.slice(0, maxProjectKeyLength)}-${Math.abs(djb2(source)).toString(36)}`;
}

/** Claude Code's own folder: CLAUDE_CONFIG_DIR or ~/.claude. */
export function claudeConfigDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.CLAUDE_CONFIG_DIR?.trim() || path.join(agentHome(environment), ".claude");
}

/** Where the SDK keeps `cwd`'s sessions, in Claude Code's own folder. */
export async function claudeProjectDirectory(cwd: string, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const config = claudeConfigDirectory(environment);
  const named = environment.CLAUDE_CONFIG_DIR?.trim() ? environment.CLAUDE_CODE_PROJECT_DIR_NAME?.trim() : undefined;
  const key = named && /^[A-Za-z0-9._-]+$/.test(named) && named !== "." && named !== ".." ? named : claudeProjectKey(await realpath(cwd));
  return path.join(config, "projects", key);
}

/**
 * The name Claude Code gave `sessionId`'s plan file (`<plans folder>/<slug>.md`), from the `slug` its transcript
 * entries carry; undefined when the transcript has none yet or can't be read. The slug stays the same when the
 * session resumes. Only an entry's own field counts: a message or a tool result can hold any text, `"slug":"…"` included.
 */
export async function claudeSessionPlanSlug(sessionId: string, cwd: string, environment: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (!sessionIdPattern.test(sessionId)) return undefined;
  const transcript = await readFile(path.join(await claudeProjectDirectory(cwd, environment), `${sessionId}.jsonl`), "utf8").catch(() => undefined);
  for (const line of (transcript ?? "").split("\n").reverse()) {
    if (!line.includes('"slug"')) continue;
    let entry: { sessionId?: unknown; slug?: unknown } | null;
    // Claude Code may be writing the last line.
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.sessionId === sessionId && typeof entry.slug === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.slug)) return entry.slug;
  }
  return undefined;
}

/** The transcript of `sessionId`, which ran in `cwd`, with its subagents'. Throws when the SDK can't find it. */
export async function exportClaudeTranscript(sessionId: string, cwd: string): Promise<ClaudeTranscript> {
  if (!sessionIdPattern.test(sessionId)) throw new Error("Not a Claude session id");
  const files = new Map<string, ClaudeTranscriptFile>();
  const store: SessionStore = {
    append: async (key: SessionKey, entries: SessionStoreEntry[]) => {
      const name = key.subpath ?? "";
      const file = files.get(name) ?? { ...(key.subpath ? { subpath: key.subpath } : {}), entries: [] };
      file.entries.push(...entries);
      files.set(name, file);
    },
    load: async () => null,
  };
  const root = await realpath(cwd);
  await importSessionToStore(sessionId, store, { dir: root, includeSubagents: true });
  if (!files.get("")?.entries.length) throw new Error("The conversation's transcript is empty or missing");
  return { sessionId, root, files: [...files.values()] };
}

/** `entry` with its working directory moved from `from` to `to`, when it was in `from`. */
export function movedTranscriptEntry(entry: SessionStoreEntry, from: string, to: string): SessionStoreEntry {
  const cwd = entry.cwd;
  if (typeof cwd !== "string" || from === to) return entry;
  if (cwd === from) return { ...entry, cwd: to };
  // The old host may run another system, so its paths may use either separator.
  const base = from.replace(/[\\/]+$/, "");
  const separator = cwd[base.length];
  if (!cwd.startsWith(base) || (separator !== "/" && separator !== "\\")) return entry;
  return { ...entry, cwd: path.join(to, ...cwd.slice(base.length + 1).split(/[\\/]+/).filter(Boolean)) };
}

/** Where each file of a transcript goes, relative to the project directory; throws on a name that would leave it. */
export function claudeTranscriptPaths(transcript: Pick<ClaudeTranscript, "sessionId" | "files">): { file: ClaudeTranscriptFile; jsonl: string; meta: string }[] {
  if (!sessionIdPattern.test(transcript.sessionId)) throw new Error("Not a Claude session id");
  return transcript.files.map((file) => {
    if (file.subpath === undefined) return { file, jsonl: `${transcript.sessionId}.jsonl`, meta: "" };
    if (!subpathPattern.test(file.subpath) || file.subpath.split("/").some((part) => part === "." || part === "..")) throw new Error("The transcript names a file outside the conversation");
    const base = path.join(transcript.sessionId, ...file.subpath.split("/"));
    return { file, jsonl: `${base}.jsonl`, meta: `${base}.meta.json` };
  });
}

/**
 * How installing a transcript went: `installed` new on this machine; `updated` over an earlier copy of the same
 * conversation that what arrived continues (a room handed back to a machine that hosted it); `existing` an earlier
 * copy is kept as it was, because what arrived doesn't continue it or couldn't be written over it; `unreadable` the
 * SDK couldn't read what arrived, which was taken out again.
 */
export type ClaudeTranscriptInstall = "installed" | "updated" | "existing" | "unreadable";

/** The entries that make up a conversation. */
const conversationEntries: ReadonlySet<unknown> = new Set(["user", "assistant", "system", "attachment", "progress"]);

/**
 * `entry` as a transcript from another machine may hold it: a part of the conversation, else undefined. The others
 * record a session's state on the machine it ran on, which Claude Code takes up again when it resumes, such as a
 * worktree it moves into, wherever that is. The name of its plan file goes too: this machine's own plan could have it.
 */
function conversationEntry(entry: SessionStoreEntry): SessionStoreEntry | undefined {
  if (!conversationEntries.has(entry.type) || typeof entry.uuid !== "string") return undefined;
  const { slug: _slug, ...rest } = entry;
  return rest as SessionStoreEntry;
}

/**
 * Each file's lines as the SDK reads them: the conversation only (conversationEntry), with working directories moved
 * from the old host's checkout to `root`.
 */
function transcriptFiles(transcript: ClaudeTranscript, root: string): { jsonl: string; meta: string; lines: string; sidecar?: string }[] {
  return claudeTranscriptPaths(transcript).map(({ file, jsonl, meta }) => {
    const entries = file.entries.flatMap((entry) => { const kept = conversationEntry(entry); return kept ? [movedTranscriptEntry(kept, transcript.root, root)] : []; });
    const metadata = file.entries.filter((entry) => entry.type === "agent_metadata").at(-1);
    let sidecar: string | undefined;
    if (meta && metadata) { const { type: _type, ...rest } = metadata; sidecar = JSON.stringify(rest); }
    return { jsonl, meta, lines: entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", ...(sidecar !== undefined ? { sidecar } : {}) };
  });
}

const uuidsOf = (transcript: Pick<ClaudeTranscript, "files">): string[] => (transcript.files.find((file) => file.subpath === undefined)?.entries ?? []).flatMap((entry) => typeof entry.uuid === "string" ? [entry.uuid] : []);

async function readable(sessionId: string, root: string): Promise<boolean> {
  return (await getSessionInfo(sessionId, { dir: root }).catch(() => undefined))?.sessionId === sessionId;
}

/**
 * Write `transcript` where the SDK looks for `cwd`'s sessions, then check the SDK reads it; see
 * `ClaudeTranscriptInstall` for the outcomes. Nothing that was on this machine before is ever removed.
 */
export async function installClaudeTranscript(transcript: ClaudeTranscript, cwd: string, environment: NodeJS.ProcessEnv = process.env): Promise<ClaudeTranscriptInstall> {
  const root = await realpath(cwd);
  const directory = await claudeProjectDirectory(root, environment);
  const files = transcriptFiles(transcript, root);
  if (await readable(transcript.sessionId, root)) return replaceEarlierCopy(transcript, root, directory, files);
  const sessionDirectory = path.join(directory, transcript.sessionId);
  const sessionDirectoryExisted = await stat(sessionDirectory).then(() => true, () => false);
  const written: string[] = [];
  try {
    for (const { jsonl, meta, lines, sidecar } of files) {
      const target = path.join(directory, jsonl);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      // Each path counts as written only once its exclusive write succeeded, so a file already there is never removed.
      await writeFile(target, lines, { mode: 0o600, flag: "wx" });
      written.push(target);
      if (sidecar !== undefined) {
        await writeFile(path.join(directory, meta), sidecar, { mode: 0o600, flag: "wx" });
        written.push(path.join(directory, meta));
      }
    }
    if (await readable(transcript.sessionId, root)) return "installed";
  } catch {
    // Falls through to removing what was written.
  }
  await Promise.all(written.map((file) => rm(file, { force: true })));
  // Only a directory this call made: one that was there before may hold this machine's own subagent files.
  if (!sessionDirectoryExisted) await rm(sessionDirectory, { recursive: true, force: true });
  return "unreadable";
}

/**
 * This machine already has the conversation, from when it hosted the room before. What arrived is written over it
 * when it continues it (every message here is in it, and it has more), and the earlier copy is put back if the SDK
 * can't read the result; otherwise the earlier copy is kept.
 */
async function replaceEarlierCopy(transcript: ClaudeTranscript, root: string, directory: string, files: ReturnType<typeof transcriptFiles>): Promise<ClaudeTranscriptInstall> {
  let earlier: ClaudeTranscript | undefined;
  try { earlier = await exportClaudeTranscript(transcript.sessionId, root); } catch { return "existing"; }
  const arrived = new Set(uuidsOf(transcript));
  const kept = uuidsOf(earlier);
  if (!kept.length || arrived.size <= kept.length || !kept.every((uuid) => arrived.has(uuid))) return "existing";
  const backups = new Map<string, Buffer | undefined>();
  try {
    for (const { jsonl, meta, lines, sidecar } of files) {
      for (const [relative, content] of [[jsonl, lines], ...(sidecar !== undefined ? [[meta, sidecar]] : [])] as [string, string][]) {
        const target = path.join(directory, relative);
        backups.set(target, await readFile(target).catch(() => undefined));
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { mode: 0o600 });
      }
    }
    if (await readable(transcript.sessionId, root)) return "updated";
  } catch {
    // Falls through to putting the earlier copy back.
  }
  await Promise.all([...backups].map(([file, content]) => content ? writeFile(file, content, { mode: 0o600 }) : rm(file, { force: true })));
  return "existing";
}
