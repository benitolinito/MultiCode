import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isAgentPermissionMode, productVersion, type AgentAdapter, type AgentConfig, type AgentConversationTurn, type AgentPermissionMode, type AgentProvider, type ReviewerPublicKey, type SavedHostIdentity } from "@multicode/protocol";
import { relayDefaults } from "@multicode/protocol/limits";
import { parseSandboxDomains } from "@multicode/agent-adapters";
import { checkoutRoot, replaceFile } from "@multicode/session-core";
import { z } from "zod";
import type { AgentLaunchOptions } from "../agent.js";
import type { TurnHistorySnapshot } from "../workspace-actions.js";
import type { RoomHostSnapshot } from "./room-host.js";
import { currentRoomStateVersion, parseSavedRoom, parseSavedRoomEnvelope, roomStateFileVersion, type SavedRoomEnvelope } from "./room-state-schema.js";

/**
 * A room saved so that a restarted host can carry it on: the same code and
 * secret (so invites keep working), the conversation, who had which role, and
 * the queue. It lives in the room's session directory, readable only by the
 * host's user, and is deleted as soon as the room ends, so a transcript never
 * reaches a later room with different people.
 *
 * Its format is checked by room-state-schema.ts, whose header says how to
 * change it: a new field here needs a matching one there, or neither compiles.
 */
export interface SavedRoom {
  /** The format as read: files are migrated to the current version. On disk it is `roomStateFileVersion`'s. */
  version: typeof currentRoomStateVersion;
  roomId: string;
  code: string;
  secret: string;
  /** A v1 reviewer invite's secret: rooms saved before v2, or hosted with --legacy-reviewer-invite. Verified until the first `--new`. */
  reviewerSecret?: string;
  /**
   * The public keys of the room's v2 reviewer invites. Their seeds are never
   * saved, so a copy of this file cannot make anyone a reviewer. Older CLIs
   * ignore it (and mint a v1 invite on resume).
   */
  reviewerKeys?: ReviewerPublicKey[];
  /**
   * What the host signs its frames with; the public half is in `secret`. A
   * room saved before host signing has none. Older CLIs drop it, and clients
   * whose invite names the key then refuse the room.
   */
  hostIdentity?: SavedHostIdentity;
  transport:
    | { kind: "relay"; url: string; resumeToken: string }
    | { kind: "local"; listen: string; port: number; publicUrl?: string };
  /** The checkout the room ran in, as a real path. */
  workspace: string;
  baseCommit: string;
  agent: {
    provider: AgentProvider;
    threadId?: string;
    model?: string;
    effort?: string;
    /** Claude only; read by older CLIs as --claude-mode. */
    mode?: string;
    /** The approval mode, for any agent. Older CLIs ignore it. */
    permissionMode?: AgentPermissionMode;
    /**
     * Claude only: the room runs Claude's shell commands in Claude Code's
     * sandbox (--claude-sandbox), which may reach only `allowedDomains`
     * (checked, possibly empty). A room that has it is written as v2, which
     * older CLIs refuse instead of resuming it unsandboxed.
     */
    claudeSandbox?: { allowedDomains: string[] };
    /**
     * Where the room's turns sit in the agent's conversation, as the adapter's conversationTurns() gave them (Claude
     * only), so a rewind after a restart can take the conversation back too. Older CLIs ignore it.
     */
    conversation?: AgentConversationTurn[];
  };
  hostName: string;
  /**
   * Whom a handoff sent this room's credentials to without them being seen to take it over, until this host has the
   * room back: they may have it, which is what a relay refusing to resume it then most likely means.
   */
  handedTo?: string;
  /** The host process that saved it, so a restarted host can wait for it to exit. Missing or damaged means not running. */
  pid?: number;
  checkpoint: { sequence: number; parent: string };
  room: RoomHostSnapshot;
  turns: TurnHistorySnapshot;
  /** The build that saved it; informational, so a build that can't read the file can say which build can. */
  writer?: { version: string };
}

/**
 * The saved form of the agent's approval mode. `mode` is written only for
 * Claude, because an older CLI passes it back as --claude-mode, which it
 * refuses for any other agent.
 */
export function savedAgentModeFields(provider: AgentProvider, permissionMode: AgentConfig["permissionMode"]): Pick<SavedRoom["agent"], "mode" | "permissionMode"> {
  if (!permissionMode) return {};
  return { permissionMode, ...(provider === "claude" ? { mode: permissionMode } : {}) };
}

/**
 * The saved form of the room's Claude sandbox: the checked allowlist of a
 * Claude room started with --claude-sandbox, and nothing otherwise (a Codex
 * room never saves one).
 */
export function savedClaudeSandbox(provider: AgentProvider, options: Pick<AgentLaunchOptions, "claudeSandbox" | "claudeSandboxAllowDomain">): Pick<SavedRoom["agent"], "claudeSandbox"> {
  if (provider !== "claude" || !options.claudeSandbox) return {};
  return { claudeSandbox: { allowedDomains: parseSandboxDomains(options.claudeSandboxAllowDomain ?? []) } };
}

/** The saved form of where the room's turns sit in the agent's conversation; nothing when the agent keeps no such record. */
export function savedConversation(adapter: Pick<AgentAdapter, "conversationTurns">): Pick<SavedRoom["agent"], "conversation"> {
  const turns = adapter.conversationTurns?.() ?? [];
  return turns.length ? { conversation: turns } : {};
}

/**
 * The approval mode to resume a saved agent in: the provider-neutral field,
 * else the legacy Claude one. A saved value this build does not know is
 * reported in `ignored`, and never stops the room from resuming.
 */
export function savedAgentMode(agent: Pick<SavedRoom["agent"], "mode" | "permissionMode">): { mode?: AgentPermissionMode; ignored?: string } {
  const mode = [agent.permissionMode, agent.mode].find(isAgentPermissionMode);
  if (mode) return { mode };
  return agent.mode === undefined ? {} : { ignored: agent.mode };
}

/** The version of the CLI recorded in the rooms it saves (the same string `multicode --version` prints). */
export const roomStateWriterVersion = productVersion;

/**
 * What `RoomStateStore.load` found for a checkout:
 * - `none`: nothing paused here.
 * - `expired`: a room was paused here too long ago to resume; it has been deleted.
 * - `ok`: a room to carry on, with any repairs made to damaged fields, and the
 *   version it was migrated from if it was older.
 * - `newer`: saved by a newer build in a format this one can't read. It is left on disk.
 * - `unreadable`: damaged beyond repair. It is left on disk; `envelope` is
 *   there when enough of it survived to end its room.
 */
export type LoadedRoom =
  | { status: "none" }
  | { status: "expired" }
  | { status: "ok"; room: SavedRoom; aliveAt: number; warnings: string[]; migratedFrom?: number }
  | { status: "newer"; version: number; envelope: SavedRoomEnvelope; aliveAt: number }
  | { status: "unreadable"; reason: string; roomId: string; envelope?: SavedRoomEnvelope; aliveAt: number };

/** The per-checkout pointer to a room that can be resumed. `aliveAt` is refreshed while the host runs. */
interface RoomPointer { roomId: string; aliveAt: number }

/** How long after the host was last alive a room can still be resumed: the relays' away window, plus a margin. */
export const resumableForMs = relayDefaults.hostResumeWindowMs + 60_000;

const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const pointerSchema = z.object({ roomId: z.string().regex(roomIdPattern), aliveAt: z.number() });

export class RoomStateStore {
  constructor(private readonly dataDirectory = path.join(homedir(), ".multicode")) {}

  private statePath(roomId: string): string {
    if (!roomIdPattern.test(roomId)) throw new Error("Invalid room ID");
    return path.join(this.dataDirectory, "sessions", roomId, "room-state.json");
  }

  /** Rooms are saved under their checkout's top folder, and may be looked for from any folder inside it. */
  private async checkout(workspace: string): Promise<string> { return realpath(await checkoutRoot(await realpath(workspace))); }

  private async pointerPath(workspace: string): Promise<string> {
    const key = createHash("sha256").update(await this.checkout(workspace)).digest("hex");
    return path.join(this.dataDirectory, "rooms", `${key}.json`);
  }

  /**
   * Save the room and mark it alive, as the lowest format version that holds
   * it (`roomStateFileVersion`). Written to a temporary file and renamed, so a
   * crash never leaves half a file, and flushed to the disk before this
   * resolves: the relay then forgets the room's earlier resume token.
   */
  async save(room: SavedRoom, now = Date.now()): Promise<void> {
    const saved = { ...room, version: roomStateFileVersion(room), writer: { version: roomStateWriterVersion } };
    await writeAtomically(this.statePath(room.roomId), `${JSON.stringify(saved)}\n`);
    await this.touch(room.workspace, room.roomId, now);
  }

  /** Record that the room's host is still running, without rewriting the room. */
  async touch(workspace: string, roomId: string, now = Date.now()): Promise<void> {
    await writeAtomically(await this.pointerPath(workspace), `${JSON.stringify({ roomId, aliveAt: now } satisfies RoomPointer)}\n`);
  }

  /**
   * The room last hosted from the checkout `workspace` is in, if its host was alive recently
   * enough for the room to still be open. A room that is too old is deleted;
   * a newer or unreadable one never is, so the caller can decide.
   */
  async load(workspace: string, now = Date.now()): Promise<LoadedRoom> {
    const pointer = pointerSchema.safeParse(await readJson(await this.pointerPath(workspace).catch(() => "")));
    if (!pointer.success) return { status: "none" };
    const { roomId, aliveAt } = pointer.data;
    if (now - aliveAt > resumableForMs) {
      await this.delete(workspace, roomId);
      return { status: "expired" };
    }
    let text: string;
    try { text = await readFile(this.statePath(roomId), "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "none" };
      return { status: "unreadable", reason: `could not read the file: ${error instanceof Error ? error.message : String(error)}`, roomId, aliveAt };
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { status: "unreadable", reason: "the file is not valid JSON", roomId, aliveAt }; }
    const envelope = parseSavedRoomEnvelope(raw);
    if (!envelope.ok) return { status: "unreadable", reason: envelope.reason, roomId, aliveAt };
    // A file that is not this pointer's room, or was saved from another checkout, is not this checkout's paused room.
    if (envelope.envelope.roomId !== roomId) return { status: "none" };
    if (envelope.envelope.workspace !== await this.checkout(workspace).catch(() => "")) return { status: "none" };
    if (envelope.envelope.version > currentRoomStateVersion) return { status: "newer", version: envelope.envelope.version, envelope: envelope.envelope, aliveAt };
    const parsed = parseSavedRoom(raw);
    if (!parsed.ok) return { status: "unreadable", reason: parsed.reason, roomId, envelope: envelope.envelope, aliveAt };
    return { status: "ok", room: parsed.room, aliveAt, warnings: parsed.warnings, ...(parsed.migratedFrom !== undefined ? { migratedFrom: parsed.migratedFrom } : {}) };
  }

  /** Forget a room: it ended, or can no longer be resumed. */
  async delete(workspace: string, roomId: string): Promise<void> {
    await rm(this.statePath(roomId), { force: true });
    const pointerPath = await this.pointerPath(workspace).catch(() => undefined);
    if (!pointerPath) return;
    const pointer = await readJson<RoomPointer>(pointerPath);
    if (!pointer || pointer.roomId === roomId) await rm(pointerPath, { force: true });
  }

  /**
   * Delete every saved room whose host has been gone too long to resume it,
   * from any checkout. That includes state files no pointer refers to: an
   * older build that could not read a newer file starts a new room and
   * repoints the checkout, orphaning the old file and the transcript in it.
   */
  async prune(now = Date.now()): Promise<void> {
    const referenced = new Set<string>();
    const directory = path.join(this.dataDirectory, "rooms");
    let names: string[];
    try { names = await readdir(directory); } catch { names = []; }
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const pointerPath = path.join(directory, name);
      const raw = await readJson(pointerPath);
      const pointer = pointerSchema.safeParse(raw);
      if (pointer.success && now - pointer.data.aliveAt <= resumableForMs) { referenced.add(pointer.data.roomId); continue; }
      const roomId = (raw as { roomId?: unknown } | undefined)?.roomId;
      if (typeof roomId === "string" && roomIdPattern.test(roomId)) await rm(this.statePath(roomId), { force: true });
      await rm(pointerPath, { force: true });
    }
    const sessions = path.join(this.dataDirectory, "sessions");
    let rooms: string[];
    try { rooms = await readdir(sessions); } catch { return; }
    for (const roomId of rooms) {
      if (!roomIdPattern.test(roomId) || referenced.has(roomId)) continue;
      const file = this.statePath(roomId);
      // Only the state file: the session directory may hold a preserved workspace.
      const modified = await stat(file).then((info) => info.mtimeMs, () => undefined);
      if (modified !== undefined && now - modified > resumableForMs) await rm(file, { force: true });
    }
  }
}

async function readJson<T = unknown>(file: string): Promise<T | undefined> {
  if (!file) return undefined;
  try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return undefined; }
}

/**
 * Writes `file` readable by its owner only: modes 0700 and 0600 on POSIX. Windows
 * ignores them; there the file takes the ACL of the user's profile directory,
 * which holds the default ~/.multicode and grants only the user, SYSTEM and
 * administrators.
 */
async function writeAtomically(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flush: true });
    await replaceFile(temporary, file);
    // The new name too, where a folder can be flushed (not on Windows).
    const folder = await open(path.dirname(file)).catch(() => undefined);
    await folder?.sync().catch(() => undefined).finally(() => folder.close());
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
