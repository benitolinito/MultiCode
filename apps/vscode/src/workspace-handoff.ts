/**
 * The workspace handoff: what the extension stores in globalState under
 * `workspaceHandoffsKey` so a window reload (or a newer extension version)
 * can reconnect to, or resume, the room this workspace was in.
 *
 * Format rule: the record written by one extension version is read by the next
 * one (and by the previous one after a downgrade). Only ever add OPTIONAL
 * fields to `WorkspaceHandoff`. A breaking change needs a new `.v2` key and a
 * one-time migration on read from `.v1`; never change what `.v1` holds.
 * compat-fixtures/vscode-handoff/v1/ pins the records older versions wrote.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { plainLine } from "@multicode/protocol";
import { samePath } from "./workspace-root.js";

/** globalState key holding `Record<workspaceHandoffId, WorkspaceHandoff>`. */
export const workspaceHandoffsKey = "multicode.workspace-handoffs.v1";

/** Longest display name a handoff keeps; a longer one falls back to the configured name. */
const maxHandoffNameLength = 64;

/** How many workspaces keep a handoff; the least recently updated ones are dropped first. */
const maxStoredHandoffs = 20;

export type HandoffRole = "viewer" | "participant";
export type HandoffMode = "host" | "join";
export type HandoffProvider = "codex" | "claude";

export interface WorkspaceHandoff {
  workspace: string;
  /**
   * Host mode only: the folder the window had open, when it isn't the checkout's top folder (`workspace`). VS Code
   * reopens that folder, so the room is found by it too.
   */
  folder?: string;
  relay: string;
  /** Undefined when the stored name was unusable: callers use the configured or default name. */
  name?: string;
  role: HandoffRole;
  mode: HandoffMode;
  provider?: HandoffProvider;
  roomLabel: string;
  roomId?: string;
  updatedAt: number;
  /**
   * Host mode only: the room is being handed to this person from `from`'s machine, in this checkout. `arrived`: it is
   * saved here, and the window that opens the checkout carries it on without asking. Otherwise the handoff stopped
   * after the room's state started arriving, so the room may be saved here while `from` may still hold it: the window
   * asks before resuming. Either way it resumes with the room's own settings (see MultiCodeController.resumeHostedRoom);
   * the record the resumed room saves leaves this out.
   */
  handedOver?: HandedOver;
}

export interface HandedOver { from: string; arrived: boolean }

/** The old host's name as a record holds it: their own text, so one that can't be used is replaced, never a reason to drop `handedOver`. */
const previousHost = (name: unknown): string => typeof name === "string" && plainLine(name, maxHandoffNameLength) || "the previous host";

function parseHandedOver(raw: unknown): HandedOver | undefined {
  if (!isRecord(raw) || typeof raw.arrived !== "boolean") return undefined;
  return { from: previousHost(raw.from), arrived: raw.arrived };
}

export function workspaceHandoffId(workspace: string): string {
  return createHash("sha256").update(path.resolve(workspace)).digest("hex");
}

export function workspaceHandoffSecretKey(workspace: string): string {
  return `multicode.workspace-token.${workspaceHandoffId(workspace)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Validates one stored handoff. Returns undefined only when a field needed to
 * act on it is unusable (workspace, mode, updatedAt, and relay for a join);
 * other fields fall back to safe defaults (role to the least privileged
 * 'viewer') so a stray value never costs the user a resumable room. Fields this
 * version does not know are kept, so a newer version's additions survive a
 * downgrade and the write-back that follows.
 */
export function parseWorkspaceHandoff(raw: unknown): WorkspaceHandoff | undefined {
  if (!isRecord(raw)) return undefined;
  const { workspace, folder, relay, name, role, mode, provider, roomLabel, roomId, updatedAt, handedOver, ...unknownFields } = raw;
  if (!nonEmptyString(workspace)) return undefined;
  if (mode !== "host" && mode !== "join") return undefined;
  // A NaN age would read as neither stale nor recent and resume without asking.
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return undefined;
  if (mode === "join" && !nonEmptyString(relay)) return undefined;
  const handedOverValue = parseHandedOver(handedOver);
  return {
    ...unknownFields,
    workspace,
    ...(mode === "host" && nonEmptyString(folder) ? { folder } : {}),
    relay: typeof relay === "string" ? relay : "",
    ...(nonEmptyString(name) && name.length <= maxHandoffNameLength ? { name } : {}),
    role: role === "participant" ? "participant" : "viewer",
    mode,
    ...(provider === "codex" || provider === "claude" ? { provider } : {}),
    roomLabel: typeof roomLabel === "string" ? roomLabel : "",
    ...(typeof roomId === "string" ? { roomId } : {}),
    updatedAt,
    ...(mode === "host" && handedOverValue ? { handedOver: handedOverValue } : {}),
  };
}

/**
 * Reads the globalState value under `workspaceHandoffsKey`. Anything that is
 * not an object reads as no handoffs; invalid entries are dropped, which is
 * what the extension does when a workspace has no handoff.
 */
export function readWorkspaceHandoffs(raw: unknown): Record<string, WorkspaceHandoff> {
  if (!isRecord(raw)) return {};
  // fromEntries defines own properties, so a stored "__proto__" key can't swap the result's prototype.
  return Object.fromEntries(
    Object.entries(raw).flatMap(([id, value]) => {
      const handoff = parseWorkspaceHandoff(value);
      return handoff ? [[id, handoff] as const] : [];
    }),
  );
}

/** Adds or replaces `handoff`, keeping the most recently updated workspaces only. */
export function withWorkspaceHandoff(existing: Record<string, WorkspaceHandoff>, handoff: WorkspaceHandoff): Record<string, WorkspaceHandoff> {
  return Object.fromEntries(
    Object.entries({ ...existing, [workspaceHandoffId(handoff.workspace)]: handoff })
      .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
      .slice(0, maxStoredHandoffs),
  );
}

interface WorkspaceHandoffInput {
  workspace: string;
  /** The folder the window has open. */
  folder?: string | undefined;
  connection: { relay: string; name: string; role: HandoffRole };
  /** Join mode only: the room token, kept in SecretStorage. A host handoff keeps no secret. */
  token?: string;
  mode: HandoffMode | undefined;
  provider: HandoffProvider;
  roomLabel: string;
  roomId: string | undefined;
  now: number;
  handedOver?: HandedOver;
}

/** The record persisted when a session connects. Same fields, in the same order, as v0.4.18 wrote. */
export function buildWorkspaceHandoff(input: WorkspaceHandoffInput): WorkspaceHandoff {
  return {
    workspace: input.workspace,
    relay: input.connection.relay,
    name: input.connection.name,
    role: input.connection.role,
    mode: input.mode ?? "join",
    provider: input.provider,
    roomLabel: input.roomLabel,
    ...(input.roomId ? { roomId: input.roomId } : {}),
    updatedAt: input.now,
    ...(input.folder && input.mode === "host" && !samePath(input.folder, input.workspace) ? { folder: input.folder } : {}),
    ...(input.handedOver && input.mode === "host" ? { handedOver: { from: previousHost(input.handedOver.from), arrived: input.handedOver.arrived } } : {}),
  };
}

/** The parts of vscode's Memento and SecretStorage the store uses, so it is tested without vscode. */
interface HandoffState { get(key: string): unknown; update(key: string, value: unknown): PromiseLike<void> }
interface HandoffSecrets { get(key: string): PromiseLike<string | undefined>; store(key: string, value: string): PromiseLike<void>; delete(key: string): PromiseLike<void> }

/** Every read and write of the handoffs, validated on read whatever an older or newer extension wrote. */
export class HandoffStore {
  constructor(private readonly state: HandoffState, private readonly secrets: HandoffSecrets, private readonly platform: NodeJS.Platform = process.platform) {}

  all(): Record<string, WorkspaceHandoff> {
    return readWorkspaceHandoffs(this.state.get(workspaceHandoffsKey));
  }

  /**
   * The records of `workspace` under any spelling, or of a room hosted from that folder, the most recent first. A
   * record's ID hashes the path as it was spelled, and on Windows a room's mirror is saved as C:\… but looked up as the
   * c:\… VS Code opens it as.
   */
  private spellings(workspace: string): WorkspaceHandoff[] {
    return Object.entries(this.all())
      .filter(([id, handoff]) => id === workspaceHandoffId(handoff.workspace)
        && (samePath(handoff.workspace, workspace, this.platform) || (handoff.folder !== undefined && samePath(handoff.folder, workspace, this.platform))))
      .map(([, handoff]) => handoff)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  /** This workspace's handoff and, for a join, its token. Host mode never reads a secret: resuming needs only roomLabel. */
  async get(workspace: string): Promise<{ handoff: WorkspaceHandoff; token?: string | undefined } | undefined> {
    const [handoff] = this.spellings(workspace);
    if (!handoff) return undefined;
    return handoff.mode === "host" ? { handoff } : { handoff, token: await this.secrets.get(workspaceHandoffSecretKey(handoff.workspace)) };
  }

  /** A join keeps its token; a host keeps none, and deletes the reviewer-granting one older versions stored and never read. */
  async persist(input: WorkspaceHandoffInput): Promise<void> {
    const handoff = buildWorkspaceHandoff(input);
    const secretKey = workspaceHandoffSecretKey(input.workspace);
    // One record per workspace: an older one under another spelling would otherwise outlive this one.
    for (const { workspace } of this.spellings(input.workspace)) if (workspaceHandoffId(workspace) !== workspaceHandoffId(input.workspace)) await this.remove(workspace);
    if (handoff.mode === "join" && input.token) await this.secrets.store(secretKey, input.token);
    else await this.secrets.delete(secretKey);
    await this.state.update(workspaceHandoffsKey, withWorkspaceHandoff(this.all(), handoff));
  }

  async forget(workspace: string): Promise<void> {
    for (const handoff of this.spellings(workspace)) await this.remove(handoff.workspace);
    await this.secrets.delete(workspaceHandoffSecretKey(workspace));
  }

  private async remove(workspace: string): Promise<void> {
    const { [workspaceHandoffId(workspace)]: removed, ...remaining } = this.all();
    if (removed) await this.state.update(workspaceHandoffsKey, remaining);
    await this.secrets.delete(workspaceHandoffSecretKey(workspace));
  }

  async setProvider(workspace: string, provider: HandoffProvider): Promise<void> {
    if (this.spellings(workspace)[0]?.provider !== provider) await this.touch(workspace, { provider });
  }

  /** Marks an existing handoff alive, so a reload can tell a room it just paused from an old one, applying `changes`. */
  async touch(workspace: string, changes: Partial<WorkspaceHandoff> = {}): Promise<void> {
    const [handoff] = this.spellings(workspace);
    if (handoff) await this.state.update(workspaceHandoffsKey, { ...this.all(), [workspaceHandoffId(handoff.workspace)]: { ...handoff, ...changes, updatedAt: Date.now() } });
  }
}
