import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentProvider } from "@multicode/protocol";
import type { TurnHistorySnapshot } from "../workspace-actions.js";
import type { RoomHostSnapshot } from "./room-host.js";

/**
 * A room saved so that a restarted host can carry it on: the same code and
 * secret (so invites keep working), the conversation, who had which role, and
 * the queue. It lives in the room's session directory, readable only by the
 * host's user, and is deleted as soon as the room ends, so a transcript never
 * reaches a later room with different people.
 */
export interface SavedRoom {
  version: 1;
  roomId: string;
  code: string;
  secret: string;
  reviewerSecret?: string;
  transport:
    | { kind: "relay"; url: string; resumeToken: string }
    | { kind: "local"; listen: string; port: number; publicUrl?: string };
  /** The checkout the room ran in, as a real path. */
  workspace: string;
  baseCommit: string;
  agent: { provider: AgentProvider; threadId?: string; model?: string; effort?: string; mode?: string };
  hostName: string;
  /** The host process that saved it, so a restarted host can wait for it to exit. */
  pid: number;
  checkpoint: { sequence: number; parent: string };
  room: RoomHostSnapshot;
  turns: TurnHistorySnapshot;
}

/** The per-checkout pointer to a room that can be resumed. `aliveAt` is refreshed while the host runs. */
interface RoomPointer { roomId: string; aliveAt: number }

/** How long after the host was last alive a room can still be resumed: the relays' away window, plus a margin. */
export const resumableForMs = 10 * 60_000 + 60_000;

const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

export class RoomStateStore {
  constructor(private readonly dataDirectory = path.join(homedir(), ".multicode")) {}

  private statePath(roomId: string): string {
    if (!roomIdPattern.test(roomId)) throw new Error("Invalid room ID");
    return path.join(this.dataDirectory, "sessions", roomId, "room-state.json");
  }

  private async pointerPath(workspace: string): Promise<string> {
    const key = createHash("sha256").update(await realpath(workspace)).digest("hex");
    return path.join(this.dataDirectory, "rooms", `${key}.json`);
  }

  /** Save the room and mark it alive. Written to a temporary file and renamed, so a crash never leaves half a file. */
  async save(room: SavedRoom, now = Date.now()): Promise<void> {
    await writeAtomically(this.statePath(room.roomId), `${JSON.stringify(room)}\n`);
    await this.touch(room.workspace, room.roomId, now);
  }

  /** Record that the room's host is still running, without rewriting the room. */
  async touch(workspace: string, roomId: string, now = Date.now()): Promise<void> {
    await writeAtomically(await this.pointerPath(workspace), `${JSON.stringify({ roomId, aliveAt: now } satisfies RoomPointer)}\n`);
  }

  /**
   * The room last hosted from `workspace`, if its host was alive recently
   * enough for the room to still be open. A room that is too old is deleted.
   */
  async load(workspace: string, now = Date.now()): Promise<{ room: SavedRoom; aliveAt: number } | undefined> {
    const pointer = await readJson<RoomPointer>(await this.pointerPath(workspace).catch(() => ""));
    if (!pointer || typeof pointer.roomId !== "string" || !roomIdPattern.test(pointer.roomId) || typeof pointer.aliveAt !== "number") return undefined;
    if (now - pointer.aliveAt > resumableForMs) {
      await this.delete(workspace, pointer.roomId);
      return undefined;
    }
    const room = await readJson<SavedRoom>(this.statePath(pointer.roomId));
    if (!room || room.version !== 1 || room.roomId !== pointer.roomId) return undefined;
    if (room.workspace !== await realpath(workspace).catch(() => "")) return undefined;
    return { room, aliveAt: pointer.aliveAt };
  }

  /** Forget a room: it ended, or can no longer be resumed. */
  async delete(workspace: string, roomId: string): Promise<void> {
    await rm(this.statePath(roomId), { force: true });
    const pointerPath = await this.pointerPath(workspace).catch(() => undefined);
    if (!pointerPath) return;
    const pointer = await readJson<RoomPointer>(pointerPath);
    if (!pointer || pointer.roomId === roomId) await rm(pointerPath, { force: true });
  }

  /** Delete every saved room whose host has been gone too long to resume it, from any checkout. */
  async prune(now = Date.now()): Promise<void> {
    const directory = path.join(this.dataDirectory, "rooms");
    let names: string[];
    try { names = await readdir(directory); } catch { return; }
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const pointerPath = path.join(directory, name);
      const pointer = await readJson<RoomPointer>(pointerPath);
      if (pointer && typeof pointer.aliveAt === "number" && now - pointer.aliveAt <= resumableForMs) continue;
      if (pointer && typeof pointer.roomId === "string" && roomIdPattern.test(pointer.roomId)) await rm(this.statePath(pointer.roomId), { force: true });
      await rm(pointerPath, { force: true });
    }
  }
}

async function readJson<T>(file: string): Promise<T | undefined> {
  if (!file) return undefined;
  try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return undefined; }
}

async function writeAtomically(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
