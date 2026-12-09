import { randomBytes } from "node:crypto";
import { access, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createWorkspaceCheckpoint } from "./checkpoints.js";
import { acquireDirectCheckoutLease, inspectDirectCheckout, releaseDirectCheckoutLease } from "./direct-host.js";
import { git, inspectRepository, sanitizeRoomId } from "./git.js";
import { type DirectCheckoutLease, type DirectParticipantWorkspaceState, type ParticipantWorkspaceState, type RoomWorktrees } from "./types.js";

/**
 * Test fixtures: these write room state exactly as older MultiCode versions
 * did, so tests can check that `cleanupLegacyHostedWorkspace` and
 * `cleanupParticipantWorkspace` still remove it. The product never calls
 * them, and the package does not export them.
 */

/** The two worktrees (shared and agent) a version-2 host created beside the checkout. */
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
    await git(repository.root, ["worktree", "remove", "--force", sharedPath]).catch(() => undefined);
    await git(repository.root, ["worktree", "remove", "--force", agentPath]).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
}

/** The separate room worktree a version-2 participant received. */
export async function prepareParticipantWorkspace(options: {
  cwd: string;
  roomId: string;
  baseCommit: string;
  dataDirectory?: string;
}): Promise<ParticipantWorkspaceState> {
  const repository = await inspectRepository(options.cwd);
  const roomId = sanitizeRoomId(options.roomId);
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const roomDirectory = path.join(dataDirectory, "rooms", roomId);
  const workspacePath = path.join(roomDirectory, "workspace");
  const markerPath = path.join(roomDirectory, ".multicode-room.json");
  await mkdir(roomDirectory, { recursive: true, mode: 0o700 });
  await git(repository.root, ["worktree", "add", "--detach", workspacePath, options.baseCommit]);
  const root = await realpath(workspacePath);
  const creationNonce = randomBytes(32).toString("base64url");
  await writeFile(markerPath, JSON.stringify({ version: 2, roomId, repositoryRoot: repository.root, workspacePath: root, creationNonce }, null, 2), { mode: 0o600 });
  return {
    root,
    originalRoot: repository.root,
    originalBranch: repository.branch,
    originalHead: repository.head,
    roomBranch: `multicode/room-${roomId}`,
    backupRef: null,
    roomId,
    markerPath,
    creationNonce,
  };
}

/** The lease and marker a version-3 participant kept while the room was projected into its own checkout. */
export async function prepareDirectParticipantWorkspace(options: {
  cwd: string;
  roomId: string;
  baseCommit: string;
  dataDirectory?: string;
}): Promise<DirectParticipantWorkspaceState> {
  const repository = await inspectDirectCheckout({ cwd: options.cwd, expectedBaseCommit: options.baseCommit });
  const roomId = sanitizeRoomId(options.roomId);
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const sessionDirectory = path.join(dataDirectory, "rooms", roomId);
  const markerPath = path.join(sessionDirectory, ".multicode-room.json");
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });

  let lease: DirectCheckoutLease | undefined;
  try {
    lease = await acquireDirectCheckoutLease({ repository, roomId, sessionDirectory });
    const state: DirectParticipantWorkspaceState = {
      roomId,
      root: repository.root,
      baseCommit: repository.head,
      initialTree: repository.initialTree,
      sessionDirectory,
      markerPath,
      lease,
      projectedCommit: repository.head,
      checkpointSequence: 0,
    };
    await writeMarker(markerPath, JSON.stringify({
      version: 3,
      roomId,
      repositoryRoot: state.root,
      workspacePath: state.root,
      baseCommit: state.baseCommit,
      initialTree: state.initialTree,
      projectedCommit: state.projectedCommit,
      checkpointSequence: state.checkpointSequence,
      lease,
    }, null, 2));
    return state;
  } catch (error) {
    if (lease) await releaseDirectCheckoutLease(lease).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function writeMarker(markerPath: string, contents: string): Promise<void> {
  const temporaryMarker = `${markerPath}.${randomBytes(12).toString("hex")}.tmp`;
  const handle = await open(temporaryMarker, "wx", 0o600);
  try {
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
  await rename(temporaryMarker, markerPath);
}
