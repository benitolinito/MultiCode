
export interface RepositoryInfo {
  root: string;
  head: string;
  branch: string | null;
  dirty: boolean;
  /** Up to `maxListedChanges` of the uncommitted paths that make it dirty, for messages that say which. */
  changedPaths: string[];
  operationInProgress: boolean;
}

export interface RoomWorktrees {
  roomId: string;
  baseCommit: string;
  checkpointCommit: string;
  sharedPath: string;
  agentPath: string;
  sessionDirectory: string;
}

export interface DirectCheckoutLease {
  version: 3;
  roomId: string;
  repositoryRoot: string;
  sessionDirectory: string;
  baseCommit: string;
  initialTree: string;
  nonce: string;
  createdAt: string;
  path: string;
  /** The host process holding the lease, so a lease left by a crashed host can be reclaimed. */
  pid?: number;
}

export interface DirectHostedWorkspace {
  roomId: string;
  workspacePath: string;
  baseCommit: string;
  initialTree: string;
  checkpointCommit: string;
  sessionDirectory: string;
  lease: DirectCheckoutLease;
  /** The room came from another host, who agreed to what it shares (see SharedSensitiveFiles). */
  handedOver?: boolean;
}

export interface DirectParticipantWorkspaceState {
  roomId: string;
  root: string;
  baseCommit: string;
  initialTree: string;
  sessionDirectory: string;
  markerPath: string;
  lease: DirectCheckoutLease;
  projectedCommit: string;
  checkpointSequence: number;
}

export interface ManagedRoomWorktree {
  version: 2 | 3;
  role: "shared" | "agent";
  roomId: string;
  repositoryRoot: string;
  sessionDirectory: string;
}

export interface ParticipantWorkspaceState {
  /** Isolated MultiCode room worktree; never the user's original checkout. */
  root: string;
  originalRoot: string;
  originalBranch: string | null;
  originalHead: string;
  roomBranch: string;
  backupRef: string | null;
  roomId: string;
  markerPath: string;
  creationNonce: string;
}

export interface MirroredWorkspaceState {
  roomId: string;
  root: string;
  sequence: number;
  commit: string;
}

/**
 * A host-chain checkpoint commit on refs/multicode/checkpoints/<room>. It carries
 * no bundle: participants receive mirrors built separately from the commit.
 */
export interface WorkspaceCheckpointCommit {
  sequence: number;
  baseCommit: string;
  commit: string;
  ref: string;
  createdAt: string;
}

/**
 * Rewrites a tree before it is mirrored to participants (egress filter). It must be a
 * pure function of (tree, policy) and may only write objects: no refs and no index.
 */
export type MirrorTreeFilter = (root: string, tree: string) => string | Promise<string>;
