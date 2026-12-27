import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { controlAddress, endpointAt, sanitizeSessionId, sessionEndpoint } from "@multicode/session-core";
import { createWorkspaceCheckpoint } from "./checkpoints.js";
import { git, hiddenChanges, inspectRepository } from "./git.js";
import { hiddenChangesMessage } from "./hosting.js";
import { type DirectCheckoutLease, type DirectHostedWorkspace, type RepositoryInfo } from "./types.js";

export async function inspectDirectCheckout(options: { cwd: string; expectedBaseCommit?: string }): Promise<RepositoryInfo & { initialTree: string }> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) throw new Error("Finish the current merge, rebase, cherry-pick, or revert before starting a direct room");
  if (repository.dirty) throw new Error("Commit or stash all tracked and untracked changes before starting a direct room");
  const hidden = await hiddenChanges(repository.root);
  if (hidden.length) throw new Error(hiddenChangesMessage(hidden));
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
  /** Called when the checkout was leased by a room that is no longer running and the lease was reclaimed. */
  /** `owner`: "room <id>", or "another room". */
  onStaleLease?: (owner: string) => void;
}): Promise<DirectHostedWorkspace> {
  const repository = await inspectDirectCheckout({ cwd: options.cwd });
  const { roomId, directory: sessionDirectory } = sessionEndpoint(options.roomId, { root: options.dataDirectory });
  await mkdir(path.dirname(sessionDirectory), { recursive: true, mode: 0o700 });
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
      ...(options.onStaleLease ? { onStaleLease: options.onStaleLease } : {}),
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

/**
 * Take a room's checkout back after its host restarted. Unlike a new room the
 * checkout may have changes (they are the room's), and the session directory
 * already exists. The previous host process, if it is still shutting down, is
 * given `waitMs` to exit; the room is refused while it still answers.
 */
export async function resumeDirectHostedWorkspace(options: {
  cwd: string;
  roomId: string;
  /** The room's base commit; the checkout's HEAD must still descend from it. */
  baseCommit: string;
  dataDirectory?: string;
  waitMs?: number;
}): Promise<DirectHostedWorkspace> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) throw new Error("Finish the current merge, rebase, cherry-pick, or revert before resuming the room");
  const root = await realpath(repository.root);
  try {
    await git(root, ["merge-base", "--is-ancestor", options.baseCommit, "HEAD"]);
  } catch {
    throw new Error(`The checkout no longer contains the room's base commit ${options.baseCommit.slice(0, 12)}`);
  }
  const { roomId, directory: sessionDirectory, socketPath, tokenPath } = sessionEndpoint(options.roomId, { root: options.dataDirectory });
  const markerPath = path.join(sessionDirectory, ".multicode-session.json");
  let marker: Record<string, unknown>;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`Room ${roomId} has no session on this machine`);
  }
  if (marker.version !== 4 || marker.roomId !== roomId || marker.repositoryRoot !== root || marker.baseCommit !== options.baseCommit) {
    throw new Error(`Room ${roomId} was not hosted from this checkout`);
  }

  const commonDirectory = await realpath(path.resolve(root, await git(root, ["rev-parse", "--git-common-dir"])));
  const leasePath = path.join(commonDirectory, "multicode", "checkout-lease.json");
  let existing: Record<string, unknown> | undefined;
  try { existing = JSON.parse(await readFile(leasePath, "utf8")) as Record<string, unknown>; } catch { existing = undefined; }
  if (existing) {
    if (existing.roomId === roomId) {
      // Our own room's lease: wait for its old host to finish pausing.
      const deadline = Date.now() + (options.waitMs ?? 15_000);
      const pid = typeof existing.pid === "number" ? existing.pid : undefined;
      while (pid !== undefined && pid !== process.pid && processAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
      // A live pid that no longer answers on the room's socket is another process that reused it, after a reboot say.
      if (pid !== undefined && pid !== process.pid && processAlive(pid) && await hostAnswers(socketPath, tokenPath)) {
        throw new Error(`Room ${roomId} is still running (process ${pid}). Stop it first.`);
      }
    } else if (!await isStaleCheckoutLease(existing)) {
      throw new Error(`Checkout is already in use by ${leaseOwner(existing)}. Stop that room first.`);
    }
    await rm(leasePath, { force: true });
  }
  // The old host's control socket outlives a crash and would block the new one.
  if (process.platform !== "win32") await rm(socketPath, { force: true });

  const lease = await acquireDirectCheckoutLease({ repository: { ...repository, root, initialTree: await git(root, ["rev-parse", "HEAD^{tree}"]) }, roomId, sessionDirectory });
  try {
    await writeFile(markerPath, JSON.stringify({ ...marker, leasePath: lease.path, creationNonce: lease.nonce }, null, 2), { mode: 0o600 });
  } catch (error) {
    await releaseDirectCheckoutLease(lease).catch(() => undefined);
    throw error;
  }
  return {
    roomId,
    workspacePath: root,
    baseCommit: options.baseCommit,
    initialTree: String(marker.initialTree),
    checkpointCommit: String(marker.checkpointCommit),
    sessionDirectory,
    lease,
    ...(marker.handedOver === true ? { handedOver: true } : {}),
  };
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
    || marker.roomId !== sanitizeSessionId(workspace.roomId)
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
  const { roomId, directory: sessionDirectory } = sessionEndpoint(options.roomId, { root: options.dataDirectory });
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
  // Markers written on Windows before roots were normalized hold git's `C:/x/y` form.
  return { repositoryRoot: path.resolve(marker.repositoryRoot), sharedPath: marker.sharedPath, agentPath: marker.agentPath };
}

/** Whether a process is running (one we may not signal still counts). */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Whether the host of a room still listens: on Windows at a pipe named after its session token, elsewhere at `socketPath`. */
async function hostAnswers(socketPath: string, tokenPath: string): Promise<boolean> {
  if (process.platform !== "win32") return controlSocketAnswers(socketPath);
  const token = await readFile(tokenPath, "utf8").then((text) => text.trim(), () => "");
  return token !== "" && controlSocketAnswers(controlAddress(socketPath, token));
}

/** Whether a room's control socket accepts connections; undecided after a second counts as yes. */
function controlSocketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const finish = (answer: boolean) => { clearTimeout(timer); socket.destroy(); resolve(answer); };
    const timer = setTimeout(() => finish(true), 1_000);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Whether a checkout lease belongs to a room that is no longer running, so a
 * new room may take the checkout over. A lease whose host process is alive is
 * never stale. Leases written before hosts recorded their process are stale
 * once they are a few minutes old and their room's control socket is gone.
 */
export async function isStaleCheckoutLease(existing: Record<string, unknown>, now = Date.now()): Promise<boolean> {
  if (typeof existing.pid === "number" && Number.isInteger(existing.pid) && existing.pid > 0) return !processAlive(existing.pid);
  const created = Date.parse(String(existing.createdAt));
  if (!Number.isFinite(created) || now - created < 2 * 60_000) return false;
  if (typeof existing.roomId !== "string" || typeof existing.sessionDirectory !== "string") return false;
  return !await controlSocketAnswers(endpointAt(existing.roomId, existing.sessionDirectory).socketPath);
}

/** Whose lease it is, for a message: the file is in the checkout, where commands the agent ran could write too, so only a real room id is named. */
function leaseOwner({ roomId }: Record<string, unknown>): string {
  return typeof roomId === "string" && /^[a-z0-9_-]{1,64}$/.test(roomId) ? `room ${roomId}` : "another room";
}

export async function acquireDirectCheckoutLease(options: {
  repository: RepositoryInfo & { initialTree: string };
  roomId: string;
  sessionDirectory: string;
  /** `owner`: "room <id>", or "another room". */
  onStaleLease?: (owner: string) => void;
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
    pid: process.pid,
  };
  let handle;
  for (let attempt = 0; ; attempt += 1) {
    try {
      handle = await open(leasePath, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let owner = "another room";
      let existing: Record<string, unknown> | undefined;
      try {
        existing = JSON.parse(await readFile(leasePath, "utf8")) as Record<string, unknown>;
        owner = leaseOwner(existing);
        if (typeof existing.pid === "number") owner += ` (process ${existing.pid})`;
      } catch { /* Preserve an invalid lease for explicit recovery instead of deleting it. */ }
      // A host that crashed or had its terminal closed can leave its lease behind; take it over once.
      if (attempt === 0 && existing && await isStaleCheckoutLease(existing)) {
        await rm(leasePath, { force: true });
        options.onStaleLease?.(leaseOwner(existing));
        continue;
      }
      throw new Error(`Checkout is already in use by ${owner}. Stop that room first; if it is no longer running, delete ${leasePath}.`);
    }
  }
  try {
    await handle.writeFile(JSON.stringify(lease, null, 2));
    await handle.sync();
  } catch (error) {
    // This lease is ours and unreadable: left behind, it would lock the checkout until someone deleted it by hand.
    await handle.close().catch(() => undefined);
    await rm(leasePath, { force: true });
    throw error;
  }
  await handle.close();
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
  if (marker.roomId !== sanitizeSessionId(roomId) || marker.agentPath !== agent || !validNonce || (!validV2 && !validV3)) throw new Error("Refusing destructive operation because the host workspace marker is invalid");
  if (validV3) {
    const lease = JSON.parse(await readFile(marker.leasePath as string, "utf8")) as Record<string, unknown>;
    if (lease.version !== 3 || lease.roomId !== marker.roomId || lease.repositoryRoot !== shared || lease.nonce !== marker.creationNonce) {
      throw new Error("Refusing destructive operation because the direct checkout lease is invalid");
    }
  }
  const [sharedCommon, agentCommon] = await Promise.all([git(shared, ["rev-parse", "--git-common-dir"]), git(agent, ["rev-parse", "--git-common-dir"])]);
  if (await realpath(path.resolve(shared, sharedCommon)) !== await realpath(path.resolve(agent, agentCommon))) throw new Error("Host worktrees do not belong to the same repository");
}
