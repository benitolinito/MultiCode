import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createWorkspaceCheckpoint } from "./checkpoints.js";
import { git, inspectRepository, sanitizeRoomId, tree } from "./git.js";
import { type DirectCheckoutLease, type DirectHostedWorkspace, type RepositoryInfo } from "./types.js";

export async function inspectDirectCheckout(options: { cwd: string; expectedBaseCommit?: string }): Promise<RepositoryInfo & { initialTree: string }> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) throw new Error("Finish the current merge, rebase, cherry-pick, or revert before starting a direct room");
  if (repository.dirty) throw new Error("Commit or stash all tracked and untracked changes before starting a direct room");
  if (options.expectedBaseCommit && repository.head !== options.expectedBaseCommit) {
    throw new Error(`Checkout HEAD ${repository.head.slice(0, 12)} does not match room base ${options.expectedBaseCommit.slice(0, 12)}`);
  }
  return { ...repository, root: await realpath(repository.root), initialTree: await git(repository.root, ["rev-parse", `${repository.head}^{tree}`]) };
}

/**
 * Prepares the direct host layout. The original checkout is both the room
 * projection and the agent's working directory; participants receive mirrors.
 */
export async function prepareDirectHostedWorkspace(options: {
  cwd: string;
  roomId: string;
  dataDirectory?: string;
}): Promise<DirectHostedWorkspace> {
  const repository = await inspectDirectCheckout({ cwd: options.cwd });
  const roomId = sanitizeRoomId(options.roomId);
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const sessionDirectory = path.join(dataDirectory, roomId);
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  try {
    await mkdir(sessionDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Session directory already exists for ${roomId}`);
    throw error;
  }
  let lease: DirectCheckoutLease | undefined;
  try {
    lease = await acquireDirectCheckoutLease({
      repository,
      roomId,
      sessionDirectory,
    });
    // Close the preflight-to-lease race before creating any checkpoint from the
    // checkout. Cooperative room writers now see the lease and must stand down.
    await inspectDirectCheckout({ cwd: repository.root, expectedBaseCommit: repository.head });
    const checkpoint = await createWorkspaceCheckpoint({ cwd: repository.root, roomId, sequence: 1, baseCommit: repository.head, force: true });
    if (!checkpoint) throw new Error("Unable to create initial direct-room checkpoint");
    const marker = JSON.stringify({
      version: 4,
      roomId,
      repositoryRoot: repository.root,
      workspacePath: repository.root,
      baseCommit: repository.head,
      initialTree: repository.initialTree,
      checkpointCommit: checkpoint.commit,
      leasePath: lease.path,
      creationNonce: lease.nonce,
    }, null, 2);
    await writeFile(path.join(sessionDirectory, ".multicode-session.json"), marker, { mode: 0o600 });
    return {
      roomId,
      workspacePath: repository.root,
      baseCommit: repository.head,
      initialTree: repository.initialTree,
      checkpointCommit: checkpoint.commit,
      sessionDirectory,
      lease,
    };
  } catch (error) {
    if (lease) await releaseDirectCheckoutLease(lease).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
}

export async function releaseDirectCheckoutLease(lease: DirectCheckoutLease): Promise<void> {
  let persisted: Record<string, unknown>;
  try {
    persisted = JSON.parse(await readFile(lease.path, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("Direct-room checkout lease is missing or invalid");
  }
  if (
    persisted.version !== 3
    || persisted.roomId !== lease.roomId
    || persisted.repositoryRoot !== lease.repositoryRoot
    || persisted.nonce !== lease.nonce
  ) throw new Error("Refusing to release a direct-room lease owned by another session");
  await rm(lease.path);
}

/** Ends a direct host session without touching the user's checkout contents. */
export async function closeDirectHostedWorkspace(workspace: DirectHostedWorkspace): Promise<void> {
  const marker = JSON.parse(await readFile(path.join(workspace.sessionDirectory, ".multicode-session.json"), "utf8")) as Record<string, unknown>;
  const root = await realpath(workspace.workspacePath);
  if (
    marker.version !== 4
    || marker.roomId !== sanitizeRoomId(workspace.roomId)
    || marker.repositoryRoot !== root
    || marker.workspacePath !== root
    || marker.leasePath !== workspace.lease.path
    || marker.creationNonce !== workspace.lease.nonce
  ) throw new Error("Refusing to close a direct room because its workspace marker is invalid");
  await releaseDirectCheckoutLease(workspace.lease);
}

/** Force-removes both worktrees from a superseded v2 host session. */
export async function cleanupLegacyHostedWorkspace(options: {
  roomId: string;
  dataDirectory?: string;
}): Promise<{ repositoryRoot: string; sharedPath: string; agentPath: string }> {
  const roomId = sanitizeRoomId(options.roomId);
  const dataDirectory = options.dataDirectory ?? path.join(homedir(), ".multicode", "sessions");
  const sessionDirectory = path.join(dataDirectory, roomId);
  const markerPath = path.join(sessionDirectory, ".multicode-session.json");
  let marker: Record<string, unknown>;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`No valid legacy MultiCode host workspace exists for ${roomId}`);
  }
  if (
    marker.version !== 2
    || marker.roomId !== roomId
    || typeof marker.repositoryRoot !== "string"
    || typeof marker.sharedPath !== "string"
    || typeof marker.agentPath !== "string"
  ) throw new Error(`No valid legacy MultiCode host workspace exists for ${roomId}`);
  await verifyOwnedHostWorktrees(marker.sharedPath, marker.agentPath, roomId);
  await git(marker.repositoryRoot, ["worktree", "remove", "--force", marker.agentPath]);
  await git(marker.repositoryRoot, ["worktree", "remove", "--force", marker.sharedPath]);
  await rm(sessionDirectory, { recursive: true, force: false });
  return { repositoryRoot: marker.repositoryRoot, sharedPath: marker.sharedPath, agentPath: marker.agentPath };
}

export async function acquireDirectCheckoutLease(options: {
  repository: RepositoryInfo & { initialTree: string };
  roomId: string;
  sessionDirectory: string;
}): Promise<DirectCheckoutLease> {
  const commonDirectory = await realpath(path.resolve(options.repository.root, await git(options.repository.root, ["rev-parse", "--git-common-dir"])));
  const leaseDirectory = path.join(commonDirectory, "multicode");
  const leasePath = path.join(leaseDirectory, "checkout-lease.json");
  await mkdir(leaseDirectory, { recursive: true, mode: 0o700 });
  const lease: DirectCheckoutLease = {
    version: 3,
    roomId: options.roomId,
    repositoryRoot: options.repository.root,
    sessionDirectory: options.sessionDirectory,
    baseCommit: options.repository.head,
    initialTree: options.repository.initialTree,
    nonce: randomBytes(32).toString("base64url"),
    createdAt: new Date().toISOString(),
    path: leasePath,
  };
  let handle;
  try {
    handle = await open(leasePath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      let owner = "another room";
      try {
        const existing = JSON.parse(await readFile(leasePath, "utf8")) as Record<string, unknown>;
        if (typeof existing.roomId === "string") owner = `room ${existing.roomId}`;
      } catch { /* Preserve an invalid lease for explicit recovery instead of deleting it. */ }
      throw new Error(`Checkout is already leased by ${owner}; stop or recover that room before continuing`);
    }
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify(lease, null, 2));
    await handle.sync();
  } finally {
    await handle.close();
  }
  return lease;
}

/** Refuse to touch worktrees unless their marker proves MultiCode created them for this room. */
async function verifyOwnedHostWorktrees(sharedPath: string, agentPath: string, roomId: string): Promise<void> {
  const shared = await realpath(sharedPath); const agent = await realpath(agentPath); const sessionDirectory = path.dirname(agent); const markerPath = path.join(sessionDirectory, ".multicode-session.json");
  if (path.basename(agent) !== "agent") throw new Error("Refusing destructive operation outside a MultiCode-owned agent worktree");
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  const validNonce = typeof marker.creationNonce === "string" && marker.creationNonce.length >= 32;
  const validV2 = marker.version === 2
    && path.dirname(shared) === sessionDirectory
    && path.basename(shared) === "shared"
    && marker.sharedPath === shared;
  const validV3 = marker.version === 3
    && marker.workspacePath === shared
    && typeof marker.leasePath === "string";
  if (marker.roomId !== sanitizeRoomId(roomId) || marker.agentPath !== agent || !validNonce || (!validV2 && !validV3)) throw new Error("Refusing destructive operation because the host workspace marker is invalid");
  if (validV3) {
    const lease = JSON.parse(await readFile(marker.leasePath as string, "utf8")) as Record<string, unknown>;
    if (lease.version !== 3 || lease.roomId !== marker.roomId || lease.repositoryRoot !== shared || lease.nonce !== marker.creationNonce) {
      throw new Error("Refusing destructive operation because the direct checkout lease is invalid");
    }
  }
  const [sharedCommon, agentCommon] = await Promise.all([git(shared, ["rev-parse", "--git-common-dir"]), git(agent, ["rev-parse", "--git-common-dir"])]);
  if (await realpath(path.resolve(shared, sharedCommon)) !== await realpath(path.resolve(agent, agentCommon))) throw new Error("Host worktrees do not belong to the same repository");
}
