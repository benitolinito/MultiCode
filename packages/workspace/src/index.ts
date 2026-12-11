/**
 * Host checkout leases, participant mirrors, workspace checkpoints, and
 * cleanup of workspaces left by older versions. Each concern lives in its own module; this file is the public API.
 */
export { sanitizeRoomId, inspectRepository, inspectManagedRoomWorktree } from "./git.js";
export type { RepositoryInfo, DirectCheckoutLease, DirectHostedWorkspace, ManagedRoomWorktree, MirroredWorkspaceState, MirrorTreeFilter, WorkspaceCheckpointCommit } from "./types.js";
export { inspectDirectCheckout, prepareDirectHostedWorkspace, resumeDirectHostedWorkspace, releaseDirectCheckoutLease, isStaleCheckoutLease, closeDirectHostedWorkspace, cleanupLegacyHostedWorkspace } from "./direct-host.js";
export { cleanupParticipantWorkspace } from "./legacy-cleanup.js";
export { repositoryControlFiles, repositoryGitDirectories } from "./control-files.js";
export { captureWorkspaceTree, commitWorkspaceTree, createWorkspaceCheckpoint, createMirrorCommit, createMirrorBundle, MirrorBundleEmptyError, MirrorTooLargeError, createPortableWorkspaceCheckpoint, encryptWorkspaceCheckpointBundle, decryptWorkspaceCheckpointBundle, applyPortableWorkspaceCheckpoint } from "./checkpoints.js";
export { assertRepositoryPath, changedPathsBetween, treeEntries, restoreWorkspacePaths, discardFileChanges, stageFile } from "./restore.js";
export { MirrorReceiver, type MirrorReceiverOptions } from "./mirror-receiver.js";
