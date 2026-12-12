import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSensitiveWorkspacePath, maxCheckpointBytes, mayLeaveHost, type EgressConsent, type EgressPoint, type WorkspaceCheckpoint } from "@multicode/protocol";
import { git, gitRaw, gitWithEnv, inspectRepository, sanitizeRoomId } from "./git.js";
import { type MirroredWorkspaceState, type MirrorTreeFilter, type WorkspaceCheckpointCommit } from "./types.js";

/** Bytes the AES-GCM envelope adds to a bundle (version, nonce, tag). */
const encryptionEnvelopeBytes = 29;

export async function captureWorkspaceTree(cwd: string): Promise<string> {
  const repository = await inspectRepository(cwd);
  return captureTreeAt(repository.root, repository.head);
}

/** Write the working tree of `root` (tracked and untracked, honouring ignores) as a tree, using a throwaway index. */
async function captureTreeAt(root: string, head: string): Promise<string> {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-tree-"));
  const indexPath = path.join(temporaryDirectory, "index");
  try {
    const environment = { GIT_INDEX_FILE: indexPath };
    await gitWithEnv(root, ["read-tree", head], environment);
    await gitWithEnv(root, ["add", "-A", "--", "."], environment);
    return await gitWithEnv(root, ["write-tree"], environment);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const checkpointIdentity = {
  GIT_AUTHOR_NAME: "MultiCode",
  GIT_AUTHOR_EMAIL: "multicode@localhost",
  GIT_COMMITTER_NAME: "MultiCode",
  GIT_COMMITTER_EMAIL: "multicode@localhost",
};

/**
 * Record `tree` as the next host-chain checkpoint commit on
 * refs/multicode/checkpoints/<room>. Returns null when the tree equals the
 * parent's and `force` is not set. Builds no bundle and has no size limit.
 */
export async function commitWorkspaceTree(options: {
  root: string;
  roomId: string;
  sequence: number;
  baseCommit: string;
  tree: string;
  parent: string;
  force?: boolean;
}): Promise<WorkspaceCheckpointCommit | null> {
  const roomId = sanitizeRoomId(options.roomId);
  const checkpointRef = `refs/multicode/checkpoints/${roomId}`;
  const parentTree = await git(options.root, ["rev-parse", `${options.parent}^{tree}`]);
  if (!options.force && options.tree === parentTree) return null;
  const commit = await gitWithEnv(
    options.root,
    ["commit-tree", "--no-gpg-sign", options.tree, "-p", options.parent, "-m", `MultiCode checkpoint ${options.sequence}`],
    checkpointIdentity,
  );
  // The ref keeps the checkpoint chain (and the parent saved in room state) reachable through gc.
  await git(options.root, ["update-ref", checkpointRef, commit]);
  return {
    sequence: options.sequence,
    baseCommit: options.baseCommit,
    commit,
    ref: checkpointRef,
    createdAt: new Date().toISOString(),
  };
}

/**
 * The room's consent to share sensitive files: those already tracked at the
 * base commit, which the host confirmed with --include-sensitive (a room
 * refuses to start with them otherwise).
 */
export async function egressConsent(root: string, baseCommit: string): Promise<EgressConsent> {
  const tracked = (await gitRaw(root, ["ls-tree", "-r", "-z", "--name-only", baseCommit])).split("\0").filter(Boolean);
  return { sharedSensitive: new Set(tracked.filter(isSensitiveWorkspacePath)) };
}

/**
 * The egress rule for a tree leaving the host at `point` (see mayLeaveHost),
 * as a MirrorTreeFilter. Paths that differ from `reference` and may not leave
 * are put back as they are in `reference`: removed when they were not there,
 * their old content when they were. Paths equal to `reference` are kept, so
 * the filter must be given a reference whose content may already leave (the
 * room's base commit for checkpoints, HEAD for a pull request).
 */
export function egressTreeFilter(options: {
  point: EgressPoint;
  consent: EgressConsent;
  reference: string;
  /** Called with the paths held back, whenever there are any. */
  onWithheld?: (paths: string[]) => void;
}): MirrorTreeFilter {
  return async (root, tree) => {
    const changed = (await gitRaw(root, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", options.reference, tree])).split("\0").filter(Boolean);
    const withheld = changed.filter((file) => !mayLeaveHost(options.point, file, options.consent));
    if (!withheld.length) return tree;
    const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-egress-"));
    try {
      const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
      const pathspecs = path.join(temporaryDirectory, "pathspecs");
      await writeFile(pathspecs, `${withheld.join("\0")}\0`);
      await gitWithEnv(root, ["read-tree", tree], environment);
      await gitWithEnv(root, ["--literal-pathspecs", "reset", "-q", options.reference, `--pathspec-from-file=${pathspecs}`, "--pathspec-file-nul"], environment);
      const filtered = await gitWithEnv(root, ["write-tree"], environment);
      options.onWithheld?.(withheld);
      return filtered;
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  };
}

/**
 * Record the working tree as the next host-chain checkpoint. The tree passes
 * through the checkpoint egress filter (by default the room's base-commit
 * consent), so sensitive files the room did not agree to share never reach it,
 * nor the portable mirrors made from it.
 */
export async function createWorkspaceCheckpoint(options: {
  cwd: string;
  roomId: string;
  sequence: number;
  baseCommit: string;
  parentCommit?: string;
  force?: boolean;
  filterTree?: MirrorTreeFilter;
}): Promise<WorkspaceCheckpointCommit | null> {
  const repository = await inspectRepository(options.cwd);
  const filterTree = options.filterTree
    ?? egressTreeFilter({ point: "checkpoint", consent: await egressConsent(repository.root, options.baseCommit), reference: options.baseCommit });
  const tree = await filterTree(repository.root, await captureTreeAt(repository.root, repository.head));
  return commitWorkspaceTree({
    root: repository.root,
    roomId: options.roomId,
    sequence: options.sequence,
    baseCommit: options.baseCommit,
    tree,
    parent: options.parentCommit ?? options.baseCommit,
    ...(options.force ? { force: true } : {}),
  });
}

/** Thrown when a mirror bundle would exceed what the relay accepts. */
export class MirrorTooLargeError extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super("Portable workspace checkpoint exceeds the 32 MiB relay limit");
    this.name = "MirrorTooLargeError";
    this.bytes = bytes;
  }
}

/** Thrown when an incremental mirror bundle is requested against the commit it would carry. */
export class MirrorBundleEmptyError extends Error {
  constructor() {
    super("Mirror bundle would be empty: the participant already has this commit");
    this.name = "MirrorBundleEmptyError";
  }
}

const mirrorEnvironmentCache = new Map<string, Promise<NodeJS.ProcessEnv>>();
const mirrorEnvironmentCacheLimit = 64;

/**
 * Fixed identity and dates for mirror commits, so the same trees always give the same
 * hashes. Dates come from the base commit's committer time. Every variable is set
 * explicitly, so GIT_*_DATE in the caller's environment cannot leak in.
 */
export function mirrorCommitEnvironment(root: string, baseCommit: string): Promise<NodeJS.ProcessEnv> {
  const key = `${root}\0${baseCommit}`;
  const cached = mirrorEnvironmentCache.get(key);
  if (cached) return cached;
  const environment = git(root, ["show", "-s", "--format=%ct", baseCommit]).then((committerTime) => {
    if (!/^\d+$/.test(committerTime)) throw new Error(`Unable to read the commit time of ${baseCommit}`);
    const date = `@${committerTime} +0000`;
    return { ...checkpointIdentity, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  });
  environment.catch(() => mirrorEnvironmentCache.delete(key));
  if (mirrorEnvironmentCache.size >= mirrorEnvironmentCacheLimit) mirrorEnvironmentCache.clear();
  mirrorEnvironmentCache.set(key, environment);
  return environment;
}

const identityTreeFilter: MirrorTreeFilter = (_root, tree) => tree;

/**
 * Create the deterministic mirror pair: a parentless base commit holding the
 * (filtered) room base tree, and a commit holding the (filtered) source tree on top
 * of it. Writes objects only: no ref and no index, so it needs no workspace lock.
 */
export async function createMirrorCommit(options: {
  root: string;
  baseCommit: string;
  /** A tree or commit whose tree is mirrored. */
  sourceTree: string;
  filterTree?: MirrorTreeFilter;
}): Promise<{ baseTree: string; base: string; tree: string; commit: string }> {
  const filterTree = options.filterTree ?? identityTreeFilter;
  const [rawBaseTree, rawTree, environment] = await Promise.all([
    git(options.root, ["rev-parse", `${options.baseCommit}^{tree}`]),
    git(options.root, ["rev-parse", `${options.sourceTree}^{tree}`]),
    mirrorCommitEnvironment(options.root, options.baseCommit),
  ]);
  const baseTree = await filterTree(options.root, rawBaseTree);
  const tree = await filterTree(options.root, rawTree);
  const commitTree = ["-c", "i18n.commitEncoding=UTF-8", "commit-tree", "--no-gpg-sign"];
  const base = await gitWithEnv(options.root, [...commitTree, baseTree, "-m", "MultiCode mirror base"], environment);
  const commit = await gitWithEnv(options.root, [...commitTree, tree, "-p", base, "-m", "MultiCode mirror"], environment);
  return { baseTree, base, tree, commit };
}

/**
 * Bundle `ref` (which the caller has pointed at `commit`), either in full or
 * thin against `have`: without the objects of `have`'s tree. Mirror commits
 * are siblings on the mirror base, so `^have` alone would exclude only the
 * base's objects (the bundle's prerequisite stays the base either way).
 * Throws MirrorBundleEmptyError when `have` is `commit`, and
 * MirrorTooLargeError when the encrypted bundle would exceed the relay limit.
 */
export async function createMirrorBundle(options: { root: string; ref: string; commit: string; have?: string }): Promise<Buffer> {
  if (options.have !== undefined && options.have === options.commit) throw new MirrorBundleEmptyError();
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-mirror-bundle-"));
  const bundlePath = path.join(temporaryDirectory, "workspace.bundle");
  try {
    await git(options.root, ["bundle", "create", bundlePath, options.ref, ...(options.have ? [`^${options.have}`, `^${options.have}^{tree}`] : [])]);
    const heads = await git(options.root, ["bundle", "list-heads", bundlePath]);
    const bundled = heads.split("\n").map((line) => line.trim().split(/\s+/)).find(([, name]) => name === options.ref)?.[0];
    if (bundled !== options.commit) throw new Error(`Mirror bundle ref ${options.ref} does not point at ${options.commit}`);
    const bundle = await readFile(bundlePath);
    if (bundle.byteLength + encryptionEnvelopeBytes > maxCheckpointBytes) throw new MirrorTooLargeError(bundle.byteLength);
    return bundle;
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
  filterTree?: MirrorTreeFilter;
}): Promise<WorkspaceCheckpoint> {
  const repository = await inspectRepository(options.cwd);
  const roomId = sanitizeRoomId(options.roomId);
  const checkpointRef = `refs/multicode/mirrors/${roomId}`;
  const { commit } = await createMirrorCommit({
    root: repository.root,
    baseCommit: options.baseCommit,
    sourceTree: options.sourceCommit,
    ...(options.filterTree ? { filterTree: options.filterTree } : {}),
  });
  await git(repository.root, ["update-ref", checkpointRef, commit]);
  const bundle = await createMirrorBundle({ root: repository.root, ref: checkpointRef, commit });
  return {
    sequence: options.sequence,
    baseCommit: options.baseCommit,
    commit,
    ref: checkpointRef,
    bundle: bundle.toString("base64"),
    createdAt: new Date().toISOString(),
  };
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

/** Thrown when a thin workspace checkpoint arrives at a mirror that lacks the commit it was built against. */
export class MirrorPrerequisiteMissingError extends Error {
  readonly prerequisite: string;
  constructor(prerequisite: string) {
    super("Shared workspace mirror lacks the version this incremental workspace checkpoint was built against");
    this.name = "MirrorPrerequisiteMissingError";
    this.prerequisite = prerequisite;
  }
}

const commitHashPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function mirrorLocation(realDataDirectory: string, roomId: string): { workspacePath: string; markerPath: string } {
  const roomDirectory = path.join(realDataDirectory, "mirrors", roomId);
  return { workspacePath: path.join(roomDirectory, "workspace"), markerPath: path.join(roomDirectory, ".multicode-mirror.json") };
}

/** The mirror's marker, or undefined when there is none yet. Throws when the file is not a marker of this mirror. */
async function readMirrorMarker(markerPath: string, roomId: string, workspacePath: string): Promise<MirroredWorkspaceMarker | undefined> {
  let marker: MirroredWorkspaceMarker;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8")) as MirroredWorkspaceMarker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (
    (marker.version !== 1 && marker.version !== 2)
    || marker.roomId !== roomId
    || path.resolve(marker.workspacePath) !== workspacePath
    || typeof marker.creationNonce !== "string"
    || marker.creationNonce.length < 32
    || (marker.version === 2 && (typeof marker.baseCommit !== "string" || !marker.baseCommit))
  ) throw new Error("Invalid MultiCode mirror marker");
  return marker;
}

async function writeMirrorMarker(markerPath: string, marker: MirroredWorkspaceMarker): Promise<void> {
  const temporaryMarker = `${markerPath}.${randomBytes(12).toString("hex")}.tmp`;
  await writeFile(temporaryMarker, JSON.stringify(marker, null, 2), { mode: 0o600 });
  await rename(temporaryMarker, markerPath);
}

async function assertManagedRepository(workspacePath: string): Promise<void> {
  if (await realpath(workspacePath) !== workspacePath) throw new Error("Refusing to use a shared workspace mirror outside its managed directory");
  if (await realpath(path.join(workspacePath, ".git")) !== path.join(workspacePath, ".git")) throw new Error("Invalid shared workspace Git directory");
}

/** Throw unless the mirror is as the last apply left it: HEAD at the marker's base (v2) or commit (v1), and a working tree equal to marker.commit's. */
async function assertMirrorUnchanged(workspacePath: string, marker: MirroredWorkspaceMarker): Promise<void> {
  const currentCommit = await git(workspacePath, ["rev-parse", "HEAD"]);
  const expectedHead = marker.version === 2 ? marker.baseCommit as string : marker.commit;
  if (currentCommit !== expectedHead) throw new Error("Shared workspace mirror no longer matches its synchronized version");
  // The tree's hash from the commit itself: capturing the working tree writes that tree again if it was lost.
  const [currentTree, synchronizedTree] = await Promise.all([
    captureWorkspaceTree(workspacePath),
    git(workspacePath, ["cat-file", "commit", marker.commit]).then((raw) => /^tree ([0-9a-f]+)$/m.exec(raw)?.[1]),
  ]);
  if (currentTree !== synchronizedTree) throw new Error("Shared workspace mirror has local changes; refusing to overwrite them");
}

/** An existing mirror of `roomId` with a valid marker, read without creating or changing anything. Undefined when there is none. */
async function existingMirror(dataDirectory: string, roomId: string): Promise<{ workspacePath: string; markerPath: string; marker: MirroredWorkspaceMarker } | undefined> {
  const { workspacePath, markerPath } = mirrorLocation(await realpath(path.resolve(dataDirectory)), roomId);
  const marker = await readMirrorMarker(markerPath, roomId, workspacePath);
  if (!marker) return undefined;
  await assertManagedRepository(workspacePath);
  return { workspacePath, markerPath, marker };
}

/**
 * The version the room's mirror holds, for a `have` and the unchanged check:
 * null when there is no mirror, its marker is invalid, HEAD moved, or the
 * marker's commit is missing. Changes nothing.
 */
export async function readMirrorState(options: { dataDirectory: string; roomId: string }): Promise<{ sequence: number; commit: string; baseCommit?: string } | null> {
  try {
    const mirror = await existingMirror(options.dataDirectory, sanitizeRoomId(options.roomId));
    if (!mirror) return null;
    const { workspacePath, marker } = mirror;
    const head = await git(workspacePath, ["rev-parse", "HEAD"]);
    if (head !== (marker.version === 2 ? marker.baseCommit : marker.commit)) return null;
    await git(workspacePath, ["cat-file", "-e", `${marker.commit}^{commit}`]);
    return { sequence: marker.sequence, commit: marker.commit, ...(marker.baseCommit ? { baseCommit: marker.baseCommit } : {}) };
  } catch {
    return null;
  }
}

/**
 * Take checkpoint `sequence` as applied without a transfer, because the
 * mirror already holds its `commit` (a host restarted over an unchanged
 * tree). Requires the marker's commit to be `commit` and the mirror to be
 * clean, as apply would; moves the marker to `sequence` when it is newer.
 * Throws otherwise, and the caller then asks for the checkpoint.
 */
export async function adoptUnchangedPortableCheckpoint(options: { dataDirectory: string; roomId: string; sequence: number; commit: string }): Promise<MirroredWorkspaceState> {
  const roomId = sanitizeRoomId(options.roomId);
  const mirror = await existingMirror(options.dataDirectory, roomId);
  if (!mirror) throw new Error("There is no shared workspace mirror to keep");
  const { workspacePath, markerPath, marker } = mirror;
  if (marker.commit !== options.commit) throw new Error("Shared workspace mirror holds another version than the workspace checkpoint");
  await assertMirrorUnchanged(workspacePath, marker);
  if (options.sequence > marker.sequence) await writeMirrorMarker(markerPath, { ...marker, sequence: options.sequence });
  return { roomId, root: workspacePath, sequence: Math.max(options.sequence, marker.sequence), commit: marker.commit };
}

/**
 * Materialize a verified portable checkpoint into an isolated MultiCode-owned
 * repository. Existing participant checkouts are never used or modified.
 * A thin bundle names the commit it was built against as `prerequisite`:
 * bundle verify checks only its boundary (the mirror base), so apply checks
 * that commit itself, and throws MirrorPrerequisiteMissingError before
 * changing anything when the mirror lacks it.
 */
export async function applyPortableWorkspaceCheckpoint(options: {
  dataDirectory: string;
  roomId: string;
  checkpoint: WorkspaceCheckpoint;
  prerequisite?: string;
}): Promise<MirroredWorkspaceState> {
  const roomId = sanitizeRoomId(options.roomId);
  const configuredDataDirectory = path.resolve(options.dataDirectory);
  await mkdir(configuredDataDirectory, { recursive: true, mode: 0o700 });
  const { workspacePath, markerPath } = mirrorLocation(await realpath(configuredDataDirectory), roomId);
  const { prerequisite } = options;
  const marker = await readMirrorMarker(markerPath, roomId, workspacePath);
  if (prerequisite !== undefined && (!marker || !commitHashPattern.test(prerequisite))) throw new MirrorPrerequisiteMissingError(prerequisite);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-mirror-apply-"));
  const bundlePath = path.join(temporaryDirectory, "workspace.bundle");
  try {
    await mkdir(workspacePath, { recursive: true, mode: 0o700 });
    if (await realpath(workspacePath) !== workspacePath) throw new Error("Refusing to use a shared workspace mirror outside its managed directory");
    try {
      await access(path.join(workspacePath, ".git"));
      if (await realpath(path.join(workspacePath, ".git")) !== path.join(workspacePath, ".git")) throw new Error("Invalid shared workspace Git directory");
    } catch {
      if (prerequisite !== undefined) throw new MirrorPrerequisiteMissingError(prerequisite);
      const entries = await readdir(workspacePath);
      if (entries.length) throw new Error("Refusing to initialize a MultiCode mirror over existing files");
      await git(workspacePath, ["init"]);
    }
    if (prerequisite !== undefined) {
      const present = await git(workspacePath, ["cat-file", "-e", `${prerequisite}^{tree}`]).then(() => true, () => false);
      if (!present) throw new MirrorPrerequisiteMissingError(prerequisite);
    }

    if (marker) {
      await assertMirrorUnchanged(workspacePath, marker);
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
    await writeMirrorMarker(markerPath, nextMarker);
    return { roomId, root: workspacePath, sequence: nextMarker.sequence, commit: nextMarker.commit };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
