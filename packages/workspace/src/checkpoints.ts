import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { maxCheckpointBytes, type WorkspaceCheckpoint } from "@multicode/protocol";
import { git, gitWithEnv, inspectRepository, sanitizeRoomId, tree } from "./git.js";
import { type MirroredWorkspaceState } from "./types.js";

export async function captureWorkspaceTree(cwd: string): Promise<string> {
  const repository = await inspectRepository(cwd);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-tree-"));
  const indexPath = path.join(temporaryDirectory, "index");
  try {
    const environment = { GIT_INDEX_FILE: indexPath };
    await gitWithEnv(repository.root, ["read-tree", repository.head], environment);
    await gitWithEnv(repository.root, ["add", "-A", "--", "."], environment);
    return await gitWithEnv(repository.root, ["write-tree"], environment);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function createWorkspaceCheckpoint(options: {
  cwd: string;
  roomId: string;
  sequence: number;
  baseCommit: string;
  parentCommit?: string;
  force?: boolean;
}): Promise<WorkspaceCheckpoint | null> {
  const repository = await inspectRepository(options.cwd);
  const roomId = sanitizeRoomId(options.roomId);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-checkpoint-"));
  const indexPath = path.join(temporaryDirectory, "index");
  const bundlePath = path.join(temporaryDirectory, "checkpoint.bundle");
  const checkpointRef = `refs/multicode/checkpoints/${roomId}`;
  const gitEnvironment = { GIT_INDEX_FILE: indexPath };

  try {
    await gitWithEnv(repository.root, ["read-tree", repository.head], gitEnvironment);
    await gitWithEnv(repository.root, ["add", "-A", "--", "."], gitEnvironment);
    const tree = await gitWithEnv(repository.root, ["write-tree"], gitEnvironment);
    const parent = options.parentCommit ?? options.baseCommit;
    const parentTree = await git(repository.root, ["rev-parse", `${parent}^{tree}`]);
    if (!options.force && tree === parentTree) return null;
    const commit = await gitWithEnv(repository.root, ["commit-tree", tree, "-p", parent, "-m", `MultiCode checkpoint ${options.sequence}`], {
      ...gitEnvironment,
      GIT_AUTHOR_NAME: "MultiCode",
      GIT_AUTHOR_EMAIL: "multicode@localhost",
      GIT_COMMITTER_NAME: "MultiCode",
      GIT_COMMITTER_EMAIL: "multicode@localhost",
    });
    await git(repository.root, ["update-ref", checkpointRef, commit]);
    await git(repository.root, ["bundle", "create", bundlePath, checkpointRef, `^${options.baseCommit}`]);
    const bundle = (await readFile(bundlePath)).toString("base64");
    if (bundle.length > 32 * 1024 * 1024) throw new Error("Workspace checkpoint exceeds the 32 MiB relay limit");
    return {
      sequence: options.sequence,
      baseCommit: options.baseCommit,
      commit,
      ref: checkpointRef,
      bundle,
      createdAt: new Date().toISOString(),
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

/**
 * Create a self-contained snapshot bundle for participants that do not have a
 * clone of the host repository. The bundle contains a synthetic base commit
 * and a synthetic current commit, exposing the shared diff without disclosing
 * any of the host repository's history.
 */
export async function createPortableWorkspaceCheckpoint(options: {
  cwd: string;
  roomId: string;
  sequence: number;
  baseCommit: string;
  sourceCommit: string;
}): Promise<WorkspaceCheckpoint> {
  const repository = await inspectRepository(options.cwd);
  const roomId = sanitizeRoomId(options.roomId);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-portable-checkpoint-"));
  const bundlePath = path.join(temporaryDirectory, "workspace.bundle");
  const checkpointRef = `refs/multicode/mirrors/${roomId}`;
  try {
    const baseTree = await git(repository.root, ["rev-parse", `${options.baseCommit}^{tree}`]);
    const tree = await git(repository.root, ["rev-parse", `${options.sourceCommit}^{tree}`]);
    const identity = {
      GIT_AUTHOR_NAME: "MultiCode",
      GIT_AUTHOR_EMAIL: "multicode@localhost",
      GIT_COMMITTER_NAME: "MultiCode",
      GIT_COMMITTER_EMAIL: "multicode@localhost",
    };
    const base = await gitWithEnv(repository.root, ["commit-tree", baseTree, "-m", "MultiCode mirror base"], identity);
    const commit = await gitWithEnv(repository.root, ["commit-tree", tree, "-p", base, "-m", `MultiCode mirror ${options.sequence}`], identity);
    await git(repository.root, ["update-ref", checkpointRef, commit]);
    await git(repository.root, ["bundle", "create", bundlePath, checkpointRef]);
    const bundleBytes = await readFile(bundlePath);
    if (bundleBytes.byteLength + 29 > maxCheckpointBytes) throw new Error("Portable workspace checkpoint exceeds the 32 MiB relay limit");
    return {
      sequence: options.sequence,
      baseCommit: options.baseCommit,
      commit,
      ref: checkpointRef,
      bundle: bundleBytes.toString("base64"),
      createdAt: new Date().toISOString(),
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

/** AES-GCM envelope: version byte, 12-byte nonce, 16-byte tag, ciphertext. */
export function encryptWorkspaceCheckpointBundle(key: Buffer, sequence: number, bundle: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`workspace-checkpoint:${sequence}`));
  const ciphertext = Buffer.concat([cipher.update(bundle), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptWorkspaceCheckpointBundle(key: Buffer, sequence: number, envelope: Buffer): Buffer {
  if (envelope.byteLength < 30 || envelope[0] !== 1) throw new Error("Invalid encrypted workspace checkpoint");
  const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(1, 13));
  decipher.setAAD(Buffer.from(`workspace-checkpoint:${sequence}`));
  decipher.setAuthTag(envelope.subarray(13, 29));
  return Buffer.concat([decipher.update(envelope.subarray(29)), decipher.final()]);
}

export interface MirroredWorkspaceMarker {
  version: 1 | 2;
  roomId: string;
  workspacePath: string;
  creationNonce: string;
  sequence: number;
  commit: string;
  baseCommit?: string;
}

/**
 * Materialize a verified portable checkpoint into an isolated MultiCode-owned
 * repository. Existing participant checkouts are never used or modified.
 */
export async function applyPortableWorkspaceCheckpoint(options: {
  dataDirectory: string;
  roomId: string;
  checkpoint: WorkspaceCheckpoint;
}): Promise<MirroredWorkspaceState> {
  const roomId = sanitizeRoomId(options.roomId);
  const configuredDataDirectory = path.resolve(options.dataDirectory);
  await mkdir(configuredDataDirectory, { recursive: true, mode: 0o700 });
  const roomDirectory = path.join(await realpath(configuredDataDirectory), "mirrors", roomId);
  const workspacePath = path.join(roomDirectory, "workspace");
  const markerPath = path.join(roomDirectory, ".multicode-mirror.json");
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-mirror-apply-"));
  const bundlePath = path.join(temporaryDirectory, "workspace.bundle");
  let marker: MirroredWorkspaceMarker | undefined;
  try {
    try {
      marker = JSON.parse(await readFile(markerPath, "utf8")) as MirroredWorkspaceMarker;
      if (
        (marker.version !== 1 && marker.version !== 2)
        || marker.roomId !== roomId
        || path.resolve(marker.workspacePath) !== workspacePath
        || typeof marker.creationNonce !== "string"
        || marker.creationNonce.length < 32
        || (marker.version === 2 && (typeof marker.baseCommit !== "string" || !marker.baseCommit))
      ) throw new Error("Invalid MultiCode mirror marker");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    await mkdir(workspacePath, { recursive: true, mode: 0o700 });
    if (await realpath(workspacePath) !== workspacePath) throw new Error("Refusing to use a shared workspace mirror outside its managed directory");
    try {
      await access(path.join(workspacePath, ".git"));
      if (await realpath(path.join(workspacePath, ".git")) !== path.join(workspacePath, ".git")) throw new Error("Invalid shared workspace Git directory");
    } catch {
      const entries = await readdir(workspacePath);
      if (entries.length) throw new Error("Refusing to initialize a MultiCode mirror over existing files");
      await git(workspacePath, ["init"]);
    }

    if (marker) {
      const currentCommit = await git(workspacePath, ["rev-parse", "HEAD"]);
      const expectedHead = marker.version === 2 ? marker.baseCommit as string : marker.commit;
      if (currentCommit !== expectedHead) throw new Error("Shared workspace mirror no longer matches its synchronized version");
      const [currentTree, synchronizedTree] = await Promise.all([
        captureWorkspaceTree(workspacePath),
        git(workspacePath, ["rev-parse", `${marker.commit}^{tree}`]),
      ]);
      if (currentTree !== synchronizedTree) throw new Error("Shared workspace mirror has local changes; refusing to overwrite them");
      if (options.checkpoint.sequence <= marker.sequence) {
        return { roomId, root: workspacePath, sequence: marker.sequence, commit: marker.commit };
      }
    } else {
      const status = await git(workspacePath, ["status", "--porcelain=v1", "--untracked-files=all"]);
      if (status) throw new Error("Shared workspace mirror has local changes; refusing to overwrite them");
    }

    await writeFile(bundlePath, Buffer.from(options.checkpoint.bundle, "base64"));
    await git(workspacePath, ["bundle", "verify", bundlePath]);
    const localRef = `refs/multicode/received/${roomId}`;
    await git(workspacePath, ["fetch", bundlePath, `+${options.checkpoint.ref}:${localRef}`]);
    const receivedCommit = await git(workspacePath, ["rev-parse", localRef]);
    if (receivedCommit !== options.checkpoint.commit) throw new Error("Received workspace checkpoint hash does not match the host");
    const receivedCommitLine = await git(workspacePath, ["rev-list", "--parents", "-n", "1", receivedCommit]);
    const receivedCommitParts = receivedCommitLine.split(/\s+/);
    if (receivedCommitParts.length !== 2) throw new Error("Received workspace checkpoint does not contain a shared base snapshot");
    const receivedBaseCommit = receivedCommitParts[1] as string;
    // The index holds only the base snapshot, so files added since then are untracked and
    // `reset --hard` would leave them behind. The working tree was verified to equal
    // marker.commit above; track that tree so files the new checkpoint deletes are removed.
    if (marker) await git(workspacePath, ["read-tree", marker.commit]);
    await git(workspacePath, ["reset", "--hard", receivedCommit]);
    await git(workspacePath, ["reset", "--mixed", receivedBaseCommit]);

    const nextMarker: MirroredWorkspaceMarker = {
      version: 2,
      roomId,
      workspacePath,
      creationNonce: marker?.creationNonce ?? randomBytes(32).toString("base64url"),
      sequence: options.checkpoint.sequence,
      commit: receivedCommit,
      baseCommit: receivedBaseCommit,
    };
    const temporaryMarker = `${markerPath}.${randomBytes(12).toString("hex")}.tmp`;
    await writeFile(temporaryMarker, JSON.stringify(nextMarker, null, 2), { mode: 0o600 });
    await rename(temporaryMarker, markerPath);
    return { roomId, root: workspacePath, sequence: nextMarker.sequence, commit: nextMarker.commit };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
