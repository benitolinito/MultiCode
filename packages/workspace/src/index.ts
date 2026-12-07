/**
 * Host checkout leases, participant mirrors, workspace checkpoints, and agent
 * turn merging. Each concern lives in its own module; this file is the public API.
 */
export { sanitizeRoomId, inspectRepository, inspectManagedRoomWorktree } from "./git.js";
export { WorkspaceProjectionTracker, projectionContentHash } from "./projection.js";
export type { RepositoryInfo, TaskWorktree, RoomWorktrees, DirectCheckoutLease, DirectHostedWorkspace, DirectParticipantWorkspaceState, ManagedRoomWorktree, ParticipantWorkspaceState, MirroredWorkspaceState, WorkspaceProjectionIdentity, WorkspaceProjectionRecord } from "./types.js";
export { inspectDirectCheckout, prepareDirectHostedWorkspace, releaseDirectCheckoutLease, closeDirectHostedWorkspace, cleanupLegacyHostedWorkspace } from "./direct-host.js";
export { prepareDirectParticipantWorkspace, applyDirectWorkspaceCheckpoint, releaseDirectParticipantWorkspace } from "./direct-participant.js";
export { createTaskWorktree, createRoomWorktrees, prepareParticipantWorkspace, applyWorkspaceCheckpoint, restoreParticipantWorkspace, cleanupParticipantWorkspace } from "./participant-worktrees.js";
export { captureWorkspaceTree, createWorkspaceCheckpoint, createPortableWorkspaceCheckpoint, encryptWorkspaceCheckpointBundle, decryptWorkspaceCheckpointBundle, applyPortableWorkspaceCheckpoint } from "./checkpoints.js";
export { prepareAgentTurnWorkspace, mergeAgentWorkspace } from "./merge.js";
export type { AgentTurnSnapshot, WorkspaceChange, PendingWorkspaceProposal } from "./merge.js";
export { assertRepositoryPath, changedPathsBetween, treeEntries, restoreWorkspacePaths, discardFileChanges, stageFile } from "./restore.js";
