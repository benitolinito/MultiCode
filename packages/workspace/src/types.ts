import path from "node:path";

export interface RepositoryInfo {
  root: string;
  head: string;
  branch: string | null;
  dirty: boolean;
  operationInProgress: boolean;
}

export interface TaskWorktree {
  roomId: string;
  branch: string;
  path: string;
  baseCommit: string;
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
}

export interface DirectHostedWorkspace {
  roomId: string;
  workspacePath: string;
  baseCommit: string;
  initialTree: string;
  checkpointCommit: string;
  sessionDirectory: string;
  lease: DirectCheckoutLease;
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

export interface WorkspaceProjectionIdentity {
  fileId?: string;
  documentEpoch?: number;
  authoritySequence?: number;
}

export interface WorkspaceProjectionRecord extends WorkspaceProjectionIdentity {
  path: string;
  contentHash: string;
}
