import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { type WorkspaceCheckpoint } from "@multicode/protocol";
import { createWorkspaceCheckpoint } from "./checkpoints.js";
import { releaseDirectParticipantWorkspace } from "./direct-participant.js";
import { git, inspectRepository, sanitizeRoomId } from "./git.js";
import { type DirectCheckoutLease, type ParticipantWorkspaceState, type RoomWorktrees, type TaskWorktree } from "./types.js";

export async function createTaskWorktree(options: {
  cwd: string;
  roomId: string;
  dataDirectory?: string;
}): Promise<TaskWorktree> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) {
    throw new Error("Cannot create a room while a merge, rebase, cherry-pick, or revert is in progress");
  }

  const roomId = sanitizeRoomId(options.roomId);
  const branch = `multicode/${roomId}`;
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode");
  const worktreePath = path.join(dataDirectory, "worktrees", roomId);
  await mkdir(path.dirname(worktreePath), { recursive: true });

  await git(repository.root, ["worktree", "add", "-b", branch, worktreePath, repository.head]);
  const canonicalWorktreePath = await realpath(worktreePath);

  return {
    roomId,
    branch,
    path: canonicalWorktreePath,
    baseCommit: repository.head,
  };
}

/** Creates the two isolated projections used by a v2 host session. */
export async function createRoomWorktrees(options: {
  cwd: string;
  roomId: string;
  dataDirectory?: string;
}): Promise<RoomWorktrees> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) throw new Error("Cannot create a room while a Git operation is in progress");
  const roomId = sanitizeRoomId(options.roomId);
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const sessionDirectory = path.join(dataDirectory, roomId);
  const sharedPath = path.join(sessionDirectory, "shared");
  const agentPath = path.join(sessionDirectory, "agent");
  try { await access(sessionDirectory); throw new Error(`Session directory already exists for ${roomId}`); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
  try {
    const checkpoint = await createWorkspaceCheckpoint({ cwd: repository.root, roomId, sequence: 1, baseCommit: repository.head, force: true });
    if (!checkpoint) throw new Error("Unable to create initial room checkpoint");
    await git(repository.root, ["worktree", "add", "--detach", sharedPath, checkpoint.commit]);
    await git(repository.root, ["worktree", "add", "--detach", agentPath, checkpoint.commit]);
    const [shared, agent] = await Promise.all([realpath(sharedPath), realpath(agentPath)]);
    await writeFile(path.join(sessionDirectory, ".multicode-session.json"), JSON.stringify({ version: 2, roomId, repositoryRoot: repository.root, baseCommit: repository.head, checkpointCommit: checkpoint.commit, sharedPath: shared, agentPath: agent, creationNonce: randomBytes(32).toString("base64url") }, null, 2), { mode: 0o600 });
    return { roomId, baseCommit: repository.head, checkpointCommit: checkpoint.commit, sharedPath: shared, agentPath: agent, sessionDirectory };
  } catch (error) {
    // Cleanup is limited to the newly created, deterministic session directory.
    await git(repository.root, ["worktree", "remove", "--force", sharedPath]).catch(() => undefined);
    await git(repository.root, ["worktree", "remove", "--force", agentPath]).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareParticipantWorkspace(options: {
  cwd: string;
  roomId: string;
  baseCommit: string;
  dataDirectory?: string;
}): Promise<ParticipantWorkspaceState> {
  const repository = await inspectRepository(options.cwd);
  await git(repository.root, ["cat-file", "-e", `${options.baseCommit}^{commit}`]).catch(() => {
    throw new Error(`This repository does not contain the room's base commit ${options.baseCommit.slice(0, 12)}`);
  });

  const roomId = sanitizeRoomId(options.roomId);
  const roomBranch = `multicode/room-${roomId}`;
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const roomDirectory = path.join(dataDirectory, "rooms", roomId);
  const workspacePath = path.join(roomDirectory, "workspace");
  const markerPath = path.join(roomDirectory, ".multicode-room.json");
  try {
    await access(workspacePath);
    throw new Error(`A MultiCode room workspace already exists for ${roomId}; remove it explicitly before joining again`);
  } catch (error) {
    if (!(error instanceof Error) || !/ENOENT/.test(String((error as NodeJS.ErrnoException).code))) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await mkdir(roomDirectory, { recursive: true, mode: 0o700 });
  await git(repository.root, ["worktree", "add", "--detach", workspacePath, options.baseCommit]);
  const root = await realpath(workspacePath);
  if (root === repository.root) throw new Error("Refusing to use the original checkout as a room worktree");
  const creationNonce = randomBytes(32).toString("base64url");
  await writeFile(markerPath, JSON.stringify({ version: 2, roomId, repositoryRoot: repository.root, workspacePath: root, creationNonce }, null, 2), { mode: 0o600 });
  return {
    root,
    originalRoot: repository.root,
    originalBranch: repository.branch,
    originalHead: repository.head,
    roomBranch,
    backupRef: null,
    roomId,
    markerPath,
    creationNonce,
  };
}

export async function verifyParticipantWorktree(state: ParticipantWorkspaceState): Promise<void> {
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
    || marker.repositoryRoot !== originalRoot
    || marker.workspacePath !== root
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

  const worktrees = await git(originalRoot, ["worktree", "list", "--porcelain"]);
  if (!worktrees.split("\n").some((line) => line === `worktree ${root}`)) throw new Error("Room worktree is no longer registered by Git");
}

export async function assertParticipantWorktreeClean(state: ParticipantWorkspaceState): Promise<void> {
  const status = await git(state.root, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status) {
    throw new Error(
      "Room workspace has unacknowledged local changes; refusing to reset it. Preserve or export those changes before resynchronizing",
    );
  }
}

export async function applyWorkspaceCheckpoint(state: ParticipantWorkspaceState, checkpoint: WorkspaceCheckpoint): Promise<void> {
  await verifyParticipantWorktree(state);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-apply-"));
  const bundlePath = path.join(temporaryDirectory, "checkpoint.bundle");
  const localRef = `refs/multicode/received/${sanitizeRoomId(state.roomId)}`;
  try {
    await writeFile(bundlePath, Buffer.from(checkpoint.bundle, "base64"));
    await git(state.root, ["bundle", "verify", bundlePath]);
    await git(state.root, ["fetch", bundlePath, `${checkpoint.ref}:${localRef}`]);
    const receivedCommit = await git(state.root, ["rev-parse", localRef]);
    if (receivedCommit !== checkpoint.commit) throw new Error("Received checkpoint hash does not match the host");
    await assertParticipantWorktreeClean(state);
    await git(state.root, ["reset", "--hard", checkpoint.commit]);
    await git(state.root, ["clean", "-fd"]);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function restoreParticipantWorkspace(state: ParticipantWorkspaceState): Promise<void> {
  // Joining never touches the original checkout, so leaving deliberately preserves
  // the room worktree for recovery/export instead of switching or stashing anything.
  await verifyParticipantWorktree(state);
}

/** Explicitly removes a preserved participant room worktree after validating its marker and repository identity. */
export async function cleanupParticipantWorkspace(options: {
  roomId: string;
  dataDirectory?: string;
  force?: boolean;
}): Promise<string> {
  const roomId = sanitizeRoomId(options.roomId);
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const roomDirectory = path.join(dataDirectory, "rooms", roomId);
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
