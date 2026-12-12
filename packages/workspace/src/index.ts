/**
 * Host checkout leases, participant mirrors, workspace checkpoints, and
 * cleanup of workspaces left by older versions. Each concern lives in its own module; this file is the public API.
 */
export { sanitizeRoomId, inspectRepository, inspectManagedRoomWorktree, git, gitRaw, gitWithEnv, gitDiffArgs, hardenedGitArgs, hardenedGitEnv, registerConfigGuard, GitConfigChangedError, type GitConfigCheck } from "./git.js";
export { RepositoryConfigGuard, isRiskyGitConfigKey } from "./config-guard.js";
export type { RepositoryInfo, DirectCheckoutLease, DirectHostedWorkspace, ManagedRoomWorktree, MirroredWorkspaceState, MirrorTreeFilter, WorkspaceCheckpointCommit } from "./types.js";
export { inspectDirectCheckout, prepareDirectHostedWorkspace, resumeDirectHostedWorkspace, releaseDirectCheckoutLease, isStaleCheckoutLease, closeDirectHostedWorkspace, cleanupLegacyHostedWorkspace } from "./direct-host.js";
export { cleanupParticipantWorkspace } from "./legacy-cleanup.js";
export { repositoryControlFiles, repositoryGitDirectories } from "./control-files.js";
export { captureWorkspaceTree, commitWorkspaceTree, createWorkspaceCheckpoint, egressConsent, egressTreeFilter, createMirrorCommit, createMirrorBundle, MirrorBundleEmptyError, MirrorTooLargeError, MirrorPrerequisiteMissingError, createPortableWorkspaceCheckpoint, encryptWorkspaceCheckpointBundle, decryptWorkspaceCheckpointBundle, applyPortableWorkspaceCheckpoint, readMirrorState, adoptUnchangedPortableCheckpoint } from "./checkpoints.js";
export { assertRepositoryPath, changedPathsBetween, treeEntries, restoreWorkspacePaths, discardFileChanges, stageFile } from "./restore.js";
export { MirrorReceiver, type MirrorReceiverOptions } from "./mirror-receiver.js";
export { WorkspaceSnapshotter } from "./snapshotter.js";
