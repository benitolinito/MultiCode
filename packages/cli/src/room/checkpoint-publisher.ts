import type { WorkspaceCheckpoint } from "@multicode/protocol";
import { commitWorkspaceTree, createPortableWorkspaceCheckpoint, type WorkspaceSnapshotter } from "@multicode/workspace";
import { encryptedWorkspaceCheckpoint, serializeWorkspaceCheckpointPublisher } from "../checkpoint-transfer.js";
import type { HostGitSafety, RoomAuthority } from "../room-workspace.js";
import type { RoomHost } from "./room-host.js";

/**
 * Publishes the workspace to the room as encrypted checkpoints (`key`, from
 * `roomContentKeys`), one at a time: a new one when the tree changed, or always
 * when forced, and the latest again to a participant who asks for it. `safety`
 * filters what may leave the host. A restored room passes its saved numbering
 * as `start`.
 */
export class CheckpointPublisher {
  private sequence: number;
  private parent: string;
  private latest: WorkspaceCheckpoint | undefined;
  private readonly run = serializeWorkspaceCheckpointPublisher(async (force = false, targetParticipantId?: string) => {
    const { authority, room, safety, snapshotter, workspacePath, roomId, baseCommit, key } = this.options;
    if (targetParticipantId) {
      if (!this.latest) throw new Error("No workspace checkpoint is available yet");
      room.publishWorkspaceCheckpoint(this.latest, targetParticipantId);
      return;
    }
    const published = await authority.withWorkspaceLock(async () => {
      const tree = await safety.checkpointFilter(snapshotter.root, (await snapshotter.capture()).tree);
      const checkpoint = await commitWorkspaceTree({ root: snapshotter.root, roomId, sequence: this.sequence + 1, baseCommit, tree, parent: this.parent, force });
      safety.resumed();
      if (!checkpoint) return undefined;
      this.sequence = checkpoint.sequence;
      this.parent = checkpoint.commit;
      const portable = await createPortableWorkspaceCheckpoint({ cwd: workspacePath, roomId, sequence: checkpoint.sequence, baseCommit, sourceCommit: checkpoint.commit });
      return encryptedWorkspaceCheckpoint(key, portable);
    });
    if (!published) return;
    this.latest = published;
    room.publishWorkspaceCheckpoint(published);
  });

  constructor(private readonly options: {
    authority: Pick<RoomAuthority, "withWorkspaceLock">; room: Pick<RoomHost, "publishWorkspaceCheckpoint">; safety: Pick<HostGitSafety, "checkpointFilter" | "resumed">;
    snapshotter: Pick<WorkspaceSnapshotter, "root" | "capture">; workspacePath: string; roomId: string; baseCommit: string; key: Buffer; start?: { sequence: number; parent: string };
  }) {
    // A restarted host skips ahead, so a checkpoint published after the last save never shares a number with a new one.
    this.sequence = options.start ? options.start.sequence + 1_000 : 0;
    this.parent = options.start?.parent ?? options.baseCommit;
  }

  /** The numbering to save, so a restarted host carries it on. */
  get state(): { sequence: number; parent: string } { return { sequence: this.sequence, parent: this.parent }; }

  /** Publish the workspace if it changed since the last checkpoint, or regardless when `force` is set. */
  publish(force = false): Promise<void> { return this.run(force); }

  /** Send the latest checkpoint to one participant; fails if none has been published yet. */
  sendLatestTo(participantId: string): Promise<void> { return this.run(false, participantId); }
}
