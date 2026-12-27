import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInflate, inflateSync } from "node:zlib";
import { isSensitiveWorkspacePath, maxCheckpointBytes, mayLeaveHost, type EgressConsent, type EgressPoint, type WorkspaceCheckpoint } from "@multicode/protocol";
import { replaceFile, sanitizeSessionId } from "@multicode/session-core";
import { addWorkingTree, changedPaths, committedAttributesArgs, git, gitRaw, gitStatusArgs, gitStream, gitWithEnv, inspectRepository, utf8Name, type ChangedPath } from "./git.js";
import { SharedSensitiveFiles } from "./shared-sensitive.js";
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
    await addWorkingTree(root, { env: environment });
    // write-tree rehashes racily clean entries, through the same filters.
    return await gitWithEnv(root, [...committedAttributesArgs, "write-tree"], environment);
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
 * refs/multicode/checkpoints/<room>, or on refs/multicode/exports/<room> for
 * an export, which must leave the room's chain where it is. Returns null when
 * the tree equals the parent's and `force` is not set. Builds no bundle and
 * has no size limit.
 */
export async function commitWorkspaceTree(options: {
  root: string;
  roomId: string;
  sequence: number;
  baseCommit: string;
  tree: string;
  parent: string;
  force?: boolean;
  refFolder?: "checkpoints" | "exports";
}): Promise<WorkspaceCheckpointCommit | null> {
  const roomId = sanitizeSessionId(options.roomId);
  const checkpointRef = `refs/multicode/${options.refFolder ?? "checkpoints"}/${roomId}`;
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
 * refuses to start with them otherwise). By name only; a hosted room uses
 * SharedSensitiveFiles, which goes by the files themselves.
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
  const { point, consent, reference } = options;
  const allowed = (change: ChangedPath) => mayLeaveHost(point, change.name, consent);
  return async (root, tree) => {
    const changes = await changedPaths(root, reference, tree);
    const withheld = changes.filter((change) => !allowed(change)).map((change) => change.raw);
    /** Files the host agreed to share, with the content that agreement covers (see SharedSensitiveFiles). */
    const agreed = new Map<string, string>();
    if (consent instanceof SharedSensitiveFiles) {
      const contents = await consent.contents(changes.filter((change) => change.status !== "D" && consent.sharedSensitive.has(change.name)).map((change) => change.name));
      for (const change of changes) {
        if (!contents.has(change.name)) continue;
        const object = change.mode.startsWith("100") ? contents.get(change.name) : undefined;
        if (object) agreed.set(change.raw, object); else withheld.push(change.raw);
      }
    }
    /** Whether `candidate` holds something that may not leave. */
    const holdsMore = async (candidate: string) => (await changedPaths(root, reference, candidate)).some((change) => !allowed(change) || withheld.includes(change.raw) || (agreed.get(change.raw) ?? change.object) !== change.object);
    const corrected = changes.filter((change) => (agreed.get(change.raw) ?? change.object) !== change.object);
    if (!withheld.length && !corrected.length) return tree;
    const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-egress-"));
    try {
      const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
      const pathspecs = path.join(temporaryDirectory, "pathspecs");
      await gitWithEnv(root, ["read-tree", tree], environment);
      if (withheld.length) {
        await writeFile(pathspecs, `${withheld.join("\0")}\0`, "latin1");
        await gitWithEnv(root, ["--literal-pathspecs", "reset", "-q", reference, `--pathspec-from-file=${pathspecs}`, "--pathspec-file-nul"], environment);
      }
      // Written to since the tree was made: what was read when it was checked goes out.
      const entries = corrected.map((change) => `${change.mode} ${agreed.get(change.raw)}\t${change.raw}\0`).join("");
      if (entries) await gitRaw(root, ["update-index", "-z", "--index-info"], { env: environment, input: Buffer.from(entries, "latin1") });
      const filtered = await gitWithEnv(root, ["write-tree"], environment);
      // git says nothing about a path it doesn't find, so look: nothing leaves when one is still there.
      if (await holdsMore(filtered)) throw new Error("Some files that may not leave this computer could not be left out, so nothing was shared");
      if (withheld.length) options.onWithheld?.(withheld.map(utf8Name));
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
  /** Without a `filterTree`: called with the sensitive files left out, if any. */
  onWithheld?: (paths: string[]) => void;
  refFolder?: "checkpoints" | "exports";
}): Promise<WorkspaceCheckpointCommit | null> {
  const repository = await inspectRepository(options.cwd);
  const filterTree = options.filterTree
    ?? egressTreeFilter({ point: "checkpoint", consent: await egressConsent(repository.root, options.baseCommit), reference: options.baseCommit, ...(options.onWithheld ? { onWithheld: options.onWithheld } : {}) });
  const tree = await filterTree(repository.root, await captureTreeAt(repository.root, repository.head));
  return commitWorkspaceTree({
    root: repository.root,
    roomId: options.roomId,
    sequence: options.sequence,
    baseCommit: options.baseCommit,
    tree,
    parent: options.parentCommit ?? options.baseCommit,
    ...(options.force ? { force: true } : {}),
    ...(options.refFolder ? { refFolder: options.refFolder } : {}),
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
function mirrorCommitEnvironment(root: string, baseCommit: string): Promise<NodeJS.ProcessEnv> {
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

interface MirroredWorkspaceMarker {
  version: 1 | 2;
  roomId: string;
  workspacePath: string;
  creationNonce: string;
  sequence: number;
  commit: string;
  baseCommit?: string;
}

/**
 * The address a participant reached the room at, as part of its mirror's
 * name: scheme, host, port and path, with no trailing slash, so two spellings
 * of one address share a mirror.
 */
function mirrorOrigin(origin: string): string {
  try {
    const url = new URL(origin);
    url.hash = "";
    url.search = "";
    url.username = "";
    url.password = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return origin.trim().replace(/\/+$/, "");
  }
}

/**
 * A one-way name for a room's checkpoint key and the address the participant
 * reached it at, part of its mirror's directory. The room code alone is not
 * enough: anyone ever invited to a room knows it, so another host could claim
 * it, and would then write the files of the mirror VS Code opens as that
 * room's workspace. The key alone is not enough either, since every invite
 * carries it: someone once invited could run a direct room with the same code
 * and key at their own address. With both in the name, such a host gets a
 * mirror of its own; only one that answers at the same address (the room's
 * relay, or the direct host's address) with the room's key shares it.
 */
function mirrorKeyTag(checkpointKey: Buffer, origin: string): string {
  return createHmac("sha256", checkpointKey).update(`multicode/mirror-directory/v2\0${mirrorOrigin(origin)}`).digest("hex").slice(0, 24);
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

/**
 * How much a checkpoint may write into a participant's mirror: tree entries
 * (files, directories and submodules), and the summed size of their blobs.
 * `maxPackBytes` caps what git builds in memory while it stores the received
 * objects: the summed size of the bundle's objects once inflated, counting
 * each delta's own data and the object it rebuilds. `maxPathBytes` caps the
 * summed length of the paths of the tree's entries: git holds each file's
 * full path in the index it builds, and a chain of directories with long
 * names, stored once in the bundle, gives every file below it a long path.
 */
export interface MirrorCheckoutLimits { maxEntries: number; maxBytes: number; maxPackBytes?: number; maxPathBytes?: number }

/**
 * A git tree can name one blob or subtree many times over, and a delta can
 * rebuild an object thousands of times its own size, so a bundle within the
 * 32 MiB relay limit can describe a far larger checkout. The byte caps allow
 * 32 times the bundle limit, well above what a real repository's compressed
 * objects expand to, and the path cap 64 MiB, more than twice what the paths
 * of a repository of 250,000 files usually add up to.
 */
export const mirrorCheckoutLimits: Readonly<Required<MirrorCheckoutLimits>> = Object.freeze({ maxEntries: 250_000, maxBytes: 32 * maxCheckpointBytes, maxPackBytes: 32 * maxCheckpointBytes, maxPathBytes: 64 * 1024 * 1024 });

/** Thrown, before anything is checked out, when a received checkpoint's tree, or its base's tree, exceeds the mirror's checkout limits. */
export class MirrorCheckoutTooLargeError extends Error {
  constructor(limit: string) {
    super(`Workspace checkpoint is too large to check out into the shared workspace mirror (more than ${limit})`);
    this.name = "MirrorCheckoutTooLargeError";
  }
}

/**
 * Thrown when git stopped while writing a checkpoint's files into the mirror. Some of them, or all but one, are there
 * already, so whoever warns of what a checkpoint changes must hear of this one too.
 */
export class MirrorCheckoutIncompleteError extends Error {
  constructor(readonly workspace: MirroredWorkspaceState, cause: unknown) {
    super(`Workspace checkpoint could not be written to the shared workspace mirror completely: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "MirrorCheckoutIncompleteError";
  }
}

const byteCount = (bytes: number) => bytes % (1024 * 1024) ? `${bytes} bytes` : `${bytes / (1024 * 1024)} MiB`;

const unreadableBundle = () => new Error("Received workspace checkpoint has an unreadable bundle");

/** Pack entry types (gitformat-pack): 1 to 4 are whole objects (commit, tree, blob, tag), 6 and 7 deltas against a base named by offset or by hash. */
const ofsDeltaType = 6;
const refDeltaType = 7;

/** Entries that inflate to at most this many bytes are inflated in one call; larger ones are streamed and their output dropped. */
const inflateInOneCallBytes = 1024 * 1024;

/**
 * Inflated bytes after which the scan lets other work run before it goes on.
 * Each entry also counts `scanEntryCost`, so a pack of many tiny entries
 * yields at least every 2,048 of them.
 */
const scanYieldBytes = 8 * 1024 * 1024;
const scanEntryCost = 4096;

/**
 * Inflate the zlib stream at the start of `data`, which must inflate to
 * exactly `size` bytes. Returns how many bytes of `data` the stream takes
 * and its first 20 inflated bytes. Never holds more than
 * `inflateInOneCallBytes` of output.
 */
async function inflatePackEntry(data: Buffer, size: number): Promise<{ consumed: number; head: Buffer }> {
  if (size <= inflateInOneCallBytes) {
    let result: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      // `info` makes inflateSync return the engine as well, whose bytesWritten is the input the stream took.
      result = inflateSync(data, { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as typeof result;
    } catch {
      throw unreadableBundle();
    }
    if (result.buffer.length !== size) throw unreadableBundle();
    return { consumed: result.engine.bytesWritten, head: result.buffer.subarray(0, 20) };
  }
  return new Promise((resolve, reject) => {
    const inflate = createInflate();
    let length = 0;
    let head = Buffer.alloc(0);
    inflate.on("data", (chunk: Buffer) => {
      if (head.length < 20) head = Buffer.concat([head, chunk.subarray(0, 20 - head.length)]);
      length += chunk.length;
      if (length > size) {
        inflate.destroy();
        reject(unreadableBundle());
      }
    });
    inflate.on("end", () => {
      if (length === size) resolve({ consumed: inflate.bytesWritten, head });
      else reject(unreadableBundle());
    });
    inflate.on("error", () => reject(unreadableBundle()));
    inflate.end(data);
  });
}

/**
 * Walk the pack of a received bundle, without resolving its deltas, and throw
 * MirrorCheckoutTooLargeError as soon as its objects pass `maxPackBytes`: each
 * entry's inflated size, as its header declares, and for a delta also the
 * size of the object it rebuilds, as the delta declares. Git allocates both
 * in full while it indexes the pack (a delta of a few bytes can declare a
 * result of gigabytes), so this runs before git sees the pack. Each entry is
 * inflated, with its output dropped, only to find where the next one starts,
 * and only after its declared size has been counted, so the scan's own work
 * is bounded by `maxPackBytes` too. A bundle git could not read is refused.
 *
 * A mirror bundle holds the mirror base and checkpoint commits and at most
 * the objects of their two trees: each a root tree and, once the trees pass
 * the checkout check, at most `maxEntries` more objects. A pack whose header
 * counts more entries than that is refused before any of them is read.
 *
 * Returns what the bundle's header says: the refs it lists, and how long its hashes are.
 */
export async function assertBundleWithinLimits(bundle: Buffer, limits: { maxEntries: number; maxPackBytes: number }): Promise<{ refs: string[]; hashBytes: number }> {
  const maxBytes = limits.maxPackBytes;
  // Signature, then capabilities (v3), prerequisites and references, one per line, then an empty line and the pack.
  const headerEnd = bundle.indexOf("\n\n");
  if (headerEnd === -1) throw unreadableBundle();
  const [signature, ...header] = bundle.toString("utf8", 0, headerEnd).split("\n");
  if (signature !== "# v2 git bundle" && signature !== "# v3 git bundle") throw unreadableBundle();
  // One hash format, in the only place git writes it: with two, git and this scan could each go by another one.
  const format = signature === "# v3 git bundle" && header[0]?.startsWith("@") ? header.shift() : undefined;
  if (format !== undefined && format !== "@object-format=sha1" && format !== "@object-format=sha256") throw unreadableBundle();
  if (header.some((line) => line.startsWith("@"))) throw unreadableBundle();
  const hashBytes = format === "@object-format=sha256" ? 32 : 20;
  const refs = header.filter((line) => !line.startsWith("-")).map((line) => line.slice(line.indexOf(" ") + 1));
  let offset = headerEnd + 2;
  const byteAt = (at: number) => {
    const value = bundle[at];
    if (value === undefined) throw unreadableBundle();
    return value;
  };
  if (bundle.length < offset + 12 || bundle.toString("latin1", offset, offset + 4) !== "PACK") throw unreadableBundle();
  const version = bundle.readUInt32BE(offset + 4);
  if (version !== 2 && version !== 3) throw unreadableBundle();
  const entries = bundle.readUInt32BE(offset + 8);
  if (entries > 2 * (limits.maxEntries + 1) + 2) throw new MirrorCheckoutTooLargeError(`${limits.maxEntries} files and directories`);
  offset += 12;
  let total = 0;
  let sinceYield = 0;
  const count = (bytes: number) => {
    total += bytes;
    if (total > maxBytes) throw new MirrorCheckoutTooLargeError(`${byteCount(maxBytes)} of git objects`);
  };
  /** A size varint as delta data begins with: 7 bits a byte, least significant first. */
  const deltaSize = (head: Buffer, start: number): [number, number] => {
    let value = 0;
    let at = start;
    for (let shift = 0; ; shift += 7) {
      const byte = head[at];
      if (byte === undefined || shift > 63) throw unreadableBundle();
      at += 1;
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return [value, at];
    }
  };
  for (let index = 0; index < entries; index += 1) {
    // <type and size>: 3 bits of type and 4 of size, then 7 more bits of size a byte while the top bit is set.
    let byte = byteAt(offset++);
    const type = (byte >> 4) & 7;
    let size = byte & 15;
    for (let shift = 4; byte & 0x80; shift += 7) {
      if (shift > 63) throw unreadableBundle();
      byte = byteAt(offset++);
      size += (byte & 0x7f) * 2 ** shift;
    }
    if (type === ofsDeltaType) {
      do {
        byte = byteAt(offset++);
      } while (byte & 0x80);
    } else if (type === refDeltaType) {
      offset += hashBytes;
    } else if (type < 1 || type > 4) {
      throw unreadableBundle();
    }
    if (offset >= bundle.length) throw unreadableBundle();
    count(size);
    const { consumed, head } = await inflatePackEntry(bundle.subarray(offset), size);
    offset += consumed;
    if (type === ofsDeltaType || type === refDeltaType) {
      // Delta data begins with the size of its base, then the size of the object it rebuilds.
      const [, afterBase] = deltaSize(head, 0);
      const [result] = deltaSize(head, afterBase);
      count(result);
    }
    sinceYield += size + scanEntryCost;
    if (sinceYield > scanYieldBytes) {
      sinceYield = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  // Only the pack's checksum follows its last entry.
  if (offset + hashBytes !== bundle.length) throw unreadableBundle();
  return { refs, hashBytes };
}

/**
 * Check a received bundle before git reads it: its size (see `assertBundleWithinLimits`), and that its hashes are the
 * kind the repository at `root` has, since git reads the pack by the repository's. Returns the refs it lists.
 */
export async function assertReceivedBundle(root: string, bundle: Buffer, limits: { maxEntries: number; maxPackBytes: number }): Promise<string[]> {
  const { refs, hashBytes } = await assertBundleWithinLimits(bundle, limits);
  const ownHash = (await gitRaw(root, ["hash-object", "--stdin"], { input: "" })).trim();
  if (ownHash.length !== 2 * hashBytes) throw new Error("The received files use another git hash format than the repository here");
  return refs;
}

/**
 * Walk `commit`'s whole tree (`ls-tree -r -t -l -z`, so every directory is
 * listed as well as every file) and throw MirrorCheckoutTooLargeError as soon
 * as its entries, blob bytes or path bytes pass `limits` (a directory's path
 * counts as well as each file's). The listing is read as it streams: only
 * each entry's header (mode, type, object, size) is kept, never its path, and
 * git is stopped once a limit is passed, so the path cap also bounds how much
 * of the listing is read. Blob sizes are what checkout writes only because
 * `mirrorAttributes` turns off checkout conversions.
 */
async function assertCheckoutWithinLimits(workspacePath: string, commit: string, limits: MirrorCheckoutLimits): Promise<void> {
  const maxPathBytes = limits.maxPathBytes ?? mirrorCheckoutLimits.maxPathBytes;
  let entries = 0;
  let bytes = 0;
  let pathBytes = 0;
  let header = "";
  let inPath = false;
  await gitStream(workspacePath, ["ls-tree", "-r", "-t", "-l", "-z", "--full-tree", commit], (chunk) => {
    for (let offset = 0; offset < chunk.length;) {
      if (inPath) {
        // A path can span chunks: each chunk's part of it counts as it arrives.
        const end = chunk.indexOf(0, offset);
        pathBytes += (end === -1 ? chunk.length : end) - offset;
        if (pathBytes > maxPathBytes) throw new MirrorCheckoutTooLargeError(`${byteCount(maxPathBytes)} of file and directory paths`);
        if (end === -1) break;
        inPath = false;
        offset = end + 1;
        continue;
      }
      const tab = chunk.indexOf(9, offset);
      header += chunk.toString("latin1", offset, tab === -1 ? chunk.length : tab);
      if (header.length > 256) throw new Error("Received workspace checkpoint has an unreadable tree listing");
      if (tab === -1) break;
      // <mode> SP <type> SP <object> SP+ <size, or "-" for a tree or submodule>
      const [, type, , size] = header.split(/ +/);
      if (type === "blob") {
        const blobBytes = Number(size);
        if (!Number.isSafeInteger(blobBytes) || blobBytes < 0) throw new Error("Received workspace checkpoint has an unreadable tree listing");
        bytes += blobBytes;
      }
      entries += 1;
      if (entries > limits.maxEntries) throw new MirrorCheckoutTooLargeError(`${limits.maxEntries} files and directories`);
      if (bytes > limits.maxBytes) throw new MirrorCheckoutTooLargeError(byteCount(limits.maxBytes));
      header = "";
      inPath = true;
      offset = tab + 1;
    }
  });
}

/**
 * Written to the mirror's `info/attributes`, which outranks every
 * `.gitattributes` in the received tree: checkout writes each blob's bytes
 * as they are, with no line-ending, `ident` or encoding conversion and no
 * filter driver (git-lfs, say) from the participant's git config.
 */
const mirrorAttributes = "* -text -eol -ident -filter -working-tree-encoding\n";

/** How long git may take to store a received checkpoint's objects. */
const receiveTimeoutMs = 2 * 60_000;

const commitHashPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function mirrorLocation(realDataDirectory: string, roomId: string, checkpointKey: Buffer, origin: string): { workspacePath: string; markerPath: string } {
  const roomDirectory = path.join(realDataDirectory, "mirrors", `${roomId}-${mirrorKeyTag(checkpointKey, origin)}`);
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
  await replaceFile(temporaryMarker, markerPath);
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
    // From marker.commit, not HEAD: where git can't read modes or make links (Windows), a file keeps the mode the index
    // already has, so one the host made executable, or a link, since the base would look changed here. A mirror that lost
    // that version's tree starts from the base, which writes the tree again when nothing changed.
    captureTreeAt(workspacePath, marker.commit).catch(() => captureWorkspaceTree(workspacePath)),
    git(workspacePath, ["cat-file", "commit", marker.commit]).then((raw) => /^tree ([0-9a-f]+)$/m.exec(raw)?.[1]),
  ]);
  if (currentTree !== synchronizedTree) throw new Error("Shared workspace mirror has local changes; refusing to overwrite them");
}

/** An existing mirror of `roomId` under `checkpointKey` at `origin` with a valid marker, read without creating or changing anything. Undefined when there is none. */
async function existingMirror(dataDirectory: string, roomId: string, checkpointKey: Buffer, origin: string): Promise<{ workspacePath: string; markerPath: string; marker: MirroredWorkspaceMarker } | undefined> {
  const { workspacePath, markerPath } = mirrorLocation(await realpath(path.resolve(dataDirectory)), roomId, checkpointKey, origin);
  const marker = await readMirrorMarker(markerPath, roomId, workspacePath);
  if (!marker) return undefined;
  await assertManagedRepository(workspacePath);
  return { workspacePath, markerPath, marker };
}

/**
 * The version the mirror of the room, `checkpointKey` and `origin` holds, for a `have`
 * and the unchanged check: null when there is no mirror, its marker is
 * invalid, HEAD moved, or the marker's commit is missing. Changes nothing.
 */
export async function readMirrorState(options: { dataDirectory: string; roomId: string; checkpointKey: Buffer; origin: string }): Promise<{ sequence: number; commit: string; baseCommit?: string } | null> {
  try {
    const mirror = await existingMirror(options.dataDirectory, sanitizeSessionId(options.roomId), options.checkpointKey, options.origin);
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
export async function adoptUnchangedPortableCheckpoint(options: { dataDirectory: string; roomId: string; sequence: number; commit: string; checkpointKey: Buffer; origin: string }): Promise<MirroredWorkspaceState> {
  const roomId = sanitizeSessionId(options.roomId);
  const mirror = await existingMirror(options.dataDirectory, roomId, options.checkpointKey, options.origin);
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
 * changing anything when the mirror lacks it. A checkpoint whose tree would
 * check out more than `checkoutLimits` allows, whose base commit's tree has
 * more entries or path bytes than it allows in the index, or whose bundle's
 * objects expand past its `maxPackBytes`, is refused with
 * MirrorCheckoutTooLargeError, also before the working tree changes (and the
 * last, before git reads the bundle at all).
 * Each room key and address has its own mirror (see `mirrorKeyTag`), so a
 * host that claims another room's code, or its code and key from an old
 * invite, at an address of its own writes to a mirror of its own.
 */
export async function applyPortableWorkspaceCheckpoint(options: {
  dataDirectory: string;
  roomId: string;
  checkpoint: WorkspaceCheckpoint;
  /** The room's checkpoint key, which picks the mirror with `origin`. */
  checkpointKey: Buffer;
  /** The address the participant reached the room at: the invite's relay or direct host URL. */
  origin: string;
  prerequisite?: string;
  /** Defaults to mirrorCheckoutLimits. */
  checkoutLimits?: MirrorCheckoutLimits;
}): Promise<MirroredWorkspaceState> {
  const roomId = sanitizeSessionId(options.roomId);
  const configuredDataDirectory = path.resolve(options.dataDirectory);
  await mkdir(configuredDataDirectory, { recursive: true, mode: 0o700 });
  const { workspacePath, markerPath } = mirrorLocation(await realpath(configuredDataDirectory), roomId, options.checkpointKey, options.origin);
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
      // The room's own hash format, which its commit ids show; older git knows only the other one, and not the option.
      await git(workspacePath, ["init", ...(options.checkpoint.commit.length === 64 ? ["--object-format=sha256"] : [])]);
    }
    // The mirror sits deep in the user's data folder, so paths that fit on the host can pass Windows' 260 characters here.
    // Links become files holding their target: VS Code opens the mirror by itself, and Windows signs in to a server a link names.
    if (process.platform === "win32") {
      await git(workspacePath, ["config", "core.longpaths", "true"]);
      await git(workspacePath, ["config", "core.symlinks", "false"]);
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
      const status = await git(workspacePath, gitStatusArgs("--untracked-files=all"));
      if (status) throw new Error("Shared workspace mirror has local changes; refusing to overwrite them");
    }

    const limits = options.checkoutLimits ?? mirrorCheckoutLimits;
    const bundle = Buffer.from(options.checkpoint.bundle, "base64");
    const refs = await assertReceivedBundle(workspacePath, bundle, { maxEntries: limits.maxEntries, maxPackBytes: limits.maxPackBytes ?? mirrorCheckoutLimits.maxPackBytes });
    if (refs.length !== 1 || refs[0] !== options.checkpoint.ref) throw new Error("Received workspace checkpoint holds more than the shared workspace");
    await writeFile(bundlePath, bundle);
    await git(workspacePath, ["bundle", "verify", bundlePath]);
    const localRef = `refs/multicode/received/${roomId}`;
    // The received ref is what keeps marker.commit reachable; a refused checkpoint puts it back.
    const previousReceived = await git(workspacePath, ["rev-parse", "-q", "--verify", localRef]).catch(() => "");
    // The pack was measured above; one indexing thread and a time limit bound what is left of git's work on it.
    await gitRaw(workspacePath, ["-c", "pack.threads=1", "fetch", "--no-recurse-submodules", "--no-tags", "--no-prune", bundlePath, `+${options.checkpoint.ref}:${localRef}`], { timeoutMs: receiveTimeoutMs });
    let receivedCommit: string;
    let receivedBaseCommit: string;
    try {
      receivedCommit = await git(workspacePath, ["rev-parse", localRef]);
      if (receivedCommit !== options.checkpoint.commit) throw new Error("Received workspace checkpoint hash does not match the host");
      const receivedCommitLine = await git(workspacePath, ["rev-list", "--parents", "-n", "1", receivedCommit]);
      const receivedCommitParts = receivedCommitLine.split(/\s+/);
      if (receivedCommitParts.length !== 2) throw new Error("Received workspace checkpoint does not contain a shared base snapshot");
      receivedBaseCommit = receivedCommitParts[1] as string;
      await assertCheckoutWithinLimits(workspacePath, receivedCommit, limits);
      // The base is never checked out, but `reset --mixed` below writes an index entry for each of its
      // paths (and every later apply reads it into the index again), so its entries and paths are capped too.
      await assertCheckoutWithinLimits(workspacePath, receivedBaseCommit, { ...limits, maxBytes: Infinity });
    } catch (error) {
      await git(workspacePath, previousReceived ? ["update-ref", localRef, previousReceived] : ["update-ref", "-d", localRef]).catch(() => undefined);
      throw error;
    }
    await mkdir(path.join(workspacePath, ".git", "info"), { recursive: true });
    await writeFile(path.join(workspacePath, ".git", "info", "attributes"), mirrorAttributes);
    // The index holds only the base snapshot, so files added since then are untracked and
    // `reset --hard` would leave them behind. The working tree was verified to equal
    // marker.commit above; track that tree so files the new checkpoint deletes are removed.
    if (marker) await git(workspacePath, ["read-tree", marker.commit]);
    await git(workspacePath, ["reset", "--hard", receivedCommit])
      .catch((error: unknown) => { throw new MirrorCheckoutIncompleteError({ roomId, root: workspacePath, sequence: options.checkpoint.sequence, commit: receivedCommit }, error); });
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
