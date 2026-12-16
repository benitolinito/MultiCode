import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sanitizeSessionId } from "@multicode/session-core";
import { createMirrorBundle, createMirrorCommit, type MirrorTreeFilter } from "./index.js";

/** Test-only helpers shared by the workspace mirror test files. Not imported by any runtime code. */

export const execFileAsync = promisify(execFile);
/** The room key mirrors are applied under, where a test does not need two rooms. */
export const checkpointKey = Buffer.alloc(32, 7);
/** The address a participant reached the room at, which names its mirror with the key. */
export const origin = "wss://relay.example";

export async function gitOutput(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

export async function initHostRepository(prefix: string, files: Record<string, string | Buffer> = { "file.txt": "base\n" }, objectFormat: "sha1" | "sha256" = "sha1"): Promise<{ host: string; baseCommit: string }> {
  const host = await mkdtemp(path.join(tmpdir(), prefix));
  await execFileAsync("git", ["init", "-q", ...(objectFormat === "sha256" ? ["--object-format=sha256"] : []), host]);
  await execFileAsync("git", ["-C", host, "config", "user.email", "multicode@example.invalid"]);
  await execFileAsync("git", ["-C", host, "config", "user.name", "MultiCode"]);
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(host, name), content);
  await execFileAsync("git", ["-C", host, "add", "-A"]);
  await execFileAsync("git", ["-C", host, "commit", "-qm", "base"]);
  return { host, baseCommit: await gitOutput(host, ["rev-parse", "HEAD"]) };
}

/** The bundle header (up to the blank line), as text. */
export function bundleHeader(bundle: Buffer): string {
  return bundle.subarray(0, bundle.indexOf("\n\n")).toString("utf8");
}

/** Every object id in the bundle's pack, read by indexing it in a scratch repository. */
export async function bundleObjects(bundle: Buffer): Promise<string[]> {
  const scratch = await mkdtemp(path.join(tmpdir(), "multicode-bundle-scratch-"));
  await execFileAsync("git", ["init", "-q", scratch]);
  const packPath = path.join(scratch, ".git", "objects", "pack", "pack-scratch.pack");
  await writeFile(packPath, bundle.subarray(bundle.indexOf("\n\n") + 2));
  await execFileAsync("git", ["-C", scratch, "index-pack", packPath]);
  const listing = await gitOutput(scratch, ["cat-file", "--batch-all-objects", "--batch-check"]);
  return listing.split("\n").map((line) => line.split(" ")[0] as string);
}

/** A full mirror checkpoint made the way the host's mirror publisher makes one: the mirror commit, the room's mirror ref pointed at it, and a full bundle. */
export async function mirrorCheckpoint(options: { cwd: string; roomId: string; sequence: number; baseCommit: string; sourceCommit: string }) {
  const ref = `refs/multicode/mirrors/${sanitizeSessionId(options.roomId)}`;
  const { commit } = await createMirrorCommit({ root: options.cwd, baseCommit: options.baseCommit, sourceTree: options.sourceCommit });
  await execFileAsync("git", ["-C", options.cwd, "update-ref", ref, commit]);
  const bundle = await createMirrorBundle({ root: options.cwd, ref, commit });
  return { sequence: options.sequence, baseCommit: options.baseCommit, commit, ref, bundle: bundle.toString("base64"), createdAt: new Date().toISOString() };
}

/** The portable mirror exactly as hosts before deterministic mirrors built it (wall-clock dates, sequence in the message). */
export async function legacyPortableCheckpoint(options: { cwd: string; roomId: string; sequence: number; baseCommit: string; sourceCommit: string }) {
  const identity = { ...process.env, GIT_AUTHOR_NAME: "MultiCode", GIT_AUTHOR_EMAIL: "multicode@localhost", GIT_COMMITTER_NAME: "MultiCode", GIT_COMMITTER_EMAIL: "multicode@localhost" };
  const ref = `refs/multicode/mirrors/${options.roomId}`;
  const baseTree = await gitOutput(options.cwd, ["rev-parse", `${options.baseCommit}^{tree}`]);
  const tree = await gitOutput(options.cwd, ["rev-parse", `${options.sourceCommit}^{tree}`]);
  const base = (await execFileAsync("git", ["-C", options.cwd, "commit-tree", baseTree, "-m", "MultiCode mirror base"], { env: identity })).stdout.trim();
  const commit = (await execFileAsync("git", ["-C", options.cwd, "commit-tree", tree, "-p", base, "-m", `MultiCode mirror ${options.sequence}`], { env: identity })).stdout.trim();
  await execFileAsync("git", ["-C", options.cwd, "update-ref", ref, commit]);
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-legacy-bundle-"));
  await execFileAsync("git", ["-C", options.cwd, "bundle", "create", path.join(directory, "b.bundle"), ref]);
  const bundle = (await readFile(path.join(directory, "b.bundle"))).toString("base64");
  await rm(directory, { recursive: true, force: true });
  return { sequence: options.sequence, baseCommit: options.baseCommit, commit, ref, bundle, createdAt: new Date().toISOString() };
}

export async function captureTree(cwd: string): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), "multicode-test-index-"));
  const environment = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
  try {
    await execFileAsync("git", ["-C", cwd, "read-tree", "HEAD"], { env: environment });
    await execFileAsync("git", ["-C", cwd, "add", "-A"], { env: environment });
    return (await execFileAsync("git", ["-C", cwd, "write-tree"], { env: environment })).stdout.trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Mirror the host's working tree as `sequence`: the mirror commit, its full bundle, and a thin one against `have`. */
export const mirrorVersion = async (host: string, baseCommit: string, roomId: string, sequence: number, options: { have?: string; filterTree?: MirrorTreeFilter } = {}) => {
  const ref = `refs/multicode/mirrors/${roomId}`;
  const { commit, base } = await createMirrorCommit({ root: host, baseCommit, sourceTree: await captureTree(host), ...(options.filterTree ? { filterTree: options.filterTree } : {}) });
  await execFileAsync("git", ["-C", host, "update-ref", ref, commit]);
  const checkpoint = (bundle: Buffer) => ({ sequence, baseCommit, commit, ref, bundle: bundle.toString("base64"), createdAt: new Date().toISOString() });
  const full = await createMirrorBundle({ root: host, ref, commit });
  const thin = options.have ? await createMirrorBundle({ root: host, ref, commit, have: options.have }) : undefined;
  return { commit, base, full, thin, checkpoint };
};
/** The mirror as a participant sees it: working tree (with modes), index, HEAD, and the marker without its per-mirror fields. */
export const mirrorView = async (root: string) => {
  const { workspacePath: _path, creationNonce: _nonce, ...marker } = JSON.parse(await readFile(path.join(path.dirname(root), ".multicode-mirror.json"), "utf8")) as Record<string, unknown>;
  return { tree: await captureTree(root), index: await gitOutput(root, ["ls-files", "-s"]), head: await gitOutput(root, ["rev-parse", "HEAD"]), marker };
};
