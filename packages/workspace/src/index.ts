/**
 * Host checkout leases, participant mirrors, workspace checkpoints, and
 * cleanup of workspaces left by older versions. Each concern lives in its own module; this file is the public API.
 */
export { hiddenChangesMessage, hostingBlockers, inspectHosting, operationInProgressMessage, sensitiveFilesSummary, uncommittedChangesMessage, type HostingReadiness } from "./hosting.js";
export { inspectRepository, inspectManagedRoomWorktree, listForMessage, statusPaths, maxListedChanges, git, gitRaw, gitStream, gitDiffArgs, gitStatusArgs, rawName, utf8Name, committedAttributesArgs, hardenedGitArgs, hardenedGitEnv, registerConfigGuard, gitProcessesExited, runningGitProcesses, GitConfigChangedError, type GitConfigCheck } from "./git.js";
export { RepositoryConfigGuard } from "./config-guard.js";
export type { RepositoryInfo, DirectCheckoutLease, DirectHostedWorkspace, ManagedRoomWorktree, MirroredWorkspaceState, MirrorTreeFilter, WorkspaceCheckpointCommit } from "./types.js";
export { inspectDirectCheckout, prepareDirectHostedWorkspace, resumeDirectHostedWorkspace, releaseDirectCheckoutLease, isStaleCheckoutLease, closeDirectHostedWorkspace, cleanupLegacyHostedWorkspace } from "./direct-host.js";
export { cleanupParticipantWorkspace } from "./legacy-cleanup.js";
export { committedFileCheck, repositoryConfigFiles, repositoryControlFiles, repositoryGitDirectories } from "./control-files.js";
export { captureWorkspaceTree, commitWorkspaceTree, createWorkspaceCheckpoint, egressConsent, egressTreeFilter, createMirrorCommit, createMirrorBundle, MirrorBundleEmptyError, MirrorTooLargeError, MirrorPrerequisiteMissingError, MirrorCheckoutTooLargeError, MirrorCheckoutIncompleteError, encryptWorkspaceCheckpointBundle, decryptWorkspaceCheckpointBundle, applyPortableWorkspaceCheckpoint, readMirrorState, adoptUnchangedPortableCheckpoint } from "./checkpoints.js";
export { SharedSensitiveFiles } from "./shared-sensitive.js";
export { assertRepositoryPath, changedPathsBetween, treeEntries, undoablePaths, restoreWorkspacePaths, discardFileChanges, discardFileHunk, stageFile } from "./restore.js";
export { MirrorReceiver, type MirrorReceiverOptions } from "./mirror-receiver.js";
export { WorkspaceSnapshotter } from "./snapshotter.js";
export { adoptDirectHostedWorkspace, createHandoffBundle, handoffRef, inspectAdoptableCheckout, receiveHandoffBundle, type HandoffBundle } from "./handoff.js";
