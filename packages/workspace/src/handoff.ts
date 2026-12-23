/**
 * Handing a direct room's checkout to another machine ("Hand off the room").
 *
 * The old host commits the room's working tree, filtered as checkpoints are, as one commit on the room's base and
 * sends it as a thin bundle (`createHandoffBundle`). The new host fetches it into its own clone of the repository
 * (`receiveHandoffBundle`), then, once the room's credentials arrive, puts it in place as uncommitted changes on a
 * new branch at the base and leases the checkout as a direct room (`adoptDirectHostedWorkspace`). Protected paths
 * (agent and editor settings, hooks, CI) the room changed stay as they are at the base: another machine's settings
 * never start running here.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { protectedWorkspaceRule, type EgressConsent } from "@multicode/protocol";
import { sanitizeSessionId, sessionEndpoint } from "@multicode/session-core";
import { assertBundleWithinLimits, egressTreeFilter, mirrorCheckoutLimits } from "./checkpoints.js";
import { acquireDirectCheckoutLease, releaseDirectCheckoutLease } from "./direct-host.js";
import { git, gitRaw, gitWithEnv, inspectRepository } from "./git.js";
import { type DirectCheckoutLease, type DirectHostedWorkspace } from "./types.js";

const handoffIdentity = {
  GIT_AUTHOR_NAME: "MultiCode",
  GIT_AUTHOR_EMAIL: "multicode@localhost",
  GIT_COMMITTER_NAME: "MultiCode",
  GIT_COMMITTER_EMAIL: "multicode@localhost",
};

const commitPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const receiveTimeoutMs = 120_000;

/** The ref a handoff commit travels under, on both machines. */
export function handoffRef(roomId: string): string { return `refs/multicode/handoff/${sanitizeSessionId(roomId)}`; }

export interface HandoffBundle {
  /** The commit holding the room's tree, on the base (or on `previous`). */
  commit: string;
  ref: string;
  /** The thin bundle; absent when the tree is `previous`'s, so there is nothing new to send. */
  bundle?: Buffer;
  /** Paths that differ from the base. */
  changed: string[];
  /** Sensitive paths that stay on this machine (see egressTreeFilter). */
  withheld: string[];
  /** Changed protected paths, which the new host keeps as they are at the base. */
  held: string[];
}

/**
 * Commit `tree` (the room's raw working tree) for a handoff, filtered as a checkpoint is, and bundle what the new
 * host lacks: everything past the base, or past `previous` (an earlier handoff commit it already has).
 */
export async function createHandoffBundle(options: { root: string; roomId: string; baseCommit: string; tree: string; consent: EgressConsent; previous?: string }): Promise<HandoffBundle> {
  const withheld: string[] = [];
  const tree = await egressTreeFilter({ point: "checkpoint", consent: options.consent, reference: options.baseCommit, onWithheld: (paths) => withheld.push(...paths) })(options.root, options.tree);
  const changed = (await gitRaw(options.root, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", options.baseCommit, tree])).split("\0").filter(Boolean);
  const held = changed.filter((file) => protectedWorkspaceRule(file));
  const ref = handoffRef(options.roomId);
  if (options.previous && await git(options.root, ["rev-parse", `${options.previous}^{tree}`]) === tree) {
    return { commit: options.previous, ref, changed, withheld, held };
  }
  const commit = await gitWithEnv(options.root, ["commit-tree", "--no-gpg-sign", tree, "-p", options.previous ?? options.baseCommit, "-m", "MultiCode room handoff"], handoffIdentity);
  await git(options.root, ["update-ref", ref, commit]);
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-handoff-"));
  try {
    const bundlePath = path.join(temporaryDirectory, "handoff.bundle");
    await git(options.root, ["bundle", "create", bundlePath, ref, `^${options.baseCommit}`, ...(options.previous ? [`^${options.previous}`] : [])]);
    return { commit, ref, bundle: await readFile(bundlePath), changed, withheld, held };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

/**
 * Whether this checkout can take a room over: a clean checkout of the room's repository that has its base commit.
 * Returns the checkout's real root; throws a message for the person, saying what to do.
 */
export async function inspectAdoptableCheckout(options: { cwd: string; baseCommit: string }): Promise<{ root: string; branch: string | null }> {
  const repository = await inspectRepository(options.cwd);
  if (repository.operationInProgress) throw new Error("Finish the current merge, rebase, cherry-pick, or revert in this checkout first");
  if (repository.dirty) throw new Error("This checkout has uncommitted changes; commit or stash them, or run from a clean clone of the room's repository");
  if (!commitPattern.test(options.baseCommit)) throw new Error("The room's base commit is malformed");
  const present = await git(repository.root, ["cat-file", "-e", `${options.baseCommit}^{commit}`]).then(() => true, () => false);
  if (!present) throw new Error(`This checkout doesn't have the room's base commit ${options.baseCommit.slice(0, 12)}; fetch it (or run from a clone of the room's repository) first`);
  return { root: await realpath(repository.root), branch: repository.branch };
}

/** Fetch a handoff bundle into this checkout's handoff ref, checking it holds `commit`. Touches no files. */
export async function receiveHandoffBundle(options: { cwd: string; roomId: string; bundle: Buffer; ref: string; commit: string }): Promise<void> {
  if (!commitPattern.test(options.commit)) throw new Error("The handoff names a malformed commit");
  const repository = await inspectRepository(options.cwd);
  await assertBundleWithinLimits(options.bundle, { maxEntries: mirrorCheckoutLimits.maxEntries, maxPackBytes: mirrorCheckoutLimits.maxPackBytes });
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-handoff-"));
  const localRef = handoffRef(options.roomId);
  try {
    const bundlePath = path.join(temporaryDirectory, "handoff.bundle");
    await writeFile(bundlePath, options.bundle);
    await git(repository.root, ["bundle", "verify", bundlePath]);
    await gitRaw(repository.root, ["-c", "pack.threads=1", "fetch", "--no-recurse-submodules", bundlePath, `+${options.ref}:${localRef}`], { timeoutMs: receiveTimeoutMs });
    const received = await git(repository.root, ["rev-parse", localRef]);
    if (received !== options.commit) {
      await git(repository.root, ["update-ref", "-d", localRef]).catch(() => undefined);
      throw new Error("The room's handoff commit doesn't match what the host sent");
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

/** The first `multicode/handoff-<code>` branch name not taken, with a number after it when it is. */
async function freeBranch(root: string, wanted: string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const name = attempt === 1 ? wanted : `${wanted}-${attempt}`;
    const taken = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).then(() => true, () => false);
    if (!taken) return name;
  }
}

/**
 * Take a room's checkout over on this machine: switch the clean checkout to a new branch at the room's base, put
 * the handoff commit's tree in place as uncommitted changes (protected paths kept as at the base), lease the
 * checkout and write the session marker that `resumeDirectHostedWorkspace` reads. The handoff commit becomes the
 * room's checkpoint parent, kept reachable on the room's checkpoint ref. On failure the checkout goes back to
 * the branch it was on, unchanged.
 */
export async function adoptDirectHostedWorkspace(options: {
  cwd: string;
  roomId: string;
  baseCommit: string;
  /** The handoff commit, already received (see `receiveHandoffBundle`). */
  commit: string;
  /** The branch to create at the base; a number is added when it is taken. */
  branch: string;
  dataDirectory?: string;
}): Promise<{ hosted: DirectHostedWorkspace; branch: string; held: string[] }> {
  const { root, branch: previousBranch } = await inspectAdoptableCheckout({ cwd: options.cwd, baseCommit: options.baseCommit });
  const previousHead = await git(root, ["rev-parse", "HEAD"]);
  const commit = await git(root, ["rev-parse", "--verify", `${options.commit}^{commit}`]);
  await git(root, ["merge-base", "--is-ancestor", options.baseCommit, commit]).catch(() => { throw new Error("The handoff commit is not on the room's base"); });
  const { roomId, directory: sessionDirectory } = sessionEndpoint(options.roomId, { root: options.dataDirectory });
  await mkdir(path.dirname(sessionDirectory), { recursive: true, mode: 0o700 });
  try {
    await mkdir(sessionDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`This machine already has a session for room ${roomId}; end it (multicode end) first`);
    throw error;
  }

  let lease: DirectCheckoutLease | undefined;
  let branch: string | undefined;
  try {
    const initialTree = await git(root, ["rev-parse", `${options.baseCommit}^{tree}`]);
    // The tree to put in place: the handoff's, with changed protected paths put back as at the base.
    const changed = (await gitRaw(root, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", options.baseCommit, commit])).split("\0").filter(Boolean);
    const held = changed.filter((file) => protectedWorkspaceRule(file));
    const tree = held.length ? await treeWithout(root, commit, options.baseCommit, held) : await git(root, ["rev-parse", `${commit}^{tree}`]);

    branch = await freeBranch(root, options.branch);
    await git(root, ["switch", "--quiet", "--no-track", "-c", branch, options.baseCommit]);
    lease = await acquireDirectCheckoutLease({ repository: { root, head: options.baseCommit, branch, dirty: false, changedPaths: [], operationInProgress: false, initialTree }, roomId, sessionDirectory });
    // Two-tree read-tree moves the clean checkout from the base to the room's files; the reset leaves them uncommitted.
    await git(root, ["read-tree", "-m", "-u", "HEAD", tree]);
    await git(root, ["reset", "--quiet"]);
    const checkpointRef = `refs/multicode/checkpoints/${roomId}`;
    await git(root, ["update-ref", checkpointRef, commit]);
    await git(root, ["update-ref", "-d", handoffRef(roomId)]).catch(() => undefined);
    await writeFile(path.join(sessionDirectory, ".multicode-session.json"), JSON.stringify({
      version: 4,
      roomId,
      repositoryRoot: root,
      workspacePath: root,
      baseCommit: options.baseCommit,
      initialTree,
      checkpointCommit: commit,
      leasePath: lease.path,
      creationNonce: lease.nonce,
    }, null, 2), { mode: 0o600 });
    return {
      hosted: { roomId, workspacePath: root, baseCommit: options.baseCommit, initialTree, checkpointCommit: commit, sessionDirectory, lease },
      branch,
      held,
    };
  } catch (error) {
    if (branch) {
      // The checkout was clean before, so everything here is the handoff's: drop it and go back.
      await git(root, ["reset", "--quiet", "--hard", "HEAD"]).catch(() => undefined);
      await git(root, ["clean", "-fdq"]).catch(() => undefined);
      await git(root, previousBranch ? ["switch", "--quiet", previousBranch] : ["switch", "--quiet", "--detach", previousHead]).catch(() => undefined);
      await git(root, ["branch", "-D", branch]).catch(() => undefined);
    }
    if (lease) await releaseDirectCheckoutLease(lease).catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true });
    throw error;
  }
}

/** `commit`'s tree with `paths` as they are in `reference` (removed when they were not there). */
async function treeWithout(root: string, commit: string, reference: string, paths: string[]): Promise<string> {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "multicode-handoff-"));
  try {
    const environment = { GIT_INDEX_FILE: path.join(temporaryDirectory, "index") };
    const pathspecs = path.join(temporaryDirectory, "pathspecs");
    await writeFile(pathspecs, `${paths.join("\0")}\0`);
    await gitWithEnv(root, ["read-tree", commit], environment);
    await gitWithEnv(root, ["--literal-pathspecs", "reset", "-q", reference, `--pathspec-from-file=${pathspecs}`, "--pathspec-file-nul"], environment);
    return await gitWithEnv(root, ["write-tree"], environment);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
