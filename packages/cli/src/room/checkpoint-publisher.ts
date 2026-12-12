import { commitWorkspaceTree, type WorkspaceSnapshotter } from "@multicode/workspace";
import type { HostGitSafety, RoomAuthority } from "../room-workspace.js";
import type { MirrorPublisher } from "./mirror-publisher.js";

/**
 * Records the workspace as host-chain checkpoints (refs/multicode/checkpoints),
 * one at a time: a new one when the tree changed, or always when forced. Each
 * is handed to the mirror, outside the workspace lock and without waiting, so
 * mirroring never holds up or fails a prompt. `safety` filters what may leave
 * the host. A restored room passes its saved numbering as `start`.
 */
export class CheckpointPublisher {
  private sequence: number;
  private parent: string;
  private tail: Promise<void> = Promise.resolve();
  private mirroring: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    authority: Pick<RoomAuthority, "withWorkspaceLock">; safety: Pick<HostGitSafety, "checkpointFilter" | "resumed">;
    snapshotter: Pick<WorkspaceSnapshotter, "root" | "capture">; roomId: string; baseCommit: string;
    mirror: Pick<MirrorPublisher, "update">; warn: (error: unknown) => void; start?: { sequence: number; parent: string };
  }) {
    // A restarted host skips ahead, so a checkpoint published after the last save never shares a number with a new one.
    this.sequence = options.start ? options.start.sequence + 1_000 : 0;
    this.parent = options.start?.parent ?? options.baseCommit;
  }

  /** The numbering to save, so a restarted host carries it on. */
  get state(): { sequence: number; parent: string } { return { sequence: this.sequence, parent: this.parent }; }

  /** Checkpoint the workspace if it changed since the last checkpoint, or regardless when `force` is set. */
  publish(force = false): Promise<void> {
    const result = this.tail.then(() => this.record(force));
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** Settles (never rejects) once the mirror has taken the latest checkpoint, and announced it if anyone mirrors. */
  mirrored(): Promise<void> { return this.mirroring; }

  private async record(force: boolean): Promise<void> {
    const { authority, safety, snapshotter, roomId, baseCommit, mirror, warn } = this.options;
    const checkpoint = await authority.withWorkspaceLock(async () => {
      const tree = await safety.checkpointFilter(snapshotter.root, (await snapshotter.capture()).tree);
      const committed = await commitWorkspaceTree({ root: snapshotter.root, roomId, sequence: this.sequence + 1, baseCommit, tree, parent: this.parent, force });
      safety.resumed();
      return committed;
    });
    if (!checkpoint) return;
    this.sequence = checkpoint.sequence;
    this.parent = checkpoint.commit;
    this.mirroring = mirror.update({ sequence: checkpoint.sequence, sourceTree: checkpoint.commit, createdAt: checkpoint.createdAt }).catch((error: unknown) => { warn(error); });
  }
}
