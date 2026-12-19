/**
 * Moving a Claude conversation to another machine, for a room handoff: read the session's transcript (and its
 * subagents') where the Agent SDK keeps it, and write it where the SDK on the new host looks for it, so the new
 * host resumes the same conversation. The SDK reads what it finds; `installClaudeTranscript` checks it can, and
 * takes the files back out when it can't, so the caller falls back to a summary.
 */
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { getSessionInfo, importSessionToStore, type SessionKey, type SessionStore, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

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

/** Where the SDK keeps `cwd`'s sessions, under CLAUDE_CONFIG_DIR or ~/.claude. */
export async function claudeProjectDirectory(cwd: string, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const config = environment.CLAUDE_CONFIG_DIR?.trim() || path.join(homedir(), ".claude");
  const named = environment.CLAUDE_CONFIG_DIR?.trim() ? environment.CLAUDE_CODE_PROJECT_DIR_NAME?.trim() : undefined;
  const key = named && /^[A-Za-z0-9._-]+$/.test(named) && named !== "." && named !== ".." ? named : claudeProjectKey(await realpath(cwd));
  return path.join(config, "projects", key);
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
 * Write `transcript` where the SDK looks for `cwd`'s sessions, then check the SDK reads it. Returns false, with
 * the files removed again, when it doesn't; refuses to replace a session this machine already has.
 */
export async function installClaudeTranscript(transcript: ClaudeTranscript, cwd: string, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const root = await realpath(cwd);
  const directory = await claudeProjectDirectory(root, environment);
  const targets = claudeTranscriptPaths(transcript);
  if (await getSessionInfo(transcript.sessionId, { dir: root }).catch(() => undefined)) throw new Error("This machine already has that Claude conversation");
  const written: string[] = [];
  try {
    for (const { file, jsonl, meta } of targets) {
      const target = path.join(directory, jsonl);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const metadata = file.entries.filter((entry) => entry.type === "agent_metadata");
      const entries = file.entries.filter((entry) => entry.type !== "agent_metadata").map((entry) => movedTranscriptEntry(entry, transcript.root, root));
      written.push(target);
      await writeFile(target, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600, flag: "wx" });
      const sidecar = metadata.at(-1);
      if (meta && sidecar) {
        const { type: _type, ...rest } = sidecar;
        written.push(path.join(directory, meta));
        await writeFile(path.join(directory, meta), JSON.stringify(rest), { mode: 0o600, flag: "wx" });
      }
    }
    const info = await getSessionInfo(transcript.sessionId, { dir: root });
    if (info?.sessionId === transcript.sessionId) return true;
  } catch {
    // Falls through to removing what was written.
  }
  await Promise.all(written.map((file) => rm(file, { force: true })));
  await rm(path.join(directory, transcript.sessionId), { recursive: true, force: true });
  return false;
}
