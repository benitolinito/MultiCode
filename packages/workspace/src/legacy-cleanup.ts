import { readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { sanitizeSessionId, sessionsRoot } from "@multicode/session-core";
import { releaseDirectCheckoutLease } from "./direct-host.js";
import { git, inspectRepository } from "./git.js";
import { type DirectCheckoutLease, type DirectParticipantWorkspaceState, type ParticipantWorkspaceState } from "./types.js";

/**
 * Removal of participant state left on disk by older MultiCode versions.
 *
 * Participants used to receive the room either as a separate Git worktree
 * (marker version 2) or projected into their own checkout under a lease
 * (version 3). Neither is created any more, but `multicode cleanup` still
 * removes what earlier versions left behind, after checking that the marker,
 * the paths, and the repository all belong together.
 */

/** Explicitly removes a preserved participant room workspace after validating its marker and repository identity. */
export async function cleanupParticipantWorkspace(options: {
  roomId: string;
  dataDirectory?: string;
  force?: boolean;
}): Promise<string> {
  const roomId = sanitizeSessionId(options.roomId);
  const roomDirectory = path.join(options.dataDirectory ?? sessionsRoot(), "rooms", roomId);
  const markerPath = path.join(roomDirectory, ".multicode-room.json");
  let marker: Record<string, unknown>;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`No valid preserved MultiCode room workspace exists for ${roomId}`);
  }
  if (marker.version === 3) {
    const lease = marker.lease as DirectCheckoutLease | undefined;
    if (
      typeof marker.repositoryRoot !== "string"
      || typeof marker.baseCommit !== "string"
      || typeof marker.initialTree !== "string"
      || typeof marker.projectedCommit !== "string"
      || typeof marker.checkpointSequence !== "number"
      || !lease
    ) throw new Error(`No valid direct MultiCode room state exists for ${roomId}`);
    return releaseDirectParticipantWorkspace({
      roomId,
      root: marker.repositoryRoot,
      baseCommit: marker.baseCommit,
      initialTree: marker.initialTree,
      sessionDirectory: roomDirectory,
      markerPath,
      lease,
      projectedCommit: marker.projectedCommit,
      checkpointSequence: marker.checkpointSequence,
    });
  }
  if (typeof marker.repositoryRoot !== "string" || typeof marker.workspacePath !== "string" || typeof marker.creationNonce !== "string") {
    throw new Error(`No valid preserved MultiCode room workspace exists for ${roomId}`);
  }
  const repository = await inspectRepository(marker.repositoryRoot);
  const state: ParticipantWorkspaceState = {
    root: marker.workspacePath,
    originalRoot: marker.repositoryRoot,
    originalBranch: repository.branch,
    originalHead: repository.head,
    roomBranch: `multicode/room-${roomId}`,
    backupRef: null,
    roomId,
    markerPath,
    creationNonce: marker.creationNonce,
  };
  await verifyParticipantWorktree(state);
  if (!options.force) await assertParticipantWorktreeClean(state);
  await git(state.originalRoot, ["worktree", "remove", ...(options.force ? ["--force"] : []), state.root]);
  await rm(path.dirname(state.root), { recursive: true, force: false });
  return state.root;
}

async function verifyParticipantWorktree(state: ParticipantWorkspaceState): Promise<void> {
  const [root, originalRoot, markerPath] = await Promise.all([
    realpath(state.root),
    realpath(state.originalRoot),
    realpath(state.markerPath),
  ]);
  const expectedMarkerPath = path.join(path.dirname(root), ".multicode-room.json");
  if (
    root !== path.resolve(state.root)
    || originalRoot !== path.resolve(state.originalRoot)
    || markerPath !== expectedMarkerPath
    || path.basename(root) !== "workspace"
    || path.basename(path.dirname(root)) !== state.roomId
  ) {
    throw new Error("Refusing destructive operation outside the validated MultiCode room worktree");
  }

  let marker: Record<string, unknown>;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("Refusing destructive operation because the MultiCode room marker is invalid");
  }
  if (
    marker.version !== 2
    || marker.roomId !== state.roomId
    // Paths as path.resolve gives them: versions that ran on Windows wrote git's `C:/x/y` form of the repository root.
    || typeof marker.repositoryRoot !== "string"
    || path.resolve(marker.repositoryRoot) !== originalRoot
    || typeof marker.workspacePath !== "string"
    || path.resolve(marker.workspacePath) !== root
    || marker.creationNonce !== state.creationNonce
    || typeof state.creationNonce !== "string"
    || state.creationNonce.length < 32
    || root === originalRoot
  ) {
    throw new Error("Refusing destructive operation outside the validated MultiCode room worktree");
  }

  const [worktreeCommonDirectory, originalCommonDirectory] = await Promise.all([
    git(root, ["rev-parse", "--git-common-dir"]),
    git(originalRoot, ["rev-parse", "--git-common-dir"]),
  ]);
  const [canonicalWorktreeCommonDirectory, canonicalOriginalCommonDirectory] = await Promise.all([
    realpath(path.resolve(root, worktreeCommonDirectory)),
    realpath(path.resolve(originalRoot, originalCommonDirectory)),
  ]);
  if (canonicalWorktreeCommonDirectory !== canonicalOriginalCommonDirectory) {
    throw new Error("Refusing destructive operation because the room marker belongs to another repository");
  }

  // Git for Windows lists `C:/x/y`, and may keep the spelling the worktree was added with (an 8.3 short name, say).
  const worktrees = (await git(originalRoot, ["worktree", "list", "--porcelain"])).split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
  const registered = await Promise.all(worktrees.map((listed) => path.resolve(listed) === root || realpath(listed).then((canonical) => canonical === root, () => false)));
  if (!registered.includes(true)) throw new Error("Room worktree is no longer registered by Git");
}

async function assertParticipantWorktreeClean(state: ParticipantWorkspaceState): Promise<void> {
  const status = await git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status) {
    throw new Error(
      "Room workspace has unacknowledged local changes; refusing to reset it. Preserve or export those changes before resynchronizing",
    );
  }
}

async function releaseDirectParticipantWorkspace(state: DirectParticipantWorkspaceState): Promise<string> {
  await verifyDirectParticipantWorkspace(state);
  await releaseDirectCheckoutLease(state.lease);
  await rm(state.sessionDirectory, { recursive: true, force: false });
  return state.root;
}

async function verifyDirectParticipantWorkspace(state: DirectParticipantWorkspaceState): Promise<void> {
  const [root, markerPath, sessionDirectory] = await Promise.all([realpath(state.root), realpath(state.markerPath), realpath(state.sessionDirectory)]);
  if (
    root !== path.resolve(state.root)
    || markerPath !== path.join(sessionDirectory, ".multicode-room.json")
    || path.basename(sessionDirectory) !== state.roomId
  ) throw new Error("Refusing to operate on an unverified direct room checkout");
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  const persistedLease = marker.lease as Record<string, unknown> | undefined;
  if (
    marker.version !== 3
    || marker.roomId !== state.roomId
    || marker.repositoryRoot !== root
    || marker.baseCommit !== state.baseCommit
    || marker.initialTree !== state.initialTree
    || marker.projectedCommit !== state.projectedCommit
    || marker.checkpointSequence !== state.checkpointSequence
    || !persistedLease
    || persistedLease.path !== state.lease.path
    || persistedLease.nonce !== state.lease.nonce
  ) throw new Error("Refusing to operate because the direct room marker is invalid");
  const lease = JSON.parse(await readFile(state.lease.path, "utf8")) as Record<string, unknown>;
  if (lease.version !== 3 || lease.roomId !== state.roomId || lease.repositoryRoot !== root || lease.nonce !== state.lease.nonce) {
    throw new Error("Refusing to operate because the direct checkout lease is invalid");
  }
}
