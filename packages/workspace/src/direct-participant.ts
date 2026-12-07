import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { type WorkspaceCheckpoint } from "@multicode/protocol";
import { captureWorkspaceTree } from "./checkpoints.js";
import { acquireDirectCheckoutLease, inspectDirectCheckout, releaseDirectCheckoutLease } from "./direct-host.js";
import { applyPatch, git, gitRaw, sanitizeRoomId, tree } from "./git.js";
import { type DirectCheckoutLease, type DirectParticipantWorkspaceState } from "./types.js";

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
  await mkdir(path.dirname(sessionDirectory), { recursive: true, mode: 0o700 });
  try {
    await mkdir(sessionDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Session state already exists for room ${roomId}`);
    throw error;
  }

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
    await persistDirectParticipantState(state);
    return state;
  } catch (error) {
    if (lease) await releaseDirectCheckoutLease(lease).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
}

export async function applyDirectWorkspaceCheckpoint(state: DirectParticipantWorkspaceState, checkpoint: WorkspaceCheckpoint): Promise<void> {
  await verifyDirectParticipantWorkspace(state);
  if (checkpoint.baseCommit !== state.baseCommit) throw new Error("Room checkpoint base does not match this checkout");
  if (checkpoint.sequence <= state.checkpointSequence) return;
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-direct-apply-"));
  const bundlePath = path.join(temporaryDirectory, "checkpoint.bundle");
  const localRef = `refs/multicode/received/${sanitizeRoomId(state.roomId)}`;
  try {
    await writeFile(bundlePath, Buffer.from(checkpoint.bundle, "base64"));
    await git(state.root, ["bundle", "verify", bundlePath]);
    await git(state.root, ["fetch", bundlePath, `${checkpoint.ref}:${localRef}`]);
    const receivedCommit = await git(state.root, ["rev-parse", localRef]);
    if (receivedCommit !== checkpoint.commit) throw new Error("Received checkpoint hash does not match the host");
    const [currentTree, projectedTree] = await Promise.all([
      captureWorkspaceTree(state.root),
      git(state.root, ["rev-parse", `${state.projectedCommit}^{tree}`]),
    ]);
    if (currentTree !== projectedTree) throw new Error("Local checkout changed after room synchronization; refusing to overwrite it with a checkpoint");
    const patchText = await gitRaw(state.root, ["diff", "--binary", state.projectedCommit, checkpoint.commit]);
    let applied = false;
    try {
      await applyPatch(state.root, patchText, true);
      await applyPatch(state.root, patchText, false);
      applied = true;
      const resultingTree = await captureWorkspaceTree(state.root);
      const checkpointTree = await git(state.root, ["rev-parse", `${checkpoint.commit}^{tree}`]);
      if (resultingTree !== checkpointTree) throw new Error("Checkpoint projection did not produce the advertised workspace tree");
      const nextState = { ...state, projectedCommit: checkpoint.commit, checkpointSequence: checkpoint.sequence };
      await persistDirectParticipantState(nextState);
      state.projectedCommit = nextState.projectedCommit;
      state.checkpointSequence = nextState.checkpointSequence;
    } catch (error) {
      if (applied) await applyPatch(state.root, patchText, false, true).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function releaseDirectParticipantWorkspace(state: DirectParticipantWorkspaceState): Promise<string> {
  await verifyDirectParticipantWorkspace(state);
  await releaseDirectCheckoutLease(state.lease);
  await rm(state.sessionDirectory, { recursive: true, force: false });
  return state.root;
}

export async function persistDirectParticipantState(state: DirectParticipantWorkspaceState): Promise<void> {
  const contents = JSON.stringify({
    version: 3,
    roomId: state.roomId,
    repositoryRoot: state.root,
    workspacePath: state.root,
    baseCommit: state.baseCommit,
    initialTree: state.initialTree,
    projectedCommit: state.projectedCommit,
    checkpointSequence: state.checkpointSequence,
    lease: state.lease,
  }, null, 2);
  const temporaryMarker = `${state.markerPath}.${randomBytes(12).toString("hex")}.tmp`;
  let handle;
  try {
    handle = await open(temporaryMarker, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryMarker, state.markerPath);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temporaryMarker, { force: true });
  }
}

export async function verifyDirectParticipantWorkspace(state: DirectParticipantWorkspaceState): Promise<void> {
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
