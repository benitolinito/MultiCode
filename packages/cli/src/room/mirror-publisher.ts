import { createHash } from "node:crypto";
import { checkpointChunkBytes, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { createMirrorBundle, createMirrorCommit, encryptWorkspaceCheckpointBundle, git, MirrorTooLargeError, sanitizeRoomId, type MirrorTreeFilter } from "@multicode/workspace";
import type { RoomHost } from "./room-host.js";

/** An encrypted mirror bundle and the descriptor that announces or starts it. */
export interface SealedCheckpoint { descriptor: WorkspaceCheckpointDescriptor; bundle: Buffer }

/** Describe an encrypted bundle of checkpoint `checkpoint` for `available`, `start` and the welcome. */
export function workspaceCheckpointDescriptor(checkpoint: { sequence: number; baseCommit: string; commit: string; ref: string; createdAt: string }, bundle: Buffer): SealedCheckpoint {
  const { sequence, baseCommit, commit, ref, createdAt } = checkpoint;
  return {
    descriptor: {
      sequence, baseCommit, commit, ref,
      bundleBytes: bundle.byteLength,
      bundleHash: createHash("sha256").update(bundle).digest("hex"),
      chunkCount: Math.ceil(bundle.byteLength / checkpointChunkBytes),
      createdAt,
    },
    bundle,
  };
}

interface MirrorVersion { sequence: number; commit: string; base: string; createdAt: string }

const defaultCacheBytes = 96 * 1024 * 1024;
const knownLimit = 64;
const tooLargeNotice = "The shared workspace change is too large to mirror; mirrors stay at the last version";

/**
 * Mirrors the host's checkpoints to participants that mirror the workspace,
 * building bundles only when someone does. `update` records each checkpoint as
 * a deterministic mirror commit; while a mirroring participant is in the room
 * (`hasMirrorDemand`), the newest one is announced with a cheap incremental
 * bundle against the last announced commit. Full bundles are built only when
 * asked for (`bundleFor`), once per sequence. Bundles for the announced
 * sequence are cached (single-flight, capped, full ones evicted first).
 *
 * One serial queue owns refs/multicode/mirrors/<room>: only `announce` moves
 * it, and every bundle is built in the same queue. Failures never reach the
 * host's prompts: an oversized announce warns once per streak, and an
 * oversized full bundle fails only the participant who asked.
 */
export class MirrorPublisher {
  private latest: MirrorVersion | undefined;
  private announced: MirrorVersion | undefined;
  /** An announce is queued or running: requests until it finishes are for a version about to be replaced. */
  private announcing: Promise<void> | undefined;
  private tooLarge = false;
  private tail: Promise<unknown> = Promise.resolve();
  /** Bundles of the announced sequence by what they are built against: a commit the client has, or 'full'. */
  private readonly cache = new Map<string, Promise<SealedCheckpoint | undefined>>();
  private readonly sizes = new Map<string, number>();
  /** Mirror commits a client may hold: bases and announced commits, newest last. */
  private readonly known = new Set<string>();
  private readonly ref: string;

  constructor(private readonly options: {
    root: string; roomId: string; baseCommit: string; checkpointKey: Buffer;
    /** Applied to the base and source trees; checkpoints already filtered need none. */
    filterTree?: MirrorTreeFilter;
    room: Pick<RoomHost, "announceWorkspaceCheckpoint" | "sendWorkspaceCheckpoint" | "broadcastError">;
    hasMirrorDemand(): boolean;
    /** `error` is set when an announce failed on something other than size (a paused git config, say). */
    warn(message: string, error?: unknown): void;
    /** Cache cap in bytes (96 MiB). */
    cacheBytes?: number;
  }) {
    this.ref = `refs/multicode/mirrors/${sanitizeRoomId(options.roomId)}`;
  }

  /**
   * Record checkpoint `sequence` (whose tree is `sourceTree`), and announce it
   * if someone mirrors. Resolves once it is recorded and any announce it
   * started has finished; rejects only if the mirror commit can't be made.
   */
  async update(checkpoint: { sequence: number; sourceTree: string; createdAt: string }): Promise<void> {
    const { root, baseCommit, filterTree } = this.options;
    const started = await this.enqueue(async () => {
      const { base, commit } = await createMirrorCommit({ root, baseCommit, sourceTree: checkpoint.sourceTree, ...(filterTree ? { filterTree } : {}) });
      // Nothing a mirror would see changed: a forced checkpoint, or a change only to filtered files.
      if (commit === this.announced?.commit) { this.latest = this.announced; return undefined; }
      if (commit === this.latest?.commit) return undefined;
      this.latest = { sequence: checkpoint.sequence, commit, base, createdAt: checkpoint.createdAt };
      return this.options.hasMirrorDemand() ? { announce: this.queueAnnounce() } : undefined;
    });
    await started?.announce;
  }

  /** A mirroring participant joined: announce the latest version if it hasn't been. */
  demand(): void {
    if (this.latest && this.latest !== this.announced) void this.queueAnnounce();
  }

  /**
   * Send checkpoint `sequence` to a participant who asked for it: incremental
   * against `have` when that is a mirror commit they may hold, else in full.
   * A request for anything but the announced version is ignored. One made
   * while an announce is queued or running waits for it: if a newer version
   * was announced the request is dropped (the client asks for that one), and
   * if not (too large, or nothing new after all) the announced one is sent,
   * so a joiner never waits for an announcement that isn't coming.
   */
  async bundleFor(participantId: string, sequence: number, transfer: { have?: string; windowed?: boolean } = {}): Promise<void> {
    const asked = this.announced;
    while (this.announcing) await this.announcing.catch(() => undefined);
    const target = this.announced;
    if (!target || target !== asked || sequence !== target.sequence) return;
    const key = transfer.have !== undefined && transfer.have !== target.commit && this.known.has(transfer.have) ? transfer.have : "full";
    let entry = this.cache.get(key);
    if (!entry) {
      entry = this.enqueue(async () => {
        // The ref has moved on to a newer version, whose announcement the client will answer.
        if (this.announced !== target) return undefined;
        return this.seal(target, await createMirrorBundle({ root: this.options.root, ref: this.ref, commit: target.commit, ...(key === "full" ? {} : { have: key }) }));
      });
      this.remember(key, entry);
    }
    let sealed: SealedCheckpoint | undefined;
    try {
      sealed = await entry;
    } catch (error) {
      if (error instanceof MirrorTooLargeError) throw new Error(`The shared workspace is too large to mirror (${Math.ceil(error.bytes / (1024 * 1024))} MiB; the limit is 32 MiB). The host can still run prompts.`);
      throw error;
    }
    if (sealed) this.options.room.sendWorkspaceCheckpoint(participantId, sealed, transfer.windowed === undefined ? {} : { windowed: transfer.windowed });
  }

  private queueAnnounce(): Promise<void> {
    this.announcing ??= this.enqueue(async () => {
      try {
        await this.announce();
      } catch (error) {
        this.options.warn(`Could not share the workspace with mirrors: ${error instanceof Error ? error.message : String(error)}`, error);
      } finally {
        this.announcing = undefined;
      }
    });
    return this.announcing;
  }

  /** In the queue: point the ref at the latest version and announce it with a bundle against the last announced one. */
  private async announce(): Promise<void> {
    const latest = this.latest;
    if (!latest || latest === this.announced) return;
    const { root, room } = this.options;
    const prerequisite = this.announced?.commit ?? latest.base;
    await git(root, ["update-ref", this.ref, latest.commit]);
    let sealed: SealedCheckpoint;
    try {
      sealed = this.seal(latest, await createMirrorBundle({ root, ref: this.ref, commit: latest.commit, have: prerequisite }));
    } catch (error) {
      // Mirrors stay at the announced version, so the ref does too.
      await git(root, this.announced ? ["update-ref", this.ref, this.announced.commit] : ["update-ref", "-d", this.ref]).catch(() => undefined);
      if (!(error instanceof MirrorTooLargeError)) throw error;
      if (!this.tooLarge) {
        this.tooLarge = true;
        this.options.warn(`${tooLargeNotice} (${Math.ceil(error.bytes / (1024 * 1024))} MiB; the limit is 32 MiB).`);
        room.broadcastError(tooLargeNotice);
      }
      return;
    }
    this.tooLarge = false;
    this.cache.clear();
    this.sizes.clear();
    this.remember(prerequisite, Promise.resolve(sealed));
    this.announced = latest;
    for (const commit of [latest.base, latest.commit]) { this.known.delete(commit); this.known.add(commit); }
    while (this.known.size > knownLimit) this.known.delete(this.known.values().next().value as string);
    room.announceWorkspaceCheckpoint(sealed.descriptor);
  }

  private seal(version: MirrorVersion, bundle: Buffer): SealedCheckpoint {
    const encrypted = encryptWorkspaceCheckpointBundle(this.options.checkpointKey, version.sequence, bundle);
    return workspaceCheckpointDescriptor({ ...version, baseCommit: this.options.baseCommit, ref: this.ref }, encrypted);
  }

  /** Cache `entry` under `key`. A failed build is dropped, so it can be retried, except an oversized one, which would only fail again. */
  private remember(key: string, entry: Promise<SealedCheckpoint | undefined>): void {
    this.cache.set(key, entry);
    entry.then((sealed) => {
      if (this.cache.get(key) !== entry) return;
      if (!sealed) { this.cache.delete(key); return; }
      this.sizes.set(key, sealed.bundle.byteLength);
      this.evict(key);
    }, (error: unknown) => { if (this.cache.get(key) === entry && !(error instanceof MirrorTooLargeError)) this.cache.delete(key); });
  }

  /** Keep the cache under its cap, dropping full bundles first, never `keep`. */
  private evict(keep: string): void {
    const cap = this.options.cacheBytes ?? defaultCacheBytes;
    let total = [...this.sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
    const order = [...this.sizes.keys()].sort((a, b) => Number(b === "full") - Number(a === "full"));
    for (const key of order) {
      if (total <= cap) return;
      if (key === keep) continue;
      total -= this.sizes.get(key) ?? 0;
      this.sizes.delete(key);
      this.cache.delete(key);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
